/* eslint-disable @typescript-eslint/no-explicit-any -- JSON assertions in this e2e test */
/**
 * Backup module e2e: admin trigger serialization, pull-model claim/complete
 * lifecycle, artifact download path safety, retention prune semantics.
 */
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { Pool } from 'pg'
import { createApp } from './routes.js'
import { createPlaneStore } from './store.js'
import { resolvePlaneSigningKey } from './signing.js'
import { createSecretsCipher } from './secretsCipher.js'
import type { BundleStore } from 'openflare-control'

const url = process.env.DATABASE_URL
const maybe = url ? describe : describe.skip
const ADMIN = 'backup-admin-token-0123456789abcdef00'
const RUNNER = 'backup-runner-token-0123456789abcdef0'
const TEST_SECRETS_CIPHER = createSecretsCipher('test-secrets-cipher-key-0002')

class NoBundles implements BundleStore {
  async put() {
    return { key: 'x', sha256: 'f'.repeat(64) }
  }
  async get() {
    return null
  }
}

maybe('backup module e2e', () => {
  let pool: Pool
  let app: ReturnType<typeof createApp>
  let backupDir: string
  const auth = { authorization: `Bearer ${ADMIN}` }
  const json = { ...auth, 'content-type': 'application/json' }
  const runner = { authorization: `Bearer ${RUNNER}`, 'content-type': 'application/json' }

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

  beforeAll(async () => {
    backupDir = await mkdtemp(join(tmpdir(), 'backup-e2e-'))
    pool = new Pool({ connectionString: url })
    await pool.query(await readFile(new URL('./schema.sql', import.meta.url), 'utf8'))
    app = createApp({
      store: createPlaneStore(pool),
      pool,
      bundleStore: new NoBundles(),
      adminToken: ADMIN,
      secrets: TEST_SECRETS_CIPHER,
      signing: resolvePlaneSigningKey('backup-signing-secret-0123456789abcdef'),
      backupToken: RUNNER,
      backupDir,
    })
  })

  afterAll(async () => {
    await pool.end()
    await rm(backupDir, { recursive: true, force: true })
  })

  it('runs the full manual backup lifecycle', async () => {
    // enqueue through the operator surface
    const created = await call('POST', '/api/v1/backups', { kind: 'manual' })
    expect(created.status).toBe(201)
    const jobId = created.body.data.id as string

    // serialization: a second trigger while active is a 409
    const busy = await call('POST', '/api/v1/backups', {})
    expect(busy.status).toBe(409)

    // the runner authenticates — wrong tokens never reach the queue
    const badAuth = await call('POST', '/api/internal/backup/jobs/claim', undefined, {
      authorization: 'Bearer wrong',
      'content-type': 'application/json',
    })
    expect(badAuth.status).toBe(401)

    const claimed = await call('POST', '/api/internal/backup/jobs/claim', undefined, runner)
    expect(claimed.status).toBe(200)
    expect(claimed.body.data.job.id).toBe(jobId)
    expect(claimed.body.data.job.kind).toBe('manual')

    // a second claim finds nothing
    const empty = await call('POST', '/api/internal/backup/jobs/claim', undefined, runner)
    expect(empty.body.data.job).toBeNull()

    // complete with artifact metadata, then list reflects the outcome
    const file = 'openflare-backup-2026-01-01T00-00-00Z-test.tar.gz'
    await writeFile(join(backupDir, file), 'fixture-artifact')
    const done = await call(
      'POST',
      `/api/internal/backup/jobs/${jobId}/complete`,
      { outcome: 'done', artifact: { file, bytes: 16, sha256: 'a'.repeat(64) } },
      runner
    )
    expect(done.status).toBe(200)

    const list = await call('GET', '/api/v1/backups')
    const row = list.body.data.backups.find((b: any) => b.id === jobId)
    expect(row.status).toBe('done')
    expect(row.artifactFile).toBe(file)
    expect(row.artifactBytes).toBe(16)

    // download streams the artifact bytes with an attachment disposition
    const res = await app.request(`/api/v1/backups/${jobId}/download`, { headers: auth })
    expect(res.status).toBe(200)
    expect(res.headers.get('content-disposition')).toContain(file)
    expect(await res.text()).toBe('fixture-artifact')

    // retention prune: internal delete drops finished rows
    const pruned = await call('DELETE', `/api/internal/backup/jobs/${jobId}`, undefined, runner)
    expect(pruned.body.data.deleted).toBe(true)
    const gone = await call('GET', '/api/v1/backups')
    expect(gone.body.data.backups.some((b: any) => b.id === jobId)).toBe(false)
  })

  it('rejects malformed completion reports honestly', async () => {
    const created = await call('POST', '/api/v1/backups', {})
    const jobId = created.body.data.id as string
    await call('POST', '/api/internal/backup/jobs/claim', undefined, runner)

    // done without artifact metadata
    const noArtifact = await call(
      'POST',
      `/api/internal/backup/jobs/${jobId}/complete`,
      { outcome: 'done' },
      runner
    )
    expect(noArtifact.status).toBe(400)
    // traversal-shaped artifact names never reach the table
    const traversal = await call(
      'POST',
      `/api/internal/backup/jobs/${jobId}/complete`,
      {
        outcome: 'done',
        artifact: { file: '../../etc/passwd', bytes: 1, sha256: 'a'.repeat(64) },
      },
      runner
    )
    expect(traversal.status).toBe(400)
    // failure reports need no artifact
    const failed = await call(
      'POST',
      `/api/internal/backup/jobs/${jobId}/complete`,
      { outcome: 'failed', error: 'pg_dump exploded' },
      runner
    )
    expect(failed.status).toBe(200)
    const list = await call('GET', '/api/v1/backups')
    const row = list.body.data.backups.find((b: any) => b.id === jobId)
    expect(row.status).toBe('failed')
    expect(row.error).toBe('pg_dump exploded')
    // finishing twice is a 404 — the row is no longer running
    const again = await call(
      'POST',
      `/api/internal/backup/jobs/${jobId}/complete`,
      { outcome: 'failed', error: 'x' },
      runner
    )
    expect(again.status).toBe(404)
  })

  it('refuses to delete active jobs but allows finished ones', async () => {
    const created = await call('POST', '/api/v1/backups', {})
    const jobId = created.body.data.id as string
    const active = await call('DELETE', `/api/v1/backups/${jobId}`)
    expect(active.status).toBe(409)
    await call('POST', '/api/internal/backup/jobs/claim', undefined, runner)
    await call(
      'POST',
      `/api/internal/backup/jobs/${jobId}/complete`,
      { outcome: 'failed', error: 'x' },
      runner
    )
    const del = await call('DELETE', `/api/v1/backups/${jobId}`)
    expect(del.status).toBe(200)
  })

  it('runner-side job creation serializes against the operator surface', async () => {
    const created = await call('POST', '/api/internal/backup/jobs', { kind: 'scheduled' }, runner)
    expect(created.status).toBe(201)
    const again = await call('POST', '/api/internal/backup/jobs', { kind: 'scheduled' }, runner)
    expect(again.status).toBe(409)
    // clean up so later tests are not blocked by the active job
    const claimed = await call('POST', '/api/internal/backup/jobs/claim', undefined, runner)
    await call(
      'POST',
      `/api/internal/backup/jobs/${claimed.body.data.job.id}/complete`,
      { outcome: 'failed', error: 'cleanup' },
      runner
    )
    await call('DELETE', `/api/internal/backup/jobs/${created.body.data.id}`, undefined, runner)
  })
})
