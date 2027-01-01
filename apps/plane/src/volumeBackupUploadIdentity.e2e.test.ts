/* eslint-disable @typescript-eslint/no-explicit-any -- JSON assertions in this e2e test */
/**
 * Volume backup upload identity e2e: late completion, stale abort,
 * verification cleanup, controller restart and DONE ack races against a fake
 * S3 store and the real retention/restore path.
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
import { pruneVolumeBackups } from './volumeBackups.js'
import { secretContexts } from './secretContexts.js'

const url = process.env.DATABASE_URL
const maybe = url ? describe : describe.skip
const ADMIN = 'vbackup-identity-admin-token-0123456789'
const CELL = 'vb-id-cell'
const CELL_TOKEN = 'vb-id-cell-token-' + 'a'.repeat(40)
const RECIPIENT = 'age1' + 'q'.repeat(58)
const SECRETS = createSecretsCipher('test-secrets-cipher-key-0003')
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

maybe('volume backup upload identity e2e', () => {
  let pool: Pool
  let app: ReturnType<typeof createApp>
  let s3: Server
  let s3Url: string
  let s3GetHook: ((path: string) => Promise<void>) | null = null
  let s3DeleteHook: ((path: string, query: string) => Promise<void>) | null = null
  const json = { authorization: `Bearer ${ADMIN}`, 'content-type': 'application/json' }
  const cellHeaders = {
    authorization: `Bearer ${CELL_TOKEN}`,
    'content-type': 'application/json',
  }
  const deps = () => ({
    pool,
    secrets: SECRETS,
    backupAgeRecipients: [RECIPIENT],
    backupS3Transport: { addressGuard: () => true },
  })
  const s3Objects = new Map<string, { bytes: Buffer; etag: string }>()
  const s3Uploads = new Map<string, { key: string; parts: Map<number, Buffer> }>()

  async function call(
    method: string,
    path: string,
    body?: unknown,
    headers: Record<string, string> = json
  ): Promise<any> {
    const res = await app.request(path, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    return { status: res.status, body: await res.json().catch(() => null) }
  }

  const cellPath = (opId: string, rest: string) =>
    `/api/internal/clusters/${CELL}/of/volume-backups/${opId}/${rest}`

  async function seedVolume(opts: {
    containerId: string
    volumeId: string
    template?: string | null
  }) {
    const name = 'data'
    const containerName = opts.containerId.replaceAll('_', '-')
    const dep = 'dep_' + opts.containerId
    await pool.query(
      `insert into plane_containers (container_id, team_id, cluster_id, environment_id, name, active_deployment_id, template_id)
       values ($1,'vbteam',$2,'vb-env',$3,$4,$5)`,
      [opts.containerId, CELL, containerName, dep, opts.template ?? null]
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
      [opts.volumeId, opts.containerId, CELL, name]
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

  async function pendingRestoreOp(volumeId: string) {
    const { rows } = await pool.query(
      `select o.id, o.seq, o.cell_id, o.payload from plane_cell_ops o
        where o.resource_key=$1 and o.kind='CONTAINER_VOLUME_RESTORE' and o.status='PENDING'
          and o.payload->>'phase'='prepare'
        order by seq desc limit 1`,
      [volumeId]
    )
    return rows[0] as { id: string; seq: string; cell_id: string; payload: any }
  }

  const ack = (seq: string | number, status: string, result?: unknown, error?: string) =>
    call(
      'POST',
      `/api/internal/clusters/${CELL}/of/cell-ops/ack`,
      { acks: [{ seq: Number(seq), status, result, error }] },
      cellHeaders
    )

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

  async function finishBackup(op: { id: string; seq: string }, bytes = 10, sha = SHA) {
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
      stoppedContainer: true,
      durationMs: 5,
    })
    expect(done.body.data).toEqual({ acked: 1, malformed: 0 })
  }

  async function completedBackup(volumeId = 'vol_pg') {
    await call('POST', `/api/v1/backups/volumes/${volumeId}/run`, { stopContainer: false })
    await finishBackup(await pendingOp(volumeId))
    const history = await call('GET', `/api/v1/backups/volumes/${volumeId}/history`)
    return history.body.data.backups[0]
  }

  beforeAll(async () => {
    s3 = createServer((req, res) => {
      const u = new URL(req.url ?? '/', 'http://x')
      const chunks: Buffer[] = []
      req.on('data', (chunk: Buffer) => chunks.push(chunk))
      req.on('end', () => {
        void (async () => {
          const body = Buffer.concat(chunks)
          const key = u.pathname.replace(/^\/[^/]+/, '')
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
            if (!upload) {
              res.writeHead(404)
              res.end('<Error><Code>NoSuchUpload</Code></Error>')
              return
            }
            upload.parts.set(Number(u.searchParams.get('partNumber')), body)
            const md5 = createHash('md5').update(body).digest('hex')
            res.writeHead(200, { etag: `"${md5}"` })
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
            const composite = `"${createHash('md5')
              .update(Buffer.concat(parts.map((p) => createHash('md5').update(p).digest())))
              .digest('hex')}-${parts.length}"`
            s3Objects.set(key, { bytes: assembled, etag: composite })
            s3Uploads.delete(u.searchParams.get('uploadId') ?? '')
            res.writeHead(200, { 'content-type': 'application/xml' })
            res.end(
              `<CompleteMultipartUploadResult><ETag>${composite}</ETag></CompleteMultipartUploadResult>`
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
            if (s3GetHook) await s3GetHook(u.pathname)
            res.writeHead(200, { 'content-length': String(object.bytes.byteLength) })
            res.end(object.bytes)
            return
          }
          if (req.method === 'DELETE' && s3DeleteHook) await s3DeleteHook(u.pathname, u.search)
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
      signing: resolvePlaneSigningKey('vb-id-test-signing-key-0123456789abcdef'),
      backupToken: 'vbackup-identity-runner-token-0123456789',
      backupS3Transport: { addressGuard: () => true },
      backupAgeRecipients: [RECIPIENT],
    }
    app = createApp(base)
  })

  beforeEach(async () => {
    s3GetHook = null
    s3DeleteHook = null
    s3Objects.clear()
    s3Uploads.clear()
    await pool.query(
      `truncate plane_volume_restores, plane_volume_backups, plane_volume_backup_policies, plane_backup_settings,
                plane_container_volumes, plane_container_deployments, plane_containers,
                plane_backup_destinations, plane_cell_tokens, plane_cells, plane_publications cascade`
    )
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
    await pool.query(
      `insert into plane_cells (cell_id, cluster_id, capabilities) values ($1,$1,$2)`,
      [
        CELL,
        {
          containerVolumeBackup: true,
          containerVolumeRestore: true,
          standaloneContainers: true,
        },
      ]
    )
    await pool.query(`insert into plane_cell_tokens (cell_id, token_hash) values ($1,$2)`, [
      CELL,
      createHash('sha256').update(CELL_TOKEN).digest('hex'),
    ])
    await pool.query(
      `insert into plane_backup_destinations (id, name, endpoint, bucket, access_key, secret_key, region, prefix)
       values ('dest1','primary',$1,'bk','AKID',$2,'auto','ofb')`,
      [s3Url, SECRETS.encrypt('secret', secretContexts.backupDestinationSecretKey('dest1'))]
    )
    await seedVolume({ containerId: 'ctr_pg', volumeId: 'vol_pg', template: 'postgres' })
    await seedVolume({ containerId: 'ctr_app', volumeId: 'vol_app' })
  })

  afterAll(async () => {
    await pool?.query(
      `truncate plane_volume_restores, plane_volume_backups, plane_volume_backup_policies, plane_backup_settings,
                plane_backup_destinations, plane_publications cascade`
    )
    await pool?.query('truncate plane_postgres_tls_ca')
    await pool?.query(
      `delete from plane_cell_ops where kind in ('CONTAINER_VOLUME_BACKUP','CONTAINER_VOLUME_RESTORE')`
    )
    await pool?.end()
    await new Promise((resolve) => s3?.close(resolve))
  })

  it('rejects a stale completion across overlapping starts and keeps the last restorable backup', async () => {
    const prior = await completedBackup()
    await call('PUT', '/api/v1/backups/volumes/policies', {
      volumeIds: ['vol_pg'],
      enabled: false,
      dailyAtUtc: 1,
      retentionCount: 1,
      retentionDays: 0,
    })
    await call('POST', '/api/v1/backups/volumes/vol_pg/run', { stopContainer: false })
    const op = await pendingOp('vol_pg')
    expect((await call('POST', cellPath(op.id, 'start'), START, cellHeaders)).status).toBe(200)
    const uploadA = (
      await pool.query(`select upload_id, object_key from plane_volume_backups where op_id=$1`, [
        op.id,
      ])
    ).rows[0] as { upload_id: string; object_key: string }
    const partsA = await uploadParts(op, [Buffer.alloc(10, 0x61)])

    let releaseVerification!: () => void
    const verificationGate = new Promise<void>((resolve) => {
      releaseVerification = resolve
    })
    let verificationStarted!: () => void
    const verificationReached = new Promise<void>((resolve) => {
      verificationStarted = resolve
    })
    let paused = false
    s3GetHook = async (path) => {
      if (paused || !path.endsWith(`/${uploadA.object_key}`)) return
      paused = true
      verificationStarted()
      await verificationGate
    }
    const completeA = call(
      'POST',
      cellPath(op.id, 'complete'),
      { parts: partsA, bytes: 10, sha256: SHA },
      cellHeaders
    )
    await verificationReached
    // A controller restart (or a duplicate attempt) opens a new upload with
    // identical content while the first completion is still verifying.
    const startB = await call('POST', cellPath(op.id, 'start'), START, cellHeaders)
    expect(startB.status).toBe(200)
    const uploadB = (
      await pool.query(`select upload_id, object_key from plane_volume_backups where op_id=$1`, [
        op.id,
      ])
    ).rows[0] as { upload_id: string; object_key: string }
    expect(uploadB.upload_id).not.toBe(uploadA.upload_id)
    expect(uploadB.object_key).not.toBe(uploadA.object_key)
    releaseVerification()
    const lateA = await completeA
    s3GetHook = null
    expect(lateA.status).toBe(409)
    expect(lateA.body.error.code).toBe('OF_VOLUME_BACKUP_CONFLICT')
    expect(s3Uploads.has(uploadB.upload_id)).toBe(true)
    const { rows: active } = await pool.query(
      `select upload_id, object_key, status, bytes, sha256, upload_completed_at
         from plane_volume_backups where op_id=$1`,
      [op.id]
    )
    expect(active[0]).toMatchObject({
      upload_id: uploadB.upload_id,
      object_key: uploadB.object_key,
      status: 'UPLOADING',
      bytes: null,
      sha256: null,
      upload_completed_at: null,
    })
    // A's DONE claim cannot certify the replacement upload's missing object.
    const staleAck = await ack(op.seq, 'DONE', {
      bytes: 10,
      sha256: SHA,
      stoppedContainer: false,
      durationMs: 5,
    })
    expect(staleAck.body.data).toEqual({ acked: 0, malformed: 1 })

    expect(await pruneVolumeBackups(deps())).toBe(0)
    expect(s3Objects.has(`/${prior.objectKey}`)).toBe(true)
    const restore = await call(
      'POST',
      `/api/v1/backups/volumes/vol_pg/backups/${prior.id}/restore`,
      { recipientPublicKey: RECIPIENT }
    )
    expect(restore.status, JSON.stringify(restore.body)).toBe(202)
    const restoreOp = await pendingRestoreOp('vol_pg')
    const download = await call(
      'POST',
      `/api/internal/clusters/${CELL}/of/volume-restores/${restoreOp.id}/download-url`,
      {},
      cellHeaders
    )
    expect(download.status).toBe(200)
    const restored = await fetch(download.body.data.url)
    expect(restored.status).toBe(200)
    const restoredBytes = Buffer.from(await restored.arrayBuffer())
    expect(createHash('sha256').update(restoredBytes).digest('hex')).toBe(SHA)
  })

  it('rejects a stale abort without disturbing the replacing upload', async () => {
    await call('POST', '/api/v1/backups/volumes/vol_pg/run', { stopContainer: false })
    const op = await pendingOp('vol_pg')
    expect((await call('POST', cellPath(op.id, 'start'), START, cellHeaders)).status).toBe(200)
    const uploadA = (
      await pool.query(`select upload_id from plane_volume_backups where op_id=$1`, [op.id])
    ).rows[0] as { upload_id: string }
    let abortReached!: () => void
    const abortReachedPromise = new Promise<void>((resolve) => {
      abortReached = resolve
    })
    let releaseAbort!: () => void
    const abortGate = new Promise<void>((resolve) => {
      releaseAbort = resolve
    })
    let paused = false
    s3DeleteHook = async (_path, query) => {
      if (paused || !query.includes(`uploadId=${uploadA.upload_id}`)) return
      paused = true
      abortReached()
      await abortGate
    }
    const abortA = call('POST', cellPath(op.id, 'abort'), { error: 'stale abort' }, cellHeaders)
    await abortReachedPromise
    const startB = await call('POST', cellPath(op.id, 'start'), START, cellHeaders)
    expect(startB.status).toBe(200)
    const uploadB = (
      await pool.query(`select upload_id, object_key from plane_volume_backups where op_id=$1`, [
        op.id,
      ])
    ).rows[0] as { upload_id: string; object_key: string }
    expect(uploadB.upload_id).not.toBe(uploadA.upload_id)
    releaseAbort()
    const staleAbort = await abortA
    s3DeleteHook = null
    expect(staleAbort.status).toBe(409)
    expect(staleAbort.body.error.code).toBe('OF_VOLUME_BACKUP_CONFLICT')
    const { rows: kept } = await pool.query(
      `select upload_id, object_key, status from plane_volume_backups where op_id=$1`,
      [op.id]
    )
    expect(kept[0]).toMatchObject({
      upload_id: uploadB.upload_id,
      object_key: uploadB.object_key,
      status: 'UPLOADING',
    })
    expect(s3Uploads.has(uploadB.upload_id)).toBe(true)

    const partsB = await uploadParts(op, [Buffer.alloc(10, 0x61)])
    const completeB = await call(
      'POST',
      cellPath(op.id, 'complete'),
      { parts: partsB, bytes: 10, sha256: SHA },
      cellHeaders
    )
    expect(completeB.status).toBe(200)
    const done = await ack(op.seq, 'DONE', {
      bytes: 10,
      sha256: SHA,
      stoppedContainer: false,
      durationMs: 5,
    })
    expect(done.body.data).toEqual({ acked: 1, malformed: 0 })
  })

  it('rejects the old DONE ack after a restart replaces a completed upload', async () => {
    await call('POST', '/api/v1/backups/volumes/vol_pg/run', { stopContainer: false })
    const op = await pendingOp('vol_pg')
    expect((await call('POST', cellPath(op.id, 'start'), START, cellHeaders)).status).toBe(200)
    const partsA = await uploadParts(op, [Buffer.alloc(10, 0x61)])
    expect(
      (
        await call(
          'POST',
          cellPath(op.id, 'complete'),
          { parts: partsA, bytes: 10, sha256: SHA },
          cellHeaders
        )
      ).status
    ).toBe(200)
    const uploadA = (
      await pool.query(`select upload_id, object_key from plane_volume_backups where op_id=$1`, [
        op.id,
      ])
    ).rows[0] as { upload_id: string; object_key: string }

    const startB = await call('POST', cellPath(op.id, 'start'), START, cellHeaders)
    expect(startB.status).toBe(200)
    const uploadB = (
      await pool.query(`select upload_id, object_key from plane_volume_backups where op_id=$1`, [
        op.id,
      ])
    ).rows[0] as { upload_id: string; object_key: string }
    expect(uploadB.upload_id).not.toBe(uploadA.upload_id)
    expect(uploadB.object_key).not.toBe(uploadA.object_key)
    expect(s3Objects.has(`/${uploadA.object_key}`)).toBe(false)

    const staleAck = await ack(op.seq, 'DONE', {
      bytes: 10,
      sha256: SHA,
      stoppedContainer: false,
      durationMs: 5,
    })
    expect(staleAck.body.data).toEqual({ acked: 0, malformed: 1 })
    const partsB = await uploadParts(op, [Buffer.alloc(10, 0x61)])
    expect(
      (
        await call(
          'POST',
          cellPath(op.id, 'complete'),
          { parts: partsB, bytes: 10, sha256: SHA },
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

  it('rejects a DONE ack whose verified upload identity is no longer active', async () => {
    await call('POST', '/api/v1/backups/volumes/vol_pg/run', { stopContainer: false })
    const op = await pendingOp('vol_pg')
    expect((await call('POST', cellPath(op.id, 'start'), START, cellHeaders)).status).toBe(200)
    const parts = await uploadParts(op, [Buffer.alloc(10, 0x61)])
    expect(
      (
        await call(
          'POST',
          cellPath(op.id, 'complete'),
          { parts, bytes: 10, sha256: SHA },
          cellHeaders
        )
      ).status
    ).toBe(200)
    // Simulate a stale write that attached the completion metadata to another
    // upload identity without clearing the row's completion fields.
    await pool.query(
      `update plane_volume_backups
          set upload_id='up-other', object_key='ofb/volumes/vbteam/vol_pg/other.tar.zst.age'
        where op_id=$1`,
      [op.id]
    )
    const ackRes = await ack(op.seq, 'DONE', {
      bytes: 10,
      sha256: SHA,
      stoppedContainer: false,
      durationMs: 5,
    })
    expect(ackRes.body.data).toEqual({ acked: 0, malformed: 1 })
  })

  it('accepts a concurrent same-attempt completion replay', async () => {
    await call('POST', '/api/v1/backups/volumes/vol_pg/run', { stopContainer: false })
    const op = await pendingOp('vol_pg')
    expect((await call('POST', cellPath(op.id, 'start'), START, cellHeaders)).status).toBe(200)
    const parts = await uploadParts(op, [Buffer.alloc(10, 0x61)])
    const body = { parts, bytes: 10, sha256: SHA }
    const [first, second] = await Promise.all([
      call('POST', cellPath(op.id, 'complete'), body, cellHeaders),
      call('POST', cellPath(op.id, 'complete'), body, cellHeaders),
    ])
    expect(first.status).toBe(200)
    expect(second.status).toBe(200)
    const { rows } = await pool.query(
      `select upload_id, upload_completed_at, bytes, sha256 from plane_volume_backups where op_id=$1`,
      [op.id]
    )
    expect(rows[0].upload_id).toBeTruthy()
    expect(rows[0].upload_completed_at).not.toBeNull()
    expect(Number(rows[0].bytes)).toBe(10)
    expect(rows[0].sha256).toBe(SHA)
    const done = await ack(op.seq, 'DONE', {
      bytes: 10,
      sha256: SHA,
      stoppedContainer: false,
      durationMs: 5,
    })
    expect(done.body.data).toEqual({ acked: 1, malformed: 0 })
  })

  it('does not let a stale verification failure clear a replacement completion', async () => {
    await call('POST', '/api/v1/backups/volumes/vol_pg/run', { stopContainer: false })
    const op = await pendingOp('vol_pg')
    expect((await call('POST', cellPath(op.id, 'start'), START, cellHeaders)).status).toBe(200)
    const partsA = await uploadParts(op, [Buffer.alloc(10, 0x61)])
    const completeBodyA = { parts: partsA, bytes: 10, sha256: SHA }
    expect(
      (await call('POST', cellPath(op.id, 'complete'), completeBodyA, cellHeaders)).status
    ).toBe(200)
    const uploadA = (
      await pool.query(`select upload_id, object_key from plane_volume_backups where op_id=$1`, [
        op.id,
      ])
    ).rows[0] as { upload_id: string; object_key: string }
    // Corrupt the stored object so the replay's re-measurement finds a digest
    // mismatch and wants to clear the recorded completion.
    s3Objects.get(`/${uploadA.object_key}`)!.bytes = Buffer.alloc(10, 0x62)
    let replayReached!: () => void
    const replayReachedPromise = new Promise<void>((resolve) => {
      replayReached = resolve
    })
    let releaseReplay!: () => void
    const replayGate = new Promise<void>((resolve) => {
      releaseReplay = resolve
    })
    let paused = false
    s3GetHook = async (path) => {
      if (paused || !path.endsWith(`/${uploadA.object_key}`)) return
      paused = true
      replayReached()
      await replayGate
    }
    const replayA = call('POST', cellPath(op.id, 'complete'), completeBodyA, cellHeaders)
    await replayReachedPromise
    // The upload is replaced and completes while A's re-measurement is in flight.
    expect((await call('POST', cellPath(op.id, 'start'), START, cellHeaders)).status).toBe(200)
    const uploadB = (
      await pool.query(`select upload_id, object_key from plane_volume_backups where op_id=$1`, [
        op.id,
      ])
    ).rows[0] as { upload_id: string; object_key: string }
    const partsB = await uploadParts(op, [Buffer.alloc(10, 0x61)])
    expect(
      (
        await call(
          'POST',
          cellPath(op.id, 'complete'),
          { parts: partsB, bytes: 10, sha256: SHA },
          cellHeaders
        )
      ).status
    ).toBe(200)
    releaseReplay()
    const staleReplay = await replayA
    s3GetHook = null
    expect(staleReplay.status).toBe(409)
    expect(staleReplay.body.error.code).toBe('OF_VOLUME_BACKUP_CONFLICT')
    expect(s3Objects.has(`/${uploadB.object_key}`)).toBe(true)
    const { rows } = await pool.query(
      `select upload_id, object_key, upload_completed_at, bytes, sha256
         from plane_volume_backups where op_id=$1`,
      [op.id]
    )
    expect(rows[0]).toMatchObject({
      upload_id: uploadB.upload_id,
      object_key: uploadB.object_key,
      sha256: SHA,
    })
    expect(Number(rows[0].bytes)).toBe(10)
    expect(rows[0].upload_completed_at).not.toBeNull()
    const done = await ack(op.seq, 'DONE', {
      bytes: 10,
      sha256: SHA,
      stoppedContainer: false,
      durationMs: 5,
    })
    expect(done.body.data).toEqual({ acked: 1, malformed: 0 })
  })
})
