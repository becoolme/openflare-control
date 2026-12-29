/* eslint-disable @typescript-eslint/no-explicit-any -- JSON assertions in this e2e test */
/**
 * Backup module e2e: admin trigger serialization, pull-model claim/complete
 * lifecycle, artifact download path safety, retention prune semantics.
 */
import { randomBytes } from 'node:crypto'
import { mkdtemp, writeFile, rm, symlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { Pool } from 'pg'
import { createApp } from './routes.js'
import { expireStaleBackupJobs } from './backupLeases.js'
import { createPlaneStore } from './store.js'
import { resolvePlaneSigningKey } from './signing.js'
import { createSecretsCipher } from './secretsCipher.js'
import type { BundleStore } from 'openflare-control'
import { testMetricsStore } from './metrics/testing.js'
import { createIsolatedTestSchema, type IsolatedTestSchema } from './testing/isolatedTestSchema.js'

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
  let isolated: IsolatedTestSchema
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
    isolated = await createIsolatedTestSchema(url!, 'backup_module')
    pool = isolated.pool
    app = createApp({
      metrics: testMetricsStore(),
      store: createPlaneStore(pool),
      pool,
      bundleStore: new NoBundles(),
      adminToken: ADMIN,
      secrets: TEST_SECRETS_CIPHER,
      signing: resolvePlaneSigningKey('backup-signing-secret-0123456789abcdef'),
      backupToken: RUNNER,
      backupDir,
    })
  }, 60_000)

  afterAll(async () => {
    await isolated?.cleanup()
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
      {
        outcome: 'done',
        artifact: { file, bytes: 16, sha256: 'a'.repeat(64) },
        uploads: [
          // A runner-sent late flag on an in-lease report is stripped: the
          // plane alone attests late acceptance.
          {
            destinationId: 'dest-1',
            name: 'offsite',
            status: 'done',
            key: `pref/${file}`,
            late: true,
          },
        ],
      },
      runner
    )
    expect(done.status).toBe(200)

    const list = await call('GET', '/api/v1/backups')
    const single = await call('GET', `/api/v1/backups/${jobId}`)
    expect(single.status).toBe(200)
    expect(single.body.data.backup.id).toBe(jobId)
    expect(single.body.data.backup.status).toBe('done')
    const row = list.body.data.backups.find((b: any) => b.id === jobId)
    expect(row.status).toBe('done')
    expect(row.artifactFile).toBe(file)
    expect(row.artifactBytes).toBe(16)
    expect(row.encrypted).toBe(false)
    expect(row.late).toBe(false)
    expect(row.attemptCount).toBe(1)

    // download streams the artifact bytes with an attachment disposition
    const res = await app.request(`/api/v1/backups/${jobId}/download`, { headers: auth })
    expect(res.status).toBe(200)
    expect(res.headers.get('content-disposition')).toContain(file)
    expect(await res.text()).toBe('fixture-artifact')

    // retention first reads the recorded keys without deleting the row, so
    // the runner can journal them before any destructive step (#1609)
    const internalRow = await call('GET', `/api/internal/backup/jobs/${jobId}`, undefined, runner)
    expect(internalRow.status).toBe(200)
    expect(internalRow.body.data.job.uploads).toEqual([
      { destinationId: 'dest-1', name: 'offsite', status: 'done', key: `pref/${file}` },
    ])

    // retention prune: internal delete drops finished rows and returns the
    // recorded upload keys so the runner deletes by key, not by recompute (#872)
    const pruned = await call('DELETE', `/api/internal/backup/jobs/${jobId}`, undefined, runner)
    expect(pruned.body.data.deleted).toBe(true)
    expect(pruned.body.data.uploads).toEqual([
      { destinationId: 'dest-1', name: 'offsite', status: 'done', key: `pref/${file}` },
    ])
    const gone = await call('GET', '/api/v1/backups')
    expect(gone.body.data.backups.some((b: any) => b.id === jobId)).toBe(false)
    const missing = await call('GET', `/api/internal/backup/jobs/${jobId}`, undefined, runner)
    expect(missing.status).toBe(404)
    expect(missing.body.error.code).toBe('OF_BACKUP_JOB_NOT_FOUND')
  })

  it('rejects a stale runner after a reclaim, including during the late grace period', async () => {
    const jobs = '/api/internal/backup/jobs'
    const created = await call('POST', '/api/v1/backups', { kind: 'manual' })
    const id = created.body.data.id
    const path = `${jobs}/${id}`
    const post = (action: string, body?: unknown) => call('POST', `${path}/${action}`, body, runner)
    const claim = async () =>
      (await call('POST', jobs + '/claim', { heartbeat: true }, runner)).body.data.job
    const expire = () =>
      pool.query(
        `update plane_backup_jobs set lease_expires_at=now() - interval '1 minute' where id=$1`,
        [id]
      )
    const artifact = {
      file: `openflare-backup-2026-02-04T00-00-00Z-${id}.tar.gz`,
      bytes: 15,
      sha256: 'a'.repeat(64),
    }
    const done = { outcome: 'done', artifact }
    expect(await claim()).toMatchObject({ id, attemptCount: 1 })
    expect((await post('heartbeat')).status).toBe(200)
    await expire()
    expect(await claim()).toMatchObject({ id, attemptCount: 2 })
    for (const attemptCount of [1, undefined]) {
      expect((await post('heartbeat', { attemptCount })).status).toBe(404)
      expect((await post('complete', { outcome: 'failed', attemptCount })).status).toBe(404)
      expect((await post('complete', { ...done, attemptCount })).status).toBe(404)
    }
    expect((await post('heartbeat', { attemptCount: 2 })).status).toBe(200)
    await expire()
    expect((await post('complete', { ...done, attemptCount: 1 })).status).toBe(404)
    expect((await post('complete', { ...done, attemptCount: 2 })).body.data).toMatchObject({
      completed: true,
      late: true,
    })
    await call('DELETE', path, undefined, runner)
  })

  it('records a done report that arrives after a partition-longer-than-the-lease requeue, flagged late and restorable', async () => {
    const created = await call('POST', '/api/v1/backups', { kind: 'manual' })
    const jobId = created.body.data.id as string
    await call('POST', '/api/internal/backup/jobs/claim', undefined, runner)
    const file = `openflare-backup-2026-02-03T00-00-00Z-late-${jobId}.tar.gz`
    await writeFile(join(backupDir, file), 'late-partition-artifact')
    // The plane became unreachable mid-job: heartbeats failed (log-only),
    // the runner finished and uploaded offsite, and only then did its done
    // report get through — after the lease lapsed. Expiring here requeues
    // the row (first attempt), and the same complete request must then
    // record the finished artifact instead of fencing it out.
    await pool.query(
      `update plane_backup_jobs set lease_expires_at=now() - interval '1 minute' where id=$1`,
      [jobId]
    )
    const done = await call(
      'POST',
      `/api/internal/backup/jobs/${jobId}/complete`,
      {
        outcome: 'done',
        artifact: { file, bytes: 24, sha256: 'e'.repeat(64) },
        uploads: [
          { destinationId: 'dest-1', name: 'offsite', status: 'done', key: `pref/${file}` },
        ],
      },
      runner
    )
    expect(done.status).toBe(200)
    expect(done.body.data).toMatchObject({ completed: true, late: true })

    const single = await call('GET', `/api/v1/backups/${jobId}`)
    expect(single.body.data.backup).toMatchObject({
      status: 'done',
      artifactFile: file,
      late: true,
    })
    expect(single.body.data.backup.uploads).toEqual([
      { destinationId: 'dest-1', name: 'offsite', status: 'done', key: `pref/${file}`, late: true },
    ])
    // Restorable from the console surface: the recorded artifact downloads.
    const res = await app.request(`/api/v1/backups/${jobId}/download`, { headers: auth })
    expect(res.status).toBe(200)
    expect(await res.text()).toBe('late-partition-artifact')
    await call('DELETE', `/api/internal/backup/jobs/${jobId}`, undefined, runner)
  })

  it('records a late done report after a terminal lease reap, within the grace window only', async () => {
    const created = await call('POST', '/api/v1/backups', { kind: 'manual' })
    const jobId = created.body.data.id as string
    await call('POST', '/api/internal/backup/jobs/claim', undefined, runner)
    const file = `openflare-backup-2026-02-04T00-00-00Z-late2-${jobId}.tar.gz`
    await writeFile(join(backupDir, file), 'late-after-reap')
    // Final attempt: the reap fails the row inside this very complete call,
    // and the genuine finished artifact resurrects it as done+late.
    await pool.query(
      `update plane_backup_jobs
          set lease_expires_at=now() - interval '1 minute', attempt_count=2
        where id=$1`,
      [jobId]
    )
    const done = await call(
      'POST',
      `/api/internal/backup/jobs/${jobId}/complete`,
      {
        attemptCount: 2,
        outcome: 'done',
        artifact: { file, bytes: 15, sha256: 'f'.repeat(64) },
        uploads: [{ destinationId: 'd1', name: 'offsite', status: 'done', key: `p/${file}` }],
      },
      runner
    )
    expect(done.status).toBe(200)
    expect(done.body.data.late).toBe(true)
    expect((await call('GET', `/api/v1/backups/${jobId}`)).body.data.backup).toMatchObject({
      status: 'done',
      artifactFile: file,
      late: true,
    })
    await call('DELETE', `/api/internal/backup/jobs/${jobId}`, undefined, runner)

    // Beyond the grace window the same report is fenced out: a stale runner
    // cannot resurrect an old failure with an old artifact.
    const stale = await call('POST', '/api/v1/backups', { kind: 'manual' })
    const staleId = stale.body.data.id as string
    await call('POST', '/api/internal/backup/jobs/claim', undefined, runner)
    await pool.query(
      `update plane_backup_jobs
          set lease_expires_at=now() - interval '1 minute', attempt_count=2
        where id=$1`,
      [staleId]
    )
    await expireStaleBackupJobs(pool)
    await pool.query(
      `update plane_backup_jobs set finished_at=now() - interval '25 hours' where id=$1`,
      [staleId]
    )
    const tooLate = await call(
      'POST',
      `/api/internal/backup/jobs/${staleId}/complete`,
      {
        attemptCount: 2,
        outcome: 'done',
        artifact: { file, bytes: 15, sha256: 'f'.repeat(64) },
      },
      runner
    )
    expect(tooLate.status).toBe(404)
    expect(tooLate.body.error.code).toBe('OF_BACKUP_JOB_NOT_RUNNING')
    const row = await pool.query(
      'select status, artifact_file from plane_backup_jobs where id=$1',
      [staleId]
    )
    expect(row.rows[0]).toMatchObject({ status: 'failed', artifact_file: null })
    await call('DELETE', `/api/internal/backup/jobs/${staleId}`, undefined, runner)
  })

  it('accepts age-sealed artifacts, flags them encrypted and serves them opaque', async () => {
    const created = await call('POST', '/api/v1/backups', { kind: 'manual' })
    const jobId = created.body.data.id as string
    await call('POST', '/api/internal/backup/jobs/claim', undefined, runner)
    const file = `openflare-backup-2026-01-03T00-00-00-000Z-manual-${jobId}.tar.gz.age`
    await writeFile(join(backupDir, file), 'age-encryption.org/v1\nfixture')
    const done = await call(
      'POST',
      `/api/internal/backup/jobs/${jobId}/complete`,
      { outcome: 'done', artifact: { file, bytes: 29, sha256: 'b'.repeat(64) } },
      runner
    )
    expect(done.status).toBe(200)
    const list = await call('GET', '/api/v1/backups')
    const row = list.body.data.backups.find((b: any) => b.id === jobId)
    expect(row.artifactFile).toBe(file)
    expect(row.encrypted).toBe(true)
    const res = await app.request(`/api/v1/backups/${jobId}/download`, { headers: auth })
    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')).toBe('application/octet-stream')
    expect(res.headers.get('content-disposition')).toContain(file)
    await call('DELETE', `/api/internal/backup/jobs/${jobId}`, undefined, runner)
  })

  it('refuses a symlinked artifact that escapes the shared backup directory', async () => {
    const outside = join(backupDir, '..', `backup-outside-${Date.now()}.txt`)
    await writeFile(outside, 'of-backup-canary-must-not-download')
    const created = await call('POST', '/api/v1/backups', { kind: 'manual' })
    const jobId = created.body.data.id as string
    await call('POST', '/api/internal/backup/jobs/claim', undefined, runner)
    const file = `openflare-backup-2026-01-04T00-00-00Z-symlink-${jobId}.tar.gz`
    await symlink(outside, join(backupDir, file))
    const done = await call(
      'POST',
      `/api/internal/backup/jobs/${jobId}/complete`,
      { outcome: 'done', artifact: { file, bytes: 38, sha256: 'c'.repeat(64) } },
      runner
    )
    expect(done.status).toBe(200)
    const res = await app.request(`/api/v1/backups/${jobId}/download`, { headers: auth })
    expect(res.status).toBe(409)
    expect(await res.text()).not.toContain('of-backup-canary-must-not-download')
    await call('DELETE', `/api/internal/backup/jobs/${jobId}`, undefined, runner)
    await rm(outside, { force: true })
  })

  it('refuses a symlinked artifact even when it resolves inside the backup directory', async () => {
    // The download open must be atomic with the check (O_NOFOLLOW): a symlink
    // is refused outright, not merely when it escapes. Otherwise the runner —
    // which can write the shared directory — can pass containment with a
    // regular file and swap in a symlink before the stream open, and the
    // plane streams any file it can read. A static inside-pointing symlink is
    // the deterministic probe of the same invariant: if the open follows
    // symlinks at all, this download succeeds.
    const target = `openflare-backup-inside-target-${Date.now()}.bin`
    await writeFile(join(backupDir, target), 'inside-target-content')
    const created = await call('POST', '/api/v1/backups', { kind: 'manual' })
    const jobId = created.body.data.id as string
    await call('POST', '/api/internal/backup/jobs/claim', undefined, runner)
    const file = `openflare-backup-2026-01-05T00-00-00Z-insymlink-${jobId}.tar.gz`
    await symlink(target, join(backupDir, file))
    const done = await call(
      'POST',
      `/api/internal/backup/jobs/${jobId}/complete`,
      { outcome: 'done', artifact: { file, bytes: 21, sha256: 'd'.repeat(64) } },
      runner
    )
    expect(done.status).toBe(200)
    const res = await app.request(`/api/v1/backups/${jobId}/download`, { headers: auth })
    expect(res.status).toBe(409)
    expect(await res.text()).not.toContain('inside-target-content')
    await call('DELETE', `/api/internal/backup/jobs/${jobId}`, undefined, runner)
    await rm(join(backupDir, target), { force: true })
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

  it('operator deletion tombstones the row for runner artifact propagation', async () => {
    const created = await call('POST', '/api/v1/backups', { kind: 'manual' })
    const jobId = created.body.data.id as string
    await call('POST', '/api/internal/backup/jobs/claim', undefined, runner)
    const file = `openflare-backup-2026-02-02T00-00-00Z-del-${jobId}.tar.gz`
    await writeFile(join(backupDir, file), 'doomed-artifact')
    const done = await call(
      'POST',
      `/api/internal/backup/jobs/${jobId}/complete`,
      {
        outcome: 'done',
        artifact: { file, bytes: 15, sha256: 'b'.repeat(64) },
        uploads: [{ destinationId: 'dst-del', name: 'offsite', status: 'done', key: `p/${file}` }],
      },
      runner
    )
    expect(done.status).toBe(200)

    const del = await call('DELETE', `/api/v1/backups/${jobId}`)
    expect(del.status).toBe(200)

    // Invisible on the operator surface immediately…
    expect((await call('GET', `/api/v1/backups/${jobId}`)).status).toBe(404)
    expect((await call('GET', `/api/v1/backups/${jobId}/download`)).status).toBe(404)
    const list = await call('GET', '/api/v1/backups')
    expect(list.body.data.backups.some((b: any) => b.id === jobId)).toBe(false)

    // …but the row survives as a tombstone the runner can consume.
    const dbRow = await pool.query(
      'select status, artifact_file from plane_backup_jobs where id=$1',
      [jobId]
    )
    expect(dbRow.rows[0]?.status).toBe('deleted')
    expect(dbRow.rows[0]?.artifact_file).toBe(file)
    const feed = await call('GET', '/api/internal/backup/jobs/deleted', undefined, runner)
    expect(feed.status).toBe(200)
    const entry = feed.body.data.deleted.find((r: any) => r.id === jobId)
    expect(entry.artifactFile).toBe(file)
    // The recorded upload keys ride along, so the runner can delete the
    // offsite copies it actually made before it drops the row.
    expect(entry.uploads).toEqual([
      { destinationId: 'dst-del', name: 'offsite', status: 'done', key: `p/${file}` },
    ])

    // The runner finishes the propagation by dropping the row.
    const dropped = await call('DELETE', `/api/internal/backup/jobs/${jobId}`, undefined, runner)
    expect(dropped.body.data.deleted).toBe(true)
    expect(dropped.body.data.uploads).toEqual(entry.uploads)
    const feedAfter = await call('GET', '/api/internal/backup/jobs/deleted', undefined, runner)
    expect(feedAfter.body.data.deleted.some((r: any) => r.id === jobId)).toBe(false)
    const dbGone = await pool.query('select 1 from plane_backup_jobs where id=$1', [jobId])
    expect(dbGone.rowCount).toBe(0)
  })

  it('operator deletion of a failed job hard-deletes without a tombstone', async () => {
    const created = await call('POST', '/api/v1/backups', { kind: 'manual' })
    const jobId = created.body.data.id as string
    await call('POST', '/api/internal/backup/jobs/claim', undefined, runner)
    await call(
      'POST',
      `/api/internal/backup/jobs/${jobId}/complete`,
      { outcome: 'failed', error: 'pg_dump exploded' },
      runner
    )
    expect((await call('DELETE', `/api/v1/backups/${jobId}`)).status).toBe(200)
    const dbGone = await pool.query('select 1 from plane_backup_jobs where id=$1', [jobId])
    expect(dbGone.rowCount).toBe(0)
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

  async function activeJobIds(): Promise<string[]> {
    const res = await pool.query(
      "select id from plane_backup_jobs where status in ('pending','running') order by id"
    )
    return res.rows.map((r) => String(r.id))
  }

  async function expectSingleFlight(results: Array<{ status: number; body: any }>) {
    const created = results.filter((r) => r.status === 201)
    const refused = results.filter((r) => r.status === 409)
    expect(created).toHaveLength(1)
    expect(refused).toHaveLength(results.length - 1)
    for (const r of refused) expect(r.body.error.code).toBe('OF_BACKUP_BUSY')
    const active = await activeJobIds()
    expect(active).toEqual([created[0]!.body.data.id])
  }

  it('rejects a second active job at the database level', async () => {
    await pool.query('delete from plane_backup_jobs')
    await pool.query(
      "insert into plane_backup_jobs (id, kind, status) values ('active-one', 'manual', 'pending')"
    )
    await expect(
      pool.query(
        "insert into plane_backup_jobs (id, kind, status) values ('active-two', 'manual', 'running')"
      )
    ).rejects.toMatchObject({
      code: '23505',
      constraint: 'plane_backup_jobs_one_active',
    })
    await pool.query('delete from plane_backup_jobs')
  })

  it('admits exactly one of many parallel operator triggers', async () => {
    await pool.query('delete from plane_backup_jobs')
    const results = await Promise.all(
      Array.from({ length: 8 }, () => call('POST', '/api/v1/backups', { kind: 'manual' }))
    )
    await expectSingleFlight(results)
    await pool.query('delete from plane_backup_jobs')
  })

  it('admits exactly one job when operator and runner triggers race', async () => {
    await pool.query('delete from plane_backup_jobs')
    const results = await Promise.all([
      ...Array.from({ length: 4 }, () => call('POST', '/api/v1/backups', { kind: 'manual' })),
      ...Array.from({ length: 4 }, () =>
        call('POST', '/api/internal/backup/jobs', { kind: 'scheduled' }, runner)
      ),
    ])
    await expectSingleFlight(results)
    await pool.query('delete from plane_backup_jobs')
  })

  it('reaps a stale job before deciding the enqueue is busy', async () => {
    await pool.query('delete from plane_backup_jobs')
    const staleId = `stale${randomBytes(6).toString('hex')}`
    await pool.query(
      `insert into plane_backup_jobs (id, kind, status, requested_at)
       values ($1, 'scheduled', 'pending', now() - interval '25 hours')`,
      [staleId]
    )
    const created = await call('POST', '/api/v1/backups', { kind: 'manual' })
    expect(created.status).toBe(201)
    const stale = await pool.query('select status, error from plane_backup_jobs where id=$1', [
      staleId,
    ])
    expect(stale.rows[0].status).toBe('failed')
    expect(stale.rows[0].error).toMatch(/no backup runner claimed/i)
    expect(await activeJobIds()).toEqual([created.body.data.id])
    await pool.query('delete from plane_backup_jobs')
  })

  it('manages destinations dynamically: encrypted at rest, write-only, plural', async () => {
    const dest = {
      name: 'offsite-r2',
      endpoint: 'https://acct.r2.cloudflarestorage.com',
      bucket: 'openflare-backups',
      accessKey: 'AKIDEXAMPLE',
      secretKey: 'super-secret-key-material',
    }
    const created = await call('POST', '/api/v1/backup-destinations', dest)
    expect(created.status).toBe(201)
    const id = created.body.data.destination.id

    // the admin surface never returns the secret — not even encrypted
    expect(JSON.stringify(created.body)).not.toContain('super-secret-key-material')
    const listed = await call('GET', '/api/v1/backup-destinations')
    expect(JSON.stringify(listed.body)).not.toContain('super-secret-key-material')
    expect(listed.body.data.destinations).toHaveLength(1)

    // at rest the row must not carry plaintext either — that is the point
    const raw = await pool.query('select secret_key from plane_backup_destinations where id=$1', [
      id,
    ])
    expect(raw.rows[0].secret_key).not.toContain('super-secret-key-material')
    expect(raw.rows[0].secret_key).toMatch(/^enc:v2:/)

    // the runner channel decrypts for execution — same trust domain as the db
    const internal = await call('GET', '/api/internal/backup/destinations', undefined, runner)
    expect(internal.status).toBe(200)
    expect(internal.body.data.destinations[0].secretKey).toBe('super-secret-key-material')

    // disabled destinations drop out of the execution set but stay in admin list
    await call('PATCH', `/api/v1/backup-destinations/${id}`, { enabled: false })
    const afterDisable = await call('GET', '/api/internal/backup/destinations', undefined, runner)
    expect(afterDisable.body.data.destinations).toHaveLength(0)
    expect((await call('GET', '/api/v1/backup-destinations')).body.data.destinations).toHaveLength(
      1
    )

    // secret rotation only happens when a new one is provided
    await call('PATCH', `/api/v1/backup-destinations/${id}`, { enabled: true, name: 'renamed' })
    const rotated = await call('GET', '/api/internal/backup/destinations', undefined, runner)
    expect(rotated.body.data.destinations[0].secretKey).toBe('super-secret-key-material')
    expect(rotated.body.data.destinations[0].name).toBe('renamed')

    // wrong runner token gets nothing
    const badAuth = { authorization: 'Bearer wrong', 'content-type': 'application/json' }
    expect(
      (await call('GET', '/api/internal/backup/destinations', undefined, badAuth)).status
    ).toBe(401)

    expect((await call('DELETE', `/api/v1/backup-destinations/${id}`)).status).toBe(200)
    expect((await call('GET', '/api/v1/backup-destinations')).body.data.destinations).toHaveLength(
      0
    )
  })

  it('records per-destination upload outcomes on completion', async () => {
    const enqueued = await call('POST', '/api/internal/backup/jobs', { kind: 'manual' }, runner)
    const claimed = await call('POST', '/api/internal/backup/jobs/claim', undefined, runner)
    const jobId = claimed.body.data.job.id
    const done = await call(
      'POST',
      `/api/internal/backup/jobs/${jobId}/complete`,
      {
        outcome: 'done',
        artifact: {
          file: `openflare-backup-2026-01-02T03-04-05-006Z-manual-${jobId}.tar.gz`,
          bytes: 123,
          sha256: 'a'.repeat(64),
        },
        uploads: [
          {
            destinationId: 'd1',
            name: 'r2',
            status: 'done',
            key: 'p/file.tar.gz',
            endpoint: 'https://s3.example',
            bucket: 'backups',
            region: 'auto',
          },
          { destinationId: 'd2', name: 'minio', status: 'failed', error: 'connection refused' },
        ],
      },
      runner
    )
    expect(done.status).toBe(200)
    const listed = await call('GET', '/api/v1/backups')
    const job = listed.body.data.backups.find((b: any) => b.id === jobId)
    expect(job.uploads).toHaveLength(2)
    // The upload-time target is stored with the key so retention can tell a
    // destination that was later re-pointed from one that still matches.
    expect(job.uploads[0]).toMatchObject({
      key: 'p/file.tar.gz',
      endpoint: 'https://s3.example',
      bucket: 'backups',
      region: 'auto',
    })
    expect(job.uploads[1].status).toBe('failed')
    await call('DELETE', `/api/internal/backup/jobs/${enqueued.body.data.id}`, undefined, runner)
  })

  it('rejects backup endpoints that embed credentials, a query or a fragment', async () => {
    const dest = {
      name: 'creds-in-url',
      endpoint: 'https://minio.example.com',
      bucket: 'b',
      accessKey: 'AKIDEXAMPLE',
      secretKey: 'endpoint-test-secret',
    }
    try {
      for (const endpoint of [
        'https://AKID:sk_SECRET@minio.example.com',
        'https://AKID@minio.example.com',
        'https://minio.example.com?X-Amz-Credential=sk_SECRET',
        'https://minio.example.com#sk_SECRET',
        'ftp://minio.example.com',
      ]) {
        const rejected = await call('POST', '/api/v1/backup-destinations', { ...dest, endpoint })
        expect(rejected.status, endpoint).toBe(400)
        expect(JSON.stringify(rejected.body)).not.toContain('sk_SECRET')
      }
      const created = await call('POST', '/api/v1/backup-destinations', dest)
      expect(created.status).toBe(201)
      const id = created.body.data.destination.id
      const patched = await call('PATCH', `/api/v1/backup-destinations/${id}`, {
        endpoint: 'https://AKID:sk_SECRET@minio.example.com',
      })
      expect(patched.status).toBe(400)
      expect(patched.body.error.message).toMatch(/credentials/)
      const listed = await call('GET', '/api/v1/backup-destinations')
      expect(JSON.stringify(listed.body)).not.toContain('sk_SECRET')
    } finally {
      await pool.query("delete from plane_backup_destinations where name='creds-in-url'")
    }
  })

  it('applies the private-network egress policy to backup endpoints', async () => {
    const base = {
      endpoint: 'https://minio.example.com',
      bucket: 'b',
      accessKey: 'AKIDEXAMPLE',
      secretKey: 'endpoint-egress-test-secret',
    }
    try {
      for (const endpoint of [
        'http://127.0.0.1:9000',
        'http://[::1]:9000',
        'http://localhost:9000',
        'http://169.254.10.20',
        'http://169.254.169.254',
        'http://100.100.100.200',
        'http://[fd00:ec2::254]',
        'http://metadata.google.internal',
      ]) {
        const rejected = await call('POST', '/api/v1/backup-destinations', {
          ...base,
          name: 'egress-rejected',
          endpoint,
        })
        expect(rejected.status, endpoint).toBe(400)
        expect(rejected.body.error.message).toMatch(/endpoint host is not allowed/)
      }

      let index = 0
      for (const endpoint of [
        'http://10.0.0.20:9000',
        'http://172.16.0.10',
        'http://192.168.1.20',
        'http://[fd12::5]:9000',
        'https://minio.example.com',
        'http://minio:9000/backups',
      ]) {
        index += 1
        const created = await call('POST', '/api/v1/backup-destinations', {
          ...base,
          name: `egress-accepted-${index}`,
          endpoint,
        })
        expect(created.status, endpoint).toBe(201)
        const id = created.body.data.destination.id
        expect((await call('DELETE', `/api/v1/backup-destinations/${id}`)).status).toBe(200)
      }
    } finally {
      await pool.query(
        "delete from plane_backup_destinations where name='egress-rejected' or name like 'egress-accepted-%'"
      )
    }
  })

  async function completeWithLeakyErrors(secretKey: string, accessKey: string) {
    const created = await call('POST', '/api/v1/backup-destinations', {
      name: 'leaky',
      endpoint: 'https://minio.example.com',
      bucket: 'b',
      accessKey,
      secretKey,
    })
    expect(created.status).toBe(201)
    const leakyUrl = `https://${accessKey}:${encodeURIComponent(secretKey)}@minio.example.com/b/k`
    const enqueued = await call('POST', '/api/internal/backup/jobs', { kind: 'manual' }, runner)
    const claimed = await call('POST', '/api/internal/backup/jobs/claim', undefined, runner)
    const jobId = claimed.body.data.job.id
    const done = await call(
      'POST',
      `/api/internal/backup/jobs/${jobId}/complete`,
      {
        outcome: 'failed',
        error: `pg_dump failed: secret ${secretKey} key ${accessKey} url ${leakyUrl}`,
        uploads: [
          {
            destinationId: created.body.data.destination.id,
            name: 'leaky',
            status: 'failed',
            error: `Request cannot be constructed from a URL that includes credentials: ${leakyUrl}`,
          },
          { destinationId: 'd2', name: 'other', status: 'failed', error: `raw ${secretKey}` },
        ],
      },
      runner
    )
    expect(done.status).toBe(200)
    return {
      jobId,
      cleanup: async () => {
        await call(
          'DELETE',
          `/api/internal/backup/jobs/${enqueued.body.data.id}`,
          undefined,
          runner
        )
        await pool.query("delete from plane_backup_destinations where name='leaky'")
      },
    }
  }

  it('scrubs destination keys and URL userinfo from reported backup errors', async () => {
    const secretKey = `sk_SENTINEL_${randomBytes(8).toString('hex')}`
    const accessKey = `AKID${randomBytes(6).toString('hex').toUpperCase()}`
    const { jobId, cleanup } = await completeWithLeakyErrors(secretKey, accessKey)
    try {
      const listed = await call('GET', '/api/v1/backups')
      const job = listed.body.data.backups.find((b: any) => b.id === jobId)
      expect(job.status).toBe('failed')
      expect(job.error).toContain('***')
      expect(job.uploads[0].error).toContain('https://***@minio.example.com/b/k')
      const text = JSON.stringify(listed.body)
      expect(text).not.toContain(secretKey)
      expect(text).not.toContain(accessKey)
    } finally {
      await cleanup()
    }
  })

  it('never exposes a destination secret through backup rows or backup reads', async () => {
    // `"`, `/`, `+` and `=` make the raw, URL-encoded, JSON-escaped and
    // base64 forms all distinct from each other.
    const secretKey = `sk_SENTINEL_${randomBytes(8).toString('hex')}"/+=`
    const { jobId, cleanup } = await completeWithLeakyErrors(
      secretKey,
      `AKID${randomBytes(6).toString('hex').toUpperCase()}`
    )
    try {
      const forms = [
        secretKey,
        encodeURIComponent(secretKey),
        JSON.stringify(secretKey).slice(1, -1),
        Buffer.from(secretKey).toString('base64'),
      ]
      const haystacks: string[] = []
      const dbRows = await pool.query('select row_to_json(t)::text as j from plane_backup_jobs t')
      haystacks.push(...dbRows.rows.map((r) => String(r.j)))
      for (const path of [
        '/api/v1/backups',
        '/api/v1/backup-destinations',
        `/api/v1/backups/${jobId}/download`,
      ]) {
        const res = await app.request(path, { headers: auth })
        haystacks.push(await res.text())
      }
      for (const haystack of haystacks) {
        for (const form of forms) expect(haystack).not.toContain(form)
      }
    } finally {
      await cleanup()
    }
  })
})
