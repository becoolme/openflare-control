import { describe, expect, it } from 'vitest'
import {
  buildComputeDesiredPayload,
  cidrIsAnyAddress,
  normalizeOfCellCapabilities,
  ofCellCapabilitiesSchema,
  OF_MAX_CONTAINER_DELETIONS,
  parseCidr,
  parseIpv4,
  parseIpv6,
  publicTcpCapabilityOf,
  standaloneStateNeedsStoppedState,
  standaloneStateNeedsStopTimeout,
  standaloneStateNeedsTcpPorts,
  validContainerHealthCheckPath,
  validContainerMountPath,
  type OfCellWorkerView,
  type OfStandaloneContainerView,
  type OfStandaloneState,
} from '../src/index.js'

const DIGEST = 'ghcr.io/acme/api@sha256:' + 'b'.repeat(64)

const worker = (over: Partial<OfCellWorkerView> = {}): OfCellWorkerView => ({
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

const container = (over: Partial<OfStandaloneContainerView> = {}): OfStandaloneContainerView => ({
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

const state = (over: Partial<OfStandaloneState> = {}): OfStandaloneState => ({
  networks: [{ tenantId: 't1', networkId: 'env_a', egress: 'internet' }],
  workerNetworks: { 't1:web': 'env_a' },
  containers: [container()],
  containerDeletions: [],
  ...over,
})

const build = (workers: OfCellWorkerView[], standalone?: OfStandaloneState) =>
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
    [
      'mount at /run/secrets',
      { volumes: [{ volumeId: 'v', mountPath: '/run/secrets', readOnly: false }] },
    ],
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

  it('rejects new mounts at or under /run but keeps publishing saved ones', () => {
    // A volume mounted at or under /run shadows the secret files the runtime
    // places under /run/secrets, so new mounts there are forbidden wholesale.
    expect(validContainerMountPath('/run')).toBe(false)
    expect(validContainerMountPath('/run/data')).toBe(false)
    expect(validContainerMountPath('/data')).toBe(true)
    // A container saved before that rule must not silently drop out of
    // compute.desired after an upgrade; the snapshot contract still allows it.
    for (const mountPath of ['/run', '/run/data']) {
      const built = build(
        [worker()],
        state({
          containers: [container({ volumes: [{ volumeId: 'v', mountPath, readOnly: false }] })],
        })
      )
      expect(built.excluded.map((e) => e.workerId)).not.toContain('ctr_api')
      expect(built.payload.tenants[0]!.standaloneContainers).toHaveLength(1)
    }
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

  it('accepts exactly the runtime container-deletion bound and rejects one more', () => {
    const deletions = (count: number) =>
      Array.from({ length: count }, (_, i) => ({
        tenantId: 't1',
        containerId: `ctr_${i}`,
        revision: i,
      }))
    const atLimit = build(
      [],
      state({
        containers: [],
        workerNetworks: {},
        networks: [],
        containerDeletions: deletions(OF_MAX_CONTAINER_DELETIONS),
      })
    )
    expect(atLimit.payload.containerDeletions).toHaveLength(OF_MAX_CONTAINER_DELETIONS)
    expect(() =>
      build(
        [],
        state({
          containers: [],
          workerNetworks: {},
          networks: [],
          containerDeletions: deletions(OF_MAX_CONTAINER_DELETIONS + 1),
        })
      )
    ).toThrow(/containerDeletions/)
  })
})

describe('tcp ports and public TCP', () => {
  const pg = (over: Partial<OfStandaloneContainerView> = {}) =>
    container({
      containerId: 'ctr_pg',
      name: 'pg',
      env: [],
      ports: [{ name: 'pg', containerPort: 5432, protocol: 'tcp' }],
      routes: [],
      ...over,
    })
  const one = (c: OfStandaloneContainerView) => {
    const built = build([], state({ workerNetworks: {}, containers: [c] }))
    if (built.excluded.length) throw new Error(JSON.stringify(built.excluded))
    return built.payload.tenants[0]!.standaloneContainers![0] as Record<string, unknown>
  }

  it('parses runtime IP literals strictly', () => {
    for (const good of ['10.0.0.1', '0.0.0.0', '255.255.255.255']) {
      expect(parseIpv4(good), good).not.toBeNull()
    }
    for (const bad of ['010.0.0.1', '00.0.0.1', '256.0.0.1', '10.0.0', '10.0.0.0.1']) {
      expect(parseIpv4(bad), bad).toBeNull()
    }

    for (const good of ['fe80::1', '::1', '::ffff:192.0.2.1']) {
      expect(parseIpv6(good), good).not.toBeNull()
    }
    for (const bad of [
      'fe80::1%lo0',
      'FE80::1%Uplink0',
      '::1%25lo',
      '::ffff:010.0.0.1',
      '12345::',
    ]) {
      expect(parseIpv6(bad), bad).toBeNull()
    }
  })

  it('parses CIDRs strictly', () => {
    expect(parseCidr('203.0.113.0/24')).toMatchObject({ family: 4, prefix: 24 })
    expect(parseCidr('0.0.0.0/0')).toMatchObject({ family: 4, prefix: 0 })
    expect(parseCidr('2001:db8::/32')).toMatchObject({ family: 6, prefix: 32 })
    expect(parseCidr('::/0')).toMatchObject({ family: 6, prefix: 0 })
    for (const bad of [
      '203.0.113.1/24', // host bits set
      '203.0.113.0',
      '203.0.113.0/33',
      '2001:db8::/129',
      '256.0.0.0/8',
      '01.2.3.0/24',
      'example.com/24',
      '',
      42,
    ])
      expect(parseCidr(bad)).toBeNull()
    expect(cidrIsAnyAddress('0.0.0.0/0')).toBe(true)
    expect(cidrIsAnyAddress('::/0')).toBe(true)
    expect(cidrIsAnyAddress('10.0.0.0/8')).toBe(false)
  })

  it('emits tcp ports and sorted publicTcp, omitting it when empty', () => {
    expect(one(pg())).not.toHaveProperty('publicTcp')
    const out = one(
      pg({
        ports: [
          { name: 'pg', containerPort: 5432, protocol: 'tcp' },
          { name: 'admin', containerPort: 5433, protocol: 'tcp' },
        ],
        publicTcp: [
          { portName: 'pg', hostPort: 20001, allowCidrs: ['0.0.0.0/0'] },
          { portName: 'admin', hostPort: 20000, allowCidrs: ['10.0.0.0/8', '2001:db8::/32'] },
        ],
      })
    )
    expect(out.ports).toEqual([
      { name: 'pg', containerPort: 5432, protocol: 'tcp' },
      { name: 'admin', containerPort: 5433, protocol: 'tcp' },
    ])
    expect(out.publicTcp).toEqual([
      { portName: 'admin', hostPort: 20000, allowCidrs: ['10.0.0.0/8', '2001:db8::/32'] },
      { portName: 'pg', hostPort: 20001, allowCidrs: ['0.0.0.0/0'] },
    ])
  })

  it('rejects invalid publicTcp entries', () => {
    const ok = { portName: 'pg', hostPort: 20000, allowCidrs: ['10.0.0.0/8'] }
    const cases: Array<Partial<OfStandaloneContainerView>> = [
      // http port cannot be exposed as raw TCP
      {
        ports: [
          { name: 'pg', containerPort: 5432, protocol: 'tcp' },
          { name: 'web', containerPort: 80, protocol: 'http' },
        ],
        publicTcp: [{ ...ok, portName: 'web' }],
      },
      { publicTcp: [{ ...ok, portName: 'nope' }] },
      { publicTcp: [ok, { ...ok, hostPort: 20001 }] },
      { publicTcp: [{ ...ok, hostPort: 80 }] },
      { publicTcp: [{ ...ok, allowCidrs: [] }] },
      { publicTcp: [{ ...ok, allowCidrs: ['10.0.0.1/8'] }] },
      { publicTcp: [{ ...ok, allowCidrs: Array.from({ length: 33 }, () => '10.0.0.0/8') }] },
    ]
    for (const over of cases) expect(() => one(pg(over)), JSON.stringify(over)).toThrow(/publicTcp/)
  })

  it('keeps routes and http health checks on http ports', () => {
    expect(() => one(pg({ routes: [{ hostname: 'pg.example.com', portName: 'pg' }] }))).toThrow(
      /routes/
    )
    expect(() =>
      one(pg({ ports: [{ name: 'pg', containerPort: 5432, protocol: 'udp' as never }] }))
    ).toThrow(/ports\.protocol/)
  })

  it('detects when the cell needs the tcp ports bit', () => {
    expect(standaloneStateNeedsTcpPorts(state())).toBe(false)
    expect(standaloneStateNeedsTcpPorts(state({ containers: [pg()] }))).toBe(true)
    expect(standaloneStateNeedsTcpPorts(undefined)).toBe(false)
  })

  it('parses the public TCP capability object', () => {
    const cap = { address: '203.0.113.10', portRange: [20000, 20999] }
    expect(publicTcpCapabilityOf({ standaloneContainersPublicTcp: cap })).toEqual(cap)
    expect(publicTcpCapabilityOf({})).toBeNull()
    for (const bad of [
      { address: '', portRange: [20000, 20999] },
      { address: 'a b', portRange: [20000, 20999] },
      { address: 'x', portRange: [20999, 20000] },
      { address: 'x', portRange: [80, 20000] },
    ])
      expect(publicTcpCapabilityOf({ standaloneContainersPublicTcp: bad })).toBeNull()
    expect(
      publicTcpCapabilityOf({
        standaloneContainersPublicTcp: { ...cap, extra: 1 },
      })
    ).toEqual(cap)
    const normalized = normalizeOfCellCapabilities({
      containerTcpPorts: true,
      standaloneContainersPublicTcp: cap,
    })
    expect(normalized).toMatchObject({
      containerTcpPorts: true,
      standaloneContainersPublicTcp: cap,
    })
    expect(
      ofCellCapabilitiesSchema.safeParse({
        cron: true,
        assets: true,
        containerTcpPorts: true,
        standaloneContainersPublicTcp: cap,
      }).success
    ).toBe(true)
  })
})

describe('stopped desired state', () => {
  const one = (c: OfStandaloneContainerView) => {
    const built = build([], state({ workerNetworks: {}, containers: [c] }))
    if (built.excluded.length) throw new Error(JSON.stringify(built.excluded))
    return built.payload.tenants[0]!.standaloneContainers![0] as Record<string, unknown>
  }

  it('emits stopped only when true and keeps the same deployment fields', () => {
    expect(one(container())).not.toHaveProperty('stopped')
    expect(one(container({ stopped: false }))).not.toHaveProperty('stopped')
    const stopped = one(container({ stopped: true }))
    expect(stopped.stopped).toBe(true)
    expect(stopped.deploymentId).toBe('dep_1')
    expect(stopped.volumes).toEqual([{ volumeId: 'vol_1', mountPath: '/data', readOnly: false }])
    expect(stopped.routes).toEqual([{ hostname: 'api.example.com', portName: 'http' }])
  })

  it('rejects a non-boolean stopped and stopped with active publicTcp', () => {
    expect(() => one(container({ stopped: 'yes' as never }))).toThrow(/stopped/)
    expect(() =>
      one(
        container({
          stopped: true,
          ports: [{ name: 'pg', containerPort: 5432, protocol: 'tcp' }],
          routes: [],
          publicTcp: [{ portName: 'pg', hostPort: 20000, allowCidrs: ['10.0.0.0/8'] }],
        })
      )
    ).toThrow(/publicTcp with stopped/)
  })

  it('detects when the cell needs the stopped-state bit', () => {
    expect(standaloneStateNeedsStoppedState(state())).toBe(false)
    expect(
      standaloneStateNeedsStoppedState(state({ containers: [container({ stopped: true })] }))
    ).toBe(true)
    expect(standaloneStateNeedsStoppedState(undefined)).toBe(false)
  })

  it('accepts the containerStoppedState capability bit', () => {
    expect(normalizeOfCellCapabilities({ containerStoppedState: true })).toMatchObject({
      containerStoppedState: true,
    })
    expect(
      ofCellCapabilitiesSchema.safeParse({
        cron: true,
        assets: true,
        containerStoppedState: true,
      }).success
    ).toBe(true)
  })
})

describe('per-container stop timeout', () => {
  const one = (c: OfStandaloneContainerView) => {
    const built = build([], state({ workerNetworks: {}, containers: [c] }))
    if (built.excluded.length) throw new Error(JSON.stringify(built.excluded))
    return built.payload.tenants[0]!.standaloneContainers![0] as Record<string, unknown>
  }

  it('emits stopTimeoutSecs only when set', () => {
    expect(one(container())).not.toHaveProperty('stopTimeoutSecs')
    const out = one(container({ stopTimeoutSecs: 120 }))
    expect(out.stopTimeoutSecs).toBe(120)
    expect(out.deploymentId).toBe('dep_1')
  })

  it('rejects out-of-range and non-integer stop timeouts', () => {
    for (const bad of [0, -1, 3601, 1.5, Number.NaN, '60'])
      expect(() => one(container({ stopTimeoutSecs: bad as never })), String(bad)).toThrow(
        /stopTimeoutSecs/
      )
    expect(one(container({ stopTimeoutSecs: 1 })).stopTimeoutSecs).toBe(1)
    expect(one(container({ stopTimeoutSecs: 3600 })).stopTimeoutSecs).toBe(3600)
  })

  it('detects when the cell needs the stop-timeout bit', () => {
    expect(standaloneStateNeedsStopTimeout(state())).toBe(false)
    expect(
      standaloneStateNeedsStopTimeout(state({ containers: [container({ stopTimeoutSecs: 30 })] }))
    ).toBe(true)
    expect(standaloneStateNeedsStopTimeout(undefined)).toBe(false)
  })

  it('accepts the containerStopTimeout capability bit', () => {
    expect(normalizeOfCellCapabilities({ containerStopTimeout: true })).toMatchObject({
      containerStopTimeout: true,
    })
    expect(
      ofCellCapabilitiesSchema.safeParse({
        cron: true,
        assets: true,
        containerStopTimeout: true,
      }).success
    ).toBe(true)
  })
})

describe('http health check path', () => {
  const health = (path: string) => ({
    kind: 'http' as const,
    portName: 'http',
    path,
    intervalSecs: 10,
    timeoutSecs: 5,
    retries: 3,
    startPeriodSecs: 10,
  })

  // `//host`, `/\host` and encoded equivalents are network-path references:
  // resolved against the cell probe base URL they would change the host.
  const invalidPaths = [
    '//evil.example/path',
    '///evil.example/path',
    '/\\evil.example/path',
    '\\evil.example\\path',
    '/%2fevil.example/path',
    '/%2Fevil.example/path',
    '/%5cevil.example/path',
    '/%5Cevil.example/path',
    '/%252fevil.example/path',
    '/%255cevil.example/path',
    '/%09/evil.example/path',
    '/%0a/evil.example/path',
    '/%2509/evil.example/path',
    '/a\\b',
    '/a/%2fb',
    'healthz',
    '',
    '/health z',
    '/héllo',
  ]

  it('validates exactly one leading slash and no encoded separators', () => {
    for (const path of ['/', '/healthz', '/api/ready', '/health?probe=1', '/a%20b'])
      expect(validContainerHealthCheckPath(path), path).toBe(true)
    for (const path of invalidPaths) expect(validContainerHealthCheckPath(path), path).toBe(false)
    for (const bad of [undefined, null, 42, {}])
      expect(validContainerHealthCheckPath(bad)).toBe(false)
  })

  it('emits an ordinary http health path unchanged', () => {
    const built = build(
      [],
      state({ workerNetworks: {}, containers: [container({ healthCheck: health('/healthz') })] })
    )
    expect(built.excluded).toEqual([])
    expect(built.payload.tenants[0]!.standaloneContainers![0]!.healthCheck).toEqual(
      health('/healthz')
    )
  })

  it('excludes a container whose health path is a network-path reference', () => {
    for (const path of invalidPaths) {
      const built = build(
        [],
        state({ workerNetworks: {}, containers: [container({ healthCheck: health(path) })] })
      )
      expect(
        built.excluded.map((e) => e.workerId),
        path
      ).toContain('ctr_api')
      expect(built.payload.tenants[0]!.standaloneContainers, path).toBeUndefined()
    }
  })

  it('keeps the wire length bound on top of the path shape', () => {
    const long = '/' + 'a'.repeat(300)
    expect(validContainerHealthCheckPath(long)).toBe(true)
    const built = build(
      [],
      state({ workerNetworks: {}, containers: [container({ healthCheck: health(long) })] })
    )
    expect(built.excluded.map((e) => e.workerId)).toContain('ctr_api')
  })
})
