/* eslint-disable @typescript-eslint/no-explicit-any -- JSON assertions in this e2e test */
/**
 * Lost-cell restore-elsewhere admission and full plane-side recovery flow.
 * PostgreSQL and the real migration executors are real; only cell-side restore
 * execution, publication acknowledgements, runtime reports and payload-check
 * acknowledgements are simulated, exactly as in the migration executor tests.
 */
import { createHash, randomBytes } from 'node:crypto'
import { createServer, type Server } from 'node:http'
import { readFile } from 'node:fs/promises'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { Pool } from 'pg'
import { canonicalControlPlaneSnapshotV2, type SnapshotSigningContext } from 'openflare-control'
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
import { createContainerMigrationDataMoveExecutors } from './containerMigrationDataMove.js'
import { createContainerMigrationTargetExecutors } from './containerMigrationTarget.js'
import { createContainerMigrationCutoverExecutors } from './containerMigrationCutover.js'
import { secretContexts } from './secretContexts.js'
import { databaseNow } from './testing/databaseNow.js'
import {
  decodeArchive,
  NoBundles,
  RestoreBackupKit,
  sha256,
} from './testing/restoreElsewhereBackups.js'

const url = process.env.DATABASE_URL
const maybe = url ? describe : describe.skip
const TOKEN = 'container-restore-elsewhere-e2e-token'
const DIGEST_HEX = 'c'.repeat(64)
const DIGEST = `sha256:${DIGEST_HEX}`
const RECIPIENT = 'age1' + 'q'.repeat(58)
maybe('container restore elsewhere e2e', () => {
  let pool: Pool
  let app: ReturnType<typeof createApp>
  let store: ReturnType<typeof createPlaneStore>
  let signing: SnapshotSigningContext
  let migrationStore: ReturnType<typeof createPostgresContainerMigrationStore>
  let missingBackupFixture: any
  let noVolumesFixture: any
  let stoppedFixture: any
  let errorFixture: any
  let serviceFixture: any
  let notLostFixture: any
  let notLostBackup: any
  let stoppedBackup: any
  let errorBackup: any
  let serviceBackup: any
  let multiFixture: any
  let cacheBackup: any
  let dataBackup: any
  let multiRaceFixture: any
  let raceCacheBackup: any
  let raceDataBackup: any
  let legacyFixture: any
  let legacyBackup: any
  let onlineFixture: any
  let onlineBackup: any
  let pinFixture: any
  let pinOlderBackup: any
  let pinNewerBackup: any
  let restoredFixture: any
  let restoredBackup: any
  let rollbackFixture: any
  let rollbackBackup: any
  let resumedWriteAtMs = 0
  let uploadStartCaptureSnapshot: any
  let executors: ReturnType<typeof createContainerMigrationDataMoveExecutors> &
    ReturnType<typeof createContainerMigrationTargetExecutors> &
    ReturnType<typeof createContainerMigrationCutoverExecutors>
  const cipher = createSecretsCipher('restore-elsewhere-secrets-key-00001')
  const suffix = `${Date.now().toString(36)}${Math.floor(Math.random() * 1e4)}`
  const team = `restore-team-${suffix}`
  const source = `restore-src-${suffix}`
  const target = `restore-tgt-${suffix}`
  let s3Server: Server
  let s3Endpoint = ''
  const s3Objects = new Map<string, { bytes: Buffer; etag: string }>()
  const s3Uploads = new Map<string, { key: string; parts: Map<number, Buffer> }>()
  const EXACT_BACKUP_FILES: Record<string, string> = {
    PG_VERSION: '16\n',
    'base/16384/2608': 'backup row one\n',
    'base/16384/2609': 'backup row two ✓\n',
  }
  const EXACT_POST_BACKUP_FILES: Record<string, string> = {
    PG_VERSION: '16\n',
    'base/16384/2608': 'live row written after the backup\n',
    'base/16384/stale': 'live-only file that must not reach the target\n',
  }
  const exactBackupIds = new Set<string>()
  let sourceVolumeFiles = new Map<string, string>()
  let stagedTargetVolumeFiles = new Map<string, string>()
  let targetVolumeFiles = new Map<string, string>()

  async function call(method: string, path: string, body?: unknown) {
    const res = await app.request(path, {
      method,
      headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    const text = await res.text()
    return { status: res.status, body: text ? (JSON.parse(text) as any) : null }
  }

  const backupKit = new RestoreBackupKit({
    get pool() {
      return pool
    },
    call: (method, path, body) => call(method, path, body),
    source,
    target,
    team,
    suffix,
    exactBackupIds,
  })
  const insertCompletedBackup = backupKit.insertCompletedBackup.bind(backupKit)
  const createRealBackup = backupKit.createRealBackup.bind(backupKit)
  const confirmedRestore = backupKit.confirmedRestore.bind(backupKit)

  async function drive(migrationId: string): Promise<ContainerMigrationDriveOutcome> {
    return driveContainerMigrationOnce(migrationStore, migrationId, executors, {
      retryBackoffMs: 0,
    })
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

  async function pushRuntime(cellId: string, containerId: string, deploymentId: string) {
    const pushed = await call('POST', `/api/internal/clusters/${cellId}/of/containers/status`, {
      observedAtMs: Date.now(),
      revision: Number((await latestPublication(cellId)).revision),
      containers: [
        {
          tenantId: team,
          containerId,
          deploymentId,
          desiredReplicas: 1,
          readyReplicas: 1,
          instances: [{ id: `${containerId}-0`, deploymentId, state: 'ready', restarts: 0 }],
        },
      ],
    })
    expect(pushed.status, JSON.stringify(pushed.body)).toBe(200)
    expect(pushed.body.data.accepted).toBe(1)
  }

  async function createFixture(
    name: string,
    volumes: { name: string; mountPath: string; sizeGb: number }[] = [
      { name: 'data', mountPath: '/data', sizeGb: 1 },
    ],
    ports: unknown[] = [{ name: 'http', containerPort: 8080 }]
  ) {
    const created = await call('POST', `/api/v1/cells/${source}/teams/${team}/containers`, {
      name,
      image: 'ghcr.io/acme/api:1.2.3',
      ports,
      instance: 'basic',
      env: [{ name: 'MODE', value: 'prod' }],
      secrets: [{ name: 'DB_PASSWORD', value: 'restore-secret-value-0001', asFile: true }],
      volumes,
      healthCheck: { kind: 'http', portName: 'http', path: '/healthz' },
      autoDomain: true,
    })
    expect(created.status, JSON.stringify(created.body)).toBe(201)
    const container = created.body.data.container
    const volumeRows = await pool.query(
      `select volume_id, name from plane_container_volumes
        where container_id=$1 and deleted_at is null order by name`,
      [container.containerId]
    )
    return {
      name,
      containerId: container.containerId as string,
      deploymentId: container.activeDeploymentId as string,
      volumes: volumeRows.rows as any[],
    }
  }

  async function declareSourceLost() {
    const declared = await call('POST', `/api/v1/cells/${source}/declare-lost`, {
      expectLastPollBefore: await databaseNow(pool),
      reason: 'restore elsewhere test host loss',
    })
    expect(declared.status, JSON.stringify(declared.body)).toBe(200)
  }

  function restorePath(name: string) {
    return `/api/v1/cells/${source}/teams/${team}/containers/${encodeURIComponent(name)}/restore-elsewhere`
  }

  async function restoreElsewhere(name: string, body: Record<string, unknown>) {
    return call('POST', restorePath(name), body)
  }

  async function restores(migrationId: string) {
    const { rows } = await pool.query(
      `select * from plane_volume_restores where migration_id=$1 order by volume_id`,
      [migrationId]
    )
    return rows as any[]
  }

  async function opById(id: string) {
    const { rows } = await pool.query(`select * from plane_cell_ops where id=$1`, [id])
    expect(rows).toHaveLength(1)
    return rows[0] as any
  }

  async function ackOp(op: any, status: 'DONE' | 'FAILED', body: Record<string, unknown>) {
    const ack = await call('POST', `/api/internal/clusters/${target}/of/cell-ops/ack`, {
      acks: [{ seq: Number(op.seq), status, ...body }],
    })
    expect(ack.status, JSON.stringify(ack.body)).toBe(200)
    expect(ack.body.data).toEqual({ acked: 1, malformed: 0 })
  }

  async function ackPrepareDone(restore: any) {
    const op = await opById(restore.prepare_op_id)
    expect(op.payload.phase).toBe('prepare')
    expect(op.payload.applyMode).toBe('require-empty')
    expect(JSON.stringify(op.payload)).not.toMatch(/http|objectKey/)
    let bytes = 4096
    let fileCount = 12
    if (exactBackupIds.has(String(restore.backup_id))) {
      // The target cell never receives object coordinates in its op. It opens
      // the authenticated internal download-url channel, validates the exact
      // byte count and digest the plane verified at backup completion, and only
      // then stages the archive.
      const download = await call(
        'POST',
        `/api/internal/clusters/${target}/of/volume-restores/${op.id}/download-url`,
        {}
      )
      expect(download.status, JSON.stringify(download.body)).toBe(200)
      const objectResponse = await fetch(download.body.data.url)
      const objectBytes = Buffer.from(await objectResponse.arrayBuffer())
      expect(objectResponse.status).toBe(200)
      expect(objectBytes.byteLength).toBe(download.body.data.bytes)
      expect(sha256(objectBytes)).toBe(download.body.data.sha256)
      stagedTargetVolumeFiles = decodeArchive(objectBytes)
      bytes = [...stagedTargetVolumeFiles.values()].reduce(
        (total, content) => total + Buffer.byteLength(content),
        0
      )
      fileCount = stagedTargetVolumeFiles.size
    }
    await ackOp(op, 'DONE', {
      result: {
        phase: 'prepare',
        restoreId: restore.id,
        stageId: `stage-${restore.volume_id}`,
        validation: restore.validation,
        bytes,
        fileCount,
        durationMs: 10,
      },
    })
  }

  async function ackApplyDone(restore: any) {
    const current = (
      await pool.query('select * from plane_volume_restores where id=$1', [restore.id])
    ).rows[0] as any
    const op = await opById(current.apply_op_id)
    expect(op.payload.phase).toBe('apply')
    expect(op.payload.stageId).toBe(current.stage_id)
    let bytes = 4096
    let fileCount = 12
    if (exactBackupIds.has(String(current.backup_id))) {
      // require-empty: the fake target refuses to overlay existing bytes. The
      // apply swaps in exactly what the validated prepare staged.
      expect(targetVolumeFiles.size).toBe(0)
      targetVolumeFiles = new Map(stagedTargetVolumeFiles)
      stagedTargetVolumeFiles = new Map()
      bytes = [...targetVolumeFiles.values()].reduce(
        (total, content) => total + Buffer.byteLength(content),
        0
      )
      fileCount = targetVolumeFiles.size
    }
    await ackOp(op, 'DONE', {
      result: {
        phase: 'apply',
        restoreId: current.id,
        stageId: current.stage_id,
        validation: current.validation,
        bytes,
        fileCount,
        durationMs: 8,
        preRestoreVolume: `prerestore-${current.volume_id}`,
      },
    })
  }

  async function completeDataMove(migrationId: string, volumeCount: number) {
    expect(await drive(migrationId)).toMatchObject({ kind: 'pending', stepKey: 'moving-data' })
    const prepared = await restores(migrationId)
    expect(prepared).toHaveLength(volumeCount)
    expect(prepared.every((restore) => restore.status === 'PREPARE_PENDING')).toBe(true)
    for (const restore of prepared) await ackPrepareDone(restore)
    const applied = new Set<string>()
    for (;;) {
      const outcome = await drive(migrationId)
      if (outcome.kind === 'advanced') {
        expect(outcome).toMatchObject({ from: 'moving-data', to: 'deploying' })
        break
      }
      expect(outcome).toMatchObject({ kind: 'pending', stepKey: 'moving-data' })
      const current = await restores(migrationId)
      const applying = current.find(
        (restore) => restore.status === 'APPLY_PENDING' && !applied.has(restore.id)
      )
      expect(applying).toBeTruthy()
      applied.add(applying.id)
      await ackApplyDone(applying)
    }
    const done = await restores(migrationId)
    expect(done.every((restore) => restore.status === 'DONE')).toBe(true)
    return done
  }

  async function completePayloadOps(containerId: string) {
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
          instance: `${containerId}-0`,
          exitCode: 0,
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
  }

  async function completeRestoreMigration(fixture: any, migrationId: string) {
    const restoreRows = await completeDataMove(migrationId, fixture.volumes.length)

    expect(await drive(migrationId)).toMatchObject({ kind: 'pending', stepKey: 'deploying' })
    const shadowPublication = await latestPublication(target)
    const tenant = shadowPublication.envelope.payload.tenants.find(
      (row: any) => row.tenantId === team
    )
    const shadow = tenant.standaloneContainers.find(
      (row: any) => row.containerId === fixture.containerId
    )
    expect(shadow).toMatchObject({
      deploymentId: fixture.deploymentId,
      image: `ghcr.io/acme/api@${DIGEST}`,
      replicas: 1,
    })
    expect(shadow.stopped).toBeUndefined()
    await ackPublication(target, shadowPublication)
    expect(await drive(migrationId)).toMatchObject({ kind: 'pending', stepKey: 'deploying' })
    await pushRuntime(target, fixture.containerId, fixture.deploymentId)
    expect(await drive(migrationId)).toMatchObject({
      kind: 'advanced',
      from: 'deploying',
      to: 'verifying',
    })

    expect(await drive(migrationId)).toMatchObject({ kind: 'pending', stepKey: 'verifying' })
    await completePayloadOps(fixture.containerId)
    expect(await drive(migrationId)).toMatchObject({
      kind: 'advanced',
      from: 'verifying',
      to: 'awaiting-cutover',
    })
    expect(await drive(migrationId)).toMatchObject({
      kind: 'advanced',
      from: 'awaiting-cutover',
      to: 'cutover',
    })
    expect(await drive(migrationId)).toMatchObject({ kind: 'pending', stepKey: 'cutover' })

    const placement = await pool.query(
      `select c.cluster_id, c.status,
              (select cluster_id from plane_container_volumes where container_id=c.container_id and deleted_at is null limit 1) as volume_cell
         from plane_containers c where c.container_id=$1`,
      [fixture.containerId]
    )
    expect(placement.rows[0]).toMatchObject({
      cluster_id: target,
      status: 'ACTIVE',
      volume_cell: target,
    })
    const cutoverPublication = await latestPublication(target)
    await ackPublication(target, cutoverPublication)
    expect(await drive(migrationId)).toMatchObject({
      kind: 'advanced',
      from: 'cutover',
      to: 'done',
    })
    return restoreRows
  }

  beforeAll(async () => {
    // Realistic one-object-store subset for this test: multipart uploads keep
    // their exact bytes, completion validates part ETags and assembles the
    // object, and HEAD/GET serve those bytes back for plane verification and
    // target-cell restore download.
    s3Server = createServer((req, res) => {
      const u = new URL(req.url ?? '/', 'http://s3.invalid')
      const chunks: Buffer[] = []
      req.on('data', (chunk: Buffer) => chunks.push(chunk))
      req.on('end', () => {
        const body = Buffer.concat(chunks)
        const key = decodeURIComponent(u.pathname.replace(/^\/[^/]+/, ''))
        if (req.method === 'POST' && u.searchParams.has('uploads')) {
          const uploadId = `up-${randomBytes(6).toString('hex')}`
          s3Uploads.set(uploadId, { key, parts: new Map() })
          res.writeHead(200, { 'content-type': 'application/xml' })
          res.end(
            `<InitiateMultipartUploadResult><UploadId>${uploadId}</UploadId></InitiateMultipartUploadResult>`
          )
          return
        }
        if (req.method === 'PUT' && u.searchParams.has('partNumber')) {
          const upload = s3Uploads.get(u.searchParams.get('uploadId') ?? '')
          if (!upload || upload.key !== key) {
            res.writeHead(404)
            res.end('<Error><Code>NoSuchUpload</Code></Error>')
            return
          }
          upload.parts.set(Number(u.searchParams.get('partNumber')), body)
          res.writeHead(200, { etag: `"${createHash('md5').update(body).digest('hex')}"` })
          res.end()
          return
        }
        if (req.method === 'POST' && u.searchParams.has('uploadId')) {
          const upload = s3Uploads.get(u.searchParams.get('uploadId') ?? '')
          if (!upload || upload.key !== key) {
            res.writeHead(404)
            res.end('<Error><Code>NoSuchUpload</Code></Error>')
            return
          }
          const requested = [
            ...body
              .toString('utf8')
              .matchAll(/<PartNumber>(\d+)<\/PartNumber><ETag>"?([0-9a-f]+)"?<\/ETag>/g),
          ]
          const parts: Buffer[] = []
          let valid = requested.length > 0
          for (const [, n, etag] of requested) {
            const part = upload.parts.get(Number(n))
            if (!part || createHash('md5').update(part).digest('hex') !== etag) valid = false
            else parts.push(part)
          }
          if (!valid) {
            res.writeHead(400)
            res.end('<Error><Code>InvalidPart</Code></Error>')
            return
          }
          const assembled = Buffer.concat(parts)
          const etag = `"${createHash('md5')
            .update(Buffer.concat(parts.map((part) => createHash('md5').update(part).digest())))
            .digest('hex')}-${parts.length}"`
          s3Objects.set(key, { bytes: assembled, etag })
          s3Uploads.delete(u.searchParams.get('uploadId') ?? '')
          res.writeHead(200, { 'content-type': 'application/xml' })
          res.end(
            `<CompleteMultipartUploadResult><ETag>${etag}</ETag></CompleteMultipartUploadResult>`
          )
          return
        }
        if (req.method === 'HEAD') {
          const object = s3Objects.get(key)
          if (!object) {
            res.writeHead(404)
            res.end()
            return
          }
          res.writeHead(200, {
            'content-length': String(object.bytes.byteLength),
            etag: object.etag,
          })
          res.end()
          return
        }
        if (req.method === 'GET' && !u.searchParams.has('uploadId')) {
          const object = s3Objects.get(key)
          if (!object) {
            res.writeHead(404)
            res.end()
            return
          }
          res.writeHead(200, { 'content-length': String(object.bytes.byteLength) })
          res.end(object.bytes)
          return
        }
        if (req.method === 'DELETE') {
          s3Objects.delete(key)
          s3Uploads.delete(u.searchParams.get('uploadId') ?? '')
          res.writeHead(204)
          res.end()
          return
        }
        res.writeHead(404)
        res.end()
      })
    })
    await new Promise<void>((resolve) => s3Server.listen(0, '127.0.0.1', resolve))
    s3Endpoint = `http://127.0.0.1:${(s3Server.address() as { port: number }).port}`

    pool = new Pool({ connectionString: url })
    await pool.query(await readFile(new URL('./schema.sql', import.meta.url), 'utf8'))
    store = createPlaneStore(pool)
    signing = resolvePlaneSigningKey('restore-elsewhere-signing-secret-000001')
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
      backupAgeRecipients: [RECIPIENT],
      backupS3Transport: { addressGuard: () => true },
      resolveImageDigest: async (image) =>
        image.includes('@') ? image : `${image.replace(/:[^:/]+$/, '')}@${DIGEST}`,
    })
    for (const cellId of [source, target]) {
      await pool.query(
        `insert into plane_cells (cell_id, cluster_id, capabilities)
         values ($1,$1,$2::jsonb)`,
        [
          cellId,
          JSON.stringify({
            standaloneContainers: true,
            containerTcpPorts: true,
            containerExec: true,
            containerStoppedState: true,
            containerVolumeBackup: true,
            containerStoppedVolumeArchive: true,
            containerVolumeRestore: true,
            standaloneContainersPublicTcp:
              cellId === source
                ? { address: '203.0.113.20', portRange: [21000, 21000] }
                : { address: '203.0.113.40', portRange: [22000, 22000] },
          }),
        ]
      )
      await pool.query(`insert into plane_cell_tokens (cell_id, token_hash) values ($1,$2)`, [
        cellId,
        sha256(TOKEN),
      ])
    }
    await pool.query(
      'insert into plane_cell_endpoints (cell_id, endpoints) values ($1,$2::jsonb)',
      [target, JSON.stringify(['192.0.2.40:443'])]
    )
    expect((await call('POST', '/api/v1/teams', { teamId: team, name: team })).status).toBe(201)
    await pool.query(
      `insert into plane_backup_destinations (id, name, endpoint, bucket, access_key, secret_key, region, prefix)
       values ('backup-destination','primary',$1,'restore-e2e','AKID',$2,'auto','ofb')`,
      [
        s3Endpoint,
        cipher.encrypt('secret', secretContexts.backupDestinationSecretKey('backup-destination')),
      ]
    )
    migrationStore = createPostgresContainerMigrationStore(pool)
    const deps = { pool, store, secrets: cipher, signing, backupAgeRecipients: [RECIPIENT] }
    executors = {
      ...createContainerMigrationDataMoveExecutors(deps),
      ...createContainerMigrationTargetExecutors(deps),
      ...createContainerMigrationCutoverExecutors(deps),
    }
  }, 60_000)

  afterAll(async () => {
    // The backup destination is installation-global: leaving it behind changes
    // destination-dependent behaviour (admission, quiesce, listings) for every
    // e2e file that runs after this one in the same database.
    await pool.query(`delete from plane_backup_destinations where id='backup-destination'`)
    await pool.end()
    if (s3Server) {
      await new Promise<void>((resolve) => {
        s3Server.close(() => resolve())
        s3Server.closeAllConnections()
      })
    }
  })

  it('refuses validation failures before and after the cell is declared lost', async () => {
    // Every workload must exist before loss: once the source is LOST the plane
    // correctly refuses new placements there. Backup rows are likewise
    // recorded before the loss, as they would be for a real disaster.
    missingBackupFixture = await createFixture(`nobackup${suffix}`)
    noVolumesFixture = await createFixture(`novolumes${suffix}`, [])
    stoppedFixture = await createFixture(`stopped${suffix}`)
    // Give lifecycle-state fixtures their own restorable backups so each
    // refusal below exercises exactly one cause: backup evidence selection
    // necessarily runs before the locked status re-check inside creation.
    stoppedBackup = await insertCompletedBackup(
      stoppedFixture,
      stoppedFixture.volumes[0],
      '2026-01-02T03:04:05.000Z'
    )
    await pool.query('update plane_containers set status=$2 where container_id=$1', [
      stoppedFixture.containerId,
      'STOPPED',
    ])
    errorFixture = await createFixture(`error${suffix}`)
    errorBackup = await insertCompletedBackup(
      errorFixture,
      errorFixture.volumes[0],
      '2026-01-02T03:04:05.000Z'
    )
    await pool.query('update plane_containers set status=$2 where container_id=$1', [
      errorFixture.containerId,
      'ERROR',
    ])
    serviceFixture = await createFixture(`svcbound${suffix}`)
    serviceBackup = await insertCompletedBackup(
      serviceFixture,
      serviceFixture.volumes[0],
      '2026-01-02T03:04:05.000Z'
    )
    notLostFixture = await createFixture(`notlost${suffix}`)
    notLostBackup = await insertCompletedBackup(
      notLostFixture,
      notLostFixture.volumes[0],
      '2026-01-02T03:04:05.000Z'
    )
    multiFixture = await createFixture(`multi${suffix}`, [
      { name: 'cache', mountPath: '/cache', sizeGb: 1 },
      { name: 'data', mountPath: '/data', sizeGb: 1 },
    ])
    cacheBackup = await insertCompletedBackup(
      multiFixture,
      multiFixture.volumes.find((volume: any) => volume.name === 'cache'),
      '2026-01-03T04:05:06.000Z'
    )
    dataBackup = await insertCompletedBackup(
      multiFixture,
      multiFixture.volumes.find((volume: any) => volume.name === 'data'),
      '2026-01-04T05:06:07.000Z'
    )
    pinFixture = await createFixture(`pinned${suffix}`)
    pinOlderBackup = await insertCompletedBackup(
      pinFixture,
      pinFixture.volumes[0],
      '2026-01-05T06:07:08.123Z'
    )
    pinNewerBackup = await insertCompletedBackup(
      pinFixture,
      pinFixture.volumes[0],
      '2026-01-05T07:08:09.456Z'
    )
    multiRaceFixture = await createFixture(`multirace${suffix}`, [
      { name: 'cache', mountPath: '/cache', sizeGb: 1 },
      { name: 'data', mountPath: '/data', sizeGb: 1 },
    ])
    raceCacheBackup = await insertCompletedBackup(
      multiRaceFixture,
      multiRaceFixture.volumes.find((volume: any) => volume.name === 'cache'),
      '2026-01-08T04:05:06.000Z',
      {
        createdAt: '2026-01-08T04:00:00.000Z',
        startedAt: '2026-01-08T04:00:05.000Z',
        stoppedContainer: true,
      }
    )
    raceDataBackup = await insertCompletedBackup(
      multiRaceFixture,
      multiRaceFixture.volumes.find((volume: any) => volume.name === 'data'),
      '2026-01-08T05:06:07.000Z',
      {
        createdAt: '2026-01-08T05:00:00.000Z',
        startedAt: '2026-01-08T05:00:05.000Z',
        stoppedContainer: true,
      }
    )
    legacyFixture = await createFixture(`legacy${suffix}`)
    legacyBackup = await insertCompletedBackup(
      legacyFixture,
      legacyFixture.volumes[0],
      '2026-01-09T03:04:05.000Z',
      {
        createdAt: '2026-01-09T01:00:00.000Z',
        startedAt: '2026-01-09T02:00:00.000Z',
        stoppedContainer: true,
      }
    )
    onlineFixture = await createFixture(`online${suffix}`)
    const onlineCaptureBase = Date.parse('2026-01-10T01:00:00.000Z')
    onlineBackup = await insertCompletedBackup(
      onlineFixture,
      onlineFixture.volumes[0],
      '2026-01-10T01:00:10.000Z',
      {
        createdAt: '2026-01-10T00:59:50.000Z',
        stoppedContainer: false,
        capture: {
          startedAtMs: onlineCaptureBase,
          finishedAtMs: onlineCaptureBase + 4000,
          consistency: 'crash-consistent',
        },
        captureReported: true,
      }
    )
    restoredFixture = await createFixture(
      `restored${suffix}`,
      [{ name: 'data', mountPath: '/data', sizeGb: 1 }],
      [
        { name: 'http', containerPort: 8080 },
        { name: 'db', containerPort: 5432, protocol: 'tcp' },
      ]
    )
    const exposed = await call(
      'POST',
      `/api/v1/cells/${source}/teams/${team}/containers/${restoredFixture.name}/public-ports`,
      { portName: 'db', allowCidrs: ['198.51.100.7/32'] }
    )
    expect(exposed.status, JSON.stringify(exposed.body)).toBe(201)
    expect(exposed.body.data.publicPort).toMatchObject({ hostPort: 21000, status: 'ACTIVE' })
    const consumerName = `svc-consumer-${suffix}`
    const consumerWorker = `${team}:${consumerName}`
    const consumerVersion = `svc-version-${suffix}`
    await pool.query(
      `insert into plane_workers (id, team_id, cluster_id, name, environment_id, active_version_id)
       values ($1,$2,$3,$4,(select environment_id from plane_containers where container_id=$5),$6)`,
      [consumerWorker, team, source, consumerName, serviceFixture.containerId, consumerVersion]
    )
    await pool.query(
      `insert into plane_versions (version_id, worker_id, bundle_sha256, bindings_fingerprint, status, row)
       values ($1,$2,$3,$4,'ACTIVE',$5::jsonb)`,
      [
        consumerVersion,
        consumerWorker,
        'd'.repeat(64),
        'e'.repeat(64),
        JSON.stringify({
          bindings: [
            { type: 'SERVICE', name: 'BACKEND', resourceId: `${team}:${serviceFixture.name}` },
          ],
        }),
      ]
    )
    const delayedCaptureBase = Date.now()
    restoredBackup = await createRealBackup(
      restoredFixture,
      restoredFixture.volumes[0],
      EXACT_BACKUP_FILES,
      {
        beforeRun: () => {
          sourceVolumeFiles = new Map(Object.entries(EXACT_BACKUP_FILES))
        },
        capture: {
          startedAtMs: delayedCaptureBase,
          finishedAtMs: delayedCaptureBase + 10,
          consistency: 'offline',
        },
        stoppedContainer: true,
        uploadDelayMs: 750,
        afterStart: async (op: any) => {
          // The capture evidence is persisted when the upload starts, before
          // any upload completion or DONE acknowledgement exists.
          const row = await pool.query(
            `select status, capture_started_at, capture_finished_at, capture_consistency,
                    capture_reported
               from plane_volume_backups where id=$1`,
            [op.payload.backupId]
          )
          uploadStartCaptureSnapshot = row.rows[0]
        },
        afterCapture: () => {
          // The runner resumed the workload after sealing the archive. This
          // write is absent from the fixed archive and happens before the
          // delayed upload completes.
          resumedWriteAtMs = Date.now()
          sourceVolumeFiles = new Map(Object.entries(EXACT_POST_BACKUP_FILES))
        },
      }
    )
    // These writes happen after the archived recovery point. They must remain
    // on the lost source for the operator and must never reach the target.
    sourceVolumeFiles = new Map(Object.entries(EXACT_POST_BACKUP_FILES))
    rollbackFixture = await createFixture(`rollback${suffix}`)
    rollbackBackup = await insertCompletedBackup(
      rollbackFixture,
      rollbackFixture.volumes[0],
      '2026-01-06T07:08:09.000Z'
    )

    const strict = await restoreElsewhere(
      notLostFixture.name,
      confirmedRestore(notLostFixture, notLostBackup.finishedAt, [notLostBackup], {
        unexpected: true,
      })
    )
    expect(strict.status).toBe(400)

    const sameCell = await restoreElsewhere(
      notLostFixture.name,
      confirmedRestore(notLostFixture, notLostBackup.finishedAt, [notLostBackup], {
        targetCellId: source,
      })
    )
    expect(sameCell.status).toBe(400)

    const sourceActive = await restoreElsewhere(
      notLostFixture.name,
      confirmedRestore(notLostFixture, notLostBackup.finishedAt, [notLostBackup])
    )
    expect(sourceActive.status).toBe(409)
    expect(sourceActive.body.error.code).toBe('OF_CONTAINER_RESTORE_SOURCE_NOT_LOST')

    await declareSourceLost()

    const missing = await restoreElsewhere(
      missingBackupFixture.name,
      confirmedRestore(missingBackupFixture, '2026-01-02T03:04:05.000Z', [
        {
          id: 'vbk_missing',
          volumeId: missingBackupFixture.volumes[0].volume_id,
          sha256: '0'.repeat(64),
        },
      ])
    )
    expect(missing.status).toBe(409)
    expect(missing.body.error.code).toBe('OF_CONTAINER_RESTORE_BACKUP_MISSING')
    expect(missing.body.error.message).toContain('no completed restorable backup')

    const noVolumeRows = await restoreElsewhere(noVolumesFixture.name, {
      targetCellId: target,
      deploymentId: noVolumesFixture.deploymentId,
      confirmDataLossSince: '2026-01-02T03:04:05.000Z',
      backups: [{ volumeId: 'vol_none', backupId: 'vbk_missing', sha256: '0'.repeat(64) }],
    })
    expect(noVolumeRows.status).toBe(409)
    expect(noVolumeRows.body.error.code).toBe('OF_CONTAINER_RESTORE_NO_VOLUMES')

    const stopped = await restoreElsewhere(
      stoppedFixture.name,
      confirmedRestore(stoppedFixture, stoppedBackup.finishedAt, [stoppedBackup])
    )
    expect(stopped.status).toBe(409)
    expect(stopped.body.error.code).toBe('OF_CONTAINER_STOPPED')

    const errored = await restoreElsewhere(
      errorFixture.name,
      confirmedRestore(errorFixture, errorBackup.finishedAt, [errorBackup])
    )
    expect(errored.status).toBe(409)
    expect(errored.body.error.code).toBe('OF_CONTAINER_NOT_ACTIVE')

    const serviceBound = await restoreElsewhere(
      serviceFixture.name,
      confirmedRestore(serviceFixture, serviceBackup.finishedAt, [serviceBackup])
    )
    expect(serviceBound.status).toBe(409)
    expect(serviceBound.body.error.code).toBe('OF_MIGRATION_SERVICE_CONSUMERS')

    const stale = await restoreElsewhere(
      notLostFixture.name,
      confirmedRestore(notLostFixture, '2026-01-02T03:04:04.000Z', [notLostBackup])
    )
    expect(stale.status).toBe(409)
    expect(stale.body.error.code).toBe('OF_CONTAINER_RESTORE_CONFIRMATION_STALE')
    expect(stale.body.error.message).toContain('2026-01-02T03:04:05.000Z')

    const foreignPinned = await restoreElsewhere(
      multiFixture.name,
      confirmedRestore(multiFixture, cacheBackup.finishedAt, [cacheBackup, dataBackup], {
        backupId: notLostBackup.id,
      })
    )
    expect(foreignPinned.status).toBe(404)
    expect(foreignPinned.body.error.code).toBe('OF_VOLUME_BACKUP_NOT_FOUND')
  })

  it('reports the newest restorable backup finish time used for operator confirmation', async () => {
    const volume = missingBackupFixture.volumes[0]
    const insertBackupRow = (
      id: string,
      createdAt: string,
      finishedAt: string,
      withObjectMetadata = true
    ) =>
      pool.query(
        `insert into plane_volume_backups
           (id, volume_id, team_id, cluster_id, container_id, volume_name, container_name,
            kind, status, destination_id, object_key, bytes, sha256, created_at, finished_at)
         values ($1,$2,$3,$4,$5,$6,$7,'scheduled','DONE','backup-destination',$8,4096,$9,$10,$11)`,
        [
          id,
          volume.volume_id,
          team,
          source,
          missingBackupFixture.containerId,
          volume.name,
          missingBackupFixture.name,
          `volume-backups/${volume.volume_id}/${id}.tar.zst.age`,
          withObjectMetadata ? sha256(id) : null,
          createdAt,
          finishedAt,
        ]
      )
    await insertBackupRow(
      `vbk_orderold${suffix}`,
      '2026-01-01T00:00:00.000Z',
      '2026-01-03T00:00:00.479Z'
    )
    await insertBackupRow(
      `vbk_ordernew${suffix}`,
      '2026-01-02T00:00:00.000Z',
      '2026-01-01T00:00:00.000Z'
    )
    await insertBackupRow(
      `vbk_orderbad${suffix}`,
      '2026-01-04T00:00:00.000Z',
      '2026-01-04T00:00:00.000Z',
      false
    )

    const listed = await call('GET', '/api/v1/backups/volumes')
    expect(listed.status, JSON.stringify(listed.body)).toBe(200)
    const evidence = listed.body.data.volumes.find((row: any) => row.volumeId === volume.volume_id)
    expect(evidence?.lastSuccessAt).toBe('2026-01-03T00:00:00.479Z')
  })

  it('uses the oldest selected per-volume recovery point and refuses stale confirmation', async () => {
    const multi = multiFixture
    await pool.query(
      `update plane_volume_backups
          set protected=true, protected_at=now(), protected_by='operator-test'
        where id=$1`,
      [dataBackup.id]
    )
    const wrong = await restoreElsewhere(
      multi.name,
      confirmedRestore(multi, dataBackup.finishedAt, [cacheBackup, dataBackup])
    )
    expect(wrong.status).toBe(409)
    expect(wrong.body.error.code).toBe('OF_CONTAINER_RESTORE_CONFIRMATION_STALE')

    const created = await restoreElsewhere(
      multi.name,
      confirmedRestore(multi, cacheBackup.finishedAt, [cacheBackup, dataBackup])
    )
    expect(created.status, JSON.stringify(created.body)).toBe(201)
    expect(created.body.data.recoveryPoint).toBe(cacheBackup.finishedAt)
    expect(created.body.data.recoveryPointUncertain).toBe(true)
    expect(created.body.data.volumes).toHaveLength(2)
    expect(created.body.data.volumes).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          volumeName: 'cache',
          backupId: cacheBackup.id,
          backupSha256: cacheBackup.sha256,
          recoveryPoint: cacheBackup.finishedAt,
          recoveryPointBasis: 'legacy-bound',
          recoveryPointUncertain: true,
        }),
        expect.objectContaining({
          volumeName: 'data',
          backupId: dataBackup.id,
          backupSha256: dataBackup.sha256,
          recoveryPoint: dataBackup.finishedAt,
          recoveryPointBasis: 'legacy-bound',
          recoveryPointUncertain: true,
        }),
      ])
    )
    expect(created.body.data.migration).toMatchObject({
      state: 'moving-data',
      originKind: 'lost-cell-restore',
      cutoverMode: 'automatic',
    })
    const volumeEvidence = await pool.query(
      `select volume_name, backup_id, backup_status, backup_protected_by_migration
         from plane_container_migration_volumes
        where migration_id=$1 order by volume_name`,
      [created.body.data.migration.migrationId]
    )
    expect(volumeEvidence.rows).toEqual([
      {
        volume_name: 'cache',
        backup_id: cacheBackup.id,
        backup_status: 'DONE',
        backup_protected_by_migration: true,
      },
      {
        volume_name: 'data',
        backup_id: dataBackup.id,
        backup_status: 'DONE',
        backup_protected_by_migration: false,
      },
    ])
    const manuallyProtected = await pool.query(
      'select protected, protected_by from plane_volume_backups where id=$1',
      [dataBackup.id]
    )
    expect(manuallyProtected.rows[0]).toMatchObject({
      protected: true,
      protected_by: 'operator-test',
    })
  })

  it('refuses a stale confirmation when a non-minimum volume gets a newer backup', async () => {
    const fixture = multiRaceFixture
    const recoveryPoint = '2026-01-08T04:00:00.000Z'
    const original = confirmedRestore(fixture, recoveryPoint, [raceCacheBackup, raceDataBackup])
    const wrongDeployment = await restoreElsewhere(fixture.name, {
      ...original,
      deploymentId: 'cd_differentdeployment',
    })
    expect(wrongDeployment.status).toBe(409)
    expect(wrongDeployment.body.error.code).toBe('OF_CONTAINER_RESTORE_CONFIRMATION_STALE')

    // A newer backup of the newer (non-minimum) volume leaves the recovery
    // point unchanged, but it is not the backup the operator confirmed.
    const newerData = await insertCompletedBackup(
      fixture,
      fixture.volumes.find((volume: any) => volume.name === 'data'),
      '2026-01-08T06:06:07.000Z',
      { createdAt: '2026-01-08T06:00:00.000Z', stoppedContainer: true }
    )
    const stale = await restoreElsewhere(fixture.name, original)
    expect(stale.status).toBe(409)
    expect(stale.body.error.code).toBe('OF_CONTAINER_RESTORE_CONFIRMATION_STALE')
    expect(stale.body.error.message).toContain('data')

    const fresh = await restoreElsewhere(
      fixture.name,
      confirmedRestore(fixture, recoveryPoint, [raceCacheBackup, newerData])
    )
    expect(fresh.status, JSON.stringify(fresh.body)).toBe(201)
    expect(fresh.body.data.recoveryPoint).toBe(recoveryPoint)
    expect(fresh.body.data.volumes).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ volumeName: 'cache', backupId: raceCacheBackup.id }),
        expect.objectContaining({ volumeName: 'data', backupId: newerData.id }),
      ])
    )
    expect(
      fresh.body.data.volumes.some((volume: any) => volume.backupId === raceDataBackup.id)
    ).toBe(false)
  })

  it('surfaces conservative bounds for legacy and uncertain online backups', async () => {
    // Legacy row: no capture columns exist. The earliest recorded timestamp
    // is the only safe lower bound, and confirmation with finishedAt fails.
    const legacyFinished = await restoreElsewhere(
      legacyFixture.name,
      confirmedRestore(legacyFixture, legacyBackup.finishedAt, [legacyBackup])
    )
    expect(legacyFinished.status).toBe(409)
    expect(legacyFinished.body.error.code).toBe('OF_CONTAINER_RESTORE_CONFIRMATION_STALE')

    const legacyCreated = await restoreElsewhere(
      legacyFixture.name,
      confirmedRestore(legacyFixture, '2026-01-09T01:00:00.000Z', [legacyBackup])
    )
    expect(legacyCreated.status, JSON.stringify(legacyCreated.body)).toBe(201)
    expect(legacyCreated.body.data.recoveryPoint).toBe('2026-01-09T01:00:00.000Z')
    expect(legacyCreated.body.data.recoveryPointUncertain).toBe(true)
    expect(legacyCreated.body.data.volumes).toEqual([
      expect.objectContaining({
        backupId: legacyBackup.id,
        recoveryPoint: '2026-01-09T01:00:00.000Z',
        recoveryPointBasis: 'legacy-bound',
        recoveryPointUncertain: true,
        capturedAt: null,
        capturedUntil: null,
        captureConsistency: 'offline',
      }),
    ])
    const listed = await call('GET', '/api/v1/backups/volumes')
    expect(listed.status).toBe(200)
    const legacyListing = listed.body.data.volumes.find(
      (row: any) => row.volumeId === legacyFixture.volumes[0].volume_id
    )
    expect(legacyListing?.lastSuccessBackup).toMatchObject({
      id: legacyBackup.id,
      recoveryPoint: '2026-01-09T01:00:00.000Z',
      recoveryPointBasis: 'legacy-bound',
      recoveryPointUncertain: true,
    })

    // Online capture evidence has an instant, but a crash-consistent archive
    // is still flagged uncertain and uses the capture start as its bound.
    const captureStart = '2026-01-10T01:00:00.000Z'
    const onlineFinished = await restoreElsewhere(
      onlineFixture.name,
      confirmedRestore(onlineFixture, onlineBackup.finishedAt, [onlineBackup])
    )
    expect(onlineFinished.status).toBe(409)
    expect(onlineFinished.body.error.code).toBe('OF_CONTAINER_RESTORE_CONFIRMATION_STALE')
    const wrongDigest = await restoreElsewhere(
      onlineFixture.name,
      confirmedRestore(onlineFixture, captureStart, [{ ...onlineBackup, sha256: 'e'.repeat(64) }])
    )
    expect(wrongDigest.status).toBe(409)
    const onlineCreated = await restoreElsewhere(
      onlineFixture.name,
      confirmedRestore(onlineFixture, captureStart, [onlineBackup])
    )
    expect(onlineCreated.status, JSON.stringify(onlineCreated.body)).toBe(201)
    expect(onlineCreated.body.data).toMatchObject({
      recoveryPoint: captureStart,
      recoveryPointUncertain: true,
    })
    expect(onlineCreated.body.data.volumes).toEqual([
      expect.objectContaining({
        backupId: onlineBackup.id,
        recoveryPoint: captureStart,
        recoveryPointBasis: 'captured',
        recoveryPointUncertain: true,
        capturedAt: captureStart,
        capturedUntil: '2026-01-10T01:00:04.000Z',
        captureConsistency: 'crash-consistent',
      }),
    ])
  })

  it('honours a pinned backupId instead of defaulting that volume to its newest backup', async () => {
    const stale = await restoreElsewhere(
      pinFixture.name,
      confirmedRestore(pinFixture, pinNewerBackup.finishedAt, [pinNewerBackup], {
        backupId: pinOlderBackup.id,
      })
    )
    expect(stale.status).toBe(409)
    expect(stale.body.error.code).toBe('OF_CONTAINER_RESTORE_CONFIRMATION_STALE')

    const created = await restoreElsewhere(
      pinFixture.name,
      confirmedRestore(pinFixture, pinOlderBackup.finishedAt, [pinOlderBackup], {
        backupId: pinOlderBackup.id,
      })
    )
    expect(created.status, JSON.stringify(created.body)).toBe(201)
    expect(created.body.data.recoveryPoint).toBe(pinOlderBackup.finishedAt)
    expect(created.body.data.volumes).toEqual([
      expect.objectContaining({
        volumeName: 'data',
        backupId: pinOlderBackup.id,
        backupFinishedAt: pinOlderBackup.finishedAt,
      }),
    ])

    // Creation quiesced the control-plane row, so a naive retry would look
    // stopped. Repeating the exact confirmed request must instead return the
    // in-flight restore: this is the response-lost-after-commit retry path.
    const retry = await restoreElsewhere(
      pinFixture.name,
      confirmedRestore(pinFixture, pinOlderBackup.finishedAt, [pinOlderBackup], {
        backupId: pinOlderBackup.id,
      })
    )
    expect(retry.status, JSON.stringify(retry.body)).toBe(200)
    expect(retry.body.data.resumed).toBe(true)
    expect(retry.body.data.migration.migrationId).toBe(created.body.data.migration.migrationId)
    const migrations = await pool.query(
      'select migration_id from plane_container_migrations where container_id=$1',
      [pinFixture.containerId]
    )
    expect(migrations.rows).toHaveLength(1)

    // A retry that pins a different backup is not the same operation: it is
    // refused until the in-flight restore finishes or rolls back.
    const conflicting = await restoreElsewhere(
      pinFixture.name,
      confirmedRestore(pinFixture, pinNewerBackup.finishedAt, [pinNewerBackup], {
        backupId: pinNewerBackup.id,
      })
    )
    expect(conflicting.status).toBe(409)
    expect(conflicting.body.error.code).toBe('OF_CONTAINER_MIGRATION_ACTIVE_EXISTS')
  })

  it('uses capture evidence for a delayed upload with resumed writes', async () => {
    const fixture = restoredFixture
    const backup = restoredBackup
    const backupTime = backup.recoveryPoint
    // Capture evidence was persisted at upload start, before the delayed
    // upload completed or was acknowledged.
    expect(uploadStartCaptureSnapshot).toMatchObject({
      status: 'UPLOADING',
      capture_consistency: 'offline',
      capture_reported: true,
    })
    expect(new Date(uploadStartCaptureSnapshot.capture_started_at).toISOString()).toBe(backupTime)
    expect(new Date(uploadStartCaptureSnapshot.capture_finished_at).toISOString()).toBe(
      new Date(Date.parse(backupTime) + 10).toISOString()
    )
    // The write made after the runner resumed happened before the delayed
    // upload was acknowledged, so the old finishedAt boundary would be later
    // than that write and would falsely claim it was preserved.
    expect(Date.parse(backupTime)).toBeLessThan(resumedWriteAtMs)
    expect(resumedWriteAtMs).toBeLessThan(Date.parse(backup.finishedAt))

    const wrongSet = await restoreElsewhere(
      fixture.name,
      confirmedRestore(fixture, backupTime, [{ ...backup, sha256: 'f'.repeat(64) }])
    )
    expect(wrongSet.status).toBe(409)
    expect(wrongSet.body.error.code).toBe('OF_CONTAINER_RESTORE_CONFIRMATION_STALE')

    const staleFinished = await restoreElsewhere(
      fixture.name,
      confirmedRestore(fixture, backup.finishedAt, [backup])
    )
    expect(staleFinished.status).toBe(409)
    expect(staleFinished.body.error.code).toBe('OF_CONTAINER_RESTORE_CONFIRMATION_STALE')

    const created = await restoreElsewhere(
      fixture.name,
      confirmedRestore(fixture, backupTime, [backup])
    )
    expect(created.status, JSON.stringify(created.body)).toBe(201)
    const migration = created.body.data.migration
    expect(migration).toMatchObject({
      state: 'moving-data',
      originKind: 'lost-cell-restore',
      sourceCellId: source,
      targetCellId: target,
      cutoverMode: 'automatic',
    })
    expect(created.body.data).toMatchObject({
      recoveryPoint: backupTime,
      recoveryPointUncertain: false,
    })
    expect(created.body.data.volumes).toEqual([
      expect.objectContaining({
        volumeName: 'data',
        backupId: backup.id,
        backupSha256: backup.sha256,
        backupFinishedAt: backup.finishedAt,
        recoveryPoint: backupTime,
        recoveryPointBasis: 'captured',
        recoveryPointUncertain: false,
        capturedAt: backupTime,
        captureConsistency: 'offline',
      }),
    ])
    const stopped = await pool.query('select status from plane_containers where container_id=$1', [
      fixture.containerId,
    ])
    expect(stopped.rows[0].status).toBe('STOPPED')
    const protectedBackup = await pool.query(
      'select protected, protected_by from plane_volume_backups where id=$1',
      [backup.id]
    )
    expect(protectedBackup.rows[0]).toMatchObject({
      protected: true,
      protected_by: `system:container-migration-driver:${migration.migrationId}`,
    })
    const audit = await pool.query(
      `select action, details from plane_audit_events
        where action='container.restore_elsewhere' and resource_id=$1`,
      [fixture.containerId]
    )
    expect(audit.rows).toHaveLength(1)
    expect(audit.rows[0].details).toMatchObject({
      name: fixture.name,
      sourceCellId: source,
      targetCellId: target,
      migrationId: migration.migrationId,
      recoveryPoint: backupTime,
    })

    const restoresDone = await completeRestoreMigration(fixture, migration.migrationId)
    expect(restoresDone).toHaveLength(1)
    expect(restoresDone[0]).toMatchObject({
      backup_id: backup.id,
      volume_id: fixture.volumes[0].volume_id,
      target_cell_id: target,
      status: 'DONE',
    })

    const migrationRow = await pool.query(
      `select state, source_cleanup_state, source_retain_until, origin_kind
         from plane_container_migrations where migration_id=$1`,
      [migration.migrationId]
    )
    expect(migrationRow.rows[0]).toMatchObject({
      state: 'done',
      origin_kind: 'lost-cell-restore',
      source_cleanup_state: 'retained',
      source_retain_until: null,
    })
    const backupAfter = await pool.query(
      'select protected, protected_by, deleted_at from plane_volume_backups where id=$1',
      [backup.id]
    )
    expect(backupAfter.rows[0]).toMatchObject({
      protected: false,
      protected_by: null,
      deleted_at: null,
    })

    const targetRuntime = await pool.query(
      `select deployment_id, desired_replicas, ready_replicas, stopped
         from plane_container_runtime where container_id=$1 and cluster_id=$2`,
      [fixture.containerId, target]
    )
    expect(targetRuntime.rows[0]).toMatchObject({
      deployment_id: fixture.deploymentId,
      desired_replicas: 1,
      ready_replicas: 1,
      stopped: false,
    })

    // Domains and public TCP follow the same ownership move as an ordinary
    // migration: the target projection carries the verified route and the
    // replacement pool allocation, while the stopped source shadow renders no
    // listener even though its released allocation remains in cooldown.
    const targetPublication = await latestPublication(target)
    const targetTenant = targetPublication.envelope.payload.tenants.find(
      (row: any) => row.tenantId === team
    )
    const targetEntry = targetTenant.standaloneContainers.find(
      (row: any) => row.containerId === fixture.containerId
    )
    const hostnameRows = await pool.query(
      `select hostname, container_port from plane_hostnames
        where container_id=$1 and status='VERIFIED' and route_enabled order by hostname`,
      [fixture.containerId]
    )
    expect(hostnameRows.rows).toEqual([
      { hostname: `${fixture.name}.apps.example.test`, container_port: 'http' },
    ])
    expect(targetEntry.routes).toEqual([
      { hostname: `${fixture.name}.apps.example.test`, portName: 'http' },
    ])
    expect(targetEntry.publicTcp).toEqual([
      { portName: 'db', hostPort: 22000, allowCidrs: ['198.51.100.7/32'] },
    ])
    const sourcePort = await pool.query(
      `select host_port, released_at, reusable_after from plane_container_public_ports
        where container_id=$1 and cluster_id=$2`,
      [fixture.containerId, source]
    )
    expect(sourcePort.rows).toHaveLength(1)
    expect(Number(sourcePort.rows[0].host_port)).toBe(21000)
    expect(sourcePort.rows[0].released_at).toBeTruthy()
    expect(sourcePort.rows[0].reusable_after).toBeTruthy()
    const targetPort = await pool.query(
      `select host_port, released_at from plane_container_public_ports
        where container_id=$1 and cluster_id=$2`,
      [fixture.containerId, target]
    )
    expect(targetPort.rows).toEqual([{ host_port: 22000, released_at: null }])

    // When the operator later activates the returned cell, the migration-aware
    // projection keeps exactly the frozen source workload stopped and keeps the
    // volume identity attached. Nothing in the restore workflow tombstones or
    // purges the source volume for collection.
    const reactivate = await call('PUT', `/api/v1/cells/${source}/status`, { status: 'ACTIVE' })
    expect(reactivate.status, JSON.stringify(reactivate.body)).toBe(200)
    const returnedPublication = await latestPublication(source)
    const tenant = returnedPublication.envelope.payload.tenants.find(
      (row: any) => row.tenantId === team
    )
    const sourceShadow = tenant.standaloneContainers.find(
      (row: any) => row.containerId === fixture.containerId
    )
    expect(sourceShadow).toMatchObject({
      deploymentId: fixture.deploymentId,
      stopped: true,
    })
    expect(sourceShadow.volumes).toEqual([
      expect.objectContaining({ volumeId: fixture.volumes[0].volume_id, mountPath: '/data' }),
    ])
    const volume = await pool.query(
      'select deleted_at, purged_at, retain_until from plane_container_volumes where volume_id=$1',
      [fixture.volumes[0].volume_id]
    )
    expect(volume.rows[0]).toEqual({ deleted_at: null, purged_at: null, retain_until: null })
    const inputs = await call('GET', `/api/v1/cells/${source}/render-inputs`)
    expect(inputs.status, JSON.stringify(inputs.body)).toBe(200)
    expect(
      inputs.body.data.tenants[team].secrets[`ctrsec:${fixture.containerId}:DB_PASSWORD`]
    ).toBe('restore-secret-value-0001')

    // The disaster-recovery invariant end to end: the target volume is exactly
    // the validated archive, while the post-backup writes stay only on the lost
    // source volume for operator forensics.
    expect(Object.fromEntries(targetVolumeFiles)).toEqual(EXACT_BACKUP_FILES)
    expect(Object.fromEntries(sourceVolumeFiles)).toEqual(EXACT_POST_BACKUP_FILES)
    expect(targetVolumeFiles.has('base/16384/stale')).toBe(false)
  })

  it('rollback of a lost-cell restore never waits for source runtime evidence', async () => {
    // The previous test intentionally proved the return-to-ACTIVE projection;
    // this rollback scenario needs the disaster state again.
    await declareSourceLost()
    const fixture = rollbackFixture
    const backup = rollbackBackup
    const created = await restoreElsewhere(
      fixture.name,
      confirmedRestore(fixture, backup.finishedAt, [backup])
    )
    expect(created.status, JSON.stringify(created.body)).toBe(201)
    const migrationId = created.body.data.migration.migrationId
    expect(await drive(migrationId)).toMatchObject({ kind: 'pending', stepKey: 'moving-data' })
    const prepared = await restores(migrationId)
    expect(prepared).toHaveLength(1)

    const rollback = await call(
      'POST',
      `/api/v1/cells/${source}/teams/${team}/containers/${fixture.name}/migrations/${migrationId}/rollback`,
      {}
    )
    expect(rollback.status, JSON.stringify(rollback.body)).toBe(200)
    // Because the source is LOST there is no source restart to wait for: the
    // single rollback step finishes immediately instead of entering PENDING.
    expect(await drive(migrationId)).toMatchObject({
      kind: 'advanced',
      from: 'rolling-back',
      to: 'rolled-back',
    })
    const step = await pool.query(
      `select output from plane_container_migration_steps
        where migration_id=$1 and step_key='rolling-back' order by attempt desc limit 1`,
      [migrationId]
    )
    expect(step.rows[0].output).toMatchObject({
      sourceRestartMode: 'lost-source-not-restarted',
      sourceCellStatus: 'LOST',
    })
    expect(step.rows[0].output.releasedBackupProtections).toEqual([
      expect.objectContaining({ backupId: backup.id }),
    ])
    const backupAfter = await pool.query(
      'select protected, protected_by from plane_volume_backups where id=$1',
      [backup.id]
    )
    expect(backupAfter.rows[0]).toMatchObject({ protected: false, protected_by: null })
    const containerAfter = await pool.query(
      'select status, cluster_id from plane_containers where container_id=$1',
      [fixture.containerId]
    )
    expect(containerAfter.rows[0]).toMatchObject({ status: 'ACTIVE', cluster_id: source })
  })
})
