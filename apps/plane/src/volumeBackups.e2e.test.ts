/* eslint-disable @typescript-eslint/no-explicit-any -- JSON assertions in this e2e test */
/**
 * Container volume backup e2e: settings, policies, run-now refusals, the
 * cell upload channel against a fake S3, ack verification, scheduler,
 * retention, expiry, audit and API-key scopes.
 */
import { createHash, randomBytes } from 'node:crypto'
import { createServer, type Server } from 'node:http'
import { readFile } from 'node:fs/promises'
import type { AddressInfo } from 'node:net'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { Pool } from 'pg'
import type { BundleStore } from 'openflare-control'
import { createApp } from './routes.js'
import { createPlaneStore } from './store.js'
import { resolvePlaneSigningKey } from './signing.js'
import { createSecretsCipher } from './secretsCipher.js'
import { testMetricsStore } from './metrics/testing.js'
import {
  expireStuckVolumeBackups,
  pruneVolumeBackups,
  releaseFailedUploads,
  runVolumeBackupTick,
  scheduleDueVolumeBackups,
  setVolumeBackupProtected,
} from './volumeBackups.js'
import { takeHostChangeBackups } from './hostChangeBackups.js'
import { secretContexts } from './secretContexts.js'

const url = process.env.DATABASE_URL
const maybe = url ? describe : describe.skip
const ADMIN = 'vbackup-admin-token-0123456789abcdef0'
const RUNNER = 'vbackup-runner-token-0123456789abcdef'
const CELL = 'vb-cell'
const OTHER_CELL = 'vb-other'
const CELL_TOKEN = 'vb-cell-token-' + 'a'.repeat(40)
const OTHER_TOKEN = 'vb-other-token-' + 'b'.repeat(40)
const RECIPIENT = 'age1' + 'q'.repeat(58)
const SECRETS = createSecretsCipher('test-secrets-cipher-key-0003')
// Digest of the 10-byte part the honest flows upload, so completions are
// backed by the bytes actually stored in the fake S3.
const SHA = createHash('sha256').update(Buffer.alloc(10, 0x61)).digest('hex')
const START = { bytes: 10, sha256: SHA, parts: 1 }

class NoBundles implements BundleStore {
  async put() {
    return { key: 'x', sha256: 'f'.repeat(64) }
  }
  async get() {
    return null
  }
}

interface S3Call {
  method: string
  path: string
  query: string
  body: string
}

const WIRE_PART_BYTES = 5 * 1024 * 1024
// Wire fixtures vendored from OpenFlare (scripts/check-openflare-contract.mjs).
const wireFixture = async (name: string): Promise<any> =>
  JSON.parse(
    await readFile(
      new URL(`../../../packages/control/test/fixtures/${name}`, import.meta.url),
      'utf8'
    )
  )

