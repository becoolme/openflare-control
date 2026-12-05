import { describe, expect, it } from 'vitest'
import {
  buildComputeDesiredPayload,
  type VrtCellWorkerView,
  type VrtStandaloneContainerView,
  type VrtStandaloneState,
} from '../src/index.js'

const DIGEST = 'ghcr.io/acme/api@sha256:' + 'b'.repeat(64)

const worker = (over: Partial<VrtCellWorkerView> = {}): VrtCellWorkerView => ({
  workerId: 't1:web',
  teamId: 't1',
  name: 'web',
  versionId: 'v1',
  artifactDigest: 'a'.repeat(64),
  compatibilityDate: '2024-01-01',
  compatibilityFlags: [],
  bindings: [],
  hostnames: ['web.example.com'],
  crons: [],
  quotas: { cpuMs: 10_000, memoryMb: 128, subrequests: 50, outboundConnections: 6 },
  ...over,
})

const container = (over: Partial<VrtStandaloneContainerView> = {}): VrtStandaloneContainerView => ({
  tenantId: 't1',
  containerId: 'ctr_api',
  name: 'api',
  networkId: 'env_a',
  deploymentId: 'dep_1',
  image: DIGEST,
  env: [
    { name: 'MODE', value: 'prod' },
    { name: 'DB_URL', secretRef: 'ctrsec:ctr_api:DB_URL', asFile: true },
  ],
  ports: [{ name: 'http', containerPort: 8080, protocol: 'http' }],
  routes: [{ hostname: 'api.example.com', portName: 'http' }],
  instance: { vcpuMicros: 1_000_000, memoryMib: 1024, diskMb: 4000 },
  replicas: 1,
  volumes: [{ volumeId: 'vol_1', mountPath: '/data', readOnly: false }],
  restartPolicy: 'always',
  ...over,
})

const state = (over: Partial<VrtStandaloneState> = {}): VrtStandaloneState => ({
  networks: [{ tenantId: 't1', networkId: 'env_a', egress: 'internet' }],
  workerNetworks: { 't1:web': 'env_a' },
  containers: [container()],
  containerDeletions: [],
  ...over,
})

const build = (workers: VrtCellWorkerView[], standalone?: VrtStandaloneState) =>
  buildComputeDesiredPayload({ cellId: 'c1', revision: 7, workers, standalone })

const svc = (resourceId: string, portName?: string) => ({
  name: 'API',
  type: 'CONTAINER_SERVICE' as const,
  resourceId,
  permissionRead: true,
  permissionWrite: true,
  ...(portName ? { portName } : {}),
})

describe('standalone containers in compute.desired', () => {
  it('leaves legacy payloads byte-identical when absent', () => {
    const a = build([worker()])
    const b = build([worker()], {
      networks: [],
      workerNetworks: {},
      containers: [],
      containerDeletions: [],
    })
    expect(JSON.stringify(b.payload)).toBe(JSON.stringify(a.payload))
    expect(a.payload.tenants[0]).not.toHaveProperty('networks')
    expect(a.payload).not.toHaveProperty('containerDeletions')
  })

  it('emits networks, containers, worker networkId and containerService', () => {
    const built = build([worker({ bindings: [svc('ctr_api', 'http')] })], state())
    expect(built.excluded).toEqual([])
    const tenant = built.payload.tenants[0]!
    expect(tenant.networks).toEqual([{ networkId: 'env_a', egress: 'internet' }])
    expect(tenant.workers[0]!.networkId).toBe('env_a')
    expect(tenant.workers[0]!.bindings).toEqual([
      { type: 'containerService', name: 'API', containerId: 'ctr_api', portName: 'http' },
    ])
    expect(tenant.standaloneContainers).toEqual([
      {
        containerId: 'ctr_api',
        name: 'api',
        networkId: 'env_a',
        deploymentId: 'dep_1',
        image: DIGEST,
        env: [
          { name: 'DB_URL', secretRef: 'ctrsec:ctr_api:DB_URL', asFile: true },
          { name: 'MODE', value: 'prod' },
        ],
        ports: [{ name: 'http', containerPort: 8080, protocol: 'http' }],
        routes: [{ hostname: 'api.example.com', portName: 'http' }],
        instance: { vcpuMicros: 1_000_000, memoryMib: 1024, diskMb: 4000 },
        replicas: 1,
        volumes: [{ volumeId: 'vol_1', mountPath: '/data', readOnly: false }],
        restartPolicy: 'always',
      },
    ])
  })

  it('creates tenant entries for container-only tenants', () => {
    const built = build([], state({ workerNetworks: {}, containers: [container({ routes: [] })] }))
    expect(built.payload.tenants.map((t) => t.tenantId)).toEqual(['t1'])
    expect(built.payload.tenants[0]!.workers).toEqual([])
  })

  it.each([
    ['tag image', { image: 'ghcr.io/acme/api:latest' }],
    ['replicas with volumes', { replicas: 2 }],
    ['mount under /proc', { volumes: [{ volumeId: 'v', mountPath: '/proc/x', readOnly: false }] }],
    ['unnormalized mount', { volumes: [{ volumeId: 'v', mountPath: '/a/../b', readOnly: false }] }],
    ['unknown network', { networkId: 'env_other' }],
    ['asFile on value', { env: [{ name: 'A', value: 'x', asFile: true }] }],
    ['foreign secretRef', { env: [{ name: 'A', secretRef: 'ctrsec:ctr_other:A' }] }],
    ['route to missing port', { routes: [{ hostname: 'x.example.com', portName: 'grpc' }] }],
    ['worker hostname collision', { routes: [{ hostname: 'web.example.com', portName: 'http' }] }],
    ['tiny instance', { instance: { vcpuMicros: 1, memoryMib: 256, diskMb: 2000 } }],
  ])('excludes an invalid container (%s)', (_label, over) => {
    const built = build([worker()], state({ containers: [container(over as never)] }))
    expect(built.excluded.map((e) => e.workerId)).toContain('ctr_api')
    expect(built.payload.tenants[0]!.standaloneContainers).toBeUndefined()
  })

  it('drops a containerService referrer whose target is not on its network', () => {
    const built = build(
      [worker({ bindings: [svc('ctr_api')] })],
      state({
        networks: [
          { tenantId: 't1', networkId: 'env_a', egress: 'internet' },
          { tenantId: 't1', networkId: 'env_b', egress: 'none' },
        ],
        workerNetworks: { 't1:web': 'env_b' },
      })
    )
    expect(built.excluded).toEqual([
      { workerId: 't1:web', reason: 'service binding target is not serving in this tenant' },
    ])
  })

  it('emits deduplicated top-level containerDeletions', () => {
    const built = build(
      [worker()],
      state({
        containers: [],
        workerNetworks: {},
        networks: [],
        containerDeletions: [
          { tenantId: 't1', containerId: 'ctr_old', revision: 4 },
          { tenantId: 't1', containerId: 'ctr_old', volumeId: 'vol_9', revision: 6 },
          { tenantId: 't1', containerId: 'ctr_old', revision: 5 },
        ],
      })
    )
    expect(built.payload.containerDeletions).toEqual([
      { tenantId: 't1', containerId: 'ctr_old', revision: 4 },
      { tenantId: 't1', containerId: 'ctr_old', volumeId: 'vol_9', revision: 6 },
    ])
    expect(built.payload.deletions).toBeUndefined()
  })
})
