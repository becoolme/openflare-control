/* eslint-disable @typescript-eslint/no-explicit-any -- JSON assertions in this e2e test */
/**
 * Worker log lifecycle e2e: log rows are keyed by the deterministic worker id
 * (`team:name`), so deleting a worker must purge its rows from both the
 * SQLite log store and the legacy plane_logs table — a same-name recreation
 * must start with a clean log view instead of interleaving the dead
 * instance's retained entries. Preview teardown purges the same way, and a
 * failed purge never fails the delete.
 *
 * Requires DATABASE_URL (CI provides Postgres); skipped otherwise.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { Pool } from 'pg'
import type { BundleStore } from 'openflare-control'
import { randomBytes } from 'node:crypto'
import { applySchema } from './applySchema.js'
import { createSecretsCipher } from './secretsCipher.js'
import { createPlaneStore } from './store.js'
import { createApp } from './routes.js'
import { resolvePlaneSigningKey } from './signing.js'
import { testMetricsStore } from './metrics/testing.js'
import { testLogStore, type LogWriteRecord } from './logstore/index.js'
import { teardownPreview } from './gitPreviews.js'
import { teardownVersionPreview } from './versionPreviews.js'

const url = process.env.DATABASE_URL
const maybe = url ? describe : describe.skip
const TOKEN = 'logs-lifecycle-e2e-token'
const auth = { authorization: `Bearer ${TOKEN}` }
const json = { ...auth, 'content-type': 'application/json' }
const NOW = Date.now()

class NoBundles implements BundleStore {
  async put() {
    return { key: 'x', sha256: 'f'.repeat(64) }
  }
  async get() {
    return null
  }
}

const logRecord = (
  cell: string,
  workerId: string,
  tsMs: number,
  message: string
): LogWriteRecord => ({
  workerId,
  teamId: workerId.slice(0, workerId.indexOf(':')),
  bootId: 'boot-1',
  seq: 1,
  tsMs,
  level: 'info',
  kind: 'outcome',
  message,
  outcome: 'ok',
  status: 200,
  code: null,
  truncated: false,
  invocationId: `inv-${workerId}-${message}`,
  meta: null,
  fields: null,
})

maybe('worker logs lifecycle purge e2e', () => {
  let pool: Pool
  let app: ReturnType<typeof createApp>
  const metrics = testMetricsStore()
  const logstore = testLogStore()
  const suffix = `${Date.now()}-${Math.floor(Math.random() * 1e6)}`.replace(/[^a-z0-9-]/g, '-')
  const cell = `ll-${suffix}`
  const base = `/api/v1/cells/${cell}`
  const signing = resolvePlaneSigningKey('logs-lifecycle-signing-0123456789')

  beforeAll(async () => {
    pool = new Pool({ connectionString: url })
    await applySchema(pool)
    app = createApp({
      metrics,
      logstore,
      store: createPlaneStore(pool),
      pool,
      bundleStore: new NoBundles(),
      adminToken: TOKEN,
      secrets: createSecretsCipher('logs-lifecycle-secrets-key-0001'),
      signing,
    })
    await pool.query(
      'insert into plane_cells (cell_id, cluster_id) values ($1,$1) on conflict do nothing',
      [cell]
    )
  })
  afterAll(async () => {
    await pool.query('delete from plane_logs where cell_id=$1', [cell]).catch(() => {})
    await pool
      .query('delete from plane_worker_log_deletions where cell_id=$1', [cell])
      .catch(() => {})
    await pool.query('delete from plane_git_previews where cell_id=$1', [cell]).catch(() => {})
    await pool.query('delete from plane_version_previews where cell_id=$1', [cell]).catch(() => {})
    await pool.query('delete from plane_workers where cluster_id=$1', [cell]).catch(() => {})
    await pool
      .query('delete from plane_teams where team_id like $1', [`%-${suffix}`])
      .catch(() => {})
    await pool.end()
  })

  async function call(
    method: string,
    path: string,
    body?: unknown
  ): Promise<{ status: number; body: any }> {
    const res = await app.request(path, {
      method,
      headers: json,
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    const text = await res.text()
    return { status: res.status, body: text ? JSON.parse(text) : null }
  }

  const createTeam = async (team: string) => {
    expect((await call('POST', '/api/v1/teams', { teamId: team, name: team })).status).toBe(201)
  }
  const createWorker = async (team: string, name: string) => {
    expect((await call('POST', `${base}/workers`, { teamId: team, name })).status).toBe(201)
  }
  const deleteWorker = (team: string, name: string) =>
    call('DELETE', `${base}/teams/${team}/workers/${name}`)
  const workerLogs = async (team: string, name: string) => {
    const res = await call(
      'GET',
      `${base}/teams/${team}/workers/${name}/logs?since=${NOW - 60_000}`
    )
    return res.body.data.logs as { message: string }[]
  }
  const queuedLogPurges = async (workerId: string) =>
    Number(
      (
        await pool.query(
          'select count(*)::int as n from plane_worker_log_deletions where cell_id=$1 and worker_id=$2',
          [cell, workerId]
        )
      ).rows[0]!.n
    )

  it('worker deletion purges old logs so a same-name recreation starts clean', async () => {
    const team = `wl-${suffix}`
    await createTeam(team)
    await createWorker(team, 'api')
    const workerId = `${team}:api`
    const controlWorker = `${team}:web`
    await createWorker(team, 'web')
    await pool.query(
      `insert into plane_logs (cell_id, worker_id, boot_id, seq, ts_ms, message)
       values ($1,$2,'b1',1,$4,'dead-worker-log'), ($1,$3,'b1',1,$4,'surviving-worker-log')`,
      [cell, workerId, controlWorker, NOW]
    )
    logstore.writeBatchInline(cell, 'boot-1', [
      logRecord(cell, workerId, NOW, 'dead-worker-log'),
      logRecord(cell, controlWorker, NOW, 'surviving-worker-log'),
    ])

    expect((await deleteWorker(team, 'api')).status).toBe(200)

    const deadRows = await pool.query(
      'select count(*)::int as n from plane_logs where cell_id=$1 and worker_id=$2',
      [cell, workerId]
    )
    expect(deadRows.rows[0]!.n).toBe(0)
    expect(await queuedLogPurges(workerId)).toBe(0)
    const survivingRows = await pool.query(
      'select count(*)::int as n from plane_logs where cell_id=$1 and worker_id=$2',
      [cell, controlWorker]
    )
    expect(survivingRows.rows[0]!.n).toBe(1)

    // Recreate the same deterministic worker id and write one new log row.
    await createWorker(team, 'api')
    logstore.writeBatchInline(cell, 'boot-2', [
      logRecord(cell, workerId, NOW, 'recreated-worker-log'),
    ])
    expect((await workerLogs(team, 'api')).map((row) => row.message)).toEqual([
      'recreated-worker-log',
    ])
  })

  it('still deletes the worker when the log purge fails and retries the purge from the sweep', async () => {
    const team = `wf-${suffix}`
    await createTeam(team)
    await createWorker(team, 'api')
    const workerId = `${team}:api`
    await pool.query(
      `insert into plane_logs (cell_id, worker_id, boot_id, seq, ts_ms, message)
       values ($1,$2,'b1',1,$3,'legacy-log')`,
      [cell, workerId, NOW]
    )
    logstore.writeBatchInline(cell, 'boot-1', [logRecord(cell, workerId, NOW, 'sqlite-log')])
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const original = logstore.deleteWorkerRows.bind(logstore)
    logstore.deleteWorkerRows = async () => {
      throw new Error('sqlite locked')
    }
    try {
      expect((await deleteWorker(team, 'api')).status).toBe(200)
      expect(warn).toHaveBeenCalledWith(
        'worker logs cleanup failed',
        expect.objectContaining({ cell, worker: workerId })
      )
    } finally {
      logstore.deleteWorkerRows = original
      warn.mockRestore()
    }
    const worker = await pool.query('select 1 from plane_workers where id=$1 and cluster_id=$2', [
      workerId,
      cell,
    ])
    expect(worker.rows).toHaveLength(0)
    // The legacy-table purge still ran despite the logstore failure.
    const legacy = await pool.query(
      'select count(*)::int as n from plane_logs where cell_id=$1 and worker_id=$2',
      [cell, workerId]
    )
    expect(legacy.rows[0]!.n).toBe(0)
    // The SQLite failure left a durable retry record and the dead worker's
    // logstore rows in place.
    expect(await queuedLogPurges(workerId)).toBe(1)
    expect(
      (
        await logstore.query({
          cellId: cell,
          workerIds: [workerId],
          since: NOW - 60_000,
          limit: 100,
        })
      ).logs
    ).toHaveLength(1)

    // A subsequent sweep retries the queued purge and clears the record only
    // after the logstore succeeds.
    const pruned = await call('POST', '/api/v1/maintenance/prune', {})
    expect(pruned.status).toBe(200)
    expect(await queuedLogPurges(workerId)).toBe(0)
    expect(
      (
        await logstore.query({
          cellId: cell,
          workerIds: [workerId],
          since: NOW - 60_000,
          limit: 100,
        })
      ).logs
    ).toEqual([])
  })

  it('a retried purge keeps the logs of a worker recreated since', async () => {
    const team = `wr-${suffix}`
    await createTeam(team)
    await createWorker(team, 'api')
    const workerId = `${team}:api`
    const failingDelete = async (message: string, tsMs: number) => {
      logstore.writeBatchInline(cell, `boot-${message}`, [logRecord(cell, workerId, tsMs, message)])
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
      const purge = vi
        .spyOn(logstore, 'deleteWorkerRows')
        .mockRejectedValue(new Error('sqlite locked'))
      try {
        expect((await deleteWorker(team, 'api')).status).toBe(200)
      } finally {
        purge.mockRestore()
        warn.mockRestore()
      }
      expect(await queuedLogPurges(workerId)).toBe(1)
    }
    const queuedAt = async () =>
      (
        await pool.query<{ created_at: Date }>(
          'select created_at from plane_worker_log_deletions where cell_id=$1 and worker_id=$2',
          [cell, workerId]
        )
      ).rows[0]!.created_at.getTime()

    await failingDelete('first-worker-log', NOW - 1_000)
    const firstDeletion = await queuedAt()
    await createWorker(team, 'api')
    // The second deletion moves the queued record, so one retry covers both.
    await failingDelete('second-worker-log', firstDeletion + 1)
    const secondDeletion = await queuedAt()
    expect(secondDeletion).toBeGreaterThan(firstDeletion)

    await createWorker(team, 'api')
    const liveTs = secondDeletion + 1_000
    logstore.writeBatchInline(cell, 'boot-live', [logRecord(cell, workerId, liveTs, 'live-log')])
    await pool.query(
      `insert into plane_logs (cell_id, worker_id, boot_id, seq, ts_ms, message)
       values ($1,$2,'b1',1,$3,'dead-legacy-log'), ($1,$2,'b2',1,$4,'live-legacy-log')`,
      [cell, workerId, secondDeletion, liveTs]
    )

    expect((await call('POST', '/api/v1/maintenance/prune', {})).status).toBe(200)
    expect(await queuedLogPurges(workerId)).toBe(0)
    const { logs } = await logstore.query({
      cellId: cell,
      workerIds: [workerId],
      since: NOW - 60_000,
      until: liveTs,
      limit: 100,
    })
    expect(logs.map((row) => row.message)).toEqual(['live-log'])
    const legacy = await pool.query(
      'select message from plane_logs where cell_id=$1 and worker_id=$2',
      [cell, workerId]
    )
    expect(legacy.rows).toEqual([{ message: 'live-legacy-log' }])
  })

  it('preview teardown purges the preview worker logs', async () => {
    const team = `pv-${suffix}`
    await createTeam(team)
    const workerName = 'pr-1--api'
    const workerId = `${team}:${workerName}`
    await pool.query(
      'insert into plane_workers (id, team_id, cluster_id, name) values ($1,$2,$3,$4)',
      [workerId, team, cell, workerName]
    )
    await pool.query(
      `insert into plane_logs (cell_id, worker_id, boot_id, seq, ts_ms, message)
       values ($1,$2,'b1',1,$3,'preview-log')`,
      [cell, workerId, NOW]
    )
    logstore.writeBatchInline(cell, 'boot-1', [logRecord(cell, workerId, NOW, 'preview-log')])
    const previewId = randomBytes(13).toString('hex')
    await pool.query(
      `insert into plane_git_previews
         (preview_id, team_id, cell_id, provider, pr_number, is_fork, head_sha,
          base_worker_id, worker_id, worker_name, target_type, hostname, access_mode,
          access_token_sha256, status, worker_created, expires_at)
       values ($1,$2,$3,'github',1,false,$4,$7,$5,$6,'worker','pr-1--api.preview.example.com',
               'TOKEN',$8,'TEARDOWN_PENDING',true,now()+interval '1 day')`,
      [previewId, team, cell, 'a'.repeat(40), workerId, workerName, `${team}:api`, 'b'.repeat(64)]
    )

    const outcome = await teardownPreview({ pool, signing, metrics, logstore }, previewId)

    expect(outcome).toBe('TORN_DOWN')
    expect(await queuedLogPurges(workerId)).toBe(0)
    const legacy = await pool.query(
      'select count(*)::int as n from plane_logs where cell_id=$1 and worker_id=$2',
      [cell, workerId]
    )
    expect(legacy.rows[0]!.n).toBe(0)
    expect(
      (
        await logstore.query({
          cellId: cell,
          workerIds: [workerId],
          since: NOW - 60_000,
          limit: 100,
        })
      ).logs
    ).toEqual([])
  })

  it('preview teardown keeps a durable purge record when the logstore purge fails', async () => {
    const team = `pvf-${suffix}`
    await createTeam(team)
    const workerName = 'pr-3--api'
    const workerId = `${team}:${workerName}`
    await pool.query(
      'insert into plane_workers (id, team_id, cluster_id, name) values ($1,$2,$3,$4)',
      [workerId, team, cell, workerName]
    )
    await pool.query(
      `insert into plane_logs (cell_id, worker_id, boot_id, seq, ts_ms, message)
       values ($1,$2,'b1',1,$3,'preview-retry-log')`,
      [cell, workerId, NOW]
    )
    logstore.writeBatchInline(cell, 'boot-1', [logRecord(cell, workerId, NOW, 'preview-retry-log')])
    const previewId = randomBytes(13).toString('hex')
    await pool.query(
      `insert into plane_git_previews
         (preview_id, team_id, cell_id, provider, pr_number, is_fork, head_sha,
          base_worker_id, worker_id, worker_name, target_type, hostname, access_mode,
          access_token_sha256, status, worker_created, expires_at)
       values ($1,$2,$3,'github',3,false,$4,$7,$5,$6,'worker','pr-3--api.preview.example.com',
               'TOKEN',$8,'TEARDOWN_PENDING',true,now()+interval '1 day')`,
      [previewId, team, cell, 'a'.repeat(40), workerId, workerName, `${team}:api`, 'b'.repeat(64)]
    )

    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const original = logstore.deleteWorkerRows.bind(logstore)
    logstore.deleteWorkerRows = async () => {
      throw new Error('sqlite locked')
    }
    try {
      expect(await teardownPreview({ pool, signing, metrics, logstore }, previewId)).toBe(
        'TORN_DOWN'
      )
      expect(warn).toHaveBeenCalledWith(
        'preview worker logs cleanup failed',
        expect.objectContaining({ cell, worker: workerId })
      )
    } finally {
      logstore.deleteWorkerRows = original
      warn.mockRestore()
    }
    expect(await queuedLogPurges(workerId)).toBe(1)
    expect(
      (
        await logstore.query({
          cellId: cell,
          workerIds: [workerId],
          since: NOW - 60_000,
          limit: 100,
        })
      ).logs
    ).toHaveLength(1)

    const pruned = await call('POST', '/api/v1/maintenance/prune', {})
    expect(pruned.status).toBe(200)
    expect(await queuedLogPurges(workerId)).toBe(0)
    const legacy = await pool.query(
      'select count(*)::int as n from plane_logs where cell_id=$1 and worker_id=$2',
      [cell, workerId]
    )
    expect(legacy.rows[0]!.n).toBe(0)
    expect(
      (
        await logstore.query({
          cellId: cell,
          workerIds: [workerId],
          since: NOW - 60_000,
          limit: 100,
        })
      ).logs
    ).toEqual([])
  })

  it('version preview teardown purges the preview worker logs', async () => {
    const team = `vpl-${suffix}`
    await createTeam(team)
    const workerName = 'vp-1-api-deadbeef'
    const workerId = `${team}:${workerName}`
    await pool.query(
      'insert into plane_workers (id, team_id, cluster_id, name) values ($1,$2,$3,$4)',
      [workerId, team, cell, workerName]
    )
    await pool.query(
      `insert into plane_logs (cell_id, worker_id, boot_id, seq, ts_ms, message)
       values ($1,$2,'b1',1,$3,'version-preview-log')`,
      [cell, workerId, NOW]
    )
    logstore.writeBatchInline(cell, 'boot-1', [
      logRecord(cell, workerId, NOW, 'version-preview-log'),
    ])
    const previewId = `pv${randomBytes(12).toString('hex')}`
    await pool.query(
      `insert into plane_version_previews
         (preview_id, team_id, cell_id, base_worker_id, base_worker_name, version_id,
          preview_worker_id, preview_worker_name, preview_version_id, hostname,
          access_mode, access_token_sha256, status, teardown_status, expires_at)
       values ($1,$2,$3,$4,'api','v-base',$5,$6,'v-preview',
               'vp.preview.example.com','TOKEN',$7,'TEARDOWN_PENDING','DELETED',
               now()+interval '1 day')`,
      [previewId, team, cell, `${team}:api`, workerId, workerName, 'b'.repeat(64)]
    )

    const outcome = await teardownVersionPreview({ pool, signing, metrics, logstore }, previewId)

    expect(outcome).toBe('TORN_DOWN')
    expect(await queuedLogPurges(workerId)).toBe(0)
    const legacy = await pool.query(
      'select count(*)::int as n from plane_logs where cell_id=$1 and worker_id=$2',
      [cell, workerId]
    )
    expect(legacy.rows[0]!.n).toBe(0)
    expect(
      (
        await logstore.query({
          cellId: cell,
          workerIds: [workerId],
          since: NOW - 60_000,
          limit: 100,
        })
      ).logs
    ).toEqual([])
  })

  it('preview teardowns purge leftover logs when the worker row is already gone', async () => {
    const gitTeam = `pgr-${suffix}`
    await createTeam(gitTeam)
    const gitWorkerId = `${gitTeam}:pr-2--api`
    await pool.query(
      `insert into plane_logs (cell_id, worker_id, boot_id, seq, ts_ms, message)
       values ($1,$2,'b1',1,$3,'leftover-git-log')`,
      [cell, gitWorkerId, NOW]
    )
    logstore.writeBatchInline(cell, 'boot-1', [
      logRecord(cell, gitWorkerId, NOW, 'leftover-git-log'),
    ])
    const gitPreviewId = randomBytes(13).toString('hex')
    await pool.query(
      `insert into plane_git_previews
         (preview_id, team_id, cell_id, provider, pr_number, is_fork, head_sha,
          base_worker_id, worker_id, worker_name, target_type, hostname, access_mode,
          access_token_sha256, status, worker_created, expires_at)
       values ($1,$2,$3,'github',2,false,$4,$7,$5,$6,'worker','pr-2--api.preview.example.com',
               'TOKEN',$8,'TEARDOWN_PENDING',true,now()+interval '1 day')`,
      [
        gitPreviewId,
        gitTeam,
        cell,
        'a'.repeat(40),
        gitWorkerId,
        'pr-2--api',
        `${gitTeam}:api`,
        'b'.repeat(64),
      ]
    )
    expect(await teardownPreview({ pool, signing, metrics, logstore }, gitPreviewId)).toBe(
      'TORN_DOWN'
    )

    const versionTeam = `pvr-${suffix}`
    await createTeam(versionTeam)
    const versionWorkerId = `${versionTeam}:vp-2-api-deadbeef`
    await pool.query(
      `insert into plane_logs (cell_id, worker_id, boot_id, seq, ts_ms, message)
       values ($1,$2,'b1',1,$3,'leftover-version-log')`,
      [cell, versionWorkerId, NOW]
    )
    logstore.writeBatchInline(cell, 'boot-1', [
      logRecord(cell, versionWorkerId, NOW, 'leftover-version-log'),
    ])
    const versionPreviewId = `pv${randomBytes(12).toString('hex')}`
    await pool.query(
      `insert into plane_version_previews
         (preview_id, team_id, cell_id, base_worker_id, base_worker_name, version_id,
          preview_worker_id, preview_worker_name, preview_version_id, hostname,
          access_mode, access_token_sha256, status, teardown_status, expires_at)
       values ($1,$2,$3,$4,'api','v-base',$5,$6,'v-preview',
               'vp2.preview.example.com','TOKEN',$7,'TEARDOWN_PENDING','DELETED',
               now()+interval '1 day')`,
      [
        versionPreviewId,
        versionTeam,
        cell,
        `${versionTeam}:api`,
        versionWorkerId,
        'vp-2-api-deadbeef',
        'b'.repeat(64),
      ]
    )
    expect(
      await teardownVersionPreview({ pool, signing, metrics, logstore }, versionPreviewId)
    ).toBe('TORN_DOWN')

    for (const workerId of [gitWorkerId, versionWorkerId]) {
      const legacy = await pool.query(
        'select count(*)::int as n from plane_logs where cell_id=$1 and worker_id=$2',
        [cell, workerId]
      )
      expect(legacy.rows[0]!.n).toBe(0)
      expect(
        (
          await logstore.query({
            cellId: cell,
            workerIds: [workerId],
            since: NOW - 60_000,
            limit: 100,
          })
        ).logs
      ).toEqual([])
    }
  })
})
