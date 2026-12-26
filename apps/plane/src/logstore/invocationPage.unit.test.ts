import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { describe, expect, it, vi } from 'vitest'
import { LogStore } from './store.js'
import type { InvocationSummary, LogWriteRecord } from './types.js'

const DAY = 24 * 60 * 60 * 1000
const now = Date.parse('2026-01-10T12:00:00Z')

function record(overrides: Partial<LogWriteRecord> = {}): LogWriteRecord {
  return {
    workerId: 'team-a:api',
    teamId: 'team-a',
    bootId: 'boot-1',
    seq: 1,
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

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'logstore-invocation-page-'))
  const store = new LogStore(dir, {
    clientIpMode: 'full',
    retentionDays: 7,
    maxBytes: 0,
    now: () => now,
  })
  return {
    dir,
    store,
    cleanup() {
      store.close()
      rmSync(dir, { recursive: true, force: true })
    },
  }
}

describe('invocationPage aggregation queries', () => {
  it('aggregates invocation outcomes without a query per invocation row', () => {
    const f = fixture()
    const store = f.store
    try {
      const records: LogWriteRecord[] = []
      for (let i = 0; i < 40; i++) {
        const tsMs = now - i * 1000
        records.push(
          record({
            seq: i * 2 + 1,
            tsMs,
            invocationId: `inv-${i}`,
            message: `start-${i}`,
          }),
          record({
            seq: i * 2 + 2,
            tsMs: tsMs + 50,
            invocationId: `inv-${i}`,
            kind: 'outcome',
            outcome: 'ok',
            status: 200,
            message: `done-${i}`,
            meta: { trigger: 'http', method: 'GET', url: `https://example.com/${i}`, cpuMs: i },
          })
        )
      }
      store.writeBatchInline('cell-a', 'boot-1', records)
      const query = { teamIds: ['team-a'], since: now - 2 * DAY, until: now + 1000, limit: 100 }
      // Warm the day connection before counting prepared statements.
      expect(store.invocationPageInline(query).invocations).toHaveLength(40)

      const prepare = vi.spyOn(DatabaseSync.prototype, 'prepare')
      try {
        const page = store.invocationPageInline(query)
        expect(page.invocations).toHaveLength(40)
        expect(page.invocations.find((row) => row.invocationId === 'inv-7')).toMatchObject({
          outcome: 'ok',
          status: 200,
          url: 'https://example.com/7',
          cpuMs: 7,
          logCount: 2,
        })
        // Phase 1 plus the grouped/window Phase 2 query: one each per day file.
        expect(prepare.mock.calls.length).toBeLessThanOrEqual(4)
        expect(
          prepare.mock.calls.some((call) =>
            String(call[0]).includes('from logs where invocation_id=? and ts_ms=?')
          )
        ).toBe(false)
      } finally {
        prepare.mockRestore()
      }
    } finally {
      f.cleanup()
    }
  })

  it('preserves merged counts when both day files finish at the same timestamp', () => {
    const f = fixture()
    try {
      const finished = Date.parse('2026-01-09T23:59:59.000Z')
      const newerDayTs = Date.parse('2026-01-10T00:00:01.000Z')
      f.store.writeBatchInline('cell-a', 'boot-1', [
        record({
          seq: 1,
          tsMs: finished - 200,
          invocationId: 'inv-span',
          kind: 'exception',
          message: 'first failure',
        }),
        record({
          seq: 2,
          tsMs: finished,
          invocationId: 'inv-span',
          kind: 'outcome',
          outcome: 'ok',
          status: 200,
          message: 'done',
          meta: {
            trigger: 'http',
            method: 'GET',
            url: 'https://example.com/span',
            cpuMs: 4,
            wallMs: 40,
            scriptVersion: 'v-span',
          },
        }),
        record({
          seq: 3,
          tsMs: newerDayTs - 400,
          invocationId: 'inv-span',
          kind: 'exception',
          message: 'second failure',
        }),
        record({
          seq: 4,
          tsMs: newerDayTs,
          invocationId: 'inv-span',
          kind: 'exception',
          message: 'third failure',
        }),
      ])
      const newerDb = new DatabaseSync(join(f.dir, '2026-01-10.db'))
      try {
        newerDb.prepare('update logs set ts_ms = ? where seq = ?').run(finished - 500, 3)
        newerDb.prepare('update logs set ts_ms = ? where seq = ?').run(finished, 4)
      } finally {
        newerDb.close()
      }

      const page = f.store.invocationPageInline({
        teamIds: ['team-a'],
        since: finished - 1000,
        until: newerDayTs + 1000,
        limit: 10,
      })
      expect(page.invocations).toHaveLength(1)
      expect(page.invocations[0]).toMatchObject({
        invocationId: 'inv-span',
        startedAtMs: finished - 500,
        finishedAtMs: finished,
        logCount: 4,
        exceptions: 3,
        outcome: 'ok',
        status: 200,
        url: 'https://example.com/span',
        cpuMs: 4,
        wallMs: 40,
        scriptVersion: 'v-span',
      })
    } finally {
      f.cleanup()
    }
  })

  it('uses the newest outcome timestamp when both day files have outcomes', () => {
    const f = fixture()
    try {
      const olderOutcomeTs = Date.parse('2026-01-09T23:59:59.000Z')
      const newerOutcomeTs = Date.parse('2026-01-10T00:00:01.000Z')
      f.store.writeBatchInline('cell-a', 'boot-1', [
        record({
          seq: 1,
          tsMs: olderOutcomeTs - 400,
          invocationId: 'inv-span',
          message: 'started before midnight',
        }),
        record({
          seq: 2,
          tsMs: olderOutcomeTs,
          invocationId: 'inv-span',
          kind: 'outcome',
          outcome: 'error',
          status: 500,
          message: 'older outcome',
          meta: { method: 'POST', url: 'https://example.com/older-outcome', cpuMs: 8 },
        }),
        record({
          seq: 3,
          tsMs: newerOutcomeTs - 400,
          invocationId: 'inv-span',
          message: 'continued after midnight',
        }),
        record({
          seq: 4,
          tsMs: newerOutcomeTs,
          invocationId: 'inv-span',
          kind: 'outcome',
          outcome: 'ok',
          status: 200,
          message: 'newer outcome',
          meta: { method: 'GET', url: 'https://example.com/newer-outcome', cpuMs: 4 },
        }),
      ])
      const olderDb = new DatabaseSync(join(f.dir, '2026-01-09.db'))
      try {
        olderDb.prepare('update logs set ts_ms = ? where seq = ?').run(newerOutcomeTs + 100, 2)
      } finally {
        olderDb.close()
      }

      const page = f.store.invocationPageInline({
        teamIds: ['team-a'],
        since: olderOutcomeTs - 1000,
        until: newerOutcomeTs + 1000,
        limit: 10,
      })
      expect(page.invocations).toHaveLength(1)
      expect(page.invocations[0]).toMatchObject({
        invocationId: 'inv-span',
        startedAtMs: olderOutcomeTs - 400,
        finishedAtMs: newerOutcomeTs + 100,
        logCount: 4,
        outcome: 'error',
        status: 500,
        method: 'POST',
        url: 'https://example.com/older-outcome',
        cpuMs: 8,
      })
    } finally {
      f.cleanup()
    }
  })

  it('preserves an older-day outcome when the newer day has only non-outcome rows', () => {
    const f = fixture()
    try {
      const outcomeTs = Date.parse('2026-01-09T23:59:59.000Z')
      const finished = Date.parse('2026-01-10T00:00:01.000Z')
      f.store.writeBatchInline('cell-a', 'boot-1', [
        record({
          seq: 1,
          tsMs: outcomeTs - 400,
          invocationId: 'inv-span',
          message: 'started before midnight',
        }),
        record({
          seq: 2,
          tsMs: outcomeTs,
          invocationId: 'inv-span',
          kind: 'outcome',
          outcome: 'error',
          status: 500,
          message: 'done before midnight',
          meta: {
            trigger: 'http',
            method: 'POST',
            url: 'https://example.com/older-outcome',
            cpuMs: 8,
            wallMs: 80,
            scriptVersion: 'v-older',
          },
        }),
        record({
          seq: 3,
          tsMs: finished - 400,
          invocationId: 'inv-span',
          kind: 'exception',
          message: 'late exception',
        }),
        record({
          seq: 4,
          tsMs: finished,
          invocationId: 'inv-span',
          message: 'late non-outcome row',
        }),
      ])

      const page = f.store.invocationPageInline({
        teamIds: ['team-a'],
        since: outcomeTs - 1000,
        until: finished + 1000,
        limit: 10,
      })
      expect(page.invocations).toHaveLength(1)
      expect(page.invocations[0]).toMatchObject({
        invocationId: 'inv-span',
        startedAtMs: outcomeTs - 400,
        finishedAtMs: finished,
        logCount: 4,
        exceptions: 1,
        outcome: 'error',
        status: 500,
        method: 'POST',
        url: 'https://example.com/older-outcome',
        cpuMs: 8,
        wallMs: 80,
        scriptVersion: 'v-older',
      })
    } finally {
      f.cleanup()
    }
  })

  it('uses SQLite byte ordering for invocation id cursor ties', () => {
    const f = fixture()
    try {
      const ts = Date.parse('2026-01-10T00:00:00Z')
      f.store.writeBatchInline('cell-a', 'boot-1', [
        record({ seq: 1, tsMs: ts, invocationId: 'a', message: 'lowercase' }),
        record({ seq: 2, tsMs: ts, invocationId: 'Z', message: 'uppercase' }),
      ])
      const window = { teamIds: ['team-a'], since: ts - 1000, until: ts + 1000, limit: 1 }
      const first = f.store.invocationPageInline(window)
      expect(first.invocations.map((row) => row.invocationId)).toEqual(['a'])
      expect(first.hasMore).toBe(true)
      const second = f.store.invocationPageInline({ ...window, cursor: first.nextCursor! })
      expect(second.invocations.map((row) => row.invocationId)).toEqual(['Z'])
      expect(second.hasMore).toBe(false)
    } finally {
      f.cleanup()
    }
  })

  it('follows cursors through calls spanning UTC midnight exactly once', () => {
    const f = fixture()
    try {
      const midnight = Date.parse('2026-01-10T00:00:00Z')
      f.store.writeBatchInline('cell-a', 'boot-1', [
        record({ seq: 1, tsMs: midnight - 400, invocationId: 'c', message: 'c before midnight' }),
        record({ seq: 2, tsMs: midnight - 200, invocationId: 'b', message: 'b before midnight' }),
        record({ seq: 3, tsMs: midnight - 100, invocationId: 'a', message: 'a before midnight' }),
        record({ seq: 4, tsMs: midnight + 100, invocationId: 'b', message: 'b after midnight' }),
        record({ seq: 5, tsMs: midnight + 200, invocationId: 'a', message: 'a after midnight' }),
      ])
      const window = {
        teamIds: ['team-a'],
        since: midnight - 1000,
        until: midnight + 1000,
      }

      const all = f.store.invocationPageInline({ ...window, limit: 10 })
      expect(all.invocations.map((row) => row.invocationId)).toEqual(['a', 'b', 'c'])
      expect(all.invocations).toMatchObject([
        {
          invocationId: 'a',
          startedAtMs: midnight - 100,
          finishedAtMs: midnight + 200,
          logCount: 2,
        },
        {
          invocationId: 'b',
          startedAtMs: midnight - 200,
          finishedAtMs: midnight + 100,
          logCount: 2,
        },
        {
          invocationId: 'c',
          startedAtMs: midnight - 400,
          finishedAtMs: midnight - 400,
          logCount: 1,
        },
      ])

      const first = f.store.invocationPageInline({ ...window, limit: 1 })
      expect(first.invocations.map((row) => row.invocationId)).toEqual(['a'])
      expect(first.hasMore).toBe(true)
      const second = f.store.invocationPageInline({
        ...window,
        limit: 1,
        cursor: first.nextCursor!,
      })
      expect(second.invocations.map((row) => row.invocationId)).toEqual(['b'])
      expect(second.invocations[0]).toMatchObject({
        startedAtMs: midnight - 200,
        finishedAtMs: midnight + 100,
        logCount: 2,
      })
      expect(second.hasMore).toBe(true)
      expect(second.nextCursor).toBe(`${midnight + 100}:b`)
      const third = f.store.invocationPageInline({
        ...window,
        limit: 1,
        cursor: second.nextCursor!,
      })
      expect(third.invocations.map((row) => row.invocationId)).toEqual(['c'])
      expect(third.invocations[0]).toMatchObject({
        startedAtMs: midnight - 400,
        finishedAtMs: midnight - 400,
        logCount: 1,
      })
      expect(third.hasMore).toBe(false)
      expect(third.nextCursor).toBeNull()

      const prepare = vi.spyOn(DatabaseSync.prototype, 'prepare')
      try {
        const manual = f.store.invocationPageInline({
          ...window,
          limit: 1,
          cursor: `${midnight + 100}:b`,
        })
        expect(manual.invocations.map((row) => row.invocationId)).toEqual(['c'])
        expect(manual.hasMore).toBe(false)
        // The refill is allowed a bounded extra round over the two day files,
        // not one aggregation query for every disqualified local candidate.
        expect(prepare.mock.calls.length).toBeLessThanOrEqual(8)
        expect(
          prepare.mock.calls.some((call) => String(call[0]).includes('invocation_id = ?'))
        ).toBe(false)
      } finally {
        prepare.mockRestore()
      }
    } finally {
      f.cleanup()
    }
  })

  it('refills around a multi-page group of spanning calls and matches the single-day control', () => {
    // Large enough to force repeated refill rounds rather than pass through
    // the first page-sized candidate read alone.
    const spanningCount = 140
    const oldOnlyCount = 6
    const writeScenario = (store: LogStore, base: number) => {
      const rows: LogWriteRecord[] = []
      let seq = 1
      for (let i = 0; i < spanningCount; i++) {
        rows.push(
          record({
            seq: seq++,
            tsMs: base - 100 - i * 10,
            invocationId: `span-${i}`,
            message: `span-${i} first half`,
          })
        )
      }
      for (let i = 0; i < oldOnlyCount; i++) {
        rows.push(
          record({
            seq: seq++,
            tsMs: base - 3000 - i * 10,
            invocationId: `old-${i}`,
            message: `old-${i}`,
          })
        )
      }
      for (let i = 0; i < spanningCount; i++) {
        rows.push(
          record({
            seq: seq++,
            tsMs: base + (spanningCount - i) * 10,
            invocationId: `span-${i}`,
            message: `span-${i} second half`,
          })
        )
      }
      store.writeBatchInline('cell-a', 'boot-1', rows)
    }
    const expectedOrder = [
      ...Array.from({ length: spanningCount }, (_, i) => `span-${i}`),
      ...Array.from({ length: oldOnlyCount }, (_, i) => `old-${i}`),
    ]
    const expectScenario = (store: LogStore, base: number) => {
      const window = { teamIds: ['team-a'], since: base - 4000, until: base + 4000 }
      const seen: string[] = []
      const summaries = new Map<string, InvocationSummary>()
      let cursor: string | undefined
      for (let page = 0; page < 10; page++) {
        const result = store.invocationPageInline({ ...window, limit: 25, cursor })
        seen.push(...result.invocations.map((row) => row.invocationId))
        for (const row of result.invocations) summaries.set(row.invocationId, row)
        if (!result.hasMore) {
          expect(result.nextCursor).toBeNull()
          break
        }
        expect(result.nextCursor).toBeTruthy()
        cursor = result.nextCursor!
        if (page === 9) throw new Error('pagination did not terminate')
      }
      expect(seen).toEqual(expectedOrder)
      expect(new Set(seen).size).toBe(seen.length)
      for (let i = 0; i < spanningCount; i++) {
        expect(summaries.get(`span-${i}`)).toMatchObject({
          startedAtMs: base - 100 - i * 10,
          finishedAtMs: base + (spanningCount - i) * 10,
          logCount: 2,
        })
      }
      for (let i = 0; i < oldOnlyCount; i++) {
        expect(summaries.get(`old-${i}`)).toMatchObject({
          startedAtMs: base - 3000 - i * 10,
          finishedAtMs: base - 3000 - i * 10,
          logCount: 1,
        })
      }
    }

    const acrossMidnight = fixture()
    try {
      const midnight = Date.parse('2026-01-10T00:00:00Z')
      writeScenario(acrossMidnight.store, midnight)
      expectScenario(acrossMidnight.store, midnight)
    } finally {
      acrossMidnight.cleanup()
    }

    const singleDay = fixture()
    try {
      const midday = Date.parse('2026-01-10T12:00:00Z')
      writeScenario(singleDay.store, midday)
      expectScenario(singleDay.store, midday)
    } finally {
      singleDay.cleanup()
    }
  })
})
