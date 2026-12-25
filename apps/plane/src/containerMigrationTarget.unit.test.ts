import { describe, expect, it, vi } from 'vitest'
import type { Pool } from 'pg'
import type { ContainerMigrationRecord } from './containerMigrationDriver.js'
import type { ContainerSpec } from './containerSpec.js'
import {
  EvidenceError,
  evidenceFailure,
  latestPublication,
  migrationShadowContainerInEnvelope,
  publicationByCause,
  publicationByRevision,
  validateMigrationShadowContainer,
  type MigrationShadowEvidence,
} from './containerMigrationTarget.js'

const IMAGE_DIGEST = 'a'.repeat(64)

const migration = (): ContainerMigrationRecord => ({
  migrationId: 'mig-1',
  containerId: 'ctr-1',
  teamId: 'team-a',
  environmentId: 'env-1',
  sourceCellId: 'cell-source',
  targetCellId: 'cell-target',
  state: 'deploying',
  deploymentId: 'dep-1',
  imageDigest: IMAGE_DIGEST,
  specSha256: 'b'.repeat(64),
  envSnapshotId: 'snap-1',
  recipientPublicKey: null,
  sourceCommit: null,
  callerKey: 'caller',
  publicTcpPlan: {},
  confirmationDigest: null,
  cutoverMode: 'manual',
  sourceRetentionHours: 24,
  sourceRetainUntil: null,
  sourceCleanupState: 'pending',
  errorCode: null,
  errorMessage: null,
  conflict: null,
  retryCount: 0,
  rollbackOriginState: null,
  originKind: 'migration',
  actorKind: 'member',
  actorId: 'member-a',
  createdAt: new Date(0),
  updatedAt: new Date(0),
  terminalAt: null,
})

const spec = (): ContainerSpec => ({
  image: `ghcr.io/acme/api@sha256:${IMAGE_DIGEST}`,
  imageCredentialRef: 'registry-credential',
  command: ['node'],
  args: ['server.js'],
  env: [{ name: 'MODE', value: 'prod' }],
  ports: [{ name: 'http', containerPort: 8080, protocol: 'http' }],
  instance: { vcpuMicros: 250_000, memoryMib: 1024, diskMb: 4096 },
  replicas: 1,
  healthCheck: {
    kind: 'tcp',
    portName: 'http',
    intervalSecs: 10,
    timeoutSecs: 5,
    retries: 3,
    startPeriodSecs: 10,
  },
  volumes: [{ name: 'data', mountPath: '/data', readOnly: false, sizeGb: 1 }],
  restartPolicy: 'always',
  readonlyRootfs: true,
})

const evidence = (): MigrationShadowEvidence => ({
  migration: migration(),
  activeDeploymentId: 'dep-1',
  containerName: 'api',
  containerCellId: 'cell-source',
  spec: spec(),
  secretMeta: {
    version: 1,
    vars: [{ name: 'MODE' }],
    secrets: [
      { name: 'API_TOKEN', asFile: false },
      { name: 'FILE_SECRET', asFile: true },
    ],
  },
  volumes: [{ name: 'data', volumeId: 'vol-1', mountPath: '/data', readOnly: false }],
  targetCapabilities: null,
})

const validContainer = (): Record<string, unknown> => ({
  containerId: 'ctr-1',
  name: 'api',
  networkId: 'env-1',
  deploymentId: 'dep-1',
  image: `ghcr.io/acme/api@sha256:${IMAGE_DIGEST}`,
  imageCredentialRef: 'registry-credential',
  command: ['node'],
  args: ['server.js'],
  env: [
    { name: 'API_TOKEN', secretRef: 'ctrsec:ctr-1:API_TOKEN' },
    { name: 'FILE_SECRET', secretRef: 'ctrsec:ctr-1:FILE_SECRET', asFile: true },
    { name: 'MODE', value: 'prod' },
  ],
  ports: [{ name: 'http', containerPort: 8080, protocol: 'http' }],
  routes: [],
  publicTcp: [],
  instance: { vcpuMicros: 250_000, memoryMib: 1024, diskMb: 4096 },
  replicas: 1,
  healthCheck: {
    kind: 'tcp',
    portName: 'http',
    intervalSecs: 10,
    timeoutSecs: 5,
    retries: 3,
    startPeriodSecs: 10,
  },
  volumes: [{ volumeId: 'vol-1', mountPath: '/data', readOnly: false }],
  restartPolicy: 'always',
  readonlyRootfs: true,
})

const expectMismatch = (
  mutate: (container: Record<string, unknown>) => void,
  reason: string,
  baseEvidence = evidence()
) => {
  const container = validContainer()
  mutate(container)
  expect(validateMigrationShadowContainer(container, baseEvidence)).toBe(reason)
}

