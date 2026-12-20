import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { describe, expect, it, vi } from 'vitest'
import { LogStore } from './store.js'
import type { LogWriteRecord } from './types.js'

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
})
