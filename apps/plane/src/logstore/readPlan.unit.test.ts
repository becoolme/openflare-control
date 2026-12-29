import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { LogStore } from './store.js'
import type { LogQueryInput, LogWriteRecord } from './types.js'

const MINUTE = 60_000
const HOUR = 60 * MINUTE
const now = Date.parse('2026-01-10T12:00:00Z')

const cleanups: Array<() => void> = []
afterEach(() => {
  vi.restoreAllMocks()
  for (const cleanup of cleanups.splice(0)) cleanup()
})

let seq = 0
function record(overrides: Partial<LogWriteRecord> = {}): LogWriteRecord {
  return {
    workerId: 'team-a:api',
    teamId: 'team-a',
    bootId: 'boot-1',
    seq: ++seq,
    tsMs: now,
    level: 'info',
    kind: 'log',
    message: 'hello',
    outcome: null,
    status: null,
    code: null,
    truncated: false,
    invocationId: null,
    meta: null,
    fields: null,
    ...overrides,
  }
}

function seeded(records: LogWriteRecord[]): LogStore {
  const dir = mkdtempSync(join(tmpdir(), 'logstore-read-plan-'))
  const store = new LogStore(dir, { retentionDays: 7, maxBytes: 0, now: () => now })
  cleanups.push(() => {
    store.close()
    rmSync(dir, { recursive: true, force: true })
  })
  store.writeBatchInline('cell-1', 'boot-1', records)
  return store
}

/** Query plans of every statement `run` prepares against the `logs` table. */
function plansOf(run: () => unknown): string[] {
  const prepare = DatabaseSync.prototype.prepare
  const plans: string[] = []
  const spy = vi.spyOn(DatabaseSync.prototype, 'prepare').mockImplementation(function (
    this: DatabaseSync,
    sql: string
  ) {
    if (/\bfrom logs\b/.test(sql)) {
      const rows = prepare.call(this, `explain query plan ${sql}`).all() as Array<{
        detail: string
      }>
      plans.push(rows.map((row) => row.detail).join('\n'))
    }
    return prepare.call(this, sql)
  })
  run()
  spy.mockRestore()
  return plans
}

const window = { since: now - HOUR, until: now, limit: 50 }
const scopes: Array<[string, Partial<LogQueryInput>]> = [
  ['an operator query with no team', {}],
  ['an operator query for one worker', { workerIds: ['team-a:api'] }],
  ['a member query for several teams', { teamIds: ['team-a', 'team-b'] }],
]

describe('log read plans', () => {
  it.each(scopes)('seek a time index instead of scanning the day for %s', (_name, scope) => {
    const store = seeded([
      record({ invocationId: 'inv-1' }),
      record({ teamId: 'team-b', workerId: 'team-b:api', invocationId: 'inv-2' }),
    ])
    const plans = plansOf(() => {
      store.queryInline({ ...window, ...scope })
      store.statsInline({ ...window, ...scope }, { intervalMs: MINUTE, groupBy: 'level' })
      store.fieldKeysInline({ ...scope, hours: 1 })
      store.invocationPageInline({ ...window, ...scope })
    })
    expect(plans.length).toBeGreaterThanOrEqual(4)
    for (const plan of plans) {
      expect(plan).not.toMatch(/SCAN logs/)
      expect(plan).toMatch(
        /SEARCH logs USING INDEX logs_(team_ts|worker_ts|invocation) \((team_id=\?.*ts_ms>|invocation_id=\?)/
      )
    }
  })

  it.each([
    ['one team', { teamIds: ['team-a'] }],
    ['one worker', { teamIds: ['team-a'], workerIds: ['team-a:api'] }],
    ['no team', {}],
  ])('look an invocation up by its id, not through the week of %s', (_name, scope) => {
    const store = seeded([record({ invocationId: 'inv-1' }), record({ invocationId: 'inv-2' })])
    const plans = plansOf(() => {
      expect(store.invocationRecordsInline('inv-1', scope)).toHaveLength(1)
    })
    expect(plans).toHaveLength(1)
    expect(plans[0]).toMatch(/SEARCH logs USING INDEX logs_invocation \(invocation_id=\?\)/)
  })
})

describe('sliced newest-first reads', () => {
  it('pages through every row of every team in order, across slice and day bounds', () => {
    const records = Array.from({ length: 90 }, (_, i) => {
      const team = `team-${'abc'[i % 3]}`
      // Pairs share a timestamp, so page edges also fall inside ties.
      return record({
        teamId: team,
        workerId: `${team}:api`,
        tsMs: now - Math.floor(i / 2) * 25 * MINUTE,
        message: `m-${i}`,
      })
    })
    const store = seeded(records)
    const seen: string[] = []
    let before: string | undefined
    do {
      const page = store.queryInline({ since: now - 24 * HOUR, until: now, limit: 7, before })
      seen.push(...page.logs.map((row) => row.message))
      before = page.nextCursor ?? undefined
    } while (before)
    const expected = records
      .filter((row) => row.tsMs >= now - 24 * HOUR)
      .sort((a, b) => b.tsMs - a.tsMs || b.seq - a.seq)
      .map((row) => row.message)
    expect(seen).toEqual(expected)
  })

  it('reaches a lone match at the far end of the window', () => {
    const store = seeded([
      record({ tsMs: now - 11 * HOUR, message: 'needle' }),
      ...Array.from({ length: 20 }, (_, i) => record({ tsMs: now - i * MINUTE })),
    ])
    const page = store.queryInline({ since: now - 11 * HOUR, until: now, limit: 5, q: 'needle' })
    expect(page.logs.map((row) => row.message)).toEqual(['needle'])
    expect(page.hasMore).toBe(false)
  })

  it('orders invocations by their finish when their rows span slices', () => {
    const store = seeded([
      record({ invocationId: 'long', tsMs: now - 6 * HOUR }),
      record({ invocationId: 'long', tsMs: now - MINUTE }),
      record({ invocationId: 'middle', tsMs: now - 2 * HOUR }),
      record({ invocationId: 'old', tsMs: now - 8 * HOUR }),
    ])
    const seen: Array<[string, number]> = []
    let cursor: string | undefined
    do {
      const page = store.invocationPageInline({
        since: now - 10 * HOUR,
        until: now,
        limit: 1,
        cursor,
      })
      seen.push(
        ...page.invocations.map((row): [string, number] => [row.invocationId, row.logCount])
      )
      cursor = page.nextCursor ?? undefined
    } while (cursor)
    expect(seen).toEqual([
      ['long', 2],
      ['middle', 1],
      ['old', 1],
    ])
  })
})
