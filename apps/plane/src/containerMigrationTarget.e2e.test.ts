/* eslint-disable @typescript-eslint/no-explicit-any -- JSON assertions in this e2e test */
/**
 * Target-cell migration deployment and verification. The test drives the real
 * executors against PostgreSQL but simulates only the cell-side evidence:
 * signed-publication acknowledgements, runner status pushes and fixed-template
 * exec acknowledgements. Earlier migration states are still outside this
 * slice, so tests move rows to `deploying` through valid guarded transitions.
 */
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { Pool } from 'pg'
import {
  canonicalControlPlaneSnapshotV2,
  type BundleStore,
  type SnapshotSigningContext,
} from 'openflare-control'
import { createApp } from './routes.js'
import { createPlaneStore } from './store.js'
import { resolvePlaneSigningKey } from './signing.js'
import { createSecretsCipher } from './secretsCipher.js'
import { testMetricsStore } from './metrics/testing.js'
import { MemoryContainerUploadStore } from './containerUploadStore.js'
import {
  driveContainerMigrationOnce,
  type ContainerMigrationDriveOutcome,
} from './containerMigrationDriver.js'
import { createPostgresContainerMigrationStore } from './containerMigrationStore.js'
import { seedExistingContainerMigrationForTest } from './containerMigrationTestUtils.js'
import { createContainerMigrationTargetExecutors } from './containerMigrationTarget.js'
import { secretContexts } from './secretContexts.js'

const url = process.env.DATABASE_URL
const maybe = url ? describe : describe.skip
const TOKEN = 'container-migration-target-e2e-token'
const DIGEST_HEX = 'a'.repeat(64)
const DIGEST = `sha256:${DIGEST_HEX}`
const sha256 = (value: Uint8Array | string) => createHash('sha256').update(value).digest('hex')

class NoBundles implements BundleStore {
  async put() {
    return { key: 'x', sha256: 'f'.repeat(64) }
  }
  async get() {
    return null
  }
}