describe('migration shadow container validation', () => {
  it('accepts the exact frozen shadow shape', () => {
    expect(validateMigrationShadowContainer(validContainer(), evidence())).toBeNull()
  })

  it('accepts omitted optional fields when the frozen spec also omits them', () => {
    const base = evidence()
    delete base.spec.imageCredentialRef
    delete base.spec.command
    delete base.spec.args
    delete base.spec.healthCheck
    delete base.spec.readonlyRootfs
    const container = validContainer()
    for (const key of [
      'imageCredentialRef',
      'command',
      'args',
      'healthCheck',
      'readonlyRootfs',
      'routes',
      'publicTcp',
    ]) {
      delete container[key]
    }
    expect(validateMigrationShadowContainer(container, base)).toBeNull()
  })

  it('rejects unknown fields and mismatched scalar identity fields', () => {
    expect(validateMigrationShadowContainer(null, evidence())).toBe('container-missing')
    expectMismatch((container) => (container.extra = true), 'unknown-field')
    const cases: Array<[string, unknown, string]> = [
      ['containerId', 'other', 'container-id'],
      ['name', 'other', 'name'],
      ['networkId', 'other', 'network-id'],
      ['deploymentId', 'other', 'deployment-id'],
      ['image', 'ghcr.io/acme/other@sha256:' + IMAGE_DIGEST, 'image'],
      ['replicas', 2, 'replicas'],
      ['restartPolicy', 'onFailure', 'restart-policy'],
      ['readonlyRootfs', false, 'readonly-rootfs'],
      ['imageCredentialRef', null, 'image-credential-ref'],
    ]
    for (const [field, value, reason] of cases) {
      expectMismatch((container) => (container[field] = value), reason)
    }
  })

  it('compacts empty command and args before comparing them', () => {
    const base = evidence()
    base.spec.command = []
    base.spec.args = []
    const container = validContainer()
    delete container.command
    delete container.args
    expect(validateMigrationShadowContainer(container, base)).toBeNull()
    const emptyCommand = evidence()
    emptyCommand.spec.command = []
    expectMismatch((value) => (value.command = []), 'command', emptyCommand)
    const emptyArgs = evidence()
    emptyArgs.spec.args = []
    expectMismatch((value) => (value.args = []), 'args', emptyArgs)
  })

  it('compares structured ports, instance, healthcheck and volumes as JSON', () => {
    const cases: Array<[string, unknown, string]> = [
      ['ports', [], 'ports'],
      ['instance', {}, 'instance'],
      ['healthCheck', null, 'health-check'],
      ['volumes', [], 'volumes'],
      ['volumes', [{ volumeId: 'vol-1', mountPath: '/data', readOnly: true }], 'volumes'],
    ]
    for (const [field, value, reason] of cases) {
      expectMismatch((container) => (container[field] = value), reason)
    }
    expectMismatch((container) => (container.volumes = {}), 'volumes')
    expectMismatch((container) => (container.volumes = [null]), 'volumes')
  })

  it('validates environment entries by kind, order, reference and file mode', () => {
    expectMismatch((container) => (container.env = {}), 'env-keys')
    expectMismatch((container) => (container.env = [null]), 'env-keys')
    expectMismatch((container) => (container.env = []), 'env-keys')
    expectMismatch(
      (container) =>
        (container.env = [
          { name: 'FILE_SECRET', secretRef: 'ctrsec:ctr-1:FILE_SECRET', asFile: true },
          { name: 'API_TOKEN', secretRef: 'ctrsec:ctr-1:API_TOKEN' },
          { name: 'MODE', value: 'prod' },
        ]),
      'env-keys'
    )
    expectMismatch(
      (container) =>
        (container.env = [
          { name: 'API_TOKEN', secretRef: 'ctrsec:ctr-1:API_TOKEN' },
          { name: 'FILE_SECRET', secretRef: 'ctrsec:ctr-1:FILE_SECRET', asFile: true },
          { name: 'MODE', value: 'prod', extra: true },
        ]),
      'env-value'
    )
    expectMismatch(
      (container) =>
        (container.env = [
          { name: 'API_TOKEN', secretRef: 'ctrsec:ctr-1:API_TOKEN' },
          { name: 'FILE_SECRET', secretRef: 'ctrsec:ctr-1:FILE_SECRET', asFile: true },
          { name: 'MODE', value: 'dev' },
        ]),
      'env-value'
    )
    expectMismatch(
      (container) =>
        (container.env = [
          { name: 'API_TOKEN', secretRef: 'ctrsec:ctr-1:WRONG' },
          { name: 'FILE_SECRET', secretRef: 'ctrsec:ctr-1:FILE_SECRET', asFile: true },
          { name: 'MODE', value: 'prod' },
        ]),
      'env-ref'
    )
    expectMismatch(
      (container) =>
        (container.env = [
          { name: 'API_TOKEN', secretRef: 'ctrsec:ctr-1:API_TOKEN', asFile: false },
          { name: 'FILE_SECRET', secretRef: 'ctrsec:ctr-1:FILE_SECRET', asFile: true },
          { name: 'MODE', value: 'prod' },
        ]),
      'env-ref'
    )
    expectMismatch(
      (container) =>
        (container.env = [
          { name: 'API_TOKEN', secretRef: 'ctrsec:ctr-1:API_TOKEN' },
          { name: 'FILE_SECRET', secretRef: 'ctrsec:ctr-1:FILE_SECRET' },
          { name: 'MODE', value: 'prod' },
        ]),
      'env-file-mode'
    )
  })

  it('requires routes and public TCP fields to be empty arrays when present', () => {
    expectMismatch((container) => (container.routes = [{}]), 'routes')
    expectMismatch((container) => (container.routes = {}), 'routes')
    expectMismatch((container) => (container.publicTcp = [{}]), 'public-tcp')
    expectMismatch((container) => (container.publicTcp = {}), 'public-tcp')
  })
})