maybe('container volume backups e2e', () => {
  let pool: Pool
  let app: ReturnType<typeof createApp>
  let bare: ReturnType<typeof createApp>
  let slow: ReturnType<typeof createApp>
  let s3: Server
  let s3Url: string
  const s3Calls: S3Call[] = []
  let s3Fail = false
  const s3DeleteFailPaths = new Set<string>()
  // SSE-KMS-style bucket: part and object ETags are opaque, not md5s.
  let s3OpaqueEtags = false
  // Fail this many HEAD requests with a 503 before answering normally.
  let s3HeadFailures = 0
  // Serve an md5-form object ETag that does not match the parts.
  let s3WrongEtag = false
  // Runs inside the fake S3 while a delete is in flight, before the
  // response: a race-window injection point for retention tests.
  let s3DeleteHook: ((path: string) => Promise<void>) | null = null
  const json = { authorization: `Bearer ${ADMIN}`, 'content-type': 'application/json' }
  const cellHeaders = { authorization: `Bearer ${CELL_TOKEN}`, 'content-type': 'application/json' }
  // The fake S3 listens on loopback, which the production pinned transport
  // refuses; this test-only transport stands in for a private-network store.
  const localS3Transport = { addressGuard: () => true }
  const deps = () => ({
    pool,
    secrets: SECRETS,
    backupAgeRecipients: [RECIPIENT],
    backupS3Transport: localS3Transport,
  })

  async function call(
    method: string,
    path: string,
    body?: unknown,
    headers: Record<string, string> = json,
    target = app
  ): Promise<any> {
    const res = await target.request(path, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    return { status: res.status, body: await res.json().catch(() => null) }
  }

  const cellPath = (opId: string, rest: string, cell = CELL) =>
    `/api/internal/clusters/${cell}/of/volume-backups/${opId}/${rest}`

  async function seedVolume(opts: {
    containerId: string
    volumeId: string
    name?: string
    template?: string | null
    cell?: string
  }) {
    const cell = opts.cell ?? CELL
    const name = opts.name ?? 'data'
    // Container names are the publication identifier and follow the stricter
    // OF identifier rules; test ids use underscores and are not valid names.
    const containerName = opts.containerId.replaceAll('_', '-')
    const dep = 'dep_' + opts.containerId
    await pool.query(
      `insert into plane_containers (container_id, team_id, cluster_id, environment_id, name, active_deployment_id, template_id)
       values ($1,'vbteam',$2,'vb-env',$3,$4,$5)`,
      [opts.containerId, cell, containerName, dep, opts.template ?? null]
    )
    await pool.query(
      `insert into plane_container_deployments (deployment_id, container_id, spec, cause)
       values ($1,$2,$3,'create')`,
      [
        dep,
        opts.containerId,
        {
          image: 'postgres:16@sha256:' + 'd'.repeat(64),
          imageRef: 'postgres:16',
          env: [],
          ports: [{ name: 'http', containerPort: 8080, protocol: 'http' }],
          instance: { vcpuMicros: 250_000, memoryMib: 1_024, diskMb: 4_000 },
          replicas: 1,
          restartPolicy: 'always',
          volumes: [{ name, mountPath: '/var/lib/data', readOnly: false }],
        },
      ]
    )
    await pool.query(
      `insert into plane_container_volumes (volume_id, container_id, team_id, cluster_id, name, size_gb)
       values ($1,$2,'vbteam',$3,$4,1)`,
      [opts.volumeId, opts.containerId, cell, name]
    )
  }

  async function pendingOp(volumeId: string) {
    const { rows } = await pool.query(
      `select o.id, o.seq, o.payload from plane_cell_ops o
        where o.resource_key=$1 and o.kind='CONTAINER_VOLUME_BACKUP' and o.status='PENDING'
        order by seq desc limit 1`,
      [volumeId]
    )
    return rows[0] as { id: string; seq: string; payload: any }
  }

  async function pendingRestoreOp(volumeId: string, phase: 'prepare' | 'apply') {
    const { rows } = await pool.query(
      `select o.id, o.seq, o.cell_id, o.payload from plane_cell_ops o
        where o.resource_key=$1 and o.kind='CONTAINER_VOLUME_RESTORE' and o.status='PENDING'
          and o.payload->>'phase'=$2
        order by seq desc limit 1`,
      [volumeId, phase]
    )
    return rows[0] as { id: string; seq: string; cell_id: string; payload: any }
  }

  async function completedBackup(volumeId = 'vol_pg') {
    await call('POST', `/api/v1/backups/volumes/${volumeId}/run`, { stopContainer: false })
    await finishBackup(await pendingOp(volumeId))
    const history = await call('GET', `/api/v1/backups/volumes/${volumeId}/history`)
    return history.body.data.backups[0]
  }

  const ack = (seq: string | number, status: string, result?: unknown, error?: string) =>
    call(
      'POST',
      `/api/internal/clusters/${CELL}/of/cell-ops/ack`,
      { acks: [{ seq: Number(seq), status, result, error }] },
      cellHeaders
    )

  async function waitFor<T>(fn: () => Promise<T | null | undefined>, timeoutMs = 5000): Promise<T> {
    const deadline = Date.now() + timeoutMs
    for (;;) {
      const value = await fn()
      if (value) return value
      if (Date.now() > deadline) throw new Error('timed out waiting for condition')
      await new Promise((resolve) => setTimeout(resolve, 25))
    }
  }

  async function hasWaitingQuery(fragment: string): Promise<boolean> {
    const { rows } = await pool.query(
      `select count(*)::int as n from pg_stat_activity
        where datname=current_database() and pid<>pg_backend_pid()
          and wait_event_type is not null
          and query ilike '%' || $1 || '%'`,
      [fragment]
    )
    return rows[0].n > 0
  }

  const containerPath = (name = 'ctr-pg') => `/api/v1/cells/${CELL}/teams/vbteam/containers/${name}`

  /** Upload real part bytes through the presigned URL flow, exactly as the
   * cell does, and return the ETags the mock validated. */
  async function uploadParts(
    op: { id: string },
    parts: readonly Buffer[]
  ): Promise<{ n: number; etag: string }[]> {
    const etags: { n: number; etag: string }[] = []
    for (let index = 0; index < parts.length; index++) {
      const n = index + 1
      const presign = await call('POST', cellPath(op.id, `parts/${n}`), {}, cellHeaders)
      expect(presign.status).toBe(200)
      const put = await fetch(presign.body.data.url, {
        method: 'PUT',
        body: new Uint8Array(parts[index]!),
      })
      expect(put.status).toBe(200)
      etags.push({ n, etag: put.headers.get('etag') ?? '' })
    }
    return etags
  }

  /** The cell side of a volume backup: start, upload one real part, complete
   * it, ack DONE. */
  async function finishBackup(
    op: { id: string; seq: string },
    bytes = 10,
    sha = SHA,
    stoppedContainer = true
  ) {
    expect(
      (await call('POST', cellPath(op.id, 'start'), { bytes, sha256: sha, parts: 1 }, cellHeaders))
        .status
    ).toBe(200)
    const etags = await uploadParts(op, [Buffer.alloc(bytes, 0x61)])
    expect(
      (
        await call(
          'POST',
          cellPath(op.id, 'complete'),
          { parts: etags, bytes, sha256: sha },
          cellHeaders
        )
      ).status
    ).toBe(200)
    const done = await ack(op.seq, 'DONE', {
      bytes,
      sha256: sha,
      stoppedContainer,
      durationMs: 5,
    })
    expect(done.body.data).toEqual({ acked: 1, malformed: 0 })
  }

  // Realistic in-memory S3 subset: multipart uploads store real part bytes,
  // completion validates every part ETag against the uploaded bytes exactly
  // like S3 does, assembles the object and derives its composite ETag, and
  // HEAD/GET/DELETE then serve the assembled object. The verification chain
  // in the plane is exercised for real — a completion the bytes cannot back
  // produces an object whose size/etag genuinely disagree with the claims.
  const s3Objects = new Map<string, { bytes: Buffer; etag: string }>()
  const s3Uploads = new Map<string, { key: string; parts: Map<number, Buffer> }>()

  beforeAll(async () => {
    s3 = createServer((req, res) => {
      const u = new URL(req.url ?? '/', 'http://x')
      const call: S3Call = { method: req.method ?? '', path: u.pathname, query: u.search, body: '' }
      s3Calls.push(call)
      const chunks: Buffer[] = []
      req.on('data', (chunk: Buffer) => {
        chunks.push(chunk)
        call.body += chunk.toString('utf8')
      })
      req.on('end', () => {
        void (async () => {
          if (s3Fail) {
            res.writeHead(500)
            res.end('<Error><Code>InternalError</Code><Message>boom</Message></Error>')
            return
          }
          const body = Buffer.concat(chunks)
          const key = u.pathname.replace(/^\/[^/]+/, '') // strip the bucket segment
          if (req.method === 'POST' && u.searchParams.has('uploads')) {
            const uploadId = `up-${randomBytes(4).toString('hex')}`
            s3Uploads.set(uploadId, { key, parts: new Map() })
            res.writeHead(200, { 'content-type': 'application/xml' })
            res.end(
              `<InitiateMultipartUploadResult><UploadId>${uploadId}</UploadId></InitiateMultipartUploadResult>`
            )
            return
          }
          if (req.method === 'PUT' && u.searchParams.has('partNumber')) {
            const upload = s3Uploads.get(u.searchParams.get('uploadId') ?? '')
            if (!upload) {
              res.writeHead(404)
              res.end('<Error><Code>NoSuchUpload</Code></Error>')
              return
            }
            upload.parts.set(Number(u.searchParams.get('partNumber')), body)
            const md5 = createHash('md5').update(body).digest('hex')
            res.writeHead(200, { etag: s3OpaqueEtags ? `"kms-${md5}"` : `"${md5}"` })
            res.end()
            return
          }
          if (req.method === 'POST' && u.searchParams.has('uploadId')) {
            const upload = s3Uploads.get(u.searchParams.get('uploadId') ?? '')
            if (!upload) {
              res.writeHead(404)
              res.end('<Error><Code>NoSuchUpload</Code></Error>')
              return
            }
            const requested = [
              ...body
                .toString('utf8')
                .matchAll(/<PartNumber>(\d+)<\/PartNumber><ETag>"?(?:kms-)?([0-9a-f]+)"?<\/ETag>/g),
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
            const composite = `"${createHash('md5')
              .update(Buffer.concat(parts.map((p) => createHash('md5').update(p).digest())))
              .digest('hex')}-${parts.length}"`
            s3Objects.set(key, {
              bytes: assembled,
              etag: s3OpaqueEtags
                ? `"kms-${randomBytes(8).toString('hex')}"`
                : s3WrongEtag
                  ? `"${'0'.repeat(32)}-${parts.length}"`
                  : composite,
            })
            s3Uploads.delete(u.searchParams.get('uploadId') ?? '')
            res.writeHead(200, { 'content-type': 'application/xml' })
            res.end(
              `<CompleteMultipartUploadResult><ETag>${composite}</ETag></CompleteMultipartUploadResult>`
            )
            return
          }
          if (req.method === 'HEAD') {
            if (s3HeadFailures > 0) {
              s3HeadFailures--
              res.writeHead(503)
              res.end()
              return
            }
            const object = s3Objects.get(key)
            if (!object) {
              res.writeHead(404)
              res.end()
              return
            }
            res.writeHead(200, {
              'content-length': String(object.bytes.byteLength),
              etag: object.etag,
              ...(s3OpaqueEtags ? { 'x-amz-server-side-encryption': 'aws:kms' } : {}),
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
          if (req.method === 'DELETE' && s3DeleteFailPaths.has(u.pathname)) {
            res.writeHead(500)
            res.end('<Error><Code>InternalError</Code><Message>boom</Message></Error>')
            return
          }
          if (req.method === 'DELETE' && s3DeleteHook) await s3DeleteHook(u.pathname)
          if (req.method === 'DELETE' && u.searchParams.has('uploadId')) {
            s3Uploads.delete(u.searchParams.get('uploadId') ?? '')
            res.writeHead(204)
            res.end()
            return
          }
          if (req.method === 'DELETE') {
            s3Objects.delete(key)
            res.writeHead(204)
            res.end()
            return
          }
          res.writeHead(200)
          res.end()
        })()
      })
    })
    await new Promise<void>((resolve) => s3.listen(0, '127.0.0.1', resolve))
    s3Url = `http://127.0.0.1:${(s3.address() as AddressInfo).port}`

    pool = new Pool({ connectionString: url })
    await pool.query(await readFile(new URL('./schema.sql', import.meta.url), 'utf8'))
    const base = {
      metrics: testMetricsStore(),
      store: createPlaneStore(pool),
      pool,
      bundleStore: new NoBundles(),
      adminToken: ADMIN,
      secrets: SECRETS,
      signing: resolvePlaneSigningKey('vb-test-signing-key-0123456789abcdef'),
      backupToken: RUNNER,
      backupS3Transport: localS3Transport,
    }
    app = createApp({ ...base, backupAgeRecipients: [RECIPIENT] })
    bare = createApp(base)
    // Same plane with a short deploy gate so the timeout path finishes in
    // about a second instead of waiting for the production default.
    slow = createApp({
      ...base,
      backupAgeRecipients: [RECIPIENT],
      preDeployBackupTimeoutMs: 1000,
    })
  })

  beforeEach(async () => {
    s3Calls.length = 0
    s3Fail = false
    s3DeleteFailPaths.clear()
    s3OpaqueEtags = false
    s3HeadFailures = 0
    s3WrongEtag = false
    s3DeleteHook = null
    await pool.query(
      `truncate plane_volume_restores, plane_volume_backups, plane_volume_backup_policies, plane_backup_settings,
                plane_container_volumes, plane_container_deployments, plane_containers,
                plane_backup_destinations, plane_cell_tokens, plane_cells, plane_publications cascade`
    )
    // Redeploying the seeded legacy PostgreSQL container issues platform-CA
    // certificates. The CA row is shared by every file and sealed with the
    // cipher of whichever file created it, so start from no CA here.
    await pool.query('truncate plane_postgres_tls_ca')
    await pool.query(
      `delete from plane_cell_ops where kind in ('CONTAINER_VOLUME_BACKUP','CONTAINER_VOLUME_RESTORE')`
    )
    await pool.query(
      `insert into plane_teams (team_id, name) values ('vbteam','vb') on conflict do nothing`
    )
    await pool.query(
      `insert into plane_projects (project_id, team_id, name) values ('vb-proj','vbteam','vb') on conflict do nothing`
    )
    await pool.query(
      `insert into plane_project_environments (environment_id, project_id, name)
       values ('vb-env','vb-proj','production') on conflict do nothing`
    )
    for (const [cell, token, capable] of [
      [CELL, CELL_TOKEN, true],
      [OTHER_CELL, OTHER_TOKEN, false],
    ] as const) {
      await pool.query(
        `insert into plane_cells (cell_id, cluster_id, capabilities) values ($1,$1,$2)`,
        [
          cell,
          {
            containerVolumeBackup: capable,
            containerVolumeRestore: capable,
            standaloneContainers: capable,
          },
        ]
      )
      await pool.query(`insert into plane_cell_tokens (cell_id, token_hash) values ($1,$2)`, [
        cell,
        createHash('sha256').update(token).digest('hex'),
      ])
    }
    await pool.query(
      `insert into plane_backup_destinations (id, name, endpoint, bucket, access_key, secret_key, region, prefix)
       values ('dest1','primary',$1,'bk','AKID',$2,'auto','ofb')`,
      [s3Url, SECRETS.encrypt('secret', secretContexts.backupDestinationSecretKey('dest1'))]
    )
    await seedVolume({ containerId: 'ctr_pg', volumeId: 'vol_pg', template: 'postgres' })
    await seedVolume({ containerId: 'ctr_app', volumeId: 'vol_app' })
  })

  afterAll(async () => {
    // Files share one database: leave no destinations/settings behind for
    // suites (backup.e2e) that assume an empty destination list.
    await pool?.query(
      `truncate plane_volume_restores, plane_volume_backups, plane_volume_backup_policies, plane_backup_settings,
                plane_backup_destinations, plane_publications cascade`
    )
    // The CA this file created is sealed with this file's cipher.
    await pool?.query('truncate plane_postgres_tls_ca')
    await pool?.query(
      `delete from plane_cell_ops where kind in ('CONTAINER_VOLUME_BACKUP','CONTAINER_VOLUME_RESTORE')`
    )
    await pool?.end()
    await new Promise((resolve) => s3?.close(resolve))
  })

  it('stores system backup settings and serves them to the runner', async () => {
    const empty = await call('GET', '/api/v1/backups/settings')
    expect(empty.status).toBe(200)
    expect(empty.body.data.settings).toMatchObject({
      scheduleHours: null,
      retentionCount: null,
      retentionDays: null,
    })
    expect((await call('PUT', '/api/v1/backups/settings', { retentionCount: 0 })).status).toBe(400)
    const put = await call('PUT', '/api/v1/backups/settings', {
      scheduleHours: 0,
      retentionCount: 5,
      retentionDays: 30,
    })
    expect(put.status).toBe(200)
    expect(put.body.data.settings).toMatchObject({
      scheduleHours: 0,
      retentionCount: 5,
      retentionDays: 30,
    })
    const runner = await call('GET', '/api/internal/backup/settings', undefined, {
      authorization: `Bearer ${RUNNER}`,
    })
    expect(runner.body.data.settings).toEqual({
      scheduleHours: 0,
      retentionCount: 5,
      retentionDays: 30,
    })
    expect(
      (
        await call('GET', '/api/internal/backup/settings', undefined, {
          authorization: 'Bearer nope',
        })
      ).status
    ).toBe(401)
    const { rows } = await pool.query(
      `select action from plane_audit_events where action='backup.settings.set' order by id desc limit 1`
    )
    expect(rows[0]?.action).toBe('backup.settings.set')
  })

  it('lists volumes with readiness, policies and deleted state', async () => {
    await pool.query(
      `update plane_container_volumes set used_bytes=1536, used_bytes_at='2026-01-02T03:04:05Z' where volume_id='vol_pg'`
    )
    const res = await call('GET', '/api/v1/backups/volumes')
    expect(res.status).toBe(200)
    expect(res.body.data.readiness).toEqual({
      encryption: true,
      destinations: [{ id: 'dest1', name: 'primary' }],
    })
    const pg = res.body.data.volumes.find((v: any) => v.volumeId === 'vol_pg')
    expect(pg).toMatchObject({
      containerName: 'ctr-pg',
      mountPath: '/var/lib/data',
      capability: true,
      defaultStopContainer: true,
      policy: null,
      lastBackup: null,
      deleted: false,
      usedBytes: 1536,
      usedBytesAt: '2026-01-02T03:04:05.000Z',
    })
    const unencrypted = await call('GET', '/api/v1/backups/volumes', undefined, json, bare)
    expect(unencrypted.body.data.readiness.encryption).toBe(false)

    // A purged volume with a remaining archive stays listed as deleted;
    // archives whose volume row is gone are listed from denormalised names.
    await pool.query(
      `update plane_container_volumes set deleted_at=now(), purged_at=now() where volume_id='vol_app'`
    )
    await pool.query(
      `insert into plane_volume_backups (id, volume_id, team_id, cluster_id, container_id, volume_name, container_name, kind, status, destination_id, object_key, sha256, bytes, finished_at)
       values ('vbk_a','vol_app','vbteam',$1,'ctr_app','data','ctr_app','manual','DONE','dest1','volumes/vbk_a.tar.zst.age',$2,1,now()),
              ('vbk_b','vol_gone','vbteam',$1,'ctr_gone','data','ctr_gone','manual','DONE','dest1','volumes/vbk_b.tar.zst.age',$2,1,now())`,
      [CELL, SHA]
    )
    const after = await call('GET', '/api/v1/backups/volumes')
    const app1 = after.body.data.volumes.find((v: any) => v.volumeId === 'vol_app')
    expect(app1).toMatchObject({ deleted: true, purged: true })
    expect(app1.lastSuccessAt).toBeTruthy()
    const gone = after.body.data.volumes.find((v: any) => v.volumeId === 'vol_gone')
    expect(gone).toMatchObject({ deleted: true, containerName: 'ctr_gone', name: 'data' })
  })

  it('bounds the orphan-archive listing instead of returning every archive ever taken', async () => {
    const marker = `orphan-${Date.now()}-${Math.floor(Math.random() * 1e6)}`
    const orphanCount = 2100
    // Volumes whose row is gone entirely are listed from their denormalised
    // backup rows. More of them than the volume-list cap must not grow the
    // response (or the scan) past that cap.
    await pool.query(
      `insert into plane_volume_backups
         (id, volume_id, team_id, cluster_id, container_id, volume_name, container_name,
          kind, status, destination_id, object_key, sha256, bytes, finished_at)
       select 'vbko_' || $2 || '_' || n, 'volo_' || $2 || '_' || n, 'vbteam', $1,
              'ctro_' || n, 'data', $2, 'manual', 'DONE', 'dest1',
              'volumes/vbko_' || $2 || '_' || n || '.tar.zst.age', $3, 1, now()
         from generate_series(1, $4) n`,
      [CELL, marker, SHA, orphanCount]
    )
    try {
      const res = await call('GET', '/api/v1/backups/volumes')
      expect(res.status).toBe(200)
      const orphans = res.body.data.volumes.filter((v: any) => v.containerName === marker)
      expect(orphans).toHaveLength(2000)
      expect(orphans[0].lastSuccessAt).toBeTruthy()
    } finally {
      await pool.query('delete from plane_volume_backups where container_name=$1', [marker])
    }
  })

  it('sets and deletes batch policies', async () => {
    const both = await call('PUT', '/api/v1/backups/volumes/policies', {
      volumeIds: ['vol_pg'],
      enabled: true,
      intervalHours: 6,
      dailyAtUtc: 3,
      retentionCount: 7,
      retentionDays: 0,
    })
    expect(both.status).toBe(400)
    const missing = await call('PUT', '/api/v1/backups/volumes/policies', {
      volumeIds: ['vol_pg', 'vol_nope'],
      enabled: true,
      dailyAtUtc: 3,
      retentionCount: 7,
      retentionDays: 0,
    })
    expect(missing.status).toBe(404)
    const badDest = await call('PUT', '/api/v1/backups/volumes/policies', {
      volumeIds: ['vol_pg'],
      enabled: true,
      dailyAtUtc: 3,
      retentionCount: 7,
      retentionDays: 0,
      destinationId: 'nope',
    })
    expect(badDest.status).toBe(400)
    const ok = await call('PUT', '/api/v1/backups/volumes/policies', {
      volumeIds: ['vol_pg', 'vol_app'],
      enabled: true,
      dailyAtUtc: 3,
      retentionCount: 3,
      retentionDays: 14,
      destinationId: 'dest1',
    })
    expect(ok.status).toBe(200)
    expect(ok.body.data.policies.vol_pg).toMatchObject({
      stopContainer: true,
      dailyAtUtc: 3,
      intervalHours: null,
      retentionCount: 3,
      retentionDays: 14,
      destinationId: 'dest1',
      updatedBy: 'admin:master',
    })
    expect(ok.body.data.policies.vol_app.stopContainer).toBe(false)
    const next = new Date(ok.body.data.policies.vol_pg.nextRunAt)
    expect(next.getUTCHours()).toBe(3)
    expect(next.getTime()).toBeGreaterThan(Date.now())

    const disabled = await call('PUT', '/api/v1/backups/volumes/policies', {
      volumeIds: ['vol_app'],
      enabled: false,
      intervalHours: 12,
      stopContainer: true,
      retentionCount: 2,
      retentionDays: 0,
    })
    expect(disabled.body.data.policies.vol_app).toMatchObject({
      enabled: false,
      nextRunAt: null,
      stopContainer: true,
    })

    const del = await call('DELETE', '/api/v1/backups/volumes/policies', { volumeIds: ['vol_app'] })
    expect(del.body.data.deleted).toBe(1)
    const list = await call('GET', '/api/v1/backups/volumes')
    expect(list.body.data.volumes.find((v: any) => v.volumeId === 'vol_app').policy).toBeNull()
    expect(list.body.data.volumes.find((v: any) => v.volumeId === 'vol_pg').policy.enabled).toBe(
      true
    )
    const { rows } = await pool.query(
      `select action from plane_audit_events where action like 'backup.volume_policy.%'`
    )
    expect(rows.map((r) => r.action)).toEqual(
      expect.arrayContaining(['backup.volume_policy.set', 'backup.volume_policy.delete'])
    )
  })

  it('refuses run-now with typed 409s', async () => {
    const noEnc = await call('POST', '/api/v1/backups/volumes/vol_pg/run', undefined, json, bare)
    expect(noEnc.status).toBe(409)
    expect(noEnc.body.error.code).toBe('OF_VOLUME_BACKUP_NO_ENCRYPTION')

    await seedVolume({ containerId: 'ctr_other', volumeId: 'vol_other', cell: OTHER_CELL })
    const noCap = await call('POST', '/api/v1/backups/volumes/vol_other/run')
    expect(noCap.status).toBe(409)
    expect(noCap.body.error.code).toBe('OF_CELL_CAPABILITY_MISSING')

    expect((await call('POST', '/api/v1/backups/volumes/vol_missing/run')).status).toBe(404)
    expect((await call('POST', '/api/v1/backups/volumes/BAD/run')).status).toBe(400)

    const first = await call('POST', '/api/v1/backups/volumes/vol_pg/run')
    expect(first.status).toBe(202)
    expect(first.body.data.backup).toMatchObject({ status: 'PENDING', kind: 'manual' })
    const busy = await call('POST', '/api/v1/backups/volumes/vol_pg/run')
    expect(busy.status).toBe(409)
    expect(busy.body.error.code).toBe('OF_VOLUME_BACKUP_BUSY')

    await seedVolume({ containerId: 'ctr_stopped', volumeId: 'vol_stopped' })
    await pool.query(
      `update plane_containers set status='STOPPED' where container_id='ctr_stopped'`
    )
    const stopped = await call('POST', '/api/v1/backups/volumes/vol_stopped/run')
    expect(stopped.status).toBe(409)
    expect(stopped.body.error.code).toBe('OF_CELL_CAPABILITY_MISSING')
    expect(stopped.body.error.message).toContain('stopped containers')
    expect(stopped.body.error.message).toContain('containerStoppedVolumeArchive')
    const notMinted = await pool.query(
      `select
         (select count(*)::int from plane_volume_backups where volume_id='vol_stopped') as backups,
         (select count(*)::int from plane_cell_ops where resource_key='vol_stopped') as ops`
    )
    expect(notMinted.rows[0]).toEqual({ backups: 0, ops: 0 })

    await pool.query(
      `update plane_cells set capabilities=capabilities || '{"containerStoppedVolumeArchive":true}'::jsonb
        where cell_id=$1`,
      [CELL]
    )
    try {
      const allowed = await call('POST', '/api/v1/backups/volumes/vol_stopped/run')
      expect(allowed.status).toBe(202)
      expect(allowed.body.data.backup).toMatchObject({ status: 'PENDING', kind: 'manual' })
    } finally {
      await pool.query(
        `update plane_cells set capabilities=capabilities - 'containerStoppedVolumeArchive'
          where cell_id=$1`,
        [CELL]
      )
    }

    await pool.query(`update plane_backup_destinations set enabled=false`)
    const noDest = await call('POST', '/api/v1/backups/volumes/vol_app/run')
    expect(noDest.status).toBe(409)
    expect(noDest.body.error.code).toBe('OF_VOLUME_BACKUP_NO_DESTINATION')

    const { rows } = await pool.query(
      `select outcome from plane_audit_events where action='backup.volume.run' order by id`
    )
    expect(rows.map((r) => r.outcome)).toEqual(expect.arrayContaining(['success', 'failed']))
  })

  it('runs the cell upload channel end to end and verifies the DONE ack', async () => {
    const run = await call('POST', '/api/v1/backups/volumes/vol_pg/run', { stopContainer: false })
    expect(run.status).toBe(202)
    const op = await pendingOp('vol_pg')
    expect(op.payload).toEqual({
      backupId: run.body.data.backup.id,
      tenant: 'vbteam',
      containerId: 'ctr_pg',
      volumeId: 'vol_pg',
      mountPath: '/var/lib/data',
      stopContainer: false,
      recipients: [RECIPIENT],
      compression: 'zstd',
      partSizeBytes: 64 * 1024 * 1024,
    })
    expect(JSON.stringify(op.payload)).not.toMatch(/http|secret|AKID/)

    const pulled = await call(
      'GET',
      `/api/internal/clusters/${CELL}/of/cell-ops`,
      undefined,
      cellHeaders
    )
    const delivered = pulled.body.data.ops.find((o: any) => o.id === op.id)
    expect(delivered.kind).toBe('CONTAINER_VOLUME_BACKUP')
    expect(delivered.expiresAt).toBeGreaterThan(Date.now() / 1000 + 5 * 3600)
    const { rows: running } = await pool.query(
      `select status from plane_volume_backups where op_id=$1`,
      [op.id]
    )
    expect(running[0].status).toBe('RUNNING')

    // Another cell cannot touch this op; the wrong token cannot either.
    const foreign = await call('POST', cellPath(op.id, 'start', OTHER_CELL), START, {
      authorization: `Bearer ${OTHER_TOKEN}`,
    })
    expect(foreign.status).toBe(404)
    expect(
      (
        await call('POST', cellPath(op.id, 'start'), START, {
          authorization: `Bearer ${OTHER_TOKEN}`,
        })
      ).status
    ).toBe(401)
    expect((await call('POST', cellPath(op.id, 'parts/1'), {}, cellHeaders)).status).toBe(409)

    const start = await call('POST', cellPath(op.id, 'start'), START, cellHeaders)
    expect(start.status).toBe(200)
    expect(start.body.data.objectKey).toMatch(
      new RegExp(`^ofb/volumes/vbteam/vol_pg/.+-${run.body.data.backup.id}\\.tar\\.zst\\.age$`)
    )
    // The start body must match the op's part size: 10 bytes is one part.
    const wrongParts = await call(
      'POST',
      cellPath(op.id, 'start'),
      { ...START, parts: 2 },
      cellHeaders
    )
    expect(wrongParts.status).toBe(400)
    expect(
      (await call('POST', cellPath(op.id, 'start'), { ...START, extra: 1 }, cellHeaders)).status
    ).toBe(400)
    // A controller restart loses the in-flight upload and starts over: the
    // second start replaces the first upload and aborts it on S3.
    const firstUpload = (
      await pool.query(`select upload_id from plane_volume_backups where op_id=$1`, [op.id])
    ).rows[0].upload_id
    s3Calls.length = 0
    const again = await call('POST', cellPath(op.id, 'start'), START, cellHeaders)
    expect(again.status).toBe(200)
    expect(s3Calls.filter((c) => c.method === 'POST' && c.query.includes('uploads'))).toHaveLength(
      1
    )
    expect(s3Calls).toContainEqual(
      expect.objectContaining({ method: 'DELETE', query: `?uploadId=${firstUpload}` })
    )
    const { rows: replaced } = await pool.query(
      `select upload_id, object_key from plane_volume_backups where op_id=$1`,
      [op.id]
    )
    expect(replaced[0].upload_id).not.toBe(firstUpload)
    expect(replaced[0].object_key).toBe(again.body.data.objectKey)

    expect((await call('POST', cellPath(op.id, 'parts/0'), {}, cellHeaders)).status).toBe(400)
    const part = await call('POST', cellPath(op.id, 'parts/1'), {}, cellHeaders)
    expect(part.status).toBe(200)
    expect(part.body.data.method).toBe('PUT')
    const partUrl = new URL(part.body.data.url)
    expect(partUrl.searchParams.get('partNumber')).toBe('1')
    expect(partUrl.searchParams.get('X-Amz-Expires')).toBe('900')

    const uploaded = await uploadParts(op, [Buffer.alloc(10, 0x61)])
    const unordered = await call(
      'POST',
      cellPath(op.id, 'complete'),
      {
        parts: [
          { n: 2, etag: uploaded[0]!.etag },
          { n: 1, etag: uploaded[0]!.etag },
        ],
        bytes: 10,
        sha256: SHA,
      },
      cellHeaders
    )
    expect(unordered.status).toBe(400)
    const complete = await call(
      'POST',
      cellPath(op.id, 'complete'),
      { parts: uploaded, bytes: 10, sha256: SHA },
      cellHeaders
    )
    expect(complete.status).toBe(200)
    const repeat = await call(
      'POST',
      cellPath(op.id, 'complete'),
      { parts: uploaded, bytes: 10, sha256: SHA },
      cellHeaders
    )
    expect(repeat.status).toBe(200)
    const conflict = await call(
      'POST',
      cellPath(op.id, 'complete'),
      { parts: uploaded, bytes: 11, sha256: SHA },
      cellHeaders
    )
    expect(conflict.status).toBe(409)

    // A DONE that disagrees with the completed upload is malformed.
    const lie = await ack(op.seq, 'DONE', {
      bytes: 999,
      sha256: SHA,
      stoppedContainer: false,
      durationMs: 5,
    })
    expect(lie.body.data).toEqual({ acked: 0, malformed: 1 })
    const shapeless = await ack(op.seq, 'DONE', { bytes: 10 })
    expect(shapeless.body.data).toEqual({ acked: 0, malformed: 1 })
    const good = await ack(op.seq, 'DONE', {
      bytes: 10,
      sha256: SHA,
      stoppedContainer: false,
      durationMs: 1234,
    })
    expect(good.body.data).toEqual({ acked: 1, malformed: 0 })

    const history = await call('GET', '/api/v1/backups/volumes/vol_pg/history')
    expect(history.status).toBe(200)
    const [done] = history.body.data.backups
    expect(done).toMatchObject({
      status: 'DONE',
      bytes: 10,
      sha256: SHA,
      stoppedContainer: false,
      objectKey: again.body.data.objectKey,
    })
    expect(done.downloadUrl).toContain('X-Amz-Signature=')
    expect((await call('GET', '/api/v1/backups/volumes/vol_nothing/history')).status).toBe(404)
    // Once finished the op channel is closed.
    expect((await call('POST', cellPath(op.id, 'start'), START, cellHeaders)).status).toBe(409)

    const { rows: audit } = await pool.query(
      `select action, actor_kind from plane_audit_events where resource_id=$1 order by id`,
      [run.body.data.backup.id]
    )
    expect(audit.map((r) => r.action)).toEqual([
      'backup.volume.upload_start',
      'backup.volume.upload_start', // the replacing re-start
      'backup.volume.upload_complete',
      'backup.volume.done',
    ])
    expect(audit.every((r) => r.actor_kind === 'cell')).toBe(true)
    const { rows: reads } = await pool.query(
      `select 1 from plane_audit_events where action='backup.volume.history'`
    )
    expect(reads.length).toBeGreaterThan(0)
  })

  it('serves history downloads and restore URLs from the archive recorded location', async () => {
    const backup = await completedBackup()
    const original = new URL(backup.downloadUrl)
    expect(original.pathname.startsWith('/bk/')).toBe(true)
    expect(original.pathname.endsWith(`/${backup.objectKey}`)).toBe(true)
    expect(original.searchParams.get('X-Amz-Credential')).toMatch(/^AKID\//)

    const prepared = await call(
      'POST',
      `/api/v1/backups/volumes/vol_pg/backups/${backup.id}/restore`,
      { recipientPublicKey: RECIPIENT }
    )
    expect(prepared.status).toBe(202)
    const op = await pendingRestoreOp('vol_pg', 'prepare')
    const restoreDownload = () =>
      call(
        'POST',
        `/api/internal/clusters/${CELL}/of/volume-restores/${op.id}/download-url`,
        {},
        cellHeaders
      )
    const historyFor = async () =>
      (await call('GET', '/api/v1/backups/volumes/vol_pg/history')).body.data.backups.find(
        (b: any) => b.id === backup.id
      ) as any

    // A same-endpoint bucket change keeps signing the recorded bucket. The
    // new bucket may hold a different object with the same key; it must stay
    // unreachable through this backup's URL.
    expect(
      (await call('PATCH', '/api/v1/backup-destinations/dest1', { bucket: 'new-store' })).status
    ).toBe(200)
    let row = await historyFor()
    let url = new URL(row.downloadUrl)
    expect(url.pathname).toBe(original.pathname)
    let download = await restoreDownload()
    expect(download.status).toBe(200)
    expect(new URL(download.body.data.url).pathname).toBe(original.pathname)

    // Rotating credentials changes the signer, not the recorded location.
    expect(
      (
        await call('PATCH', '/api/v1/backup-destinations/dest1', {
          accessKey: 'AKID-rotated',
          secretKey: 'secret-rotated',
        })
      ).status
    ).toBe(200)
    row = await historyFor()
    url = new URL(row.downloadUrl)
    expect(url.pathname).toBe(original.pathname)
    expect(url.searchParams.get('X-Amz-Credential')).toMatch(/^AKID-rotated\//)
    download = await restoreDownload()
    expect(download.status).toBe(200)
    expect(new URL(download.body.data.url).pathname).toBe(original.pathname)
    expect(new URL(download.body.data.url).searchParams.get('X-Amz-Credential')).toMatch(
      /^AKID-rotated\//
    )

    // A changed endpoint cannot establish the recorded location: fail closed
    // instead of signing through the live destination.
    expect(
      (
        await call('PATCH', '/api/v1/backup-destinations/dest1', {
          endpoint: 'https://changed-s3.example',
        })
      ).status
    ).toBe(200)
    expect((await historyFor()).downloadUrl).toBeNull()
    download = await restoreDownload()
    expect(download.status).toBe(409)
    expect(download.body.error.code).toBe('OF_VOLUME_RESTORE_NO_DESTINATION')

    // A missing destination row is likewise an explicit unavailable state.
    expect((await call('DELETE', '/api/v1/backup-destinations/dest1')).status).toBe(200)
    expect((await historyFor()).downloadUrl).toBeNull()
    download = await restoreDownload()
    expect(download.status).toBe(409)
    expect(download.body.error.code).toBe('OF_VOLUME_RESTORE_NO_DESTINATION')
  })

  it('keeps legacy backups without a recorded location on the live destination', async () => {
    await pool.query(
      `insert into plane_volume_backups
         (id, volume_id, team_id, cluster_id, container_id, kind, status, destination_id,
          object_key, bytes, sha256, finished_at)
       values ('vbk_legacy','vol_pg','vbteam',$1,'ctr_pg','manual','DONE','dest1',
               'ofb/volumes/vbk_legacy',10,$2,now())`,
      [CELL, SHA]
    )
    const historyUrl = async () => {
      const history = await call('GET', '/api/v1/backups/volumes/vol_pg/history')
      const row = history.body.data.backups.find((b: any) => b.id === 'vbk_legacy')
      return row.downloadUrl ? new URL(row.downloadUrl) : null
    }
    expect((await historyUrl())?.pathname).toBe('/bk/ofb/volumes/vbk_legacy')

    // Without a snapshot, the legacy row follows the live destination row.
    await call('PATCH', '/api/v1/backup-destinations/dest1', {
      bucket: 'new-store',
      accessKey: 'AKID-rotated',
    })
    expect((await historyUrl())?.pathname).toBe('/new-store/ofb/volumes/vbk_legacy')

    const prepared = await call(
      'POST',
      '/api/v1/backups/volumes/vol_pg/backups/vbk_legacy/restore',
      { recipientPublicKey: RECIPIENT }
    )
    expect(prepared.status).toBe(202)
    const op = await pendingRestoreOp('vol_pg', 'prepare')
    const download = await call(
      'POST',
      `/api/internal/clusters/${CELL}/of/volume-restores/${op.id}/download-url`,
      {},
      cellHeaders
    )
    expect(download.status).toBe(200)
    expect(new URL(download.body.data.url).pathname).toBe('/new-store/ofb/volumes/vbk_legacy')
  })

  it('rejects completions that drift from the start declaration or the real object', async () => {
    await call('POST', '/api/v1/backups/volumes/vol_pg/run', { stopContainer: false })
    const op = await pendingOp('vol_pg')
    expect((await call('POST', cellPath(op.id, 'start'), START, cellHeaders)).status).toBe(200)
    const uploaded = await uploadParts(op, [Buffer.alloc(10, 0x61)])

    // Drifting bytes/sha256/part-count from the start declaration: refused
    // before anything is recorded.
    for (const drift of [
      { parts: uploaded, bytes: 11, sha256: SHA },
      { parts: uploaded, bytes: 10, sha256: SHA.replace(/^./, SHA[0] === 'a' ? 'b' : 'a') },
      {
        parts: [...uploaded, { n: 2, etag: uploaded[0]!.etag }],
        bytes: 10,
        sha256: SHA,
      },
    ]) {
      const res = await call('POST', cellPath(op.id, 'complete'), drift, cellHeaders)
      expect(res.status).toBe(409)
      expect(res.body.error.code).toBe('OF_VOLUME_BACKUP_DECLARATION')
    }

    // The honest completion still lands afterwards — the refusals are
    // pre-flight and leave the upload alive.
    expect(
      (
        await call(
          'POST',
          cellPath(op.id, 'complete'),
          { parts: uploaded, bytes: 10, sha256: SHA },
          cellHeaders
        )
      ).status
    ).toBe(200)
    const done = await ack(op.seq, 'DONE', {
      bytes: 10,
      sha256: SHA,
      stoppedContainer: false,
      durationMs: 5,
    })
    expect(done.body.data).toEqual({ acked: 1, malformed: 0 })
  })

  it('measures the completed object independently and deletes it on mismatch', async () => {
    await call('POST', '/api/v1/backups/volumes/vol_pg/run', { stopContainer: false })
    const op = await pendingOp('vol_pg')
    // The cell declares 10 bytes but uploads only 3: a compromised cell
    // marking a short/corrupt object DONE. The completion chain itself is
    // consistent — everything S3 validated agrees — yet the object does not
    // measure up to the declaration.
    expect((await call('POST', cellPath(op.id, 'start'), START, cellHeaders)).status).toBe(200)
    const short = await uploadParts(op, [Buffer.alloc(3, 0x61)])
    // completion itself must still be structurally consistent, so the size
    // lie is only visible to the independent measurement. Use the declared
    // values in the completion body.
    const objectKey = (
      await pool.query(`select object_key from plane_volume_backups where op_id=$1`, [op.id])
    ).rows[0].object_key
    expect(objectKey).toBeTruthy()
    // lie through a doctored part set: claim the short upload is the whole.
    // The mock assembles exactly 3 bytes, so HEAD reports 3 != 10.
    const res = await call(
      'POST',
      cellPath(op.id, 'complete'),
      { parts: short, bytes: 10, sha256: SHA },
      cellHeaders
    )
    expect(res.status).toBe(502)
    expect(res.body.error.code).toBe('OF_VOLUME_BACKUP_SIZE')
    // The size verdict short-circuits: the object is not read back.
    expect(s3Calls.filter((c) => c.method === 'GET')).toHaveLength(0)
    // Nothing was recorded, and the bad object is gone rather than awaiting
    // a retry that completes over it.
    const { rows } = await pool.query(
      `select upload_completed_at, bytes from plane_volume_backups where op_id=$1`,
      [op.id]
    )
    expect(rows[0].upload_completed_at).toBeNull()
    expect(rows[0].bytes).toBeNull()
    // The mock assembled exactly the short bytes; after the plane's cleanup
    // delete the object is gone entirely.
    expect(s3Objects.has('/' + objectKey)).toBe(false)
    // The op cannot be acked DONE either — nothing completable exists.
    const done = await ack(op.seq, 'DONE', {
      bytes: 10,
      sha256: SHA,
      stoppedContainer: false,
      durationMs: 5,
    })
    expect(done.body.data).toEqual({ acked: 0, malformed: 1 })
  })

  it('rejects same-size content that does not match the declared digest', async () => {
    await call('POST', '/api/v1/backups/volumes/vol_pg/run', { stopContainer: false })
    const op = await pendingOp('vol_pg')
    // START declares the digest of ten 0x61 bytes; the upload stores ten
    // 0x62 bytes instead. Size and part ETags are internally consistent —
    // only hashing the stored object exposes the substitution.
    expect((await call('POST', cellPath(op.id, 'start'), START, cellHeaders)).status).toBe(200)
    const uploaded = await uploadParts(op, [Buffer.alloc(10, 0x62)])
    const objectKey = (
      await pool.query(`select object_key from plane_volume_backups where op_id=$1`, [op.id])
    ).rows[0].object_key
    const res = await call(
      'POST',
      cellPath(op.id, 'complete'),
      { parts: uploaded, bytes: 10, sha256: SHA },
      cellHeaders
    )
    expect(res.status).toBe(502)
    expect(res.body.error.code).toBe('OF_VOLUME_BACKUP_SHA256_MISMATCH')
    const { rows } = await pool.query(
      `select upload_completed_at, bytes, sha256 from plane_volume_backups where op_id=$1`,
      [op.id]
    )
    expect(rows[0].upload_completed_at).toBeNull()
    expect(rows[0].bytes).toBeNull()
    expect(rows[0].sha256).toBeNull()
    expect(s3Objects.has('/' + objectKey)).toBe(false)
    const done = await ack(op.seq, 'DONE', {
      bytes: 10,
      sha256: SHA,
      stoppedContainer: false,
      durationMs: 5,
    })
    expect(done.body.data).toEqual({ acked: 0, malformed: 1 })
  })

  it('re-measures the object when a completion is replayed', async () => {
    await call('POST', '/api/v1/backups/volumes/vol_pg/run', { stopContainer: false })
    const op = await pendingOp('vol_pg')
    expect((await call('POST', cellPath(op.id, 'start'), START, cellHeaders)).status).toBe(200)
    const uploaded = await uploadParts(op, [Buffer.alloc(10, 0x61)])
    const completeBody = { parts: uploaded, bytes: 10, sha256: SHA }
    expect(
      (await call('POST', cellPath(op.id, 'complete'), completeBody, cellHeaders)).status
    ).toBe(200)
    const objectKey = (
      await pool.query(`select object_key from plane_volume_backups where op_id=$1`, [op.id])
    ).rows[0].object_key
    // Replace the stored bytes with a same-size different payload; the
    // recorded size and ETag still line up, the digest does not.
    s3Objects.get('/' + objectKey)!.bytes = Buffer.alloc(10, 0x62)
    const replay = await call('POST', cellPath(op.id, 'complete'), completeBody, cellHeaders)
    expect(replay.status).toBe(502)
    expect(replay.body.error.code).toBe('OF_VOLUME_BACKUP_SHA256_MISMATCH')
    expect(s3Objects.has('/' + objectKey)).toBe(false)
    const { rows } = await pool.query(
      `select upload_completed_at, bytes, sha256 from plane_volume_backups where op_id=$1`,
      [op.id]
    )
    expect(rows[0]).toMatchObject({ upload_completed_at: null, bytes: null, sha256: null })
    const done = await ack(op.seq, 'DONE', {
      bytes: 10,
      sha256: SHA,
      stoppedContainer: false,
      durationMs: 5,
    })
    expect(done.body.data).toEqual({ acked: 0, malformed: 1 })
  })

  it('keeps completed objects whose ETags are not md5s (SSE-KMS buckets)', async () => {
    s3OpaqueEtags = true
    await call('POST', '/api/v1/backups/volumes/vol_pg/run', { stopContainer: false })
    const op = await pendingOp('vol_pg')
    expect((await call('POST', cellPath(op.id, 'start'), START, cellHeaders)).status).toBe(200)
    const uploaded = await uploadParts(op, [Buffer.alloc(10, 0x61)])
    expect(uploaded[0]!.etag).toMatch(/^"kms-/)
    const res = await call(
      'POST',
      cellPath(op.id, 'complete'),
      { parts: uploaded, bytes: 10, sha256: SHA },
      cellHeaders
    )
    expect(res.status).toBe(200)
    expect(s3Objects.has('/' + res.body.data.objectKey)).toBe(true)
    const done = await ack(op.seq, 'DONE', {
      bytes: 10,
      sha256: SHA,
      stoppedContainer: false,
      durationMs: 5,
    })
    expect(done.body.data).toEqual({ acked: 1, malformed: 0 })
  })

  it('keeps the object on a transient HEAD failure and completes on retry', async () => {
    await call('POST', '/api/v1/backups/volumes/vol_pg/run', { stopContainer: false })
    const op = await pendingOp('vol_pg')
    expect((await call('POST', cellPath(op.id, 'start'), START, cellHeaders)).status).toBe(200)
    const uploaded = await uploadParts(op, [Buffer.alloc(10, 0x61)])
    const objectKey = (
      await pool.query(`select object_key from plane_volume_backups where op_id=$1`, [op.id])
    ).rows[0].object_key
    s3HeadFailures = 1
    const first = await call(
      'POST',
      cellPath(op.id, 'complete'),
      { parts: uploaded, bytes: 10, sha256: SHA },
      cellHeaders
    )
    expect(first.status).toBe(502)
    expect(first.body.error.code).toBe('OF_VOLUME_BACKUP_S3')
    expect(s3Objects.has('/' + objectKey)).toBe(true)
    // The upload is already completed, so the retry's CompleteMultipartUpload
    // answers NoSuchUpload; the plane measures the existing object instead.
    const retry = await call(
      'POST',
      cellPath(op.id, 'complete'),
      { parts: uploaded, bytes: 10, sha256: SHA },
      cellHeaders
    )
    expect(retry.status).toBe(200)
    expect(s3Objects.has('/' + objectKey)).toBe(true)
  })

  it('rejects and deletes an object whose md5 ETag does not match the parts', async () => {
    s3WrongEtag = true
    await call('POST', '/api/v1/backups/volumes/vol_pg/run', { stopContainer: false })
    const op = await pendingOp('vol_pg')
    expect((await call('POST', cellPath(op.id, 'start'), START, cellHeaders)).status).toBe(200)
    const uploaded = await uploadParts(op, [Buffer.alloc(10, 0x61)])
    const objectKey = (
      await pool.query(`select object_key from plane_volume_backups where op_id=$1`, [op.id])
    ).rows[0].object_key
    const res = await call(
      'POST',
      cellPath(op.id, 'complete'),
      { parts: uploaded, bytes: 10, sha256: SHA },
      cellHeaders
    )
    expect(res.status).toBe(502)
    expect(res.body.error.code).toBe('OF_VOLUME_BACKUP_ETAG_MISMATCH')
    expect(s3Objects.has('/' + objectKey)).toBe(false)
    const { rows } = await pool.query(
      `select upload_completed_at from plane_volume_backups where op_id=$1`,
      [op.id]
    )
    expect(rows[0].upload_completed_at).toBeNull()
  })

  it('refuses start, parts and complete the moment the destination is disabled (#925)', async () => {
    const run = await call('POST', '/api/v1/backups/volumes/vol_pg/run', { stopContainer: false })
    expect(run.status).toBe(202)
    const op = await pendingOp('vol_pg')

    // The mint-time gate passed: the destination was enabled when the op was
    // created, and start succeeds while it still is.
    const start = await call('POST', cellPath(op.id, 'start'), START, cellHeaders)
    expect(start.status).toBe(200)

    // The operator disables the destination mid-flight.
    await pool.query(`update plane_backup_destinations set enabled=false where id='dest1'`)

    // Every further channel operation fails closed — no fresh part URLs are
    // minted against a destination the operator withdrew.
    const part = await call('POST', cellPath(op.id, 'parts/1'), {}, cellHeaders)
    expect(part.status).toBe(409)
    expect(part.body.error.code).toBe('OF_VOLUME_BACKUP_DESTINATION_DISABLED')
    const restart = await call('POST', cellPath(op.id, 'start'), START, cellHeaders)
    expect(restart.status).toBe(409)
    expect(restart.body.error.code).toBe('OF_VOLUME_BACKUP_DESTINATION_DISABLED')
    const complete = await call(
      'POST',
      cellPath(op.id, 'complete'),
      {
        parts: [{ n: 1, etag: 'tag' }],
        bytes: 10,
        sha256: '0'.repeat(64),
      },
      cellHeaders
    )
    expect(complete.status).toBe(409)
    expect(complete.body.error.code).toBe('OF_VOLUME_BACKUP_DESTINATION_DISABLED')

    // Re-enabling resumes the channel for the same upload.
    await pool.query(`update plane_backup_destinations set enabled=true where id='dest1'`)
    expect((await call('POST', cellPath(op.id, 'parts/1'), {}, cellHeaders)).status).toBe(200)

    // Suites in this file share one database: drop the unfinished backup so
    // later tests counting host-change backups see their volumes alone.
    await pool.query(`delete from plane_volume_backups where op_id=$1`, [op.id])
    await pool.query(`delete from plane_cell_ops where id=$1`, [op.id])
  })

  it('accepts the OpenFlare runtime wire fixtures through the real handlers', async () => {
    const fixtureStart = await wireFixture('volume-backup-start-body.json')
    const completeBody = await wireFixture('volume-backup-complete-body.json')
    const doneAck = await wireFixture('volume-backup-ack-done.json')
    const failedAck = await wireFixture('volume-backup-ack-failed.json')
    // The fixture digest is a shape sample; the bytes uploaded below are
    // real, so declarations carry the digest of those bytes.
    const wirePartBytes = [
      Buffer.alloc(WIRE_PART_BYTES, 0x61),
      Buffer.alloc(WIRE_PART_BYTES, 0x62),
      Buffer.alloc(WIRE_PART_BYTES, 0x63),
    ]
    const wireSha = createHash('sha256').update(Buffer.concat(wirePartBytes)).digest('hex')
    const startBody = { ...fixtureStart, sha256: wireSha }
    const doneResult = { ...doneAck.result, sha256: wireSha }

    await call('POST', '/api/v1/backups/volumes/vol_pg/run', { stopContainer: true })
    const op = await pendingOp('vol_pg')
    // The runtime fixtures were produced with the minimum 5 MiB part size
    // (15 MiB -> 3 parts); pin the op to it so `parts` is checked for real.
    await pool.query(
      `update plane_cell_ops set payload = jsonb_set(payload, '{partSizeBytes}', $2::jsonb) where id=$1`,
      [op.id, String(WIRE_PART_BYTES)]
    )
    const start = await call('POST', cellPath(op.id, 'start'), startBody, cellHeaders)
    expect(start.status).toBe(200)
    expect(start.body.data.partSizeBytes).toBe(WIRE_PART_BYTES)
    // Upload real bytes through the presigned flow, then swap the validated
    // ETags into the fixture-shaped completion body: the wire shape under
    // test is the fixture's, while the object the plane verifies is real.
    const realParts = await uploadParts(op, wirePartBytes)
    const completedBody = {
      ...completeBody,
      sha256: wireSha,
      parts: completeBody.parts.map((p: any, index: number) => ({
        ...p,
        etag: realParts[index]!.etag,
      })),
    }

    s3Calls.length = 0
    const complete = await call('POST', cellPath(op.id, 'complete'), completedBody, cellHeaders)
    expect(complete.status).toBe(200)
    // ETags reach S3 exactly as the runtime echoed them, quotes included.
    const [completeCall] = s3Calls.filter(
      (c) => c.method === 'POST' && c.query.includes('uploadId')
    )
    for (const p of completedBody.parts) {
      expect(completeCall!.body).toContain(
        `<Part><PartNumber>${p.n}</PartNumber><ETag>${p.etag}</ETag></Part>`
      )
    }

    const done = await ack(op.seq, doneAck.status, doneResult)
    expect(done.body.data).toEqual({ acked: 1, malformed: 0 })
    const history = await call('GET', '/api/v1/backups/volumes/vol_pg/history')
    expect(history.body.data.backups[0]).toMatchObject({
      status: 'DONE',
      bytes: doneResult.bytes,
      sha256: doneResult.sha256,
      stoppedContainer: true,
    })

    await call('POST', '/api/v1/backups/volumes/vol_app/run')
    const op2 = await pendingOp('vol_app')
    await call('POST', cellPath(op2.id, 'start'), START, cellHeaders)
    expect((await call('POST', cellPath(op2.id, 'abort'), {}, cellHeaders)).status).toBe(200)
    const failed = await ack(op2.seq, failedAck.status, undefined, failedAck.error)
    expect(failed.body.data).toEqual({ acked: 1, malformed: 0 })
    const h2 = await call('GET', '/api/v1/backups/volumes/vol_app/history')
    expect(h2.body.data.backups[0]).toMatchObject({
      status: 'FAILED',
      errorCode: 'E_VOLUME_BACKUP_UPLOAD',
      error: failedAck.error,
    })
  })

  it('records FAILED acks with their code and releases the upload', async () => {
    await call('POST', '/api/v1/backups/volumes/vol_app/run')
    const op = await pendingOp('vol_app')
    await call('POST', cellPath(op.id, 'start'), START, cellHeaders)
    const res = await ack(
      op.seq,
      'FAILED',
      { code: 'E_VOLUME_BACKUP_NO_SPACE', message: 'disk full' },
      'E_VOLUME_BACKUP_NO_SPACE: disk full'
    )
    expect(res.body.data.acked).toBe(1)
    const history = await call('GET', '/api/v1/backups/volumes/vol_app/history')
    expect(history.body.data.backups[0]).toMatchObject({
      status: 'FAILED',
      errorCode: 'E_VOLUME_BACKUP_NO_SPACE',
      error: 'E_VOLUME_BACKUP_NO_SPACE: disk full',
      downloadUrl: null,
    })
    expect(s3Calls.some((c) => c.method === 'DELETE' && c.query.startsWith('?uploadId='))).toBe(
      true
    )
    const { rows } = await pool.query(`select upload_id from plane_volume_backups where op_id=$1`, [
      op.id,
    ])
    expect(rows[0].upload_id).toBeNull()

    // result-only FAILED ack (no error string) still keeps the code.
    await call('POST', '/api/v1/backups/volumes/vol_app/run')
    const op2 = await pendingOp('vol_app')
    await ack(op2.seq, 'FAILED', { code: 'E_VOLUME_BACKUP_STOP', message: 'stop timed out' })
    const h2 = await call('GET', '/api/v1/backups/volumes/vol_app/history')
    expect(h2.body.data.backups[0].errorCode).toBe('E_VOLUME_BACKUP_STOP')
  })

  it('lets the cell abort, and surfaces S3 errors as 502', async () => {
    await call('POST', '/api/v1/backups/volumes/vol_app/run')
    const op = await pendingOp('vol_app')
    s3Fail = true
    const broken = await call('POST', cellPath(op.id, 'start'), START, cellHeaders)
    expect(broken.status).toBe(502)
    expect(broken.body.error.code).toBe('OF_VOLUME_BACKUP_S3')
    s3Fail = false
    await call('POST', cellPath(op.id, 'start'), START, cellHeaders)
    // The runtime aborts with an empty body, then acks FAILED with the code.
    const abort = await call('POST', cellPath(op.id, 'abort'), {}, cellHeaders)
    expect(abort.status).toBe(200)
    expect(s3Calls.some((c) => c.method === 'DELETE' && c.query.startsWith('?uploadId='))).toBe(
      true
    )
    const { rows } = await pool.query(
      `select status, error, upload_id, object_key from plane_volume_backups where op_id=$1`,
      [op.id]
    )
    expect(rows[0]).toMatchObject({
      status: 'RUNNING',
      error: null,
      upload_id: null,
      object_key: null,
    })
    const res = await ack(op.seq, 'FAILED', undefined, 'E_VOLUME_BACKUP_UPLOAD: part 2: HTTP 403')
    expect(res.body.data.acked).toBe(1)
    const history = await call('GET', '/api/v1/backups/volumes/vol_app/history')
    expect(history.body.data.backups[0]).toMatchObject({
      status: 'FAILED',
      errorCode: 'E_VOLUME_BACKUP_UPLOAD',
      error: 'E_VOLUME_BACKUP_UPLOAD: part 2: HTTP 403',
    })
  })

  it('schedules due policies and records refusals', async () => {
    await seedVolume({ containerId: 'ctr_other', volumeId: 'vol_other', cell: OTHER_CELL })
    await call('PUT', '/api/v1/backups/volumes/policies', {
      volumeIds: ['vol_pg', 'vol_other'],
      enabled: true,
      intervalHours: 6,
      retentionCount: 3,
      retentionDays: 0,
    })
    await pool.query(
      `update plane_volume_backup_policies set next_run_at=now() - interval '1 minute'`
    )
    const r = await scheduleDueVolumeBackups(deps())
    expect(r).toEqual({ scheduled: 1, refused: 1 })
    const { rows } = await pool.query(
      `select volume_id, status, kind, error from plane_volume_backups order by volume_id`
    )
    expect(rows).toEqual([
      expect.objectContaining({ volume_id: 'vol_other', status: 'FAILED', kind: 'scheduled' }),
      expect.objectContaining({ volume_id: 'vol_pg', status: 'PENDING', kind: 'scheduled' }),
    ])
    expect(rows[0].error).toMatch(/^OF_CELL_CAPABILITY_MISSING:/)
    const op = await pendingOp('vol_pg')
    expect(op.payload.stopContainer).toBe(true)
    const { rows: policies } = await pool.query(
      `select next_run_at from plane_volume_backup_policies`
    )
    for (const p of policies) expect(new Date(p.next_run_at).getTime()).toBeGreaterThan(Date.now())

    // A still-running backup is skipped silently, not failed.
    await pool.query(
      `update plane_volume_backup_policies set next_run_at=now() - interval '1 minute'`
    )
    // The busy volume is counted as refused but gets no new failed row; the
    // unsupported volume's refusal is recorded as a visible failed attempt.
    const busy = await scheduleDueVolumeBackups(deps())
    expect(busy).toEqual({ scheduled: 0, refused: 2 })
    const { rows: count } = await pool.query(
      `select count(*)::int as n from plane_volume_backups where volume_id='vol_pg'`
    )
    expect(count[0].n).toBe(1)
    const { rows: failedAttempts } = await pool.query(
      `select volume_id, status, error from plane_volume_backups
        where volume_id='vol_other' order by id`
    )
    expect(failedAttempts).toHaveLength(2)
    for (const attempt of failedAttempts) {
      expect(attempt).toMatchObject({ volume_id: 'vol_other', status: 'FAILED' })
      expect(attempt.error).toMatch(/^OF_CELL_CAPABILITY_MISSING:/)
    }
  })

  it('keeps scheduling the rest of the batch when one policy fails to enqueue', async () => {
    await call('PUT', '/api/v1/backups/volumes/policies', {
      volumeIds: ['vol_pg', 'vol_app'],
      enabled: true,
      intervalHours: 6,
      retentionCount: 3,
      retentionDays: 0,
    })
    // The failing policy is the oldest, so it heads every batch while due.
    await pool.query(
      `update plane_volume_backup_policies
          set next_run_at = case when volume_id='vol_pg' then now() - interval '2 minutes'
                                 else now() - interval '1 minute' end`
    )
    await pool.query(
      `create or replace function test_fail_vbk_insert() returns trigger language plpgsql as $$
       begin
         if new.volume_id = 'vol_pg' then
           raise exception 'injected volume backup insert failure';
         end if;
         return new;
       end $$`
    )
    await pool.query(
      `create trigger test_fail_vbk_insert before insert on plane_volume_backups
         for each row execute function test_fail_vbk_insert()`
    )
    try {
      await expect(scheduleDueVolumeBackups(deps())).rejects.toThrow(
        /injected volume backup insert failure/
      )
    } finally {
      await pool.query('drop trigger if exists test_fail_vbk_insert on plane_volume_backups')
      await pool.query('drop function if exists test_fail_vbk_insert()')
    }
    // The failed slot stays due; the policy behind it was still minted.
    const { rows: policies } = await pool.query(
      `select volume_id, next_run_at <= now() as due
         from plane_volume_backup_policies order by volume_id`
    )
    expect(policies).toEqual([
      { volume_id: 'vol_app', due: false },
      { volume_id: 'vol_pg', due: true },
    ])
    const { rows: backups } = await pool.query(
      `select volume_id, status, kind from plane_volume_backups order by volume_id`
    )
    expect(backups).toEqual([{ volume_id: 'vol_app', status: 'PENDING', kind: 'scheduled' }])
  })

  it('keeps a due slot retryable when enqueueing fails, and claims it once after recovery', async () => {
    // A failure on the backup insert also models a process stopping after
    // the policy advance would have run in the old split transactions.
    await call('PUT', '/api/v1/backups/volumes/policies', {
      volumeIds: ['vol_pg'],
      enabled: true,
      intervalHours: 6,
      retentionCount: 3,
      retentionDays: 0,
    })
    await pool.query(
      `update plane_volume_backup_policies set next_run_at=now() - interval '1 minute'`
    )
    await pool.query(
      `create or replace function test_fail_vbk_insert() returns trigger language plpgsql as $$
       begin
         raise exception 'injected volume backup insert failure';
       end $$`
    )
    await pool.query(
      `create trigger test_fail_vbk_insert before insert on plane_volume_backups
         for each row execute function test_fail_vbk_insert()`
    )
    try {
      await expect(scheduleDueVolumeBackups(deps())).rejects.toThrow(
        /injected volume backup insert failure/
      )
    } finally {
      await pool.query('drop trigger if exists test_fail_vbk_insert on plane_volume_backups')
      await pool.query('drop function if exists test_fail_vbk_insert()')
    }
    // The failed enqueue rolled back the policy advance: the slot is still
    // due and no backup row or op was left behind.
    const due = await pool.query(
      `select next_run_at <= now() as due from plane_volume_backup_policies where volume_id='vol_pg'`
    )
    expect(due.rows[0].due).toBe(true)
    const left = await pool.query(
      `select
         (select count(*)::int from plane_volume_backups where volume_id='vol_pg') as backups,
         (select count(*)::int from plane_cell_ops where kind='CONTAINER_VOLUME_BACKUP') as ops`
    )
    expect(left.rows[0]).toEqual({ backups: 0, ops: 0 })

    // Two scheduler replicas race for the recovered slot: only one claims
    // and mints it. A following sweep after the advance mints nothing.
    const results = await Promise.all([
      scheduleDueVolumeBackups(deps()),
      scheduleDueVolumeBackups(deps()),
    ])
    expect(results.reduce((n, r) => n + r.scheduled, 0)).toBe(1)
    expect(results.reduce((n, r) => n + r.refused, 0)).toBe(0)
    const again = await scheduleDueVolumeBackups(deps())
    expect(again).toEqual({ scheduled: 0, refused: 0 })
    const { rows: backups } = await pool.query(
      `select status, kind, op_id from plane_volume_backups where volume_id='vol_pg'`
    )
    expect(backups).toHaveLength(1)
    expect(backups[0]).toMatchObject({ status: 'PENDING', kind: 'scheduled' })
    expect(backups[0].op_id).toBeTruthy()
    const advanced = await pool.query(
      `select next_run_at > now() as advanced from plane_volume_backup_policies where volume_id='vol_pg'`
    )
    expect(advanced.rows[0].advanced).toBe(true)
  })

  it('prunes by count and age but never the newest successful backup', async () => {
    await call('PUT', '/api/v1/backups/volumes/policies', {
      volumeIds: ['vol_pg'],
      enabled: false,
      dailyAtUtc: 1,
      retentionCount: 2,
      retentionDays: 10,
    })
    const insert = (id: string, ageDays: number, status = 'DONE') =>
      pool.query(
        `insert into plane_volume_backups (id, volume_id, team_id, cluster_id, container_id, kind, status,
           destination_id, object_key, sha256, bytes, created_at)
         values ($1,'vol_pg','vbteam',$2,'ctr_pg','manual',$3,'dest1',$4,$5,1, now() - make_interval(days => $6))`,
        [id, CELL, status, `ofb/volumes/${id}`, SHA, ageDays]
      )
    await insert('vbk_1', 1)
    await insert('vbk_2', 2)
    await insert('vbk_3', 3) // beyond count 2
    await insert('vbk_f', 0, 'FAILED') // not a successful backup: ignored
    // A protected restore point is never pruned, even when count/age says it
    // is beyond the window. It still occupies a retention slot.
    const protect = await call('PUT', '/api/v1/backups/volumes/vol_pg/backups/vbk_3/protection', {
      protected: true,
    })
    expect(protect.status).toBe(200)
    expect(protect.body.data.backup).toMatchObject({
      id: 'vbk_3',
      protected: true,
      protectedBy: 'admin:master',
    })
    expect(await pruneVolumeBackups(deps())).toBe(0)
    expect(s3Calls.filter((c) => c.method === 'DELETE')).toHaveLength(0)
    await call('PUT', '/api/v1/backups/volumes/vol_pg/backups/vbk_3/protection', {
      protected: false,
    })
    const pruned = await pruneVolumeBackups(deps())
    expect(pruned).toBe(1)
    expect(s3Calls.filter((c) => c.method === 'DELETE').map((c) => c.path)).toEqual([
      '/bk/ofb/volumes/vbk_3',
    ])

    // Every backup older than retentionDays — the newest still survives.
    await pool.query(`update plane_volume_backups set created_at=created_at - interval '30 days'`)
    expect(await pruneVolumeBackups(deps())).toBe(1)
    const { rows } = await pool.query(
      `select id from plane_volume_backups where deleted_at is null and status='DONE' order by id`
    )
    expect(rows.map((r) => r.id)).toEqual(['vbk_1'])

    // An S3 failure keeps the row for the next sweep.
    await insert('vbk_0', 0)
    s3Fail = true
    expect(await pruneVolumeBackups(deps())).toBe(0)
    s3Fail = false
    expect(await pruneVolumeBackups(deps())).toBe(1)
  })

  it('retains a restore source while prepare is active and releases it after failure', async () => {
    const first = await completedBackup()
    await completedBackup()
    await call('PUT', '/api/v1/backups/volumes/policies', {
      volumeIds: ['vol_pg'],
      enabled: false,
      dailyAtUtc: 1,
      retentionCount: 1,
      retentionDays: 0,
    })
    const blocker = await pool.connect()
    let prunePromise: Promise<number> | undefined
    try {
      await blocker.query('begin')
      await blocker.query('lock table plane_volume_restores in exclusive mode')
      const preparedPromise = call(
        'POST',
        `/api/v1/backups/volumes/vol_pg/backups/${first.id}/restore`,
        {
          recipientPublicKey: RECIPIENT,
        }
      )
      await waitFor(() => hasWaitingQuery('insert into plane_volume_restores'))
      prunePromise = pruneVolumeBackups(deps())
      await waitFor(() => hasWaitingQuery('plane_volume_backups'))
      await blocker.query('rollback')
      const prepared = await preparedPromise
      expect(prepared.status, JSON.stringify(prepared.body)).toBe(202)
      expect(prepared.body.data.restore.status).toBe('PREPARE_PENDING')
    } finally {
      await blocker.query('rollback').catch(() => undefined)
      blocker.release()
    }

    expect(await prunePromise).toBe(0)
    expect(s3Calls.filter((c) => c.method === 'DELETE')).toEqual([])

    const op = await pendingRestoreOp('vol_pg', 'prepare')
    const failed = await ack(op.seq, 'FAILED', undefined, 'E_VOLUME_RESTORE_INVALID: bad archive')
    expect(failed.body.data).toEqual({ acked: 1, malformed: 0 })
    expect(await pruneVolumeBackups(deps())).toBe(1)
    expect(s3Calls.filter((c) => c.method === 'DELETE').map((c) => c.path)).toEqual([
      `/bk/${first.objectKey}`,
    ])
    const { rows } = await pool.query(
      `select b.deleted_at, r.status as restore_status
         from plane_volume_backups b join plane_volume_restores r on r.backup_id=b.id
        where b.id=$1`,
      [first.id]
    )
    expect(rows[0].deleted_at).not.toBeNull()
    expect(rows[0].restore_status).toBe('FAILED')
  })

  it('reports an unavailable source when retention wins restore admission', async () => {
    const first = await completedBackup()
    await completedBackup()
    await call('PUT', '/api/v1/backups/volumes/policies', {
      volumeIds: ['vol_pg'],
      enabled: false,
      dailyAtUtc: 1,
      retentionCount: 1,
      retentionDays: 0,
    })
    const restorePath = `/api/v1/backups/volumes/vol_pg/backups/${first.id}/restore`
    const restoreWhileDeleting: Promise<any>[] = []
    s3DeleteHook = async (path) => {
      if (!path.includes(first.id)) return
      restoreWhileDeleting.push(call('POST', restorePath, { recipientPublicKey: RECIPIENT }))
      await waitFor(async () => ((await hasWaitingQuery('plane_volume_backups')) ? true : null))
    }

    expect(await pruneVolumeBackups(deps())).toBe(1)
    expect(restoreWhileDeleting).toHaveLength(1)
    const restore = await restoreWhileDeleting[0]!
    expect(restore.status, JSON.stringify(restore.body)).toBe(404)
    expect(restore.body.error.code).toBe('OF_VOLUME_BACKUP_NOT_FOUND')
    expect(s3Calls.filter((c) => c.method === 'DELETE').map((c) => c.path)).toEqual([
      `/bk/${first.objectKey}`,
    ])
    const { rows } = await pool.query(
      `select
         (select count(*)::int from plane_volume_restores where backup_id=$1) as restores,
         (select deleted_at from plane_volume_backups where id=$1) as deleted_at`,
      [first.id]
    )
    expect(rows[0].restores).toBe(0)
    expect(rows[0].deleted_at).not.toBeNull()
  })

  it('releases a restore source after prepare expiry', async () => {
    const first = await completedBackup()
    await completedBackup()
    await call('PUT', '/api/v1/backups/volumes/policies', {
      volumeIds: ['vol_pg'],
      enabled: false,
      dailyAtUtc: 1,
      retentionCount: 1,
      retentionDays: 0,
    })
    const prepared = await call(
      'POST',
      `/api/v1/backups/volumes/vol_pg/backups/${first.id}/restore`,
      {
        recipientPublicKey: RECIPIENT,
      }
    )
    expect(prepared.status).toBe(202)
    const op = await pendingRestoreOp('vol_pg', 'prepare')
    await pool.query(
      `update plane_cell_ops set expires_at=now() - interval '1 second' where id=$1`,
      [op.id]
    )

    const tick = await runVolumeBackupTick(deps())
    expect(tick.restoresExpired).toBe(1)
    expect(await pruneVolumeBackups(deps())).toBe(1)
    expect(s3Calls.filter((c) => c.method === 'DELETE').map((c) => c.path)).toEqual([
      `/bk/${first.objectKey}`,
    ])
    const { rows } = await pool.query('select status from plane_volume_restores where id=$1', [
      prepared.body.data.restore.id,
    ])
    expect(rows[0].status).toBe('EXPIRED')
  })

  it('keeps manual protection when restore preparation fails', async () => {
    const first = await completedBackup()
    await completedBackup()
    await call('PUT', '/api/v1/backups/volumes/policies', {
      volumeIds: ['vol_pg'],
      enabled: false,
      dailyAtUtc: 1,
      retentionCount: 1,
      retentionDays: 0,
    })
    const protect = await call(
      'PUT',
      `/api/v1/backups/volumes/vol_pg/backups/${first.id}/protection`,
      {
        protected: true,
      }
    )
    expect(protect.status).toBe(200)
    const prepared = await call(
      'POST',
      `/api/v1/backups/volumes/vol_pg/backups/${first.id}/restore`,
      {
        recipientPublicKey: RECIPIENT,
      }
    )
    expect(prepared.status).toBe(202)
    const op = await pendingRestoreOp('vol_pg', 'prepare')
    expect(
      (await ack(op.seq, 'FAILED', undefined, 'E_VOLUME_RESTORE_INVALID: bad archive')).body.data
    ).toEqual({ acked: 1, malformed: 0 })

    expect(await pruneVolumeBackups(deps())).toBe(0)
    expect(s3Calls.filter((c) => c.method === 'DELETE')).toEqual([])
    const { rows } = await pool.query(
      'select protected, protected_by, deleted_at from plane_volume_backups where id=$1',
      [first.id]
    )
    expect(rows[0]).toMatchObject({
      protected: true,
      protected_by: 'admin:master',
      deleted_at: null,
    })
  })

  it('prunes a copy from its recorded bucket when the destination bucket changed at the same endpoint', async () => {
    await call('PUT', '/api/v1/backups/volumes/policies', {
      volumeIds: ['vol_pg'],
      enabled: false,
      dailyAtUtc: 1,
      retentionCount: 1,
      retentionDays: 0,
    })
    const insert = (id: string, ageDays: number, bucket: string) =>
      pool.query(
        `insert into plane_volume_backups (id, volume_id, team_id, cluster_id, container_id, kind, status,
           destination_id, destination_endpoint, destination_bucket, destination_region,
           object_key, sha256, bytes, created_at)
         values ($1,'vol_pg','vbteam',$2,'ctr_pg','manual','DONE','dest1',$3,$4,'auto',$5,$6,1, now() - make_interval(days => $7))`,
        [id, CELL, s3Url, bucket, `ofb/volumes/${id}`, SHA, ageDays]
      )
    await insert('vbk_repoint_keep', 0, 'bk')
    await insert('vbk_repointed', 1, 'old-bucket')
    expect(await pruneVolumeBackups(deps())).toBe(1)
    expect(s3Calls.filter((c) => c.method === 'DELETE').map((c) => c.path)).toEqual([
      '/old-bucket/ofb/volumes/vbk_repointed',
    ])
  })

  it('flags a copy as orphaned instead of deleting in the new bucket when the destination endpoint changed', async () => {
    await call('PUT', '/api/v1/backups/volumes/policies', {
      volumeIds: ['vol_pg'],
      enabled: false,
      dailyAtUtc: 1,
      retentionCount: 1,
      retentionDays: 0,
    })
    await pool.query(
      `insert into plane_volume_backups (id, volume_id, team_id, cluster_id, container_id, kind, status,
         destination_id, destination_endpoint, destination_bucket, destination_region,
         object_key, sha256, bytes, created_at)
       values ('vbk_orphan_keep','vol_pg','vbteam',$1,'ctr_pg','manual','DONE','dest1',$2,'bk','auto','ofb/volumes/vbk_orphan_keep',$3,1,now()),
              ('vbk_orphaned','vol_pg','vbteam',$1,'ctr_pg','manual','DONE','dest1','https://old-s3.invalid','old-bucket','auto','ofb/volumes/vbk_orphaned',$3,1,now() - interval '1 day')`,
      [CELL, s3Url, SHA]
    )
    expect(await pruneVolumeBackups(deps())).toBe(1)
    // No delete was issued against the live bucket for a copy written elsewhere.
    expect(s3Calls.filter((c) => c.method === 'DELETE' && c.path.includes('vbk_orphaned'))).toEqual(
      []
    )
    const { rows } = await pool.query(
      `select deleted_at from plane_volume_backups where id='vbk_orphaned'`
    )
    expect(rows[0].deleted_at).not.toBeNull()
    const audit = await pool.query(
      `select details from plane_audit_events
        where action='backup.volume.orphaned_copy' and resource_id='vbk_orphaned'`
    )
    expect(audit.rows).toHaveLength(1)
    expect(audit.rows[0].details).toMatchObject({
      phase: 'prune',
      objectKey: 'ofb/volumes/vbk_orphaned',
      recordedBucket: 'old-bucket',
      recordedEndpoint: 'https://old-s3.invalid',
      reason: 'destination-repointed',
    })
  })

  it('releases a failed upload from its recorded bucket at the same endpoint', async () => {
    await pool.query(
      `insert into plane_volume_backups (id, volume_id, team_id, cluster_id, container_id, kind, status,
         destination_id, destination_endpoint, destination_bucket, destination_region,
         object_key, upload_id, upload_completed_at, sha256, bytes, finished_at)
       values ('vbk_release_old','vol_pg','vbteam',$1,'ctr_pg','manual','FAILED','dest1',$2,'old-bucket','auto','ofb/volumes/vbk_release_old','up-released',now(),$3,1,now())`,
      [CELL, s3Url, SHA]
    )
    expect(await releaseFailedUploads(deps())).toBe(1)
    expect(s3Calls.filter((c) => c.method === 'DELETE').map((c) => c.path)).toEqual([
      '/old-bucket/ofb/volumes/vbk_release_old',
    ])
    const { rows } = await pool.query(
      `select upload_id from plane_volume_backups where id='vbk_release_old'`
    )
    expect(rows[0].upload_id).toBeNull()
  })

  const seedFailedUploads = (prefix: string, count: number, opts: { tied?: boolean } = {}) =>
    pool.query(
      `insert into plane_volume_backups
         (id, volume_id, team_id, cluster_id, container_id, kind, status,
          destination_id, destination_endpoint, destination_bucket, destination_region,
          object_key, upload_id, upload_completed_at, sha256, bytes, finished_at)
       select $1 || '_' || lpad(n::text, 3, '0'),
              'vol_pg', 'vbteam', $2, 'ctr_pg', 'manual', 'FAILED',
              'dest1', $3, 'bk', 'auto',
              'ofb/volumes/' || $1 || '_' || lpad(n::text, 3, '0'),
              'up-' || $1 || '_' || lpad(n::text, 3, '0'),
              now(), $4, 1,
              case when $5 then '2026-01-01T00:00:00Z'::timestamptz
                   else now() + make_interval(secs => n) end
         from generate_series(1, $6) n`,
      [prefix, CELL, s3Url, SHA, opts.tied === true, count]
    )

  const failUploadDeletes = (prefix: string, count: number, skip = 0) => {
    for (let n = 1; n <= count; n++) {
      if (n === skip) continue
      s3DeleteFailPaths.add(`/bk/ofb/volumes/${prefix}_${String(n).padStart(3, '0')}`)
    }
  }

  it('releases a healthy failed upload within bounded passes past 50 persistent errors', async () => {
    await seedFailedUploads('vbk_rot', 51)
    failUploadDeletes('vbk_rot', 50)
    expect(await releaseFailedUploads(deps())).toBe(0)
    expect(await releaseFailedUploads(deps())).toBe(1)
    expect(s3Calls.filter((c) => c.method === 'DELETE').map((c) => c.path)).toContain(
      '/bk/ofb/volumes/vbk_rot_051'
    )
    const { rows } = await pool.query(
      `select id, upload_id from plane_volume_backups where id like 'vbk_rot_%' order by id`
    )
    expect(rows.find((r) => r.id === 'vbk_rot_051').upload_id).toBeNull()
    expect(rows.filter((r) => r.id !== 'vbk_rot_051').every((r) => r.upload_id !== null)).toBe(true)
  })

  it('keeps failed uploads tracked and releases them after S3 recovers', async () => {
    await seedFailedUploads('vbk_rec', 50)
    failUploadDeletes('vbk_rec', 50)
    expect(await releaseFailedUploads(deps())).toBe(0)
    const before = await pool.query(
      `select count(*)::int as remaining from plane_volume_backups
        where id like 'vbk_rec_%' and upload_id is not null`
    )
    expect(before.rows[0].remaining).toBe(50)
    s3DeleteFailPaths.clear()
    expect(await releaseFailedUploads(deps())).toBe(50)
    const after = await pool.query(
      `select count(*)::int as remaining from plane_volume_backups
        where id like 'vbk_rec_%' and upload_id is not null`
    )
    expect(after.rows[0].remaining).toBe(0)
  })

  it('rotates through tied finished_at rows using the id tie-breaker', async () => {
    await seedFailedUploads('vbk_tied', 60, { tied: true })
    failUploadDeletes('vbk_tied', 60, 60)
    expect(await releaseFailedUploads(deps())).toBe(0)
    expect(await releaseFailedUploads(deps())).toBe(1)
    const { rows } = await pool.query(
      `select id, upload_id from plane_volume_backups where id like 'vbk_tied_%' order by id`
    )
    expect(rows.find((r) => r.id === 'vbk_tied_060').upload_id).toBeNull()
    expect(rows.filter((r) => r.id !== 'vbk_tied_060').every((r) => r.upload_id !== null)).toBe(
      true
    )
  })

  it('keeps concurrent sweeps from duplicating an in-flight release batch', async () => {
    await seedFailedUploads('vbk_conc', 60)
    let releaseFirst!: () => void
    const gate = new Promise<void>((resolve) => {
      releaseFirst = resolve
    })
    let signalFirst!: () => void
    const firstStarted = new Promise<void>((resolve) => {
      signalFirst = resolve
    })
    let held = false
    s3DeleteHook = async () => {
      if (held) return
      held = true
      signalFirst()
      await gate
    }
    const first = releaseFailedUploads(deps())
    try {
      await firstStarted
      // The in-flight batch is fenced off; the second sweep claims the rest.
      expect(await releaseFailedUploads(deps())).toBe(10)
    } finally {
      releaseFirst()
    }
    expect(await first).toBe(50)
    const deletes = s3Calls.filter((c) => c.method === 'DELETE').map((c) => c.path)
    expect(deletes).toHaveLength(60)
    expect(new Set(deletes).size).toBe(60)
    const { rows } = await pool.query(
      `select count(*)::int as remaining from plane_volume_backups
        where id like 'vbk_conc_%' and upload_id is not null`
    )
    expect(rows[0].remaining).toBe(0)
  })

  it('reclaims a failed upload after an abandoned release claim expires', async () => {
    await seedFailedUploads('vbk_lease', 1)
    await pool.query(
      `update plane_volume_backups
          set upload_release_claimed_at=now() - interval '2 hours'
        where id='vbk_lease_001'`
    )
    expect(await releaseFailedUploads(deps())).toBe(1)
    const { rows } = await pool.query(
      `select upload_id, upload_release_claimed_at
         from plane_volume_backups where id='vbk_lease_001'`
    )
    expect(rows[0]).toMatchObject({ upload_id: null, upload_release_claimed_at: null })
  })

  it('prunes through a single-connection pool', async () => {
    await call('PUT', '/api/v1/backups/volumes/policies', {
      volumeIds: ['vol_pg'],
      enabled: false,
      dailyAtUtc: 1,
      retentionCount: 1,
      retentionDays: 0,
    })
    const insert = (id: string, ageDays: number) =>
      pool.query(
        `insert into plane_volume_backups (id, volume_id, team_id, cluster_id, container_id, kind, status,
           destination_id, object_key, sha256, bytes, created_at)
         values ($1,'vol_pg','vbteam',$2,'ctr_pg','manual','DONE','dest1',$3,$4,1, now() - make_interval(days => $5))`,
        [id, CELL, `ofb/volumes/${id}`, SHA, ageDays]
      )
    await insert('vbk_single_keep', 0)
    await insert('vbk_single_victim', 1)
    const single = new Pool({ connectionString: url, max: 1, connectionTimeoutMillis: 500 })
    try {
      expect(await pruneVolumeBackups({ ...deps(), pool: single })).toBe(1)
    } finally {
      await single.end()
    }
    const { rows } = await pool.query(
      `select deleted_at from plane_volume_backups where id='vbk_single_victim'`
    )
    expect(rows[0].deleted_at).not.toBeNull()
    expect(s3Calls.filter((c) => c.method === 'DELETE').map((c) => c.path)).toEqual([
      '/bk/ofb/volumes/vbk_single_victim',
    ])
  })

  it('never leaves a backup protected and pruned when protection lands mid-delete', async () => {
    await call('PUT', '/api/v1/backups/volumes/policies', {
      volumeIds: ['vol_pg'],
      enabled: false,
      dailyAtUtc: 1,
      retentionCount: 1,
      retentionDays: 0,
    })
    const insert = (id: string, ageDays: number) =>
      pool.query(
        `insert into plane_volume_backups (id, volume_id, team_id, cluster_id, container_id, kind, status,
           destination_id, object_key, sha256, bytes, created_at)
         values ($1,'vol_pg','vbteam',$2,'ctr_pg','manual','DONE','dest1',$3,$4,1, now() - make_interval(days => $5))`,
        [id, CELL, `ofb/volumes/${id}`, SHA, ageDays]
      )
    await insert('vbk_keep', 0) // rank 1: never pruned
    await insert('vbk_victim', 1) // rank 2 > retention 1: a prune victim
    // The operator protects the victim exactly while its object delete is
    // in flight — the race the retention guarantee has to survive. The
    // protection blocks on the prune's row lock, so it is not awaited here.
    let protecting: Promise<unknown> | null = null
    s3DeleteHook = async (path) => {
      if (!path.includes('vbk_victim')) return
      protecting = setVolumeBackupProtected(deps(), {
        backupId: 'vbk_victim',
        volumeId: 'vol_pg',
        teamId: 'vbteam',
        protected: true,
        actor: 'admin:master',
      })
    }
    const pruned = await pruneVolumeBackups(deps())
    expect(pruned).toBe(1)
    // Once the prune commits, the protection sees the tombstone and no-matches.
    expect(protecting).not.toBeNull()
    expect(await protecting).toBeNull()
    expect(s3Calls.filter((c) => c.method === 'DELETE').map((c) => c.path)).toEqual([
      '/bk/ofb/volumes/vbk_victim',
    ])
    // The victim was claimed before its delete started, so the protection
    // update no-matched: the row is pruned and stays unprotected. What must
    // never happen is the pre-fix outcome — object gone, row tombstoned,
    // yet protected=true, a restore point the operator believes is safe.
    const { rows } = await pool.query(
      `select protected, deleted_at from plane_volume_backups where id='vbk_victim'`
    )
    expect(rows[0].deleted_at).not.toBeNull()
    expect(rows[0].protected).toBe(false)
  })

  it('keeps a victim visible for retry when the plane dies mid-delete', async () => {
    await call('PUT', '/api/v1/backups/volumes/policies', {
      volumeIds: ['vol_pg'],
      enabled: false,
      dailyAtUtc: 1,
      retentionCount: 1,
      retentionDays: 0,
    })
    const insert = (id: string, ageDays: number) =>
      pool.query(
        `insert into plane_volume_backups (id, volume_id, team_id, cluster_id, container_id, kind, status,
           destination_id, object_key, sha256, bytes, created_at)
         values ($1,'vol_pg','vbteam',$2,'ctr_pg','manual','DONE','dest1',$3,$4,1, now() - make_interval(days => $5))`,
        [id, CELL, `ofb/volumes/${id}`, SHA, ageDays]
      )
    await insert('vbk_keep', 0)
    await insert('vbk_victim', 1)
    // Kill the prune's database session while its object delete is in
    // flight, as a plane crash or connection loss would.
    s3DeleteHook = async (path) => {
      if (!path.includes('vbk_victim')) return
      await pool.query(
        `select pg_terminate_backend(pid) from pg_stat_activity
          where datname=current_database() and pid<>pg_backend_pid()
            and state like 'idle in transaction%'`
      )
    }
    await expect(pruneVolumeBackups(deps())).rejects.toThrow()
    const { rows } = await pool.query(
      `select deleted_at from plane_volume_backups where id='vbk_victim'`
    )
    // The tombstone never committed, so the next sweep retries the delete.
    expect(rows[0].deleted_at).toBeNull()
    s3DeleteHook = null
    expect(await pruneVolumeBackups(deps())).toBe(1)
  })

  it('re-reads the retention policy for every victim instead of pruning a stale snapshot', async () => {
    await call('PUT', '/api/v1/backups/volumes/policies', {
      volumeIds: ['vol_pg'],
      enabled: false,
      dailyAtUtc: 1,
      retentionCount: 2,
      retentionDays: 0,
    })
    const insert = (id: string, ageDays: number) =>
      pool.query(
        `insert into plane_volume_backups (id, volume_id, team_id, cluster_id, container_id, kind, status,
           destination_id, object_key, sha256, bytes, created_at)
         values ($1,'vol_pg','vbteam',$2,'ctr_pg','manual','DONE','dest1',$3,$4,1, now() - make_interval(days => $5))`,
        [id, CELL, `ofb/volumes/${id}`, SHA, ageDays]
      )
    await insert('vbk_n1', 0) // rank 1
    await insert('vbk_n2', 1) // rank 2
    await insert('vbk_c', 2) // rank 3 at snapshot time: a victim
    await insert('vbk_d', 3) // rank 4: a victim, pruned first (oldest)
    // While the first victim's delete is in flight the operator relaxes
    // retention; the second victim must not be pruned off the stale snapshot.
    s3DeleteHook = async (path) => {
      if (!path.includes('vbk_d')) return
      await pool.query(
        `update plane_volume_backup_policies set retention_count=4 where volume_id='vol_pg'`
      )
    }
    const pruned = await pruneVolumeBackups(deps())
    expect(pruned).toBe(1)
    const { rows } = await pool.query(
      `select id, deleted_at from plane_volume_backups where id in ('vbk_c','vbk_d') order by id`
    )
    expect(rows[0]).toMatchObject({ id: 'vbk_c', deleted_at: null })
    expect(rows[1].deleted_at).not.toBeNull()
    expect(s3Calls.filter((c) => c.method === 'DELETE').map((c) => c.path)).toEqual([
      '/bk/ofb/volumes/vbk_d',
    ])
  })

  it('protects only successful backups and audits both directions', async () => {
    await pool.query(
      `insert into plane_volume_backups (id, volume_id, team_id, cluster_id, container_id, kind, status,
         destination_id, object_key, sha256, bytes, finished_at)
       values ('vbk_done','vol_pg','vbteam',$1,'ctr_pg','manual','DONE','dest1','ofb/x',$2,1,now()),
              ('vbk_failed','vol_pg','vbteam',$1,'ctr_pg','manual','FAILED',null,null,null,null,now())`,
      [CELL, SHA]
    )
    const list = await call('GET', '/api/v1/backups/volumes/vol_pg/history')
    const done = list.body.data.backups.find((b: any) => b.id === 'vbk_done')
    expect(done).toMatchObject({
      protected: false,
      payloadKind: 'volume-tar',
      payloadFacts: {
        needsLiveContainer: false,
        restartAfterWrite: true,
        consistencyMode: 'crash-consistent',
      },
    })

    const failed = await call(
      'PUT',
      '/api/v1/backups/volumes/vol_pg/backups/vbk_failed/protection',
      { protected: true }
    )
    expect(failed.status).toBe(409)
    expect(failed.body.error.code).toBe('OF_VOLUME_BACKUP_NOT_PROTECTABLE')
    expect(
      (
        await call('PUT', '/api/v1/backups/volumes/vol_app/backups/vbk_done/protection', {
          protected: true,
        })
      ).status
    ).toBe(404)

    const on = await call('PUT', '/api/v1/backups/volumes/vol_pg/backups/vbk_done/protection', {
      protected: true,
    })
    expect(on.status).toBe(200)
    expect(on.body.data.backup).toMatchObject({ protected: true })
    expect(on.body.data.backup.protectedAt).toBeTruthy()
    const off = await call('PUT', '/api/v1/backups/volumes/vol_pg/backups/vbk_done/protection', {
      protected: false,
    })
    expect(off.body.data.backup).toMatchObject({
      protected: false,
      protectedAt: null,
      protectedBy: null,
    })
    const { rows } = await pool.query(
      `select action, details from (
         select action, details, id from plane_audit_events
          where resource_id='vbk_done' and action like 'backup.volume.%'
          order by id desc limit 2
       ) recent order by id`
    )
    expect(rows.map((r) => r.action)).toEqual(['backup.volume.protect', 'backup.volume.unprotect'])
    expect(rows[0].details).toMatchObject({ volumeId: 'vol_pg', protected: true })
  })

  it('paginates history stably across equal timestamps, new arrivals and deleted rows', async () => {
    await pool.query(
      `insert into plane_volume_backups
         (id, volume_id, team_id, cluster_id, container_id, kind, status,
          destination_id, object_key, sha256, bytes, created_at, finished_at, deleted_at)
       values
         ('vbk_m1','vol_pg','vbteam',$1,'ctr_pg','manual','DONE','dest1','ofb/m1',$2,1,'2026-03-01T12:00:00.123457Z','2026-03-01T12:00:01Z',null),
         ('vbk_eq_b','vol_pg','vbteam',$1,'ctr_pg','manual','DONE','dest1','ofb/eqb',$2,1,'2026-03-01T12:00:00.123456Z','2026-03-01T12:00:01Z',null),
         ('vbk_eq_a','vol_pg','vbteam',$1,'ctr_pg','manual','DONE','dest1','ofb/eqa',$2,1,'2026-03-01T12:00:00.123456Z','2026-03-01T12:00:01Z',null),
         ('vbk_m0','vol_pg','vbteam',$1,'ctr_pg','manual','DONE','dest1','ofb/m0',$2,1,'2026-03-01T12:00:00.123455Z','2026-03-01T12:00:01Z',null),
         ('vbk_del','vol_pg','vbteam',$1,'ctr_pg','manual','DONE','dest1','ofb/del',$2,1,'2026-03-01T12:00:00.123454Z','2026-03-01T12:00:01Z',now()),
         ('vbk_old','vol_pg','vbteam',$1,'ctr_pg','manual','DONE','dest1','ofb/old',$2,1,'2026-02-01T00:00:00.000000Z','2026-02-01T00:00:01Z',null)`,
      [CELL, SHA]
    )
    const pageIds = async (path: string) => {
      const res = await call('GET', path)
      expect(res.status).toBe(200)
      return res.body.data as { backups: any[]; nextCursor: string | null }
    }
    const page1 = await pageIds('/api/v1/backups/volumes/vol_pg/history?limit=2')
    expect(page1.backups.map((b) => b.id)).toEqual(['vbk_m1', 'vbk_eq_b'])
    expect(page1.nextCursor).toBeTruthy()
    expect(page1.backups[0].downloadUrl).toContain('X-Amz-Signature=')

    // A newer attempt inserted between page reads lands ahead of the cursor
    // and must not shift, duplicate or drop rows from the older pages.
    await pool.query(
      `insert into plane_volume_backups
         (id, volume_id, team_id, cluster_id, container_id, kind, status, created_at)
       values ('vbk_new','vol_pg','vbteam',$1,'ctr_pg','manual','FAILED','2026-03-01T13:00:00Z')`,
      [CELL]
    )
    const page2 = await pageIds(
      `/api/v1/backups/volumes/vol_pg/history?limit=2&cursor=${encodeURIComponent(page1.nextCursor!)}`
    )
    expect(page2.backups.map((b) => b.id)).toEqual(['vbk_eq_a', 'vbk_m0'])
    expect(page2.backups[0].downloadUrl).toContain('X-Amz-Signature=')
    expect(page2.nextCursor).toBeTruthy()
    const page3 = await pageIds(
      `/api/v1/backups/volumes/vol_pg/history?limit=2&cursor=${encodeURIComponent(page2.nextCursor!)}`
    )
    expect(page3.backups.map((b) => b.id)).toEqual(['vbk_del', 'vbk_old'])
    expect(page3.nextCursor).toBeNull()
    expect(page3.backups[0].deletedAt).toBeTruthy()
    expect(page3.backups[0].downloadUrl).toBeNull()
    expect(page3.backups[1].downloadUrl).toContain('X-Amz-Signature=')

    const fresh = await pageIds('/api/v1/backups/volumes/vol_pg/history?limit=2')
    expect(fresh.backups.map((b) => b.id)).toEqual(['vbk_new', 'vbk_m1'])

    expect(
      (await call('GET', '/api/v1/backups/volumes/vol_pg/history?cursor=not-valid!')).status
    ).toBe(400)
    expect((await call('GET', '/api/v1/backups/volumes/vol_pg/history?limit=1001')).status).toBe(
      400
    )
    expect(
      (await call('GET', '/api/v1/backups/volumes/vol_pg/history?filter=unknown')).status
    ).toBe(400)
    const badDate = Buffer.from(
      JSON.stringify({ createdAt: '2026-02-30T00:00:00.000000Z', id: 'vbk_m1' }),
      'utf8'
    ).toString('base64url')
    expect(
      (await call('GET', `/api/v1/backups/volumes/vol_pg/history?cursor=${badDate}`)).status
    ).toBe(400)
  })

  it('keeps a protected backup reachable beyond 100 newer failures and filters history', async () => {
    await pool.query(
      `insert into plane_volume_backups
         (id, volume_id, team_id, cluster_id, container_id, kind, status,
          destination_id, object_key, sha256, bytes, created_at, finished_at, deleted_at)
       values
         ('vbk_oldprotected','vol_pg','vbteam',$1,'ctr_pg','manual','DONE','dest1','ofb/protected',$2,1,'2026-01-01T00:00:00Z','2026-01-01T00:00:01Z',null),
         ('vbk_newerdeleted','vol_pg','vbteam',$1,'ctr_pg','manual','DONE','dest1','ofb/pruned',$2,1,'2026-01-02T00:00:00Z','2026-01-02T00:00:01Z',now())`,
      [CELL, SHA]
    )
    await pool.query(
      `insert into plane_volume_backups
         (id, volume_id, team_id, cluster_id, container_id, kind, status, error, created_at)
       select 'vbk_fail_' || lpad(n::text, 3, '0'), 'vol_pg', 'vbteam', $1, 'ctr_pg',
              'manual', 'FAILED', 'E_VOLUME_BACKUP_IO: failed',
              '2026-02-01T00:00:00Z'::timestamptz + (n * interval '1 second')
         from generate_series(1, 120) n`,
      [CELL]
    )
    const protect = await call(
      'PUT',
      '/api/v1/backups/volumes/vol_pg/backups/vbk_oldprotected/protection',
      { protected: true }
    )
    expect(protect.status).toBe(200)

    // Walking the unfiltered pages reaches the old protected row after 100+ newer failures.
    const seen: string[] = []
    let cursor: string | null = null
    for (let pages = 0; pages < 10; pages++) {
      const query = new URLSearchParams({ limit: '50' })
      if (cursor) query.set('cursor', cursor)
      const res = await call('GET', `/api/v1/backups/volumes/vol_pg/history?${query}`)
      expect(res.status).toBe(200)
      seen.push(...res.body.data.backups.map((b: any) => b.id))
      cursor = res.body.data.nextCursor
      if (!cursor) break
    }
    expect(cursor).toBeNull()
    expect(seen).toHaveLength(122)
    expect(new Set(seen).size).toBe(122)
    expect(seen).toContain('vbk_oldprotected')

    const filtered = await call('GET', '/api/v1/backups/volumes/vol_pg/history?filter=protected')
    expect(filtered.status).toBe(200)
    expect(filtered.body.data.backups.map((b: any) => b.id)).toEqual(['vbk_oldprotected'])
    expect(filtered.body.data.nextCursor).toBeNull()
    expect(filtered.body.data.backups[0].downloadUrl).toContain('X-Amz-Signature=')

    const recoverable = await call(
      'GET',
      '/api/v1/backups/volumes/vol_pg/history?filter=recoverable'
    )
    expect(recoverable.body.data.backups.map((b: any) => b.id)).toEqual(['vbk_oldprotected'])
    expect(recoverable.body.data.backups[0].downloadUrl).toContain('X-Amz-Signature=')

    // The row found through history can still be acted on directly.
    const unprotect = await call(
      'PUT',
      '/api/v1/backups/volumes/vol_pg/backups/vbk_oldprotected/protection',
      { protected: false }
    )
    expect(unprotect.status).toBe(200)
    const emptyProtected = await call(
      'GET',
      '/api/v1/backups/volumes/vol_pg/history?filter=protected'
    )
    expect(emptyProtected.body.data.backups).toEqual([])
    expect(emptyProtected.body.data.nextCursor).toBeNull()
  })

  it('waits for a pre-deploy backup and records it on the deployment', async () => {
    await call('PUT', '/api/v1/backups/volumes/policies', {
      volumeIds: ['vol_pg'],
      enabled: false,
      dailyAtUtc: 3,
      beforeDeploy: true,
      retentionCount: 3,
      retentionDays: 0,
    })
    const { rows: before } = await pool.query(
      `select count(*)::int as n from plane_container_deployments where container_id='ctr_pg'`
    )
    const pending = call('PATCH', containerPath(), { restartPolicy: 'onFailure' })
    const backup = await waitFor(async () => {
      const { rows } = await pool.query(
        `select id, op_id, kind, status from plane_volume_backups
          where volume_id='vol_pg' and kind='pre-deploy'`
      )
      return rows[0]
        ? (rows[0] as { id: string; op_id: string; kind: string; status: string })
        : null
    })
    expect(backup.kind).toBe('pre-deploy')
    const op = await pendingOp('vol_pg')
    await finishBackup(op)
    const deployed = await pending
    expect(deployed.status, JSON.stringify(deployed.body)).toBe(200)
    expect(deployed.body.data.deployment.preDeployBackups).toEqual([
      expect.objectContaining({
        backupId: backup.id,
        volumeId: 'vol_pg',
        status: 'DONE',
        bytes: 10,
        sha256: SHA,
      }),
    ])
    const { rows: after } = await pool.query(
      `select count(*)::int as n from plane_container_deployments where container_id='ctr_pg'`
    )
    expect(after[0].n).toBe(before[0].n + 1)

    const list = await call('GET', `${containerPath()}/deployments`)
    expect(list.body.data.deployments[0].preDeployBackups[0].backupId).toBe(backup.id)
    const { rows: audit } = await pool.query(
      `select action from (
         select action, id from plane_audit_events
          where action in ('backup.volume.pre_deploy','container.update')
          order by id desc limit 2
       ) recent order by id`
    )
    expect(audit.map((r) => r.action)).toEqual(['backup.volume.pre_deploy', 'container.update'])
  })

  it('fails the deploy when a pre-deploy backup fails', async () => {
    await call('PUT', '/api/v1/backups/volumes/policies', {
      volumeIds: ['vol_pg'],
      enabled: false,
      dailyAtUtc: 3,
      beforeDeploy: true,
      retentionCount: 3,
      retentionDays: 0,
    })
    const { rows: before } = await pool.query(
      `select count(*)::int as n from plane_container_deployments where container_id='ctr_pg'`
    )
    const pending = call('PATCH', containerPath(), { restartPolicy: 'onFailure' })
    await waitFor(async () => {
      const { rows } = await pool.query(
        `select 1 from plane_volume_backups where volume_id='vol_pg' and kind='pre-deploy'`
      )
      return rows[0]
    })
    const op = await pendingOp('vol_pg')
    await ack(
      op.seq,
      'FAILED',
      { code: 'E_VOLUME_BACKUP_NO_SPACE', message: 'disk full' },
      'E_VOLUME_BACKUP_NO_SPACE: disk full'
    )
    const deployed = await pending
    expect(deployed.status).toBe(409)
    expect(deployed.body.error.code).toBe('OF_PRE_DEPLOY_BACKUP_FAILED')
    expect(deployed.body.error.message).toContain('E_VOLUME_BACKUP_NO_SPACE')
    const { rows: after } = await pool.query(
      `select count(*)::int as n from plane_container_deployments where container_id='ctr_pg'`
    )
    expect(after[0].n).toBe(before[0].n)
  })

  it('does not gate an image-major policy when the major did not change', async () => {
    await call('PUT', '/api/v1/backups/volumes/policies', {
      volumeIds: ['vol_pg'],
      enabled: false,
      dailyAtUtc: 3,
      beforeDeploy: true,
      beforeDeployMode: 'image-major',
      retentionCount: 3,
      retentionDays: 0,
    })
    const deployed = await call('PATCH', containerPath(), { restartPolicy: 'onFailure' })
    expect(deployed.status).toBe(200)
    expect(deployed.body.data.deployment.preDeployBackups).toEqual([])
    const { rows } = await pool.query(
      `select 1 from plane_volume_backups where kind='pre-deploy' and volume_id='vol_pg'`
    )
    expect(rows).toHaveLength(0)
  })

  it('fails the deploy when the pre-deploy backup misses the timeout', async () => {
    await call('PUT', '/api/v1/backups/volumes/policies', {
      volumeIds: ['vol_pg'],
      enabled: false,
      dailyAtUtc: 3,
      beforeDeploy: true,
      retentionCount: 3,
      retentionDays: 0,
    })
    const { rows: before } = await pool.query(
      `select count(*)::int as n from plane_container_deployments where container_id='ctr_pg'`
    )
    const started = Date.now()
    const deployed = await call(
      'PATCH',
      containerPath(),
      { restartPolicy: 'onFailure' },
      json,
      slow
    )
    expect(deployed.status).toBe(504)
    expect(deployed.body.error.code).toBe('OF_PRE_DEPLOY_BACKUP_TIMEOUT')
    expect(Date.now() - started).toBeGreaterThanOrEqual(900)
    const { rows: after } = await pool.query(
      `select count(*)::int as n from plane_container_deployments where container_id='ctr_pg'`
    )
    expect(after[0].n).toBe(before[0].n)
    const { rows: backups } = await pool.query(
      `select status from plane_volume_backups where kind='pre-deploy' and volume_id='vol_pg'`
    )
    expect(backups).toEqual([{ status: 'PENDING' }])
  })

  it('backs up every live standalone volume for a host change and protects it', async () => {
    // A policy on one volume and no policy on the other proves selection is
    // every live volume, not the policy set. A deleted volume is not an app
    // the runner will recreate and must be ignored.
    await call('PUT', '/api/v1/backups/volumes/policies', {
      volumeIds: ['vol_pg'],
      enabled: false,
      intervalHours: 6,
      retentionCount: 3,
      retentionDays: 0,
    })
    await seedVolume({ containerId: 'ctr_old', volumeId: 'vol_old' })
    await pool.query(
      `update plane_container_volumes set deleted_at=now() where volume_id='vol_old'`
    )
    // plane_audit_events is shared by every file on this database and is not
    // truncated, so only count events written by this test.
    const {
      rows: [{ id: auditFloor }],
    } = await pool.query(`select coalesce(max(id), 0) as id from plane_audit_events`)

    const pending = takeHostChangeBackups({
      deps: deps(),
      change: 'runtime: runsc -> runc',
      cellId: CELL,
    })
    await waitFor(async () => {
      const { rows } = await pool.query(
        `select 1 from plane_volume_backups
          where kind='host-change' and status='PENDING' and volume_id = any($1::text[])`,
        [['vol_pg', 'vol_app']]
      )
      return rows.length === 2
    })
    const pgOp = await pendingOp('vol_pg')
    const appOp = await pendingOp('vol_app')
    expect(pgOp.payload).toMatchObject({ stopContainer: true })
    expect(appOp.payload).toMatchObject({ stopContainer: true })
    await finishBackup(pgOp)
    await finishBackup(appOp)
    const result = await pending

    expect(result).toMatchObject({
      reason: 'host-change',
      change: 'runtime: runsc -> runc',
      mode: 'stop',
    })
    expect(result.backups.map((entry) => entry.volumeId)).toEqual(['vol_app', 'vol_pg'])
    for (const entry of result.backups) {
      expect(entry).toMatchObject({ status: 'DONE', bytes: 10, sha256: SHA })
    }

    const { rows: stored } = await pool.query(
      `select volume_id, kind, protected, protected_by, protected_at, stopped_container
         from plane_volume_backups where kind='host-change' order by volume_id`
    )
    expect(stored.map((row) => row.volume_id)).toEqual(['vol_app', 'vol_pg'])
    for (const row of stored) {
      expect(row).toMatchObject({
        kind: 'host-change',
        protected: true,
        protected_by: 'system:host-change-backup',
        stopped_container: true,
      })
      expect(row.protected_at).toBeTruthy()
    }
    const { rows: old } = await pool.query(
      `select 1 from plane_volume_backups where volume_id='vol_old'`
    )
    expect(old).toHaveLength(0)

    const { rows: audit } = await pool.query(
      `select action, details from plane_audit_events
        where action in ('backup.volume.host_change','backup.volume.protect')
          and details->>'reason'='host-change'
          and id > $1
        order by id`,
      [auditFloor]
    )
    expect(audit.map((row) => row.action)).toEqual([
      'backup.volume.host_change',
      'backup.volume.host_change',
      'backup.volume.protect',
      'backup.volume.protect',
    ])
    expect(audit[0].details).toMatchObject({
      change: 'runtime: runsc -> runc',
      reason: 'host-change',
      mode: 'stop',
    })
  })

  it('takes host-change backups live when asked', async () => {
    const pending = takeHostChangeBackups({
      deps: deps(),
      change: 'enforce-disk-quota: 0 -> 1',
      stopContainer: false,
      cellId: CELL,
    })
    await waitFor(async () => {
      const { rows } = await pool.query(
        `select 1 from plane_volume_backups where kind='host-change' and status='PENDING'`
      )
      return rows.length === 2
    })
    const pgOp = await pendingOp('vol_pg')
    expect(pgOp.payload).toMatchObject({ stopContainer: false })
    await finishBackup(pgOp, 10, SHA, false)
    await finishBackup(await pendingOp('vol_app'), 10, SHA, false)
    const result = await pending
    expect(result.mode).toBe('live')
    const { rows } = await pool.query(
      `select stopped_container from plane_volume_backups where kind='host-change'`
    )
    expect(rows).toEqual([{ stopped_container: false }, { stopped_container: false }])
  })

  it('times out host-change backups without protecting a partial set', async () => {
    const started = Date.now()
    await expect(
      takeHostChangeBackups({
        deps: deps(),
        change: 'runtime: runsc -> runc',
        cellId: CELL,
        timeoutMs: 1000,
      })
    ).rejects.toMatchObject({ errorCode: 'OF_HOST_CHANGE_BACKUP_TIMEOUT' })
    expect(Date.now() - started).toBeGreaterThanOrEqual(900)
    const { rows } = await pool.query(
      `select status, protected from plane_volume_backups where kind='host-change'`
    )
    expect(rows).toEqual([
      { status: 'PENDING', protected: false },
      { status: 'PENDING', protected: false },
    ])
  })

  it('fails a host change when one of its backups fails', async () => {
    const pending = takeHostChangeBackups({
      deps: deps(),
      change: 'runtime: runsc -> runc',
      cellId: CELL,
    })
    const assertion = expect(pending).rejects.toMatchObject({
      errorCode: 'OF_HOST_CHANGE_BACKUP_FAILED',
    })
    await waitFor(async () => {
      const { rows } = await pool.query(
        `select 1 from plane_volume_backups where kind='host-change' and status='PENDING'`
      )
      return rows.length === 2
    })
    const pgOp = await pendingOp('vol_pg')
    await ack(
      pgOp.seq,
      'FAILED',
      { code: 'E_VOLUME_BACKUP_NO_SPACE', message: 'disk full' },
      'E_VOLUME_BACKUP_NO_SPACE: disk full'
    )
    await finishBackup(await pendingOp('vol_app'))
    await assertion
    const { rows } = await pool.query(
      `select protected from plane_volume_backups where kind='host-change' order by volume_id`
    )
    expect(rows).toEqual([{ protected: false }, { protected: false }])
  })

  it('refuses host-change backups without age recipients before minting', async () => {
    await expect(
      takeHostChangeBackups({
        deps: { pool, secrets: SECRETS },
        change: 'runtime: runsc -> runc',
        cellId: CELL,
      })
    ).rejects.toMatchObject({ errorCode: 'OF_HOST_CHANGE_BACKUP_NO_ENCRYPTION' })
    const { rows } = await pool.query(`select 1 from plane_volume_backups where kind='host-change'`)
    expect(rows).toHaveLength(0)
  })

  it('expires stuck backups and aborts their uploads', async () => {
    await call('POST', '/api/v1/backups/volumes/vol_pg/run')
    const op = await pendingOp('vol_pg')
    await call('POST', cellPath(op.id, 'start'), START, cellHeaders)
    await pool.query(
      `update plane_cell_ops set expires_at=now() - interval '1 second' where id=$1`,
      [op.id]
    )
    const tick = await runVolumeBackupTick(deps())
    expect(tick.expired).toBe(1)
    expect(tick.released).toBe(1)
    const { rows } = await pool.query(
      `select b.status, b.upload_id, o.status as op_status from plane_volume_backups b
         join plane_cell_ops o on o.id=b.op_id where b.op_id=$1`,
      [op.id]
    )
    expect(rows[0]).toMatchObject({ status: 'EXPIRED', upload_id: null, op_status: 'EXPIRED' })
    expect(await expireStuckVolumeBackups(deps())).toBe(0)
  })

  it('prepares a restore into staging without an apply op and requires bound confirmation', async () => {
    const backup = await completedBackup()
    const restorePath = `/api/v1/backups/volumes/vol_pg/backups/${backup.id}/restore`
    const prepared = await call('POST', restorePath, { recipientPublicKey: RECIPIENT })
    expect(prepared.status).toBe(202)
    const restore = prepared.body.data.restore
    expect(restore).toMatchObject({
      backupId: backup.id,
      volumeId: 'vol_pg',
      sourceCellId: CELL,
      targetCellId: CELL,
      status: 'PREPARE_PENDING',
      bytes: 10,
      sha256: SHA,
      payloadKind: 'volume-tar',
      validation: 'volume-shape',
      applyMode: 'swap-existing',
      recipientPublicKey: RECIPIENT,
      preRestoreGraceDays: 7,
      stageId: null,
      applyOpId: null,
    })
    expect(restore.payloadFacts.restore).toEqual({
      strategy: 'volume-swap',
      validation: 'volume-shape',
      stage: 'docker-volume',
    })

    const op = await pendingRestoreOp('vol_pg', 'prepare')
    expect(op.payload).toEqual({
      phase: 'prepare',
      restoreId: restore.id,
      backupId: backup.id,
      tenant: 'vbteam',
      containerId: 'ctr_pg',
      volumeId: 'vol_pg',
      bytes: 10,
      sha256: SHA,
      payloadKind: 'volume-tar',
      validation: 'volume-shape',
      recipientPublicKey: RECIPIENT,
      applyMode: 'swap-existing',
      preRestoreGraceDays: 7,
    })
    // Object identity is allowed; bearer credentials and archive locations are not.
    expect(JSON.stringify(op.payload)).not.toMatch(/http|secret|AKID|X-Amz|objectKey/)
    const { rows: applyRows } = await pool.query(
      `select count(*)::int as n from plane_cell_ops
        where kind='CONTAINER_VOLUME_RESTORE' and resource_key='vol_pg' and payload->>'phase'='apply'`
    )
    expect(applyRows[0].n).toBe(0)

    const pulled = await call(
      'GET',
      `/api/internal/clusters/${CELL}/of/cell-ops`,
      undefined,
      cellHeaders
    )
    expect(pulled.body.data.ops.some((o: any) => o.id === op.id)).toBe(true)
    const { rows: preparing } = await pool.query(
      'select status from plane_volume_restores where id=$1',
      [restore.id]
    )
    expect(preparing[0].status).toBe('PREPARING')

    const download = await call(
      'POST',
      `/api/internal/clusters/${CELL}/of/volume-restores/${op.id}/download-url`,
      {},
      cellHeaders
    )
    expect(download.status).toBe(200)
    expect(download.body.data).toMatchObject({ method: 'GET', bytes: 10, sha256: SHA })
    expect(download.body.data.url).toContain('X-Amz-Signature=')
    expect(
      (
        await call(
          'POST',
          `/api/internal/clusters/${OTHER_CELL}/of/volume-restores/${op.id}/download-url`,
          {},
          { authorization: `Bearer ${OTHER_TOKEN}`, 'content-type': 'application/json' }
        )
      ).status
    ).toBe(404)

    const shapeless = await ack(op.seq, 'DONE', { phase: 'prepare' })
    expect(shapeless.body.data).toEqual({ acked: 0, malformed: 1 })
    const prepareWithPreRestore = await ack(op.seq, 'DONE', {
      phase: 'prepare',
      restoreId: restore.id,
      stageId: 'ofrestore-stage-01',
      validation: 'volume-shape',
      bytes: 1000,
      fileCount: 3,
      durationMs: 12,
      preRestoreVolume: 'of-prerestore-1',
    })
    expect(prepareWithPreRestore.body.data).toEqual({ acked: 0, malformed: 1 })
    const wrongRestore = await ack(op.seq, 'DONE', {
      phase: 'prepare',
      restoreId: 'vres_ffffffffffffffffffff',
      stageId: 'ofrestore-stage-01',
      validation: 'volume-shape',
      bytes: 1000,
      fileCount: 3,
      durationMs: 12,
    })
    expect(wrongRestore.body.data).toEqual({ acked: 0, malformed: 1 })
    const prepareWire = await wireFixture('volume-restore-ack-prepare-done.json')
    const preparedAck = await ack(op.seq, 'DONE', {
      ...prepareWire.result,
      restoreId: restore.id,
    })
    expect(preparedAck.body.data).toEqual({ acked: 1, malformed: 0 })

    const getPath = `/api/v1/backups/volumes/vol_pg/restores/${restore.id}`
    const ready = await call('GET', getPath)
    expect(ready.body.data.restore).toMatchObject({
      status: 'READY',
      stageId: 'ofrestore-stage-01',
      prepareResult: { bytes: 15204352, fileCount: 1204 },
    })
    expect(
      (await call('GET', '/api/v1/backups/volumes/vol_pg/restores')).body.data.restores
    ).toHaveLength(1)

    const applyPath = `${getPath}/apply`
    for (const body of [{}, { confirm: true }]) {
      const denied = await call('POST', applyPath, body)
      expect([400, 409], `${JSON.stringify(body)} -> ${denied.status}`).toContain(denied.status)
    }
    const wrongStage = await call('POST', applyPath, { confirm: true, stageId: 'wrong-stage' })
    expect(wrongStage.body.error.code).toBe('OF_VOLUME_RESTORE_CONFIRMATION_STALE')
    await pool.query(
      `insert into plane_container_instances
         (container_id, instance_id, cluster_id, deployment_id, state, observed_at)
       values ('ctr_pg','inst-1',$1,'dep_ctr_pg','running',now())`,
      [CELL]
    )
    const running = await call('POST', applyPath, { confirm: true, stageId: 'ofrestore-stage-01' })
    expect(running.status).toBe(409)
    expect(running.body.error.code).toBe('OF_VOLUME_RESTORE_CONTAINER_RUNNING')
    await pool.query(
      `update plane_container_instances set state='exited' where container_id='ctr_pg'`
    )
    const duplicatePrepare = await call('POST', restorePath, { recipientPublicKey: RECIPIENT })
    expect(duplicatePrepare.status).toBe(409)
    expect(duplicatePrepare.body.error.code).toBe('OF_VOLUME_RESTORE_BUSY')

    const applied = await call('POST', applyPath, { confirm: true, stageId: 'ofrestore-stage-01' })
    expect(applied.status).toBe(202)
    expect(applied.body.data.restore.status).toBe('APPLY_PENDING')
    const applyOp = await pendingRestoreOp('vol_pg', 'apply')
    expect(applyOp.payload).toEqual({
      ...op.payload,
      phase: 'apply',
      stageId: 'ofrestore-stage-01',
    })
    expect(JSON.stringify(applyOp.payload)).not.toMatch(/http|secret|AKID|X-Amz|objectKey/)

    await call('GET', `/api/internal/clusters/${CELL}/of/cell-ops`, undefined, cellHeaders)
    const { rows: applying } = await pool.query(
      'select status from plane_volume_restores where id=$1',
      [restore.id]
    )
    expect(applying[0].status).toBe('APPLYING')
    const missingPreRestore = await ack(applyOp.seq, 'DONE', {
      phase: 'apply',
      restoreId: restore.id,
      stageId: 'ofrestore-stage-01',
      validation: 'volume-shape',
      bytes: 1000,
      fileCount: 3,
      durationMs: 8,
    })
    expect(missingPreRestore.body.data).toEqual({ acked: 0, malformed: 1 })
    const wrongApplyStage = await ack(applyOp.seq, 'DONE', {
      phase: 'apply',
      restoreId: restore.id,
      stageId: 'ofrestore-other-stage',
      validation: 'volume-shape',
      bytes: 1000,
      fileCount: 3,
      durationMs: 8,
      preRestoreVolume: 'of-prerestore-1',
    })
    expect(wrongApplyStage.body.data).toEqual({ acked: 0, malformed: 1 })
    const applyWire = await wireFixture('volume-restore-ack-apply-done.json')
    const applyDone = await ack(applyOp.seq, 'DONE', {
      ...applyWire.result,
      restoreId: restore.id,
    })
    expect(applyDone.body.data).toEqual({ acked: 1, malformed: 0 })

    const done = await call('GET', getPath)
    expect(done.body.data.restore).toMatchObject({
      status: 'DONE',
      applyResult: {
        preRestoreVolume: 'of-prerestore-vol-01-01',
        bytes: 15204352,
        fileCount: 1204,
      },
      confirmedBy: 'admin:master',
    })
    expect(done.body.data.restore.confirmedAt).toBeTruthy()

    // Terminal cell ops are pruned by retention; the restore row is the durable
    // operator/audit history and must survive that prune.
    await pool.query('delete from plane_cell_ops where id = any($1::text[])', [[op.id, applyOp.id]])
    const retained = await call('GET', getPath)
    expect(retained.status).toBe(200)
    expect(retained.body.data.restore.status).toBe('DONE')

    const { rows: audit } = await pool.query(
      'select action, actor_kind, details from plane_audit_events where resource_id=$1 order by id',
      [restore.id]
    )
    expect(audit.map((r) => r.action)).toEqual(
      expect.arrayContaining([
        'backup.volume_restore.prepare',
        'backup.volume_restore.download_url',
        'backup.volume_restore.prepare_done',
        'backup.volume_restore.apply',
        'backup.volume_restore.apply_done',
      ])
    )
    expect(JSON.stringify(audit.map((r) => r.details))).not.toMatch(/X-Amz-Signature/)
  })

  it('targets another capable cell and binds the restore channel to that cell', async () => {
    const backup = await completedBackup('vol_app')
    const restorePath = `/api/v1/backups/volumes/vol_app/backups/${backup.id}/restore`
    const unsupported = await call('POST', restorePath, {
      targetCellId: OTHER_CELL,
      recipientPublicKey: RECIPIENT,
    })
    expect(unsupported.status).toBe(409)
    expect(unsupported.body.error.code).toBe('OF_CELL_CAPABILITY_MISSING')

    await pool.query(
      `update plane_cells
          set capabilities=jsonb_set(capabilities, '{containerVolumeRestore}', 'true'::jsonb)
        where cell_id=$1`,
      [OTHER_CELL]
    )
    const prepared = await call('POST', restorePath, {
      targetCellId: OTHER_CELL,
      recipientPublicKey: RECIPIENT,
    })
    expect(prepared.status).toBe(202)
    expect(prepared.body.data.restore.targetCellId).toBe(OTHER_CELL)
    const op = await pendingRestoreOp('vol_app', 'prepare')
    expect(op.cell_id).toBe(OTHER_CELL)

    const otherHeaders = {
      authorization: `Bearer ${OTHER_TOKEN}`,
      'content-type': 'application/json',
    }
    const download = await call(
      'POST',
      `/api/internal/clusters/${OTHER_CELL}/of/volume-restores/${op.id}/download-url`,
      {},
      otherHeaders
    )
    expect(download.status).toBe(200)
    const wrongCell = await call(
      'POST',
      `/api/internal/clusters/${OTHER_CELL}/of/volume-restores/${op.id}/download-url`,
      {},
      cellHeaders
    )
    expect(wrongCell.status).toBe(401)
    const acked = await call(
      'POST',
      `/api/internal/clusters/${OTHER_CELL}/of/cell-ops/ack`,
      {
        acks: [
          {
            seq: Number(op.seq),
            status: 'DONE',
            result: {
              phase: 'prepare',
              restoreId: prepared.body.data.restore.id,
              stageId: 'ofrestore-cross-cell',
              validation: 'volume-shape',
              bytes: 1000,
              fileCount: 2,
              durationMs: 7,
            },
          },
        ],
      },
      otherHeaders
    )
    expect(acked.body.data).toEqual({ acked: 1, malformed: 0 })
    const restore = await call(
      'GET',
      `/api/v1/backups/volumes/vol_app/restores/${prepared.body.data.restore.id}`
    )
    expect(restore.body.data.restore).toMatchObject({
      status: 'READY',
      targetCellId: OTHER_CELL,
      stageId: 'ofrestore-cross-cell',
    })
  })

  it('expires stuck restore prepare and apply operations', async () => {
    const backup = await completedBackup()
    const prepared = await call(
      'POST',
      `/api/v1/backups/volumes/vol_pg/backups/${backup.id}/restore`,
      {
        recipientPublicKey: RECIPIENT,
      }
    )
    const op = await pendingRestoreOp('vol_pg', 'prepare')
    await pool.query(
      `update plane_cell_ops set expires_at=now() - interval '1 second' where id=$1`,
      [op.id]
    )
    const tick = await runVolumeBackupTick(deps())
    expect(tick.restoresExpired).toBe(1)
    const restore = await call(
      'GET',
      `/api/v1/backups/volumes/vol_pg/restores/${prepared.body.data.restore.id}`
    )
    expect(restore.body.data.restore.status).toBe('EXPIRED')
    const { rows } = await pool.query('select status from plane_cell_ops where id=$1', [op.id])
    expect(rows[0].status).toBe('EXPIRED')
  })

  it('enforces backups:read / backups:write API-key scopes', async () => {
    const created = await call('POST', '/api/v1/api-keys', {
      label: 'vb-read',
      scopes: ['backups:read'],
    })
    const key = created.body.data.key.token
    const keyHeaders = { authorization: `Bearer ${key}`, 'content-type': 'application/json' }
    expect((await call('GET', '/api/v1/backups/volumes', undefined, keyHeaders)).status).toBe(200)
    expect((await call('GET', '/api/v1/backups/settings', undefined, keyHeaders)).status).toBe(200)
    expect(
      (await call('GET', '/api/v1/backups/volumes/vol_pg/restores', undefined, keyHeaders)).status
    ).toBe(200)
    expect(
      (await call('POST', '/api/v1/backups/volumes/vol_pg/run', undefined, keyHeaders)).status
    ).toBe(403)
    expect(
      (
        await call(
          'POST',
          '/api/v1/backups/volumes/vol_pg/backups/vbk_x/restore',
          { recipientPublicKey: RECIPIENT },
          keyHeaders
        )
      ).status
    ).toBe(403)
    expect(
      (
        await call(
          'PUT',
          '/api/v1/backups/volumes/vol_pg/backups/vbk_x/protection',
          { protected: false },
          keyHeaders
        )
      ).status
    ).toBe(403)
    expect(
      (await call('PUT', '/api/v1/backups/settings', { retentionCount: 3 }, keyHeaders)).status
    ).toBe(403)
  })
})