maybe('container migration target deploy/verify e2e', () => {
  let pool: Pool
  let app: ReturnType<typeof createApp>
  let store: ReturnType<typeof createPlaneStore>
  let signing: SnapshotSigningContext
  let migrationStore: ReturnType<typeof createPostgresContainerMigrationStore>
  let executors: ReturnType<typeof createContainerMigrationTargetExecutors>
  const cipher = createSecretsCipher('migration-target-secrets-key-000001')
  const suffix = `${Date.now().toString(36)}${Math.floor(Math.random() * 1e4)}`
  const team = `mig543-team-${suffix}`
  const source = `mig543-src-${suffix}`
  const target = `mig543-tgt-${suffix}`
  const secretValue = 'frozen-secret-value-DoNotLeak-0001'

  async function call(method: string, path: string, body?: unknown, auth = `Bearer ${TOKEN}`) {
    const res = await app.request(path, {
      method,
      headers: { authorization: auth, 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    const text = await res.text()
    return { status: res.status, body: text ? (JSON.parse(text) as any) : null }
  }

  async function drive(migrationId: string): Promise<ContainerMigrationDriveOutcome> {
    return driveContainerMigrationOnce(migrationStore, migrationId, executors, {
      retryBackoffMs: 0,
    })
  }

  async function advanceTo(migrationId: string, state: string) {
    const order = ['planned', 'quiescing', 'moving-data', 'deploying', 'verifying']
    const targetIndex = order.indexOf(state)
    for (let index = 1; index <= targetIndex; index += 1) {
      await pool.query('update plane_container_migrations set state=$2 where migration_id=$1', [
        migrationId,
        order[index],
      ])
    }
  }

  async function latestPublication(cellId: string) {
    const { rows } = await pool.query(
      `select revision, payload_digest, ack_status, cause, envelope
         from plane_publications where cell_id=$1 order by revision desc limit 1`,
      [cellId]
    )
    expect(rows).toHaveLength(1)
    return rows[0] as any
  }

  async function ackPublication(cellId: string, publication: any) {
    const envelopeDigest = sha256(canonicalControlPlaneSnapshotV2(publication.envelope))
    const ack = await call('POST', `/api/internal/clusters/${cellId}/of/desired/ack`, {
      revision: Number(publication.revision),
      payloadDigest: publication.payload_digest,
      envelopeDigest,
      fenceRevision: Number(publication.revision),
      status: 'APPLIED',
    })
    expect(ack.status, JSON.stringify(ack.body)).toBe(200)
  }

  async function pushRuntime(
    cellId: string,
    containerId: string,
    deploymentId: string,
    opts: { ready?: number; error?: string; state?: string; lastExit?: number } = {}
  ) {
    const pushed = await call('POST', `/api/internal/clusters/${cellId}/of/containers/status`, {
      observedAtMs: Date.now(),
      revision: Number((await latestPublication(cellId)).revision),
      containers: [
        {
          tenantId: team,
          containerId,
          deploymentId,
          desiredReplicas: 1,
          readyReplicas: opts.ready ?? 1,
          ...(opts.error ? { error: opts.error } : {}),
          instances: [
            {
              id: `${containerId}-0`,
              deploymentId,
              state: opts.state ?? 'ready',
              restarts: opts.lastExit ? 1 : 0,
              ...(opts.lastExit === undefined ? {} : { lastExit: opts.lastExit }),
            },
          ],
        },
      ],
    })
    expect(pushed.status, JSON.stringify(pushed.body)).toBe(200)
    expect(pushed.body.data.accepted).toBe(1)
  }

  async function completePayloadOps(containerId: string, exitCode: number) {
    const pulled = await app.request(`/api/internal/clusters/${target}/of/cell-ops`, {
      headers: { authorization: `Bearer ${TOKEN}` },
    })
    expect(pulled.status).toBe(200)
    const ops = ((await pulled.json()) as any).data.ops.filter(
      (op: any) => op.kind === 'CONTAINER_EXEC' && op.resourceKey === containerId
    )
    expect(ops).toHaveLength(1)
    const ack = await call('POST', `/api/internal/clusters/${target}/of/cell-ops/ack`, {
      acks: ops.map((op: any) => ({
        seq: op.seq,
        status: 'DONE',
        result: {
          instance: 'migration-target-0',
          exitCode,
          stdoutBase64: '',
          stderrBase64: '',
          stdoutBytes: 0,
          stderrBytes: 0,
          stdoutTruncated: false,
          stderrTruncated: false,
          durationMs: 3,
        },
      })),
    })
    expect(ack.status).toBe(200)
    expect(ack.body.data.acked).toBe(1)
    return ops[0]
  }

  async function createFixture(name: string, opts: { stopTimeoutSecs?: number } = {}) {
    const created = await call('POST', `/api/v1/cells/${source}/teams/${team}/containers`, {
      name,
      image: 'ghcr.io/acme/api:1.2.3',
      ports: [{ name: 'http', containerPort: 8080 }],
      instance: 'basic',
      env: [{ name: 'MODE', value: 'prod' }],
      secrets: [{ name: 'DB_PASSWORD', value: secretValue, asFile: true }],
      volumes: [{ name: 'data', mountPath: '/data', sizeGb: 1 }],
      healthCheck: { kind: 'http', portName: 'http', path: '/healthz' },
      ...(opts.stopTimeoutSecs === undefined ? {} : { stopTimeoutSecs: opts.stopTimeoutSecs }),
      autoDomain: true,
    })
    expect(created.status, JSON.stringify(created.body)).toBe(201)
    const container = created.body.data.container
    await pushRuntime(
      source,
      container.containerId as string,
      container.activeDeploymentId as string
    )
    const migration = await seedExistingContainerMigrationForTest(pool, cipher, {
      containerId: container.containerId as string,
      deploymentId: container.activeDeploymentId as string,
      sourceCellId: source,
      targetCellId: target,
      callerKey: `${name}-migration`,
    })
    return {
      containerId: container.containerId as string,
      deploymentId: container.activeDeploymentId as string,
      migrationId: migration.migrationId,
    }
  }

  async function publishDeployingShadow(migrationId: string, containerId: string) {
    await advanceTo(migrationId, 'deploying')
    // Reaching deploying means quiescing has already stopped the canonical
    // source row. The migration-aware target projection must still render
    // the frozen shadow; `stopped` is lifecycle state, not deletion or loss
    // of migration ownership.
    await pool.query('update plane_containers set status=$2 where container_id=$1', [
      containerId,
      'STOPPED',
    ])
    const first = await drive(migrationId)
    expect(first).toMatchObject({ kind: 'pending', stepKey: 'deploying' })
    return latestPublication(target)
  }

  async function finishDeployment(fixture: {
    containerId: string
    deploymentId: string
    migrationId: string
  }) {
    const publication = await publishDeployingShadow(fixture.migrationId, fixture.containerId)
    await ackPublication(target, publication)
    expect(await drive(fixture.migrationId)).toMatchObject({
      kind: 'pending',
      stepKey: 'deploying',
    })
    await pushRuntime(target, fixture.containerId, fixture.deploymentId)
    const deployed = await drive(fixture.migrationId)
    expect(deployed).toMatchObject({ kind: 'advanced', from: 'deploying', to: 'verifying' })
    return publication
  }

  beforeAll(async () => {
    pool = new Pool({ connectionString: url })
    await pool.query(await readFile(new URL('./schema.sql', import.meta.url), 'utf8'))
    store = createPlaneStore(pool)
    signing = resolvePlaneSigningKey('migration-target-signing-secret-000001')
    app = createApp({
      store,
      pool,
      adminToken: TOKEN,
      signing,
      secrets: cipher,
      bundleStore: new NoBundles(),
      metrics: testMetricsStore(),
      containerUploadStore: new MemoryContainerUploadStore(),
      defaultWorkerDomain: 'apps.example.test',
      resolveImageDigest: async (image) =>
        image.includes('@') ? image : `${image.replace(/:[^:/]+$/, '')}@${DIGEST}`,
    })
    for (const cellId of [source, target]) {
      await pool.query(
        `insert into plane_cells (cell_id, cluster_id, capabilities)
         values ($1,$1,$2::jsonb) on conflict (cell_id) do nothing`,
        [
          cellId,
          JSON.stringify({
            standaloneContainers: true,
            containerMigrationPrepare: true,
            containerTcpPorts: true,
            containerExec: true,
            containerStoppedState: true,
            containerVolumeBackup: true,
            containerStoppedVolumeArchive: true,
            containerStopTimeout: true,
          }),
        ]
      )
      await pool.query(
        `insert into plane_cell_tokens (cell_id, token_hash) values ($1,$2)
           on conflict (cell_id) do update set token_hash=excluded.token_hash`,
        [cellId, sha256(TOKEN)]
      )
    }
    await pool.query(
      'insert into plane_cell_endpoints (cell_id, endpoints) values ($1,$2::jsonb) on conflict do nothing',
      [target, JSON.stringify(['192.0.2.20:443'])]
    )
    expect((await call('POST', '/api/v1/teams', { teamId: team, name: team })).status).toBe(201)
    migrationStore = createPostgresContainerMigrationStore(pool)
    executors = createContainerMigrationTargetExecutors({
      pool,
      store,
      secrets: cipher,
      signing,
    })
  }, 60_000)

  afterAll(async () => {
    await pool.end()
  })

  it('deploys the exact frozen digest and env keys without routes, then verifies health and payload', async () => {
    const name = `ok${suffix}`
    const fixture = await createFixture(name)
    const createdMeta = await pool.query(
      'select env_secret_meta from plane_container_migrations where migration_id=$1',
      [fixture.migrationId]
    )
    expect(createdMeta.rows[0].env_secret_meta).toEqual({
      version: 1,
      vars: [{ name: 'MODE' }],
      secrets: [{ name: 'DB_PASSWORD', asFile: true }],
    })
    // Exercise the upgrade path for migrations planned before the metadata
    // column existed: the first target execution derives the same non-secret
    // key/file metadata from the sealed snapshot.
    await pool.query(
      'update plane_container_migrations set env_secret_meta=null where migration_id=$1',
      [fixture.migrationId]
    )
    const publication = await publishDeployingShadow(fixture.migrationId, fixture.containerId)
    const backfilledMeta = await pool.query(
      'select env_secret_meta from plane_container_migrations where migration_id=$1',
      [fixture.migrationId]
    )
    expect(backfilledMeta.rows[0].env_secret_meta).toEqual(createdMeta.rows[0].env_secret_meta)
    const tenant = publication.envelope.payload.tenants.find((row: any) => row.tenantId === team)
    const shadow = tenant.standaloneContainers.find(
      (row: any) => row.containerId === fixture.containerId
    )
    expect(shadow).toBeTruthy()
    expect(shadow).toMatchObject({
      deploymentId: fixture.deploymentId,
      image: `ghcr.io/acme/api@${DIGEST}`,
      replicas: 1,
    })
    expect(shadow.routes ?? []).toEqual([])
    expect(shadow.publicTcp ?? []).toEqual([])
    expect(shadow.env).toEqual([
      { name: 'DB_PASSWORD', secretRef: `ctrsec:${fixture.containerId}:DB_PASSWORD`, asFile: true },
      { name: 'MODE', value: 'prod' },
    ])
    expect(JSON.stringify(publication.envelope)).not.toContain(secretValue)

    const renderInputs = await call('GET', `/api/internal/clusters/${target}/of/render-inputs`)
    expect(renderInputs.status).toBe(200)
    expect(
      renderInputs.body.tenants[team].secrets[`ctrsec:${fixture.containerId}:DB_PASSWORD`]
    ).toBe(secretValue)
    const sourceInputs = await call('GET', `/api/internal/clusters/${source}/of/render-inputs`)
    expect(
      sourceInputs.body.tenants[team].secrets[`ctrsec:${fixture.containerId}:DB_PASSWORD`]
    ).toBe(secretValue)

    // Mutable live secret rows remain source-cell state. Rotating one after
    // the migration was planned must not alter the target shadow's sealed
    // frozen value.
    const rotatedValue = 'rotated-live-secret-value-0001'
    await pool.query(
      'update plane_container_secrets set value=$2 where container_id=$1 and key=$3',
      [
        fixture.containerId,
        cipher.encrypt(
          rotatedValue,
          secretContexts.containerSecret(fixture.containerId, 'DB_PASSWORD')
        ),
        'DB_PASSWORD',
      ]
    )
    const targetFrozenInputs = await call(
      'GET',
      `/api/internal/clusters/${target}/of/render-inputs`
    )
    const sourceRotatedInputs = await call(
      'GET',
      `/api/internal/clusters/${source}/of/render-inputs`
    )
    expect(
      targetFrozenInputs.body.tenants[team].secrets[`ctrsec:${fixture.containerId}:DB_PASSWORD`]
    ).toBe(secretValue)
    expect(
      sourceRotatedInputs.body.tenants[team].secrets[`ctrsec:${fixture.containerId}:DB_PASSWORD`]
    ).toBe(rotatedValue)

    await ackPublication(target, publication)
    expect(await drive(fixture.migrationId)).toMatchObject({
      kind: 'pending',
      stepKey: 'deploying',
    })
    // Source and target can report the same container id concurrently while
    // canonical placement is still the source. Both rows must remain scoped.
    await pushRuntime(source, fixture.containerId, fixture.deploymentId)
    await pushRuntime(target, fixture.containerId, fixture.deploymentId)
    const runtimeRows = await pool.query(
      'select cluster_id from plane_container_runtime where container_id=$1 order by cluster_id',
      [fixture.containerId]
    )
    expect(runtimeRows.rows.map((row) => row.cluster_id)).toEqual([source, target].sort())

    const deployed = await drive(fixture.migrationId)
    expect(deployed).toMatchObject({ kind: 'advanced', from: 'deploying', to: 'verifying' })
    const deployStep = await pool.query(
      `select output, publication_cell_id, publication_revision from plane_container_migration_steps
        where migration_id=$1 and step_key='deploying'`,
      [fixture.migrationId]
    )
    expect(deployStep.rows[0].publication_cell_id).toBe(target)
    expect(Number(deployStep.rows[0].publication_revision)).toBe(Number(publication.revision))
    expect(deployStep.rows[0].output).toMatchObject({
      deploymentId: fixture.deploymentId,
      imageDigest: DIGEST_HEX,
      envKeys: ['DB_PASSWORD', 'MODE'],
      routes: [],
      publicTcp: [],
    })

    const verifying = await drive(fixture.migrationId)
    expect(verifying).toMatchObject({ kind: 'pending', stepKey: 'verifying' })
    // Re-driving the same persisted attempt (the plane-restart path) reuses
    // the deterministic payload op instead of minting a duplicate.
    expect(await drive(fixture.migrationId)).toMatchObject({
      kind: 'pending',
      stepKey: 'verifying',
    })
    const op = await completePayloadOps(fixture.containerId, 0)
    expect(op.payload).toMatchObject({
      tenant: team,
      containerId: fixture.containerId,
      command: { type: 'listDirectory', path: '/data' },
    })
    expect(JSON.stringify(op.payload)).not.toContain(secretValue)

    const verified = await drive(fixture.migrationId)
    expect(verified).toMatchObject({ kind: 'advanced', from: 'verifying', to: 'awaiting-cutover' })
    const verifyStep = await pool.query(
      `select output, publication_cell_id, publication_revision from plane_container_migration_steps
        where migration_id=$1 and step_key='verifying'`,
      [fixture.migrationId]
    )
    expect(verifyStep.rows[0].publication_cell_id).toBe(target)
    expect(Number(verifyStep.rows[0].publication_revision)).toBe(Number(publication.revision))
    expect(verifyStep.rows[0].output).toMatchObject({
      deploymentId: fixture.deploymentId,
      imageDigest: DIGEST_HEX,
      envKeys: ['DB_PASSWORD', 'MODE'],
      health: { desiredReplicas: 1, readyReplicas: 1 },
      payloadChecks: [
        {
          mountPath: '/data',
          status: 'passed',
          exitCode: 0,
          stdoutBytes: 0,
          stderrBytes: 0,
        },
      ],
    })
    const evidenceText = JSON.stringify([deployStep.rows[0].output, verifyStep.rows[0].output])
    expect(evidenceText).not.toContain(secretValue)
    const execHistory = await call(
      'GET',
      `/api/v1/cells/${source}/teams/${team}/containers/${name}/exec`
    )
    expect(execHistory.status).toBe(200)
    expect(execHistory.body.data.execs).toEqual([])
  })

  it('accepts a frozen stop timeout in the exact target shadow', async () => {
    const fixture = await createFixture(`stoptime${suffix}`, { stopTimeoutSecs: 45 })
    const publication = await finishDeployment(fixture)
    const tenant = publication.envelope.payload.tenants.find((row: any) => row.tenantId === team)
    const shadow = tenant.standaloneContainers.find(
      (row: any) => row.containerId === fixture.containerId
    )
    expect(shadow.stopTimeoutSecs).toBe(45)
  })

  it('stops distributing frozen shadow secrets once the container is deleted', async () => {
    const fixture = await createFixture(`del${suffix}`)
    await publishDeployingShadow(fixture.migrationId, fixture.containerId)
    const ref = `ctrsec:${fixture.containerId}:DB_PASSWORD`
    const before = await call('GET', `/api/internal/clusters/${target}/of/render-inputs`)
    expect(before.body.tenants[team].secrets[ref]).toBe(secretValue)

    await pool.query('update plane_containers set deleted_at=now() where container_id=$1', [
      fixture.containerId,
    ])
    const after = await call('GET', `/api/internal/clusters/${target}/of/render-inputs`)
    expect(after.status).toBe(200)
    expect(after.body.tenants[team]?.secrets?.[ref]).toBeUndefined()
  })

  it('does not treat a stale applied shadow as current desired state', async () => {
    const fixture = await createFixture(`stale${suffix}`)
    const publication = await publishDeployingShadow(fixture.migrationId, fixture.containerId)
    await ackPublication(target, publication)

    // Publication ACK rows are terminal: an older APPLIED row is not rewritten
    // when a newer revision becomes current. Simulate a shadowless revision
    // winning the revision race; the next deployment drive must supersede it
    // rather than reuse the stale shadow-bearing APPLIED row.
    const shadowless = structuredClone(publication.envelope) as any
    for (const tenant of shadowless.payload.tenants) {
      tenant.standaloneContainers = (tenant.standaloneContainers ?? []).filter(
        (row: any) => row.containerId !== fixture.containerId
      )
    }
    const shadowlessRevision = Number(publication.revision) + 1
    await pool.query(
      `insert into plane_publications
         (cell_id, revision, envelope, payload_digest, envelope_digest, cause,
          worker_id, version_id, published_by_id, published_by_source, issued_at, expires_at, ack_status)
       values ($1,$2,$3::jsonb,$4,$5,'TEST_SHADOWLESS',null,null,null,'USER',now(),now() + interval '15 minutes','APPLIED')`,
      [target, shadowlessRevision, JSON.stringify(shadowless), '0'.repeat(64), '1'.repeat(64)]
    )
    await pool.query('update plane_cells set revision=greatest(revision,$2) where cluster_id=$1', [
      target,
      shadowlessRevision,
    ])

    expect(await drive(fixture.migrationId)).toMatchObject({
      kind: 'pending',
      stepKey: 'deploying',
    })
    const replacement = await latestPublication(target)
    expect(Number(replacement.revision)).toBeGreaterThan(shadowlessRevision)
    const tenant = replacement.envelope.payload.tenants.find((row: any) => row.tenantId === team)
    expect(
      tenant.standaloneContainers.some((row: any) => row.containerId === fixture.containerId)
    ).toBe(true)
  })

  it('waits for the newest shadow publication during verification without reminting payload ops', async () => {
    const fixture = await createFixture(`renew${suffix}`)
    const publication = await finishDeployment(fixture)
    expect(await drive(fixture.migrationId)).toMatchObject({
      kind: 'pending',
      stepKey: 'verifying',
    })
    await completePayloadOps(fixture.containerId, 0)

    // A renewal can win the revision race before the plane observes the
    // completed payload op. Verification must not use the older terminal
    // APPLIED row as if it were still the current desired revision.
    const renewedRevision = Number(publication.revision) + 1
    await pool.query(
      `insert into plane_publications
         (cell_id, revision, envelope, payload_digest, envelope_digest, cause,
          worker_id, version_id, published_by_id, published_by_source, issued_at, expires_at, ack_status)
       values ($1,$2,$3::jsonb,$4,$5,'TEST_RENEWED_SHADOW',null,null,null,'USER',now(),now() + interval '15 minutes','PENDING')`,
      [
        target,
        renewedRevision,
        JSON.stringify(publication.envelope),
        publication.payload_digest,
        sha256(canonicalControlPlaneSnapshotV2(publication.envelope)),
      ]
    )
    await pool.query('update plane_cells set revision=greatest(revision,$2) where cluster_id=$1', [
      target,
      renewedRevision,
    ])

    expect(await drive(fixture.migrationId)).toMatchObject({
      kind: 'pending',
      stepKey: 'verifying',
    })
    const waitingStep = await pool.query(
      `select output from plane_container_migration_steps
        where migration_id=$1 and step_key='verifying'`,
      [fixture.migrationId]
    )
    expect(waitingStep.rows[0].output).toMatchObject({
      waiting: 'target-publication',
      publicationRevision: renewedRevision,
    })

    await pool.query(
      `update plane_publications set ack_status='APPLIED'
        where cell_id=$1 and revision=$2`,
      [target, renewedRevision]
    )
    expect(await drive(fixture.migrationId)).toMatchObject({
      kind: 'advanced',
      from: 'verifying',
      to: 'awaiting-cutover',
    })
    const step = await pool.query(
      `select output from plane_container_migration_steps
        where migration_id=$1 and step_key='verifying'`,
      [fixture.migrationId]
    )
    expect(step.rows[0].output).toMatchObject({
      publicationRevision: renewedRevision,
      payloadChecks: [{ status: 'passed', exitCode: 0 }],
    })
    const ops = await pool.query(
      `select count(*)::int as count from plane_cell_ops
        where cell_id=$1 and resource_key=$2 and kind='CONTAINER_EXEC'`,
      [target, fixture.containerId]
    )
    expect(ops.rows[0].count).toBe(1)
  })

  it('renews an expired shadow publication instead of retrying the same terminal row forever', async () => {
    const fixture = await createFixture(`expire${suffix}`)
    const publication = await finishDeployment(fixture)
    const expiredRevision = Number(publication.revision) + 1
    await pool.query(
      `insert into plane_publications
         (cell_id, revision, envelope, payload_digest, envelope_digest, cause,
          worker_id, version_id, published_by_id, published_by_source, issued_at, expires_at, ack_status)
       values ($1,$2,$3::jsonb,$4,$5,'TEST_EXPIRED_SHADOW',null,null,null,'USER',now(),now() + interval '15 minutes','EXPIRED')`,
      [
        target,
        expiredRevision,
        JSON.stringify(publication.envelope),
        publication.payload_digest,
        sha256(canonicalControlPlaneSnapshotV2(publication.envelope)),
      ]
    )
    await pool.query('update plane_cells set revision=greatest(revision,$2) where cluster_id=$1', [
      target,
      expiredRevision,
    ])

    expect(await drive(fixture.migrationId)).toMatchObject({
      kind: 'pending',
      stepKey: 'verifying',
    })
    const replacement = await latestPublication(target)
    expect(Number(replacement.revision)).toBeGreaterThan(expiredRevision)
    expect(replacement.cause).toContain('CONTAINER_MIGRATION_DEPLOY')
    expect(replacement.ack_status).toBe('PENDING')
    await ackPublication(target, replacement)

    expect(await drive(fixture.migrationId)).toMatchObject({
      kind: 'pending',
      stepKey: 'verifying',
    })
    await completePayloadOps(fixture.containerId, 0)
    expect(await drive(fixture.migrationId)).toMatchObject({
      kind: 'advanced',
      from: 'verifying',
      to: 'awaiting-cutover',
    })
  })

  it('moves a failed payload verification into rolling-back with step evidence', async () => {
    const fixture = await createFixture(`bad${suffix}`)
    await finishDeployment(fixture)

    expect(await drive(fixture.migrationId)).toMatchObject({
      kind: 'pending',
      stepKey: 'verifying',
    })
    await completePayloadOps(fixture.containerId, 1)
    const failed = await drive(fixture.migrationId)
    expect(failed).toMatchObject({
      kind: 'failed',
      state: 'rolling-back',
      rollback: true,
      retryable: false,
    })
    const migration = await pool.query(
      'select state, rollback_origin_state, error_code from plane_container_migrations where migration_id=$1',
      [fixture.migrationId]
    )
    expect(migration.rows[0]).toMatchObject({
      state: 'rolling-back',
      rollback_origin_state: 'verifying',
      error_code: 'PAYLOAD_CHECK_FAILED',
    })
    const step = await pool.query(
      `select status, error, publication_cell_id, publication_revision from plane_container_migration_steps
        where migration_id=$1 and step_key='verifying'`,
      [fixture.migrationId]
    )
    expect(step.rows[0].status).toBe('FAILED')
    expect(step.rows[0].publication_cell_id).toBe(target)
    expect(step.rows[0].publication_revision).not.toBeNull()
    expect(step.rows[0].error).toMatchObject({
      code: 'PAYLOAD_CHECK_FAILED',
      retryable: false,
    })
    expect(JSON.stringify(step.rows[0].error)).not.toContain(secretValue)
  })

  it('moves crash-looping target health evidence into rolling-back', async () => {
    const fixture = await createFixture(`crash${suffix}`)
    await finishDeployment(fixture)
    await pushRuntime(target, fixture.containerId, fixture.deploymentId, {
      ready: 0,
      error: 'container exited',
      state: 'backoff',
      lastExit: 137,
    })

    const failed = await drive(fixture.migrationId)
    expect(failed).toMatchObject({
      kind: 'failed',
      state: 'rolling-back',
      rollback: true,
    })
    const migration = await pool.query(
      'select state, rollback_origin_state, error_code from plane_container_migrations where migration_id=$1',
      [fixture.migrationId]
    )
    expect(migration.rows[0]).toMatchObject({
      state: 'rolling-back',
      rollback_origin_state: 'verifying',
      error_code: 'TARGET_HEALTH_CHECK_FAILED',
    })
  })
})