describe('migration shadow publication helpers', () => {
  it('finds one tenant-scoped shadow container and rejects ambiguous or malformed envelopes', () => {
    const container = validContainer()
    const envelope = {
      payload: {
        tenants: [
          { tenantId: 'other', standaloneContainers: [{ ...container, containerId: 'other' }] },
          { tenantId: 'team-a', standaloneContainers: [null, container] },
        ],
      },
    }
    expect(migrationShadowContainerInEnvelope(envelope, 'ctr-1', 'team-a')).toEqual(container)
    expect(migrationShadowContainerInEnvelope(null, 'ctr-1', 'team-a')).toBeNull()
    expect(migrationShadowContainerInEnvelope({}, 'ctr-1', 'team-a')).toBeNull()
    expect(migrationShadowContainerInEnvelope(envelope, 'missing', 'team-a')).toBeNull()
    expect(migrationShadowContainerInEnvelope(envelope, 'ctr-1', 'other')).toBeNull()

    const duplicate = {
      payload: { tenants: [{ tenantId: 'team-a', standaloneContainers: [container, container] }] },
    }
    expect(migrationShadowContainerInEnvelope(duplicate, 'ctr-1', 'team-a')).toBeNull()
  })

  it('shapes evidence errors as conflicts or retryable infrastructure failures', () => {
    expect(evidenceFailure(new Error('plain'))).toBeNull()
    expect(evidenceFailure(new EvidenceError('CONFLICTING', 'conflict'))).toEqual({
      status: 'CONFLICT',
      error: { code: 'CONFLICTING', message: 'conflict' },
    })
    expect(evidenceFailure(new EvidenceError('BROKEN', 'broken', 'infrastructure'))).toEqual({
      status: 'FAILED',
      error: { code: 'BROKEN', message: 'broken', retryable: true },
    })
  })

  it('maps publication rows and query parameters for the three lookup forms', async () => {
    const row = {
      revision: '7',
      payload_digest: 'digest',
      ack_status: 'APPLIED',
      cause: 'cause',
      envelope: { payload: {} },
    }
    const query = vi.fn(async () => ({ rows: [row] }))
    const pool = { query } as unknown as Pool
    await expect(latestPublication(pool, 'cell-a', ['APPLIED'])).resolves.toEqual({
      revision: 7,
      payloadDigest: 'digest',
      ackStatus: 'APPLIED',
      cause: 'cause',
      envelope: { payload: {} },
    })
    expect(query).toHaveBeenLastCalledWith(expect.stringContaining('order by revision desc'), [
      'cell-a',
      ['APPLIED'],
    ])

    await publicationByRevision(pool, 'cell-a', 7)
    expect(query).toHaveBeenLastCalledWith(expect.stringContaining('revision=$2'), ['cell-a', 7])
    await publicationByCause(pool, 'cell-a', 'cause')
    expect(query).toHaveBeenLastCalledWith(expect.stringContaining('cause=$2'), ['cell-a', 'cause'])

    const empty = { query: vi.fn(async () => ({ rows: [] })) } as unknown as Pool
    await expect(latestPublication(empty, 'cell-a')).resolves.toBeNull()
    await expect(publicationByRevision(empty, 'cell-a', 1)).resolves.toBeNull()
    await expect(publicationByCause(empty, 'cell-a', 'cause')).resolves.toBeNull()
  })
})
