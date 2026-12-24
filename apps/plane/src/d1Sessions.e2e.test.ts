/* eslint-disable @typescript-eslint/no-explicit-any -- JSON assertions in this e2e test */
/**
 * D1 session API e2e: session constraints/bookmarks travel through the plane
 * query path, the ACK reports a signed bookmark that callers can pin the next
 * read to, and the scenario exercises a replicated test database with a
 * lagging read replica to prove read-your-writes within a session.
 *
 * Requires DATABASE_URL (CI provides Postgres); skipped otherwise.
 */
import { createHash, createHmac } from 'node:crypto'
import { copyFileSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { readFile } from 'node:fs/promises'
import { DatabaseSync } from 'node:sqlite'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { Pool } from 'pg'
import type { BundleStore } from 'openflare-control'
import { createApp } from './routes.js'
import { createPlaneStore } from './store.js'
import { createSecretsCipher } from './secretsCipher.js'
import { testMetricsStore } from './metrics/testing.js'

const url = process.env.DATABASE_URL
const maybe = url ? describe : describe.skip
const TOKEN = 'd1-sessions-token-0123456789'
const CELL_TOKEN = 'd1-sessions-cell-token-0123456789'
const BOOKMARK_KEY = Buffer.from('0123456789abcdef0123456789abcdef')

class NoBundles implements BundleStore {
  async put() {
    return { key: 'x', sha256: 'f'.repeat(64) }
  }
  async get() {
    return null
  }
}

/** Same fixed-width HMAC bookmark shape as the runtime's bookmark.rs:
 *  `{epoch:016x}-{lsn:016x}-{hmac16hex}`, lexical order == commit order. */
function signBookmark(databaseId: string, epoch: number, lsn: number): string {
  const e = epoch.toString(16).padStart(16, '0')
  const l = lsn.toString(16).padStart(16, '0')
  const tag = createHmac('sha256', BOOKMARK_KEY)
    .update(`${databaseId}|${e}|${l}`)
    .digest('hex')
    .slice(0, 16)
  return `${e}-${l}-${tag}`
}

function verifyBookmark(
  databaseId: string,
  bookmark: string
): { epoch: number; lsn: number } | null {
  const parts = bookmark.split('-')
  if (parts.length !== 3 || parts.some((part) => part.length !== 16)) return null
  const epoch = Number.parseInt(parts[0]!, 16)
  const lsn = Number.parseInt(parts[1]!, 16)
  if (!Number.isSafeInteger(epoch) || !Number.isSafeInteger(lsn)) return null
  if (signBookmark(databaseId, epoch, lsn) !== bookmark) return null
  return { epoch, lsn }
}

const isWriteSql = (sql: string) => !/^\s*(?:select|with|explain)\b/i.test(sql)

/**
 * A minimal replicated test database: one SQLite writer plus an immutable
 * replica snapshot updated only when `syncReplica()` is called. Query routing
 * mirrors the runtime contract: writes and first-primary go to the writer,
 * unconstrained reads go to the replica, and bookmark-pinned reads use the
 * replica only when its watermark is at or ahead of the requested commit.
 */
class ReplicatedD1Cell {
  private readonly writer: DatabaseSync
  private replica: DatabaseSync | null = null
  private readonly writerPath: string
  private readonly replicaPath: string
  private writerLsn = 0
  private replicaLsn = 0
  private readonly epoch = 1
  syncs = 0

  constructor(
    private readonly databaseId: string,
    private readonly dir: string
  ) {
    this.writerPath = join(dir, 'writer.sqlite')
    this.replicaPath = join(dir, 'replica.sqlite')
    this.writer = new DatabaseSync(this.writerPath)
    copyFileSync(this.writerPath, this.replicaPath)
    this.replica = new DatabaseSync(this.replicaPath)
  }

  close(): void {
    this.writer.close()
    this.replica?.close()
    this.replica = null
  }

  /** Publish the writer's current snapshot to the replica. */
  syncReplica(): void {
    this.replica?.close()
    copyFileSync(this.writerPath, this.replicaPath)
    this.replica = new DatabaseSync(this.replicaPath)
    this.replicaLsn = this.writerLsn
    this.syncs++
  }

  execute(payload: { sql: string; params?: unknown[]; session?: string }): {
    result: unknown
    bookmark: string | null
    servedBy: 'writer' | 'replica'
  } {
    const write = isWriteSql(payload.sql)
    let servedBy: 'writer' | 'replica' = 'writer'
    if (!write) {
      const session = payload.session
      if (session === 'first-primary') servedBy = 'writer'
      else if (session && session !== 'first-unconstrained') {
        const wanted = verifyBookmark(this.databaseId, session)
        if (
          wanted &&
          this.replica &&
          (this.epoch > wanted.epoch ||
            (this.epoch === wanted.epoch && this.replicaLsn >= wanted.lsn))
        ) {
          servedBy = 'replica'
        }
      } else if (this.replica) {
        servedBy = 'replica'
      }
    }
    const db = servedBy === 'replica' ? this.replica! : this.writer
    const stmt = db.prepare(payload.sql)
    let rows: unknown[]
    if (write) {
      stmt.run(...((payload.params ?? []) as never[]))
      rows = []
      this.writerLsn += 1
    } else {
      rows = stmt.all(...((payload.params ?? []) as never[])).map((row) => ({ ...row }))
    }
    const lsn = servedBy === 'writer' ? this.writerLsn : this.replicaLsn
    return {
      // Same normalized shape the runtime cell-controller acks for `/execute`
      // (an array engine response is wrapped in `{results: [...]}`).
      result: {
        results: [
          {
            success: true,
            results: rows,
            meta: { rows_read: rows.length, rows_written: write ? 1 : 0 },
          },
        ],
      },
      bookmark: signBookmark(this.databaseId, this.epoch, lsn),
      servedBy,
    }
  }
}

maybe('d1 sessions e2e', () => {
  let pool: Pool
  let app: ReturnType<typeof createApp>
  const suffix = `${Date.now()}-${Math.floor(Math.random() * 1e6)}`
  const cell = `d1s-${suffix}`.slice(0, 63)
  const team = `tm-${suffix}`.slice(0, 63)
  const base = `/api/v1/cells/${cell}`
  const json = { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' }
  const cellAuth = { authorization: `Bearer ${CELL_TOKEN}` }
  const cellJson = { ...cellAuth, 'content-type': 'application/json' }
  let databaseId = ''
  let tempRoot = ''
  let replicated: ReplicatedD1Cell

  beforeAll(async () => {
    pool = new Pool({ connectionString: url })
    await pool.query(await readFile(new URL('./schema.sql', import.meta.url), 'utf8'))
    app = createApp({
      metrics: testMetricsStore(),
      store: createPlaneStore(pool),
      pool,
      bundleStore: new NoBundles(),
      adminToken: TOKEN,
      secrets: createSecretsCipher('d1-sessions-secrets-key-000001'),
    })
    expect((await call('POST', '/api/v1/cells', { cellId: cell })).status).toBe(201)
    expect(
      (await call('POST', '/api/v1/teams', { teamId: team, name: 'Sessions E2E' })).status
    ).toBe(201)
    await pool.query(
      `insert into plane_cell_tokens (cell_id, token_hash) values ($1,$2)
       on conflict (cell_id) do update set token_hash=excluded.token_hash`,
      [cell, createHash('sha256').update(CELL_TOKEN).digest('hex')]
    )
    const db = await call('POST', `${base}/d1/databases`, { teamId: team, name: 'sessions' })
    expect(db.status).toBe(201)
    databaseId = db.body.data.database.database_id
    tempRoot = mkdtempSync(join(tmpdir(), 'of-d1-sessions-'))
    replicated = new ReplicatedD1Cell(databaseId, tempRoot)
  })

  afterAll(async () => {
    replicated?.close()
    if (tempRoot) rmSync(tempRoot, { recursive: true, force: true })
    await pool.end()
  })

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
    const text = await res.text()
    return { status: res.status, body: text ? JSON.parse(text) : null }
  }

  const query = (body: unknown) => call('POST', `${base}/d1/databases/${databaseId}/query`, body)

  async function pullOp(opId: string): Promise<any> {
    const pulled = await call(
      'GET',
      `/api/internal/clusters/${cell}/of/d1-ops`,
      undefined,
      cellAuth
    )
    expect(pulled.status).toBe(200)
    const op = pulled.body.data.ops.find((candidate: any) => candidate.id === opId)
    expect(op).toBeTruthy()
    return op
  }

  async function ackOp(op: { seq: number }, result: unknown, bookmark?: string): Promise<any> {
    return call(
      'POST',
      `/api/internal/clusters/${cell}/of/d1-ops/ack`,
      {
        acks: [
          {
            seq: op.seq,
            status: 'DONE',
            result,
            ...(bookmark === undefined ? {} : { bookmark }),
          },
        ],
      },
      cellJson
    )
  }

  async function pollOp(opId: string): Promise<any> {
    const polled = await call('GET', `${base}/ops/${opId}`)
    expect(polled.status).toBe(200)
    return polled.body.data.op
  }

  async function executeWithCell(
    opId: string
  ): Promise<{ op: any; servedBy: 'writer' | 'replica' | null; bookmark: string | null }> {
    const op = await pullOp(opId)
    const outcome = replicated.execute(op.payload)
    // This fake cell reports the bookmark only for EXECUTE ops, like the real
    // control-plane cell-controller after session header support.
    const ack = await ackOp(op, outcome.result, outcome.bookmark ?? undefined)
    expect(ack.status).toBe(200)
    expect(ack.body.data.acked).toBe(1)
    expect(ack.body.data.malformed).toBe(0)
    const done = await pollOp(opId)
    expect(done.status).toBe('DONE')
    return { op: done, servedBy: outcome.servedBy, bookmark: done.bookmark ?? null }
  }

  async function runSql(body: unknown): Promise<any> {
    const queued = await query(body)
    expect(queued.status).toBe(202)
    return executeWithCell(queued.body.data.opId)
  }

  it('validates the optional session constraint and forwards it in the cell payload', async () => {
    for (const session of [
      '',
      'a'.repeat(513),
      'first primary',
      'first-primary\nX-Evil: 1',
      'first-primary\u00e9',
      42,
    ]) {
      const bad = await query({ sql: 'select 1', session })
      expect(bad.status).toBe(400)
    }

    const plain = await query({ sql: 'select 1' })
    expect(plain.status).toBe(202)
    const plainRow = await pool.query('select payload from plane_d1_ops where id=$1', [
      plain.body.data.opId,
    ])
    expect(plainRow.rows[0].payload).toEqual({ sql: 'select 1' })
    // An older cell that reports no bookmark still lands: the op's bookmark
    // stays null rather than inventing one.
    const plainOp = await pullOp(plain.body.data.opId)
    expect((await ackOp(plainOp, { results: [{ success: true, results: [] }] })).status).toBe(200)
    expect((await pollOp(plain.body.data.opId)).bookmark).toBeNull()
    expect(replicated.syncs).toBe(0)

    const constrained = await query({
      sql: 'select ? as n',
      session: 'first-primary',
      params: [7],
    })
    expect(constrained.status).toBe(202)
    const constrainedRow = await pool.query('select payload from plane_d1_ops where id=$1', [
      constrained.body.data.opId,
    ])
    expect(constrainedRow.rows[0].payload).toEqual({
      sql: 'select ? as n',
      params: [7],
      session: 'first-primary',
    })
    const executed = await executeWithCell(constrained.body.data.opId)
    expect(executed.op.bookmark).toMatch(/^[0-9a-f]{16}-[0-9a-f]{16}-[0-9a-f]{16}$/)

    const genericBad = await call('POST', `${base}/d1-ops`, {
      databaseId,
      kind: 'EXECUTE',
      payload: { sql: 'select 1', session: 'bad\nheader' },
    })
    expect(genericBad.status).toBe(400)
    const genericGood = await call('POST', `${base}/d1-ops`, {
      databaseId,
      kind: 'EXECUTE',
      payload: { sql: 'select 1', session: 'first-primary' },
    })
    expect(genericGood.status).toBe(201)
    const genericOp = await pullOp(genericGood.body.data.opId)
    expect(genericOp.payload.session).toBe('first-primary')
    await ackOp(genericOp, { results: [{ success: true, results: [] }] })
  })

  it('keeps session in the idempotency payload comparison', async () => {
    const key = `session-key-${suffix}`
    const first = await query({ sql: 'select 10', idempotencyKey: key, session: 'first-primary' })
    expect(first.status).toBe(202)
    const replay = await query({ sql: 'select 10', idempotencyKey: key, session: 'first-primary' })
    expect(replay.status).toBe(202)
    expect(replay.body.data.opId).toBe(first.body.data.opId)

    const conflict = await query({
      sql: 'select 10',
      idempotencyKey: key,
      session: 'first-unconstrained',
    })
    expect(conflict.status).toBe(409)
    await executeWithCell(first.body.data.opId)
  })

  it('rejects a malformed ACK bookmark and leaves the op pending', async () => {
    const queued = await query({ sql: 'select 1' })
    expect(queued.status).toBe(202)
    const op = await pullOp(queued.body.data.opId)
    for (const bookmark of ['bad token', 'a'.repeat(513), 'line\nbreak']) {
      const ack = await ackOp(op, { results: [{ success: true, results: [] }] }, bookmark)
      expect(ack.status).toBe(200)
      expect(ack.body.data.malformed).toBe(1)
      expect(ack.body.data.acked).toBe(0)
      expect((await pollOp(queued.body.data.opId)).status).toBe('PENDING')
    }
    const good = await ackOp(
      op,
      { results: [{ success: true, results: [] }] },
      signBookmark(databaseId, 1, 0)
    )
    expect(good.body.data.acked).toBe(1)
    const done = await pollOp(queued.body.data.opId)
    expect(done.bookmark).toBe(signBookmark(databaseId, 1, 0))

    // A FAILED ack never stores a bookmark even if the cell sends one.
    const failedQueue = await query({ sql: 'select 1' })
    expect(failedQueue.status).toBe(202)
    const failedOp = await pullOp(failedQueue.body.data.opId)
    const failedAck = await call(
      'POST',
      `/api/internal/clusters/${cell}/of/d1-ops/ack`,
      {
        acks: [
          {
            seq: failedOp.seq,
            status: 'FAILED',
            result: null,
            error: 'SQL error',
            bookmark: signBookmark(databaseId, 1, 0),
          },
        ],
      },
      cellJson
    )
    expect(failedAck.status).toBe(200)
    expect(failedAck.body.data.acked).toBe(1)
    expect(failedAck.body.data.malformed).toBe(0)
    const failedDone = await pollOp(failedQueue.body.data.opId)
    expect(failedDone.status).toBe('FAILED')
    expect(failedDone.bookmark).toBeNull()
  })

  it('pins a read to a bookmark and proves read-your-writes against a lagging replica', async () => {
    // Start a session on the writer and create the table.
    await runSql({ sql: 'create table t(v integer)', session: 'first-primary' })
    replicated.syncReplica()

    const insert = await runSql({
      sql: 'insert into t values (1)',
      session: 'first-primary',
    })
    expect(insert.servedBy).toBe('writer')
    const writeBookmark = insert.bookmark!
    expect(writeBookmark).toBeTruthy()

    // The replica has not applied the insert yet: an unconstrained read may
    // observe the stale snapshot, demonstrating that replication is active.
    const stale = await runSql({ sql: 'select v from t order by v' })
    expect(stale.servedBy).toBe('replica')
    expect(stale.op.result.results[0].results).toEqual([])

    // A session pinned to the write bookmark must see the write: the replica
    // is behind the pin, so the cell serves the read from the writer.
    const pinned = await runSql({
      sql: 'select v from t order by v',
      session: writeBookmark,
    })
    expect(pinned.servedBy).toBe('writer')
    expect(pinned.op.result.results[0].results).toEqual([{ v: 1 }])
    expect(pinned.bookmark).toBe(writeBookmark)

    // first-primary explicitly forces the writer path for the same read.
    const primary = await runSql({
      sql: 'select v from t order by v',
      session: 'first-primary',
    })
    expect(primary.servedBy).toBe('writer')
    expect(primary.op.result.results[0].results).toEqual([{ v: 1 }])

    // Once the replica catches up, the same bookmark can be served by it and
    // still satisfies "at least this commit" (read-your-writes).
    replicated.syncReplica()
    const caughtUp = await runSql({
      sql: 'select v from t order by v',
      session: writeBookmark,
    })
    expect(caughtUp.servedBy).toBe('replica')
    expect(caughtUp.op.result.results[0].results).toEqual([{ v: 1 }])
    expect(caughtUp.bookmark! >= writeBookmark).toBe(true)

    // The database ops listing exposes the persisted bookmark for history.
    const ops = await call('GET', `${base}/d1/databases/${databaseId}/ops`)
    expect(ops.status).toBe(200)
    const listed = ops.body.data.ops.find((entry: any) => entry.id === caughtUp.op.id)
    expect(listed.bookmark).toBe(caughtUp.bookmark)
    const cellOps = await call('GET', `${base}/d1-ops?status=DONE`)
    expect(cellOps.status).toBe(200)
    expect(cellOps.body.data.ops.find((entry: any) => entry.id === caughtUp.op.id)?.bookmark).toBe(
      caughtUp.bookmark
    )
  })
})
