/* eslint-disable @typescript-eslint/no-explicit-any -- JSON assertions in this e2e test */
/**
 * Cursor-based watch endpoint end-to-end: long-poll delivery of a publication
 * ACK, cursor resume without duplicates, expired-cursor 410, team visibility
 * and the events:read API-key scope. Requires DATABASE_URL.
 */
import { createHash, randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { Pool } from 'pg'
import type { BundleStore } from 'openflare-control'
import { createApp } from './routes.js'
import { createPlaneStore } from './store.js'
import { resolvePlaneSigningKey } from './signing.js'
import { createSecretsCipher } from './secretsCipher.js'
import { testMetricsStore } from './metrics/testing.js'
import { appendPlaneEvent, prunePlaneEvents } from './planeEvents.js'

const url = process.env.DATABASE_URL
const maybe = url ? describe : describe.skip
const ADMIN = 'watch-e2e-admin-token-0000000001'

class NoBundles implements BundleStore {
  async put() {
    return { key: 'x', sha256: 'f'.repeat(64) }
  }
  async get() {
    return null
  }
}

maybe('watch endpoint e2e', () => {
  let pool: Pool
  let store: ReturnType<typeof createPlaneStore>
  let app: ReturnType<typeof createApp>
  const suffix = `${Date.now()}-${Math.floor(Math.random() * 1e6)}`
  const cell = `watch-${suffix}`
  const teamA = `watch-team-a-${suffix}`
  const teamB = `watch-team-b-${suffix}`
  const adminAuth = { authorization: `Bearer ${ADMIN}`, 'content-type': 'application/json' }
  const cellAuth = { authorization: `Bearer ${ADMIN}`, 'content-type': 'application/json' }

  async function call(
    method: string,
    path: string,
    body?: unknown,
    headers: Record<string, string> = adminAuth
  ): Promise<any> {
    const res = await app.request(path, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    const text = await res.text()
    return { status: res.status, body: text ? JSON.parse(text) : null }
  }

  async function watch(query: string, headers: Record<string, string> = adminAuth) {
    return call('GET', `/api/v1/watch${query ? `?${query}` : ''}`, undefined, headers)
  }

  async function watchWithPool(appPool: Pool, query: string) {
    const res = await buildApp(appPool).request(`/api/v1/watch?${query}`, {
      headers: adminAuth,
    })
    const text = await res.text()
    return { status: res.status, body: text ? JSON.parse(text) : null }
  }

  /** Wrap the pool so `run` executes once immediately after the first read
   * that returns the retention floor and head (between the head read and the
   * ordered page query on a split implementation, after the snapshot read
   * otherwise). */
  function raceAfterHeadRead(run: () => Promise<unknown>) {
    let armed = true
    const racingPool = new Proxy(pool, {
      get(target, prop) {
        if (prop === 'query') {
          return async (...args: any[]) => {
            const result = await (target.query as any)(...args)
            if (
              armed &&
              Array.isArray(result.rows) &&
              result.rows.length > 0 &&
              Object.prototype.hasOwnProperty.call(result.rows[0], 'floor_seq')
            ) {
              armed = false
              await run()
            }
            return result
          }
        }
        const value = Reflect.get(target, prop, target)
        return typeof value === 'function' ? value.bind(target) : value
      },
    })
    return {
      racingPool: racingPool as unknown as Pool,
      triggered: () => !armed,
    }
  }

  function expectCompleteOrExpired(
    result: { status: number; body: any },
    resourceIds: string[]
  ): void {
    expect([200, 410], JSON.stringify(result)).toContain(result.status)
    if (result.status === 200) {
      expect(result.body.data.events.map((event: any) => event.resourceId)).toEqual(resourceIds)
      const seqs = result.body.data.events.map((event: any) => event.seq)
      expect(seqs).toEqual([...seqs].sort((left, right) => left - right))
      expect(Number.isSafeInteger(result.body.data.cursor)).toBe(true)
      if (seqs.length > 0) {
        expect(result.body.data.cursor).toBeGreaterThanOrEqual(seqs.at(-1))
      }
    } else {
      expect(result.body.error.code).toBe('OF_WATCH_CURSOR_EXPIRED')
      expect(Number.isSafeInteger(result.body.error.cursor)).toBe(true)
      expect(result.body.error.headCursor).toBe(result.body.error.cursor)
    }
  }

  async function publishAndAck(
    status: 'APPLIED' | 'REJECTED' = 'APPLIED',
    capabilities?: Record<string, boolean>
  ) {
    const publication = await store.runCellTransaction(cell, async (tx) => {
      const revision = await tx.allocateRevision()
      const payloadDigest = createHash('sha256')
        .update(`payload-${suffix}-${revision}-${randomUUID()}`)
        .digest('hex')
      const envelopeDigest = createHash('sha256')
        .update(`envelope-${suffix}-${revision}-${randomUUID()}`)
        .digest('hex')
      await tx.createPublication({
        cause: 'TEST',
        publishedById: null,
        revision,
        envelope: { schemaVersion: 1, revision },
        payloadDigest,
        envelopeDigest,
        issuedAt: new Date(),
        expiresAt: new Date(Date.now() + 60 * 60 * 1000),
      })
      return { revision, payloadDigest, envelopeDigest }
    })
    const ack = await call(
      'POST',
      `/api/internal/clusters/${cell}/of/desired/ack`,
      {
        revision: publication.revision,
        payloadDigest: publication.payloadDigest,
        envelopeDigest: publication.envelopeDigest,
        fenceRevision: publication.revision,
        status,
        ...(capabilities ? { capabilities } : {}),
      },
      cellAuth
    )
    expect(ack.status, JSON.stringify(ack.body)).toBe(200)
    return publication
  }

  function buildApp(appPool: Pool) {
    return createApp({
      metrics: testMetricsStore(),
      store,
      pool: appPool,
      bundleStore: new NoBundles(),
      adminToken: ADMIN,
      signing: resolvePlaneSigningKey('watch-e2e-signing-secret-0123456789abcdef'),
      secrets: createSecretsCipher('watch-e2e-secrets-key-000000000001'),
    })
  }

  // A private schema keeps other test files' concurrent plane_events writes
  // out of this suite, and keeps this suite's full prune out of theirs.
  const schema = `watch_e2e_${suffix.replace(/-/g, '_')}`

  beforeAll(async () => {
    pool = new Pool({ connectionString: url, options: `-c search_path=${schema},public` })
    await pool.query(`create schema ${schema}`)
    await pool.query(await readFile(new URL('./schema.sql', import.meta.url), 'utf8'))
    store = createPlaneStore(pool)
    app = buildApp(pool)
    await pool.query(
      'insert into plane_cells (cell_id, cluster_id) values ($1,$1) on conflict (cell_id) do nothing',
      [cell]
    )
    await pool.query(
      `insert into plane_cell_tokens (cell_id, token_hash) values ($1,$2)
         on conflict (cell_id) do update set token_hash=excluded.token_hash`,
      [cell, createHash('sha256').update(ADMIN).digest('hex')]
    )
    expect((await call('POST', '/api/v1/teams', { teamId: teamA, name: 'Watch A' })).status).toBe(
      201
    )
    expect((await call('POST', '/api/v1/teams', { teamId: teamB, name: 'Watch B' })).status).toBe(
      201
    )
  })

  afterAll(async () => {
    await pool.query(`drop schema if exists ${schema} cascade`)
    await pool.end()
  })

  it('long-polls from head, receives a publication ACK once, and resumes without duplicates', async () => {
    const started = await watch('')
    expect(started.status).toBe(200)
    expect(started.body.data.events).toEqual([])
    const head = started.body.data.cursor as number
    expect(Number.isSafeInteger(head)).toBe(true)

    const pending = watch(`kinds=publication.acked&since=${head}&wait=5`)
    const publication = await publishAndAck('APPLIED')
    const delivered = await pending
    expect(delivered.status, JSON.stringify(delivered.body)).toBe(200)
    expect(delivered.body.data.events).toHaveLength(1)
    const event = delivered.body.data.events[0]
    expect(event).toMatchObject({
      kind: 'publication.acked',
      resourceKind: 'publication',
      resourceId: `${cell}:${publication.revision}`,
      teamId: null,
      payload: { cellId: cell, revision: publication.revision, status: 'APPLIED' },
    })
    expect(event.seq).toBeGreaterThan(head)
    expect(delivered.body.data.cursor).toBe(event.seq)

    // Replaying the cursor returns no duplicate, even with a short wait.
    const resumed = await watch(`kinds=publication.acked&since=${event.seq}&wait=1`)
    expect(resumed.status).toBe(200)
    expect(resumed.body.data.events).toEqual([])
    expect(resumed.body.data.cursor).toBe(event.seq)

    // An idempotent ACK replay does not emit a second event.
    const replay = await call(
      'POST',
      `/api/internal/clusters/${cell}/of/desired/ack`,
      {
        revision: publication.revision,
        payloadDigest: publication.payloadDigest,
        envelopeDigest: publication.envelopeDigest,
        fenceRevision: publication.revision,
        status: 'APPLIED',
      },
      cellAuth
    )
    expect(replay.status).toBe(200)
    const afterReplay = await watch(`kinds=publication.acked&since=${event.seq}`)
    expect(afterReplay.body.data.events).toEqual([])

    // A new ACK after the cursor yields only the new event.
    const nextPending = watch(`kinds=publication.acked&since=${event.seq}&wait=5`)
    const next = await publishAndAck('REJECTED')
    const nextDelivered = await nextPending
    expect(nextDelivered.body.data.events).toHaveLength(1)
    expect(nextDelivered.body.data.events[0]).toMatchObject({
      kind: 'publication.acked',
      resourceId: `${cell}:${next.revision}`,
      payload: { status: 'REJECTED' },
    })
    expect(nextDelivered.body.data.events[0].seq).toBeGreaterThan(event.seq)
  })

  it('does not skip an event committed after an empty snapshot read', async () => {
    const head = (await watch('')).body.data.cursor as number
    const resourceId = `${cell}:race-${randomUUID()}`
    let armed = true
    // Commit a matching event right after the first empty snapshot read: the
    // long poll must keep its pre-commit cursor and deliver the event on the
    // next poll.
    const racingPool = new Proxy(pool, {
      get(target, prop) {
        if (prop === 'query') {
          return async (...args: any[]) => {
            const result = await (target.query as any)(...args)
            if (
              armed &&
              typeof args[0] === 'string' &&
              args[0].includes('order by commit_seq asc') &&
              result.rows.every((row: any) => row.seq === null || row.seq === undefined)
            ) {
              armed = false
              await appendPlaneEvent(target, {
                kind: 'publication.acked',
                resourceKind: 'publication',
                resourceId,
                payload: { cellId: cell },
              })
            }
            return result
          }
        }
        const value = Reflect.get(target, prop, target)
        return typeof value === 'function' ? value.bind(target) : value
      },
    })
    const res = await buildApp(racingPool).request(
      `/api/v1/watch?kinds=publication.acked&since=${head}&wait=2`,
      { headers: adminAuth }
    )
    const body: any = await res.json()
    expect(res.status, JSON.stringify(body)).toBe(200)
    expect(armed).toBe(false)
    expect(body.data.events.map((event: any) => event.resourceId)).toEqual([resourceId])
  })

  it('returns a whole page or 410 when retention removes the start of a nonempty page', async () => {
    const since = (await watch('')).body.data.cursor as number
    const kind = `watch.partial.${suffix}`
    const first = `${cell}:partial-1-${randomUUID()}`
    const second = `${cell}:partial-2-${randomUUID()}`
    await appendPlaneEvent(pool, {
      kind,
      resourceKind: 'test',
      resourceId: first,
      payload: { cellId: cell },
    })
    await appendPlaneEvent(pool, {
      kind,
      resourceKind: 'test',
      resourceId: second,
      payload: { cellId: cell },
    })
    const race = raceAfterHeadRead(() => prunePlaneEvents(pool, { maxRows: 1, budgetMs: 0 }))
    const result = await watchWithPool(race.racingPool, `kinds=${kind}&since=${since}`)
    expect(race.triggered()).toBe(true)
    expectCompleteOrExpired(result, [first, second])
  })

  it('returns a whole page or 410 when retention removes every event in the page', async () => {
    const since = (await watch('')).body.data.cursor as number
    const kind = `watch.full.${suffix}`
    const first = `${cell}:full-1-${randomUUID()}`
    const second = `${cell}:full-2-${randomUUID()}`
    await appendPlaneEvent(pool, {
      kind,
      resourceKind: 'test',
      resourceId: first,
      payload: { cellId: cell },
    })
    await appendPlaneEvent(pool, {
      kind,
      resourceKind: 'test',
      resourceId: second,
      payload: { cellId: cell },
    })
    const race = raceAfterHeadRead(() => prunePlaneEvents(pool, { maxRows: 0, budgetMs: 0 }))
    const result = await watchWithPool(race.racingPool, `kinds=${kind}&since=${since}`)
    expect(race.triggered()).toBe(true)
    expectCompleteOrExpired(result, [first, second])
  })

  it('does not hide a pruned matching event behind filtered nonmatching tails', async () => {
    const since = (await watch('')).body.data.cursor as number
    const wanted = `watch.wanted.${suffix}`
    const other = `watch.other.${suffix}`
    const first = `${cell}:wanted-1-${randomUUID()}`
    const middle = `${cell}:other-${randomUUID()}`
    const last = `${cell}:wanted-2-${randomUUID()}`
    await appendPlaneEvent(pool, {
      kind: wanted,
      resourceKind: 'test',
      resourceId: first,
      payload: { cellId: cell },
    })
    await appendPlaneEvent(pool, {
      kind: other,
      resourceKind: 'test',
      resourceId: middle,
      payload: { cellId: cell },
    })
    await appendPlaneEvent(pool, {
      kind: wanted,
      resourceKind: 'test',
      resourceId: last,
      payload: { cellId: cell },
    })
    // Keep the nonmatching middle row and the final matching row; only the
    // first matching row is removed.
    const race = raceAfterHeadRead(() => prunePlaneEvents(pool, { maxRows: 2, budgetMs: 0 }))
    const result = await watchWithPool(race.racingPool, `kinds=${wanted}&since=${since}`)
    expect(race.triggered()).toBe(true)
    expectCompleteOrExpired(result, [first, last])
  })

  it('treats a cursor at the retention floor boundary as live', async () => {
    const kind = `watch.boundary.${suffix}`
    const first = `${cell}:boundary-1-${randomUUID()}`
    const second = `${cell}:boundary-2-${randomUUID()}`
    await appendPlaneEvent(pool, {
      kind,
      resourceKind: 'test',
      resourceId: first,
      payload: { cellId: cell },
    })
    await appendPlaneEvent(pool, {
      kind,
      resourceKind: 'test',
      resourceId: second,
      payload: { cellId: cell },
    })
    const { rows: seqRows } = await pool.query(
      'select commit_seq from plane_events where kind=$1 order by commit_seq asc',
      [kind]
    )
    const firstSeq = Number(seqRows[0].commit_seq)
    const secondSeq = Number(seqRows[1].commit_seq)
    // Deleting through the first event sets floor_seq to firstSeq + 1, so
    // floor - 1 equals the cursor itself.
    await prunePlaneEvents(pool, { maxRows: 1, budgetMs: 0 })
    const boundary = await watch(`kinds=${kind}&since=${firstSeq}`)
    expect(boundary.status, JSON.stringify(boundary.body)).toBe(200)
    expect(boundary.body.data.events.map((event: any) => event.resourceId)).toEqual([second])
    expect(boundary.body.data.cursor).toBe(secondSeq)

    const expired = await watch(`kinds=${kind}&since=${firstSeq - 1}`)
    expect(expired.status, JSON.stringify(expired.body)).toBe(410)
    expect(expired.body.error.code).toBe('OF_WATCH_CURSOR_EXPIRED')
  })

  it('keeps a sweep ending exactly at the cursor live during a page poll', async () => {
    const kind = `watch.boundary.race.${suffix}`
    const first = `${cell}:boundary-race-1-${randomUUID()}`
    const second = `${cell}:boundary-race-2-${randomUUID()}`
    await appendPlaneEvent(pool, {
      kind,
      resourceKind: 'test',
      resourceId: first,
      payload: { cellId: cell },
    })
    await appendPlaneEvent(pool, {
      kind,
      resourceKind: 'test',
      resourceId: second,
      payload: { cellId: cell },
    })
    const { rows: seqRows } = await pool.query(
      'select commit_seq from plane_events where kind=$1 order by commit_seq asc',
      [kind]
    )
    const firstSeq = Number(seqRows[0].commit_seq)
    const race = raceAfterHeadRead(() => prunePlaneEvents(pool, { maxRows: 1, budgetMs: 0 }))
    const result = await watchWithPool(race.racingPool, `kinds=${kind}&since=${firstSeq}`)
    expect(race.triggered()).toBe(true)
    expectCompleteOrExpired(result, [second])
  })

  it('pages reverse commits and kind filters across two connections', async () => {
    const base = await watch('')
    const since = base.body.data.cursor as number
    const pageKind = `test.page.${suffix}`
    const otherKind = `test.other.${suffix}`
    const held = `held-${randomUUID()}`
    const a = await pool.connect()
    const b = await pool.connect()
    try {
      // A inserts first and stays open while B commits 205 matching events and
      // 5 events for another kind. The subsequence committed first fills two
      // pages; A's later commit must follow the last returned cursor.
      await a.query('begin')
      await appendPlaneEvent(a, { kind: pageKind, resourceKind: 'test', resourceId: held })
      await b.query('begin')
      for (let i = 0; i < 205; i++) {
        await appendPlaneEvent(b, {
          kind: pageKind,
          resourceKind: 'test',
          resourceId: `page-${i}`,
        })
      }
      for (let i = 0; i < 5; i++) {
        await appendPlaneEvent(b, {
          kind: otherKind,
          resourceKind: 'test',
          resourceId: `other-${i}`,
        })
      }
      await b.query('commit')

      const other = await watch(`kinds=${otherKind}&since=${since}`)
      expect(other.status, JSON.stringify(other.body)).toBe(200)
      expect(other.body.data.events.map((event: any) => event.resourceId)).toEqual([
        'other-0',
        'other-1',
        'other-2',
        'other-3',
        'other-4',
      ])

      const first = await watch(`kinds=${pageKind}&since=${since}`)
      expect(first.status, JSON.stringify(first.body)).toBe(200)
      expect(first.body.data.events).toHaveLength(200)
      const firstCursor = first.body.data.cursor as number
      expect(firstCursor).toBe(first.body.data.events[199].seq)

      const second = await watch(`kinds=${pageKind}&since=${firstCursor}`)
      expect(second.status, JSON.stringify(second.body)).toBe(200)
      expect(second.body.data.events).toHaveLength(5)
      const secondCursor = second.body.data.cursor as number
      expect(secondCursor).toBeGreaterThanOrEqual(second.body.data.events[4].seq)

      const empty = await watch(`kinds=${pageKind}&since=${secondCursor}`)
      expect(empty.body.data.events).toEqual([])
      expect(empty.body.data.cursor).toBe(secondCursor)

      await a.query('commit')
      const late = await watch(`kinds=${pageKind}&since=${secondCursor}`)
      expect(late.status, JSON.stringify(late.body)).toBe(200)
      expect(late.body.data.events.map((event: any) => event.resourceId)).toEqual([held])
      const lateCursor = late.body.data.cursor as number

      const all = [...first.body.data.events, ...second.body.data.events, ...late.body.data.events]
      expect(all.map((event: any) => event.resourceId).sort()).toEqual(
        [...Array.from({ length: 205 }, (_, i) => `page-${i}`), held].sort()
      )
      const seqs = all.map((event: any) => event.seq as number)
      expect([...seqs].sort((left, right) => left - right)).toEqual(seqs)
      expect(new Set(seqs).size).toBe(all.length)
      expect(lateCursor).toBeGreaterThan(secondCursor)
    } finally {
      await a.query('rollback').catch(() => undefined)
      a.release()
      b.release()
    }
  })

  it('orders SQL trigger writers by commit and skips rolled-back or failed commits', async () => {
    const base = await watch('')
    const since = base.body.data.cursor as number
    const heldOp = `op-held-${randomUUID()}`
    const committedOp = `op-committed-${randomUUID()}`
    const a = await pool.connect()
    const b = await pool.connect()
    try {
      // Both events are written by the trigger on plane_cell_ops, not by
      // appendPlaneEvent. B commits second at INSERT time but first by commit
      // order, and A must still be reachable from the cursor B returned.
      await a.query('begin')
      await a.query(
        `insert into plane_cell_ops (id, cell_id, worker_id, resource_key, kind, payload, team_id)
         values ($1,$2,'','', 'WF_GET', '{}'::jsonb, $3)`,
        [heldOp, cell, teamA]
      )
      await b.query(
        `insert into plane_cell_ops (id, cell_id, worker_id, resource_key, kind, payload, team_id)
         values ($1,$2,'','', 'WF_GET', '{}'::jsonb, $3)`,
        [committedOp, cell, teamA]
      )
      const first = await watch(`kinds=cell_op.state_changed&since=${since}`)
      expect(first.status, JSON.stringify(first.body)).toBe(200)
      expect(first.body.data.events.map((event: any) => event.resourceId)).toEqual([committedOp])
      const firstCursor = first.body.data.cursor as number
      expect(firstCursor).toBe(first.body.data.events[0].seq)

      await a.query('commit')
      const second = await watch(`kinds=cell_op.state_changed&since=${firstCursor}`)
      expect(second.status, JSON.stringify(second.body)).toBe(200)
      expect(second.body.data.events.map((event: any) => event.resourceId)).toEqual([heldOp])
      expect(second.body.data.events[0].seq).toBeGreaterThan(firstCursor)
    } finally {
      await a.query('rollback').catch(() => undefined)
      a.release()
      b.release()
    }

    const rolledBackKind = `test.rollback.${suffix}`
    const rolledBackId = `rolled-back-${randomUUID()}`
    const keptId = `kept-${randomUUID()}`
    const c = await pool.connect()
    const d = await pool.connect()
    try {
      // An uncommitted event on C must not hold back D's committed event, and
      // rolling C back must leave the cursor chain unchanged.
      await c.query('begin')
      await appendPlaneEvent(c, {
        kind: rolledBackKind,
        resourceKind: 'test',
        resourceId: rolledBackId,
      })
      await appendPlaneEvent(d, {
        kind: rolledBackKind,
        resourceKind: 'test',
        resourceId: keptId,
      })
      const committed = await watch(`kinds=${rolledBackKind}&since=${since}`)
      expect(committed.status, JSON.stringify(committed.body)).toBe(200)
      expect(committed.body.data.events.map((event: any) => event.resourceId)).toEqual([keptId])
      await c.query('rollback')
      const afterRollback = await watch(`kinds=${rolledBackKind}&since=${since}`)
      expect(afterRollback.status, JSON.stringify(afterRollback.body)).toBe(200)
      expect(afterRollback.body.data.events.map((event: any) => event.resourceId)).toEqual([keptId])
    } finally {
      await c.query('rollback').catch(() => undefined)
      c.release()
      d.release()
    }

    const gapKind = `test.gap.${suffix}`
    const gapId = `gap-${randomUUID()}`
    const goodId = `after-gap-${randomUUID()}`
    const {
      rows: [before],
    } = await pool.query('select coalesce(max(commit_seq), 0)::bigint as max_seq from plane_events')
    const failFunction = `zz_watch_fail_commit_${suffix.replace(/-/g, '_')}`
    const failTrigger = `zz_watch_fail_commit_${suffix.replace(/-/g, '_')}`
    await pool.query(
      `create or replace function ${failFunction}() returns trigger
       language plpgsql as $$
       begin
         if new.kind = '${gapKind}' then
           raise exception 'forced rollback gap';
         end if;
         return null;
       end
       $$`
    )
    await pool.query(
      `create constraint trigger ${failTrigger}
         after insert on plane_events
         deferrable initially deferred
         for each row execute function ${failFunction}()`
    )
    try {
      await expect(
        pool.query(
          `insert into plane_events (kind, resource_kind, resource_id)
           values ($1, 'test', $2)`,
          [gapKind, gapId]
        )
      ).rejects.toThrow(/forced rollback gap/)
    } finally {
      await pool.query(`drop trigger if exists ${failTrigger} on plane_events`)
      await pool.query(`drop function if exists ${failFunction}()`)
    }

    await pool.query(
      `insert into plane_events (kind, resource_kind, resource_id)
       values ($1, 'test', $2)`,
      [gapKind, goodId]
    )
    const gapEvents = await watch(`kinds=${gapKind}&since=${since}`)
    expect(gapEvents.status, JSON.stringify(gapEvents.body)).toBe(200)
    expect(gapEvents.body.data.events.map((event: any) => event.resourceId)).toEqual([goodId])
    expect(gapEvents.body.data.events[0].seq).toBeGreaterThanOrEqual(Number(before.max_seq) + 2)
  })

  it('emits cell status and capability changes only when the value changes', async () => {
    const base = await watch('')
    const since = base.body.data.cursor as number
    const status = await call('PUT', `/api/v1/cells/${cell}/status`, { status: 'DRAINING' })
    expect(status.status, JSON.stringify(status.body)).toBe(200)
    const statusEvents = await watch(`kinds=cell.status.changed&since=${since}`)
    expect(statusEvents.body.data.events).toHaveLength(1)
    expect(statusEvents.body.data.events[0]).toMatchObject({
      kind: 'cell.status.changed',
      resourceKind: 'cell',
      resourceId: cell,
      teamId: null,
      payload: { cellId: cell, status: 'DRAINING', previousStatus: 'ACTIVE' },
    })
    const afterStatus = statusEvents.body.data.cursor as number
    const repeat = await call('PUT', `/api/v1/cells/${cell}/status`, { status: 'DRAINING' })
    expect(repeat.status).toBe(200)
    const noRepeat = await watch(`kinds=cell.status.changed&since=${afterStatus}`)
    expect(noRepeat.body.data.events).toEqual([])

    const capsBefore = await publishAndAck('APPLIED', { cron: true, assets: true })
    expect(capsBefore.revision).toBeGreaterThan(0)
    const capEvents = await watch(`kinds=cell.capabilities.changed&since=${afterStatus}`)
    expect(capEvents.body.data.events).toHaveLength(1)
    expect(capEvents.body.data.events[0]).toMatchObject({
      kind: 'cell.capabilities.changed',
      resourceKind: 'cell',
      resourceId: cell,
      payload: {
        cellId: cell,
        capabilities: { cron: true, assets: true },
        previousCapabilities: null,
      },
    })
  })

  it('restricts team-scoped principals to their own team events', async () => {
    const base = await watch('')
    const since = base.body.data.cursor as number
    const opA = `op-a-${randomUUID()}`
    const opB = `op-b-${randomUUID()}`
    const opGlobal = `op-g-${randomUUID()}`
    const opDerived = `op-d-${randomUUID()}`
    await pool.query(
      `insert into plane_workers (id, team_id, cluster_id, name)
       values ($1,$2,$3,'watch-worker')`,
      [`${teamA}:watch-worker`, teamA, cell]
    )
    await pool.query(
      `insert into plane_cell_ops (id, cell_id, worker_id, resource_key, kind, payload, team_id)
       values ($1,$2,'','', 'WF_GET', '{}'::jsonb, $3),
              ($4,$2,'','', 'WF_GET', '{}'::jsonb, $5),
              ($6,$2,'','', 'WF_GET', '{}'::jsonb, null),
              ($7,$2,$8,'', 'WF_GET', '{}'::jsonb, null)`,
      [opA, cell, teamA, opB, teamB, opGlobal, opDerived, `${teamA}:watch-worker`]
    )

    const login = `watch-member-${suffix}`.slice(0, 60)
    const created = await call('POST', '/api/v1/members', {
      login,
      teamId: teamA,
      role: 'viewer',
    })
    expect(created.status, JSON.stringify(created.body)).toBe(201)
    const memberAuth = { authorization: `Bearer ${created.body.data.credential}` }
    const memberWatch = await watch(`kinds=cell_op.state_changed&since=${since}`, memberAuth)
    expect(memberWatch.status, JSON.stringify(memberWatch.body)).toBe(200)
    expect(memberWatch.body.data.events).toHaveLength(2)
    expect(memberWatch.body.data.events.map((e: { resourceId: string }) => e.resourceId)).toEqual([
      opA,
      opDerived,
    ])
    expect(memberWatch.body.data.events[0]).toMatchObject({
      kind: 'cell_op.state_changed',
      resourceKind: 'cell_op',
      resourceId: opA,
      teamId: teamA,
      payload: { channel: 'cell', cellId: cell, opId: opA, kind: 'WF_GET', status: 'PENDING' },
    })

    const adminEvents = await watch(`kinds=cell_op.state_changed&since=${since}`)
    expect(adminEvents.body.data.events.map((e: { resourceId: string }) => e.resourceId)).toEqual(
      expect.arrayContaining([opA, opB, opGlobal, opDerived])
    )

    // Member API keys can carry events:read and inherit the member's team scope.
    const signedIn = await call(
      'POST',
      '/api/v1/auth/sign-in',
      { login, password: created.body.data.credential },
      { 'content-type': 'application/json' }
    )
    expect(signedIn.status, JSON.stringify(signedIn.body)).toBe(201)
    const key = await call(
      'POST',
      '/api/v1/auth/member-api-keys',
      {
        label: 'watch automation',
        expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
        teamIds: [teamA],
        scopes: ['events:read'],
        password: created.body.data.credential,
      },
      {
        authorization: `Session ${signedIn.body.data.token}`,
        'content-type': 'application/json',
        'x-openflare-console-request': '1',
      }
    )
    expect(key.status, JSON.stringify(key.body)).toBe(201)
    const keyWatch = await watch(`kinds=cell_op.state_changed&since=${since}`, {
      authorization: `Bearer ${key.body.data.key.token}`,
    })
    expect(keyWatch.status, JSON.stringify(keyWatch.body)).toBe(200)
    expect(keyWatch.body.data.events.map((e: { resourceId: string }) => e.resourceId)).toEqual([
      opA,
      opDerived,
    ])
  })

  it('records cell operation status transitions on ACK', async () => {
    const base = await watch('')
    const since = base.body.data.cursor as number
    const opId = `op-ack-${randomUUID()}`
    await pool.query(
      `insert into plane_cell_ops (id, cell_id, worker_id, resource_key, kind, payload, team_id)
       values ($1,$2,'','', 'WF_GET', '{}'::jsonb, $3)`,
      [opId, cell, teamA]
    )
    const {
      rows: [row],
    } = await pool.query('select seq from plane_cell_ops where id=$1', [opId])
    const ack = await call(
      'POST',
      `/api/internal/clusters/${cell}/of/cell-ops/ack`,
      { acks: [{ seq: Number(row.seq), status: 'DONE', result: { ok: true } }] },
      cellAuth
    )
    expect(ack.status, JSON.stringify(ack.body)).toBe(200)
    expect(ack.body.data.acked).toBe(1)
    const events = await watch(`kinds=cell_op.state_changed&since=${since}`)
    expect(events.body.data.events).toHaveLength(2)
    expect(
      events.body.data.events.map((e: { payload: { status: string } }) => e.payload.status)
    ).toEqual(['PENDING', 'DONE'])
    expect(events.body.data.events[1].payload).toMatchObject({
      cellId: cell,
      opId,
      kind: 'WF_GET',
      status: 'DONE',
      previousStatus: 'PENDING',
    })
  })

  it('enforces the events:read API-key scope', async () => {
    const allowed = await call('POST', '/api/v1/api-keys', {
      label: 'watch reader',
      scopes: ['events:read'],
    })
    expect(allowed.status).toBe(201)
    const ok = await watch('', { authorization: `Bearer ${allowed.body.data.key.token}` })
    expect(ok.status).toBe(200)

    const denied = await call('POST', '/api/v1/api-keys', {
      label: 'cells reader',
      scopes: ['cells:read'],
    })
    expect(denied.status).toBe(201)
    const forbidden = await watch('', {
      authorization: `Bearer ${denied.body.data.key.token}`,
    })
    expect(forbidden.status).toBe(403)
    expect(forbidden.body.error.code).toBe('OF_API_KEY_SCOPE')
  })

  it('prunes events by age or row cap and expires old cursors with 410 plus head cursor', async () => {
    const before = await watch('')
    expect(before.status).toBe(200)
    const oldCursor = 0

    // Remove every current event so the old cursor points before the floor.
    const prunedAll = await prunePlaneEvents(pool, { maxRows: 0, budgetMs: 0 })
    expect(prunedAll.deleted).toBeGreaterThan(0)

    const expired = await watch(`since=${oldCursor}`)
    expect(expired.status).toBe(410)
    expect(expired.body.error).toMatchObject({ code: 'OF_WATCH_CURSOR_EXPIRED' })
    expect(Number.isSafeInteger(expired.body.error.cursor)).toBe(true)
    expect(expired.body.error.headCursor).toBe(expired.body.error.cursor)
    const head = expired.body.error.cursor as number

    // Resuming from the returned head cursor works and receives new events.
    const pending = watch(`since=${head}&wait=5`)
    const opId = `op-resume-${randomUUID()}`
    await pool.query(
      `insert into plane_cell_ops (id, cell_id, worker_id, resource_key, kind, payload, team_id)
       values ($1,$2,'','', 'WF_GET', '{}'::jsonb, $3)`,
      [opId, cell, teamA]
    )
    const resumed = await pending
    expect(resumed.status, JSON.stringify(resumed.body)).toBe(200)
    expect(resumed.body.data.events.map((e: { resourceId: string }) => e.resourceId)).toContain(
      opId
    )

    // Row cap keeps the newest N rows and advances the floor past dropped ones.
    await prunePlaneEvents(pool, { maxRows: 0, budgetMs: 0 })
    const marker = `test.retention.${suffix}`
    for (let i = 0; i < 5; i++) {
      await pool.query(
        `insert into plane_events (kind, resource_kind, resource_id, payload)
         values ($1, 'test', $2, '{}'::jsonb)`,
        [marker, `${suffix}-${i}`]
      )
    }
    const capped = await prunePlaneEvents(pool, { maxAgeHours: 24, maxRows: 3, budgetMs: 0 })
    expect(capped.deleted).toBe(2)
    const remaining = await pool.query(
      `select resource_id from plane_events where kind=$1 order by commit_seq asc`,
      [marker]
    )
    expect(remaining.rows.map((row) => String(row.resource_id))).toEqual([
      `${suffix}-2`,
      `${suffix}-3`,
      `${suffix}-4`,
    ])

    // The append-only guard rejects direct mutation and deletion.
    await expect(
      pool.query(`update plane_events set kind='changed' where kind=$1`, [marker])
    ).rejects.toThrow(/append-only/)
    await expect(pool.query(`delete from plane_events where kind=$1`, [marker])).rejects.toThrow(
      /append-only/
    )
  })
})
