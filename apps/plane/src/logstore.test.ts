import { mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { describe, expect, it, vi } from 'vitest'
import { listLogs, logQuery, numericLogQuery } from './admin/logs.js'
import type { AdminDeps } from './admin/context.js'
import { INTERNAL_LOG_KIND, isInternalPollRecord, isInternalPollUrl } from './logstore/internal.js'
import { applyClientIpMode } from './logstore/clientIp.js'
import { logStoreConfigFromEnv } from './logstore/config.js'
import {
  LogStore,
  LogWhereError,
  MAX_AGGREGATION_WINDOW_MS,
  MAX_LOG_DAYS_PER_BATCH,
  MAX_OPEN_LOG_DB_HANDLES,
  MAX_STATS_GROUPS,
  dayForTs,
} from './logstore/store.js'
import { parsePushRecords } from './logstore/push.js'
import { remaskRequestBody, sanitizeRequestBody } from './logstore/requestBody.js'
import { TailHub, tailMatches } from './logstore/tail.js'
import { inlineLogStore, type InlineLogStore } from './logstore/testing.js'
import type { LogWriteRecord } from './logstore/types.js'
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
    message: 'hello world',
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
function fixture(opts: ConstructorParameters<typeof LogStore>[1] = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'logstore-test-'))
  const store = new LogStore(dir, {
    clientIpMode: 'full',
    retentionDays: 7,
    maxBytes: 0,
    now: () => now,
    ...opts,
  })
  inlineLogStore(store)
  return {
    dir,
    store: store as unknown as InlineLogStore,
    cleanup() {
      store.close()
      rmSync(dir, { recursive: true, force: true })
    },
  }
}
describe('LogStore', () => {
  it('writes enriched rows idempotently and queries them across filters', () => {
    const f = fixture()
    try {
      const input = record({
        invocationId: 'inv-1',
        meta: {
          trigger: 'http',
          method: 'GET',
          url: 'https://example.com/path?token=secret&ok=1',
          status: 200,
          outcome: 'ok',
          cpuMs: 1.5,
          wallMs: 8,
          scriptVersion: 'v1',
          clientIp: '203.0.113.99',
          geo: { country: 'DE', asn: 64500 },
          headers: { authorization: 'secret', 'user-agent': 'vitest' },
        },
        fields: { cacheStatus: 'HIT', nested: { region: 'eu' } },
      })
      const first = f.store.writeBatchInline('cell-a', 'boot-1', [input])
      const second = f.store.writeBatchInline('cell-a', 'boot-1', [input])
      expect(first).toHaveLength(1)
      expect(second).toHaveLength(0)

      const page = f.store.query({
        teamIds: ['team-a'],
        workerIds: ['team-a:api'],
        q: 'hello',
        country: 'DE',
        trigger: 'http',
        version: 'v1',
        since: now - 1000,
        until: now + 1000,
        limit: 10,
        where: [
          { key: 'fields.cacheStatus', op: '=', value: 'HIT' },
          { key: 'cpuMs', op: '>', value: '1' },
          { key: 'clientIp', op: 'exists', value: '' },
        ],
      })
      expect(page.logs).toHaveLength(1)
      expect(
        f.store.query({ teamIds: ['team-a'], path: '/PATH', limit: 10 }).logs.map((row) => row.seq)
      ).toEqual([1])
      expect(f.store.query({ teamIds: ['team-a'], path: '/missing', limit: 10 }).logs).toEqual([])
      const row = page.logs[0]!
      expect(row.clientIp).toBe('203.0.113.99')
      expect(row.country).toBe('DE')
      expect(row.asn).toBe(64500)
      expect(row.invocationId).toBe('inv-1')
      expect(row.fields?.cacheStatus).toBe('HIT')
    } finally {
      f.cleanup()
    }
  })

  it('orders and paginates newest-first rows with stable cursors', () => {
    const f = fixture()
    try {
      f.store.writeBatchInline('cell-a', 'boot-1', [
        record({ seq: 1, tsMs: now - 100 }),
        record({ seq: 2, tsMs: now }),
      ])
      const first = f.store.query({ teamIds: ['team-a'], limit: 1 })
      expect(first.logs[0]!.seq).toBe(2)
      expect(first.nextCursor).toMatch(/^\d{4}-\d{2}-\d{2}:\d+$/)
      const second = f.store.query({ teamIds: ['team-a'], limit: 10, before: first.nextCursor! })
      expect(second.logs.map((row) => row.seq)).toEqual([1])
    } finally {
      f.cleanup()
    }
  })

  it('returns an empty page for matchNone while still validating query filters', () => {
    const f = fixture()
    try {
      f.store.writeBatchInline('cell-a', 'boot-1', [record({ seq: 1, tsMs: now })])
      const page = f.store.query({ teamIds: ['team-a'], limit: 10, matchNone: true })
      expect(page).toEqual({ logs: [], hasMore: false, nextCursor: null })
      expect(() =>
        f.store.query({
          teamIds: ['team-a'],
          limit: 10,
          matchNone: true,
          where: [{ key: 'unsupported', op: '=', value: 'x' }],
        })
      ).toThrow(/unsupported where key/)
    } finally {
      f.cleanup()
    }
  })

  it('bounds a query without a since to the default window and refuses a wider one', () => {
    const f = fixture({ retentionDays: 0 })
    try {
      f.store.writeBatchInline('cell-a', 'boot-1', [
        record({ seq: 1, tsMs: now - 3 * DAY, message: 'old' }),
        record({ seq: 2, tsMs: now, message: 'today' }),
      ])
      // No `since`: only the default 24-hour look-back is scanned, so one
      // search cannot walk every retained day file on the event loop.
      expect(f.store.query({ teamIds: ['team-a'], limit: 10 }).logs.map((row) => row.seq)).toEqual([
        2,
      ])
      // An explicit narrow window still reaches an older day.
      expect(
        f.store
          .query({ teamIds: ['team-a'], since: now - 4 * DAY, until: now - 2 * DAY, limit: 10 })
          .logs.map((row) => row.seq)
      ).toEqual([1])
      // A window wider than the aggregation cap is refused before any scan.
      expect(() => f.store.query({ teamIds: ['team-a'], since: now - 8 * DAY, limit: 10 })).toThrow(
        LogWhereError
      )
    } finally {
      f.cleanup()
    }
  })

  it('resolves an invocation by id across the full list window, not the page default', () => {
    const f = fixture({ retentionDays: 0 })
    try {
      f.store.writeBatchInline('cell-a', 'boot-1', [
        record({ seq: 1, tsMs: now - 3 * DAY, invocationId: 'inv-old', message: 'old' }),
      ])
      expect(
        f.store.invocationRecords('inv-old', { teamIds: ['team-a'] }).map((row) => row.seq)
      ).toEqual([1])
    } finally {
      f.cleanup()
    }
  })

  it('summarizes invocations and produces stats buckets', () => {
    const f = fixture()
    try {
      f.store.writeBatchInline('cell-a', 'boot-1', [
        record({ seq: 1, invocationId: 'inv-1', message: 'start' }),
        record({
          seq: 2,
          invocationId: 'inv-1',
          kind: 'outcome',
          outcome: 'ok',
          status: 200,
          tsMs: now + 20,
          meta: {
            trigger: 'http',
            method: 'GET',
            url: 'https://x/',
            status: 200,
            cpuMs: 2,
            wallMs: 20,
          },
        }),
      ])
      const invocations = f.store.invocationPage({ teamIds: ['team-a'], limit: 10 })
      expect(invocations.invocations).toHaveLength(1)
      expect(invocations.invocations[0]).toMatchObject({
        invocationId: 'inv-1',
        outcome: 'ok',
        status: 200,
        logCount: 2,
      })
      const buckets = f.store.stats(
        { teamIds: ['team-a'], since: now - 100, until: now + 100, limit: 10 },
        { intervalMs: 60_000, groupBy: 'level' }
      )
      expect(buckets).toHaveLength(1)
      expect(buckets[0]!.total).toBe(2)
    } finally {
      f.cleanup()
    }
  })

  it('pages invocations newest-first with bounded per-day selection', () => {
    const f = fixture()
    try {
      f.store.writeBatchInline(
        'cell-a',
        'boot-1',
        Array.from({ length: 25 }, (_, i) =>
          record({
            seq: i + 1,
            tsMs: now - i * 1000,
            invocationId: `inv-${String(i).padStart(2, '0')}`,
          })
        )
      )
      const window = { teamIds: ['team-a'], since: now - DAY, until: now + DAY }
      const first = f.store.invocationPage({ ...window, limit: 10 })
      expect(first.invocations.map((row) => row.invocationId)).toEqual(
        Array.from({ length: 10 }, (_, i) => `inv-${String(i).padStart(2, '0')}`)
      )
      expect(first.hasMore).toBe(true)
      expect(first.nextCursor).toBe(`${now - 9000}:inv-09`)
      const second = f.store.invocationPage({ ...window, limit: 10, cursor: first.nextCursor! })
      expect(second.invocations.map((row) => row.invocationId)).toEqual(
        Array.from({ length: 10 }, (_, i) => `inv-${String(i + 10).padStart(2, '0')}`)
      )
      expect(second.hasMore).toBe(true)
      const third = f.store.invocationPage({ ...window, limit: 10, cursor: second.nextCursor! })
      expect(third.invocations.map((row) => row.invocationId)).toEqual(
        Array.from({ length: 5 }, (_, i) => `inv-${String(i + 20).padStart(2, '0')}`)
      )
      expect(third.hasMore).toBe(false)
      expect(third.nextCursor).toBeNull()
    } finally {
      f.cleanup()
    }
  })

  it('re-aggregates cross-day invocations exactly after candidate selection', () => {
    const f = fixture()
    try {
      const day1 = Date.parse('2026-01-09T23:00:00Z')
      const day2 = Date.parse('2026-01-10T00:01:00Z')
      f.store.writeBatchInline('cell-a', 'boot-1', [
        record({ seq: 1, tsMs: day1, invocationId: 'inv-span', message: 'start' }),
        record({
          seq: 2,
          tsMs: day2,
          invocationId: 'inv-span',
          kind: 'outcome',
          outcome: 'ok',
          status: 200,
          meta: {
            trigger: 'http',
            method: 'GET',
            url: 'https://x/',
            status: 200,
            cpuMs: 2,
            wallMs: 20,
          },
        }),
        // Newer on day 1 than the spanning invocation's day-1 row, so with
        // limit 2 the day-1 phase-1 selection (limit + 1 = 3) holds only
        // these fillers; the merged summary must still count day 1.
        record({
          seq: 3,
          tsMs: Date.parse('2026-01-09T23:59:30Z'),
          invocationId: 'inv-filler-0',
        }),
        record({
          seq: 4,
          tsMs: Date.parse('2026-01-09T23:59:29Z'),
          invocationId: 'inv-filler-1',
        }),
        record({
          seq: 5,
          tsMs: Date.parse('2026-01-09T23:59:28Z'),
          invocationId: 'inv-filler-2',
        }),
      ])
      const page = f.store.invocationPage({
        teamIds: ['team-a'],
        since: day1 - 1000,
        until: day2 + 1000,
        limit: 2,
      })
      expect(page.invocations.map((row) => row.invocationId)).toEqual(['inv-span', 'inv-filler-0'])
      expect(page.invocations[0]).toMatchObject({
        invocationId: 'inv-span',
        startedAtMs: day1,
        finishedAtMs: day2,
        logCount: 2,
        outcome: 'ok',
        status: 200,
      })
    } finally {
      f.cleanup()
    }
  })

  it('rejects invocation and stats windows older than the maximum aggregation window', () => {
    const f = fixture()
    try {
      f.store.writeBatchInline('cell-a', 'boot-1', [record({ invocationId: 'inv-1' })])
      const ancient = now - MAX_AGGREGATION_WINDOW_MS - 1
      expect(() =>
        f.store.invocationPage({ teamIds: ['team-a'], limit: 10, since: ancient })
      ).toThrow(LogWhereError)
      expect(() =>
        f.store.invocationPage({ teamIds: ['team-a'], limit: 10, since: ancient })
      ).toThrow(/maximum/)
      expect(() =>
        f.store.stats(
          { teamIds: ['team-a'], since: ancient, until: now, limit: 10 },
          { intervalMs: 60_000, groupBy: 'level' }
        )
      ).toThrow(/maximum/)
      expect(() =>
        f.store.stats(
          {
            teamIds: ['team-a'],
            since: now - 1000,
            until: now + MAX_AGGREGATION_WINDOW_MS,
            limit: 10,
          },
          { intervalMs: 60_000, groupBy: 'level' }
        )
      ).toThrow(/maximum/)
    } finally {
      f.cleanup()
    }
  })

  it('does not leak another team\u2019s outcome into an invocation summary', () => {
    const f = fixture()
    try {
      const tsMs = now + 20
      f.store.writeBatchInline('cell-a', 'boot-1', [
        record({
          seq: 1,
          teamId: 'team-a',
          workerId: 'team-a:api',
          invocationId: 'inv-shared',
          kind: 'outcome',
          outcome: 'ok',
          status: 200,
          tsMs,
          meta: {
            trigger: 'http',
            method: 'GET',
            url: 'https://team-a.example/request-a',
            cpuMs: 2,
            wallMs: 20,
            scriptVersion: 'v-a',
            clientIp: '203.0.113.10',
            geo: { country: 'DE', asn: 64500 },
          },
        }),
      ])
      // Written second, so this row has the higher id at the same millisecond
      // and must not be picked up for team-a's group.
      f.store.writeBatchInline('cell-a', 'boot-1', [
        record({
          seq: 2,
          teamId: 'team-b',
          workerId: 'team-b:api',
          invocationId: 'inv-shared',
          kind: 'outcome',
          outcome: 'error',
          status: 502,
          tsMs,
          meta: {
            trigger: 'scheduled',
            method: 'POST',
            url: 'https://team-b.example/request-b',
            cpuMs: 9,
            wallMs: 99,
            scriptVersion: 'v-b',
            clientIp: '203.0.113.99',
            geo: { country: 'FR', asn: 64599 },
          },
        }),
      ])

      const teamA = f.store.invocationPage({ teamIds: ['team-a'], limit: 10 })
      expect(teamA.invocations).toHaveLength(1)
      expect(teamA.invocations[0]).toMatchObject({
        invocationId: 'inv-shared',
        teamId: 'team-a',
        workerId: 'team-a:api',
        cellId: 'cell-a',
        trigger: 'http',
        method: 'GET',
        url: 'https://team-a.example/request-a',
        status: 200,
        outcome: 'ok',
        cpuMs: 2,
        wallMs: 20,
        scriptVersion: 'v-a',
        clientIp: '203.0.113.10',
        country: 'DE',
        asn: 64500,
      })
      expect(teamA.invocations[0]!.url).not.toContain('team-b')
      expect(teamA.invocations[0]!.clientIp).not.toBe('203.0.113.99')

      const teamB = f.store.invocationPage({ teamIds: ['team-b'], limit: 10 })
      expect(teamB.invocations).toHaveLength(1)
      expect(teamB.invocations[0]).toMatchObject({
        teamId: 'team-b',
        url: 'https://team-b.example/request-b',
        status: 502,
        outcome: 'error',
        clientIp: '203.0.113.99',
        country: 'FR',
      })

      // Without a team filter the two groups are still separate, and each
      // group must carry its own outcome fields.
      const all = f.store.invocationPage({ limit: 10 }).invocations
      expect(all).toHaveLength(2)
      expect(all.find((row) => row.teamId === 'team-a')?.url).toBe(
        'https://team-a.example/request-a'
      )
      expect(all.find((row) => row.teamId === 'team-b')?.url).toBe(
        'https://team-b.example/request-b'
      )
    } finally {
      f.cleanup()
    }
  })

  it('rejects stats aggregation with too many distinct groups', () => {
    const f = fixture()
    try {
      f.store.writeBatchInline(
        'cell-a',
        'boot-1',
        Array.from({ length: MAX_STATS_GROUPS + 5 }, (_, i) =>
          record({ seq: i + 1, message: `distinct-${i}` })
        )
      )
      expect(() =>
        f.store.stats(
          { teamIds: ['team-a'], since: now - 1000, until: now + 1000, limit: 10 },
          { intervalMs: 60_000, groupBy: 'message' }
        )
      ).toThrow(LogWhereError)
      expect(() =>
        f.store.stats(
          { teamIds: ['team-a'], since: now - 1000, until: now + 1000, limit: 10 },
          { intervalMs: 60_000, groupBy: 'message' }
        )
      ).toThrow(/groups/)
      // A low-cardinality grouping over the same rows still aggregates.
      const buckets = f.store.stats(
        { teamIds: ['team-a'], since: now - 1000, until: now + 1000, limit: 10 },
        { intervalMs: 60_000, groupBy: 'level' }
      )
      expect(buckets[0]!.total).toBe(MAX_STATS_GROUPS + 5)
    } finally {
      f.cleanup()
    }
  })

  it('scopes the outcome lookup to the invocation group worker and cell', () => {
    const f = fixture()
    try {
      const tsMs = now + 20
      const outcomeRecord = (overrides: Partial<LogWriteRecord>, url: string): LogWriteRecord =>
        record({
          invocationId: 'inv-shared',
          kind: 'outcome',
          outcome: 'ok',
          status: 200,
          tsMs,
          ...overrides,
          meta: {
            trigger: 'http',
            method: 'GET',
            url,
            clientIp: url.includes('first') ? '203.0.113.10' : '203.0.113.99',
          },
        })
      f.store.writeBatchInline('cell-a', 'boot-1', [
        outcomeRecord({ seq: 1 }, 'https://first.example/request'),
      ])
      // Same team, same invocation id and millisecond, but a different
      // worker (written later, so it has the higher id). It must not supply
      // the outcome fields for the first worker's group either.
      f.store.writeBatchInline('cell-a', 'boot-1', [
        outcomeRecord({ seq: 2, workerId: 'team-a:other' }, 'https://second.example/request'),
      ])

      // A worker-scoped query (as a worker token makes) must get its own
      // worker's outcome, not the later row from the other worker.
      const workerPage = f.store.invocationPage({
        teamIds: ['team-a'],
        workerIds: ['team-a:api'],
        limit: 10,
      })
      expect(workerPage.invocations).toHaveLength(1)
      expect(workerPage.invocations[0]).toMatchObject({
        workerId: 'team-a:api',
        cellId: 'cell-a',
        url: 'https://first.example/request',
        clientIp: '203.0.113.10',
      })

      // Same worker as the first row, but on a different cell.
      f.store.writeBatchInline('cell-b', 'boot-1', [
        outcomeRecord({ seq: 3 }, 'https://third.example/request'),
      ])

      const cellAPage = f.store.invocationPage({
        teamIds: ['team-a'],
        workerIds: ['team-a:api'],
        cellId: 'cell-a',
        limit: 10,
      })
      expect(cellAPage.invocations).toHaveLength(1)
      expect(cellAPage.invocations[0]).toMatchObject({
        cellId: 'cell-a',
        url: 'https://first.example/request',
        clientIp: '203.0.113.10',
      })

      const cellBPage = f.store.invocationPage({
        teamIds: ['team-a'],
        workerIds: ['team-a:api'],
        cellId: 'cell-b',
        limit: 10,
      })
      expect(cellBPage.invocations).toHaveLength(1)
      expect(cellBPage.invocations[0]).toMatchObject({
        cellId: 'cell-b',
        url: 'https://third.example/request',
      })
    } finally {
      f.cleanup()
    }
  })

  it('deletes expired day files but never size-trims the current day', () => {
    // Write with retention disabled, then maintain with a 7-day window: the
    // ingest bound now refuses records that are already expired, so the
    // expired file has to be seeded the way a pre-existing deployment would
    // have produced it.
    const f = fixture({ retentionDays: 0, maxBytes: 0 })
    try {
      f.store.writeBatchInline('cell-a', 'boot-1', [
        record({ seq: 1, tsMs: now - 9 * DAY }),
        record({ seq: 2, tsMs: now - 2 * DAY }),
        record({ seq: 3, tsMs: now }),
      ])
      const report = f.store.maintainInline({ retentionDays: 7 })
      expect(report.deletedFiles).toBeGreaterThanOrEqual(1)
      expect(dayForTs(now - 9 * DAY) < dayForTs(now - 7 * DAY)).toBe(true)
      const remaining = f.store
        .query({ teamIds: ['team-a'], since: now - 7 * DAY, limit: 10 })
        .logs.map((row) => row.seq)
        .sort()
      expect(remaining).toEqual([2, 3])

      // A day file over the size cap is deleted, but the current day is
      // spared: its rows include logs the plane already acknowledged.
      const capped = fixture({ retentionDays: 0, maxBytes: 1 })
      try {
        capped.store.writeBatchInline('cell-a', 'boot-1', [record({ seq: 1 })])
        const capReport = capped.store.maintainInline()
        expect(capReport.trimmedForSize).toBe(false)
        expect(capReport.currentDayOverCap).toBe(true)
        expect(
          capped.store.query({ teamIds: ['team-a'], limit: 10 }).logs.map((row) => row.seq)
        ).toEqual([1])
      } finally {
        capped.cleanup()
      }

      const mixed = fixture({ retentionDays: 0, maxBytes: 1 })
      try {
        mixed.store.writeBatchInline('cell-a', 'boot-1', [
          record({ seq: 1, tsMs: now - DAY, message: 'yesterday' }),
          record({ seq: 2, tsMs: now, message: 'today' }),
        ])
        const mixedReport = mixed.store.maintainInline()
        expect(mixedReport.trimmedForSize).toBe(true)
        expect(mixedReport.currentDayOverCap).toBe(true)
        expect(
          mixed.store
            .query({ teamIds: ['team-a'], since: now - 2 * DAY, limit: 10 })
            .logs.map((row) => row.seq)
        ).toEqual([2])
      } finally {
        mixed.cleanup()
      }
    } finally {
      f.cleanup()
    }
  })

  it('applies client IP privacy modes at write time', () => {
    expect(applyClientIpMode('203.0.113.99', 'truncate')).toBe('203.0.113.0')
    expect(applyClientIpMode('2001:db8:abcd:1234::1', 'truncate')).toBe('2001:db8:abcd::')
    expect(applyClientIpMode('203.0.113.99', 'off')).toBeNull()
    const f = fixture({ clientIpMode: 'truncate' })
    try {
      f.store.writeBatchInline('cell-a', 'boot-1', [record({ meta: { clientIp: '203.0.113.99' } })])
      expect(f.store.query({ teamIds: ['team-a'], limit: 1 }).logs[0]!.clientIp).toBe('203.0.113.0')
    } finally {
      f.cleanup()
    }
  })

  it('scrubs the client IP copies in meta and forwarding headers', () => {
    const meta = {
      clientIp: '203.0.113.99',
      headers: {
        'cf-connecting-ip': '203.0.113.99',
        'x-real-ip': '2001:db8:abcd:1234::1',
        'x-forwarded-for': '203.0.113.99, 198.51.100.7',
        'user-agent': 'vitest',
      },
    }
    const cases = [
      {
        mode: 'truncate' as const,
        clientIp: '203.0.113.0',
        headers: {
          'cf-connecting-ip': '203.0.113.0',
          'x-real-ip': '2001:db8:abcd::',
          'x-forwarded-for': '203.0.113.0, 198.51.100.0',
          'user-agent': 'vitest',
        },
      },
      {
        mode: 'off' as const,
        clientIp: null,
        headers: { 'user-agent': 'vitest' },
      },
    ]
    for (const expected of cases) {
      const f = fixture({ clientIpMode: expected.mode })
      try {
        const written = f.store.writeBatchInline('cell-a', 'boot-1', [record({ meta })])
        const row = f.store.query({ teamIds: ['team-a'], limit: 1 }).logs[0]!
        expect(row.clientIp).toBe(expected.clientIp)
        expect(row.meta?.clientIp).toBe(expected.clientIp)
        expect(row.meta?.headers).toEqual(expected.headers)
        // The tail publishes the writeBatch result, so it must be scrubbed too.
        expect(written[0]!.meta).toEqual(row.meta)
        expect(JSON.stringify(row.meta)).not.toContain('203.0.113.99')
        expect(JSON.stringify(row.meta)).not.toContain('198.51.100.7')
        // The inbound record is not mutated.
        expect(meta.clientIp).toBe('203.0.113.99')
      } finally {
        f.cleanup()
      }
    }
  })

  it('keeps the raw meta client IP when the mode is full', () => {
    const f = fixture({ clientIpMode: 'full' })
    try {
      const meta = {
        clientIp: '203.0.113.99',
        headers: { 'cf-connecting-ip': '203.0.113.99' },
      }
      f.store.writeBatchInline('cell-a', 'boot-1', [record({ meta })])
      const row = f.store.query({ teamIds: ['team-a'], limit: 1 }).logs[0]!
      expect(row.meta?.clientIp).toBe('203.0.113.99')
      expect(row.meta?.headers).toEqual({ 'cf-connecting-ip': '203.0.113.99' })
    } finally {
      f.cleanup()
    }
  })

  it('refuses a push batch that would create hundreds of past day files', () => {
    const f = fixture({ retentionDays: 7 })
    try {
      // The attacker path from the issue: a cell token posts 500 records
      // whose tsMs values name 500 distinct past days. Parsing must refuse
      // every one before the store allocates a day file or handle for it.
      const attackerRecords = Array.from({ length: 500 }, (_, i) => ({
        workerId: 'team-a:api',
        seq: i + 1,
        tsMs: now - (i + 30) * DAY,
        message: 'backdated',
      }))
      const parsed = parsePushRecords(attackerRecords, () => 'team-a', {
        now: () => now,
        retentionDays: 7,
      })
      expect(parsed.records).toEqual([])
      expect(parsed.malformed).toHaveLength(500)
      expect(parsed.malformed[0]!.reason).toMatch(/retention/)
      const written = f.store.writeBatchInline('cell-a', 'boot-1', parsed.records)
      expect(written).toEqual([])
      expect(readdirSync(f.dir).filter((name) => name.endsWith('.db'))).toEqual([])
    } finally {
      f.cleanup()
    }
  })

  it('drops out-of-retention and far-future records at write time', () => {
    const f = fixture({ retentionDays: 7 })
    try {
      const written = f.store.writeBatchInline('cell-a', 'boot-1', [
        record({ seq: 1, tsMs: now - 30 * DAY }),
        record({ seq: 2, tsMs: now + 30 * DAY }),
        record({ seq: 3, tsMs: now }),
      ])
      expect(written.map((row) => row.seq)).toEqual([3])
      expect(readdirSync(f.dir).filter((name) => name.endsWith('.db'))).toEqual([
        `${dayForTs(now)}.db`,
      ])
    } finally {
      f.cleanup()
    }
  })

  it('caps the distinct days opened by one batch to the newest days', () => {
    const f = fixture({ retentionDays: 365 })
    try {
      const batch = Array.from({ length: 20 }, (_, i) =>
        record({ seq: i + 1, tsMs: now - i * DAY })
      )
      const written = f.store.writeBatchInline('cell-a', 'boot-1', batch)
      expect(written).toHaveLength(MAX_LOG_DAYS_PER_BATCH)
      expect(new Set(written.map((row) => row.day)).size).toBe(MAX_LOG_DAYS_PER_BATCH)
      expect(written.map((row) => row.seq).sort((a, b) => a - b)).toEqual(
        Array.from({ length: MAX_LOG_DAYS_PER_BATCH }, (_, i) => i + 1)
      )
      expect(readdirSync(f.dir).filter((name) => name.endsWith('.db'))).toHaveLength(
        MAX_LOG_DAYS_PER_BATCH
      )
    } finally {
      f.cleanup()
    }
  })

  it('evicts least-recently-used day handles beyond the open cap', () => {
    const f = fixture({ retentionDays: 365 })
    try {
      const openHandles = () => (f.store as unknown as { dbs: Map<string, unknown> }).dbs.size
      const daysToTouch = MAX_OPEN_LOG_DB_HANDLES + 4
      for (let i = 0; i < daysToTouch; i++) {
        f.store.writeBatchInline('cell-a', 'boot-1', [
          record({ seq: i + 1, tsMs: now - i * DAY, message: `day-${i}` }),
        ])
        expect(openHandles()).toBeLessThanOrEqual(MAX_OPEN_LOG_DB_HANDLES)
      }
      // Eviction closes the handle, not the file: the oldest day touched
      // still reads back (reopening on demand) and stays within the cap.
      const oldest = now - (daysToTouch - 1) * DAY
      const page = f.store.query({
        teamIds: ['team-a'],
        since: oldest,
        until: oldest + DAY - 1,
        limit: 10,
      })
      expect(page.logs.map((row) => row.message)).toEqual([`day-${daysToTouch - 1}`])
      expect(openHandles()).toBeLessThanOrEqual(MAX_OPEN_LOG_DB_HANDLES)
    } finally {
      f.cleanup()
    }
  })
})

describe('push parsing and tail hub', () => {
  it('rejects tsMs older than the retention window and accepts its first day', () => {
    // now is 2026-01-10T12:00Z with a 7-day retention, so maintenance keeps
    // the 2026-01-03 day file; records before that day start are refused.
    const cutoffDayStart = Date.parse('2026-01-03T00:00:00Z')
    const parsed = parsePushRecords(
      [
        { workerId: 'team-a:api', seq: 1, tsMs: cutoffDayStart - 1, message: 'too old' },
        { workerId: 'team-a:api', seq: 2, tsMs: cutoffDayStart, message: 'boundary' },
        { workerId: 'team-a:api', seq: 3, tsMs: now - 30 * DAY, message: 'backdated' },
      ],
      () => 'team-a',
      { now: () => now, retentionDays: 7 }
    )
    expect(parsed.records.map((row) => row.seq)).toEqual([2])
    expect(parsed.malformed).toEqual([
      { index: 0, reason: 'tsMs is older than the log retention window' },
      { index: 2, reason: 'tsMs is older than the log retention window' },
    ])
    // Retention 0 means keep forever, so the lower bound is disabled there.
    const forever = parsePushRecords(
      [{ workerId: 'team-a:api', seq: 1, tsMs: now - 30 * DAY, message: 'old but kept' }],
      () => 'team-a',
      { now: () => now, retentionDays: 0 }
    )
    expect(forever.malformed).toEqual([])
    expect(forever.records.map((row) => row.seq)).toEqual([1])
  })

  it('redacts URL query values and drops non-allowlisted headers', () => {
    const parsed = parsePushRecords(
      [
        {
          workerId: 'team-a:api',
          seq: 1,
          tsMs: now,
          message: 'x',
          meta: {
            url: 'https://example.com/?token=secret&ok=1',
            headers: { authorization: 'secret', 'user-agent': 'ua' },
          },
        },
      ],
      () => 'team-a',
      { now: () => now, retentionDays: 7 }
    )
    expect(parsed.malformed).toEqual([])
    expect(parsed.records[0]!.meta?.url).not.toContain('secret')
    expect(parsed.records[0]!.meta?.headers).toEqual({ 'user-agent': 'ua' })
  })

  it('redacts referer query values before pushed metadata is stored', () => {
    const parsed = parsePushRecords(
      [
        {
          workerId: 'team-a:api',
          seq: 1,
          tsMs: now,
          message: 'x',
          meta: {
            headers: {
              referer: 'https://account.example/reset?token=secret-reset-token&next=%2Fdashboard',
              'user-agent': 'ua',
            },
          },
        },
      ],
      () => 'team-a',
      { now: () => now, retentionDays: 7 }
    )
    expect(parsed.malformed).toEqual([])

    const f = fixture()
    try {
      const written = f.store.writeBatchInline('cell-a', 'boot-1', parsed.records)
      expect(written).toHaveLength(1)
      const row = f.store.query({ teamIds: ['team-a'], limit: 1 }).logs[0]
      const headers = row?.meta?.headers as Record<string, unknown>
      expect(headers['user-agent']).toBe('ua')
      expect(String(headers.referer)).not.toContain('secret-reset-token')
      expect(String(headers.referer)).toContain('token=%5BREDACTED%5D')
      expect(String(headers.referer)).toContain('next=%5BREDACTED%5D')
    } finally {
      f.cleanup()
    }
  })

  it('fans out matching live records and keeps fast-drain TTL', () => {
    let current = now
    const hub = new TailHub({ now: () => current, fastDrainTtlMs: 1000 })
    const seen: string[] = []
    const unsubscribe = hub.subscribe({ teamIds: ['team-a'], workerIds: ['team-a:api'] }, (row) =>
      seen.push(row.id)
    )
    hub.publish([
      {
        ...record(),
        id: '2026-01-10:1',
        rowId: 1,
        day: '2026-01-10',
        cellId: 'cell-a',
        trigger: null,
        method: null,
        url: null,
        cpuMs: null,
        wallMs: null,
        scriptVersion: null,
        clientIp: null,
        country: null,
        asn: null,
      },
    ])
    expect(seen).toEqual(['2026-01-10:1'])
    expect(hub.fastDrain()).toEqual(['team-a:api'])
    unsubscribe()
    current += 1001
    expect(hub.fastDrain()).toEqual([])
  })

  it('isolates a failing tail subscriber from the rest of the fanout', () => {
    const hub = new TailHub({ now: () => now })
    const seen: string[] = []
    hub.subscribe({ teamIds: ['team-a'] }, () => {
      throw new Error('subscriber gone')
    })
    hub.subscribe({ teamIds: ['team-a'] }, (row) => seen.push(row.id))
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    try {
      hub.publish([
        {
          ...record(),
          id: '2026-01-10:1',
          rowId: 1,
          day: '2026-01-10',
          cellId: 'cell-a',
          trigger: null,
          method: null,
          url: null,
          cpuMs: null,
          wallMs: null,
          scriptVersion: null,
          clientIp: null,
          country: null,
          asn: null,
        },
      ])
      expect(seen).toEqual(['2026-01-10:1'])
      // One warning for the batch, not one per failed delivery.
      expect(warn.mock.calls.filter((call) => String(call[0]).includes('subscriber'))).toHaveLength(
        1
      )
    } finally {
      warn.mockRestore()
    }
  })

  it('parses the request body kill switch from the environment', () => {
    expect(logStoreConfigFromEnv({}).requestBodyMode).toBe('allow')
    expect(logStoreConfigFromEnv({ PLANE_LOGS_REQUEST_BODY: 'off' }).requestBodyMode).toBe('off')
    expect(logStoreConfigFromEnv({ PLANE_LOGS_REQUEST_BODY: 'allow' }).requestBodyMode).toBe(
      'allow'
    )
    expect(() => logStoreConfigFromEnv({ PLANE_LOGS_REQUEST_BODY: 'sometimes' })).toThrow(
      /PLANE_LOGS_REQUEST_BODY/
    )
  })

  it('re-masks a planted secret the runtime did not mask', () => {
    const jwt = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.signaturepart'
    const parsed = parsePushRecords(
      [
        {
          workerId: 'team-a:api',
          seq: 1,
          tsMs: now,
          message: 'outcome',
          meta: {
            requestBody: {
              contentType: 'application/json',
              size: 120,
              truncated: false,
              captured: true,
              masked: { key: 1 },
              body: JSON.stringify({
                user: 'amy',
                password: 'hunter2',
                nested: { token: 'abc123' },
                note: `Bearer ${jwt}`,
              }),
            },
          },
        },
      ],
      () => 'team-a',
      { now: () => now, retentionDays: 7 }
    )
    expect(parsed.malformed).toEqual([])
    const stored = parsed.records[0]!.meta!.requestBody as {
      captured: boolean
      body: string
      masked: Record<string, number>
    }
    expect(stored.captured).toBe(true)
    expect(stored.body).not.toContain('hunter2')
    expect(stored.body).not.toContain('abc123')
    expect(stored.body).not.toContain(jwt)
    expect(stored.body).toContain('"user":"amy"')
    // password + token keys changed on this pass, on top of the reported 1.
    expect(stored.masked.key).toBe(3)
    // The JWT pattern runs before the Bearer pattern, so the token inside
    // the Bearer value is counted as a JWT.
    expect(stored.masked.jwt).toBe(1)
  })

  it('re-masks form bodies and card numbers, sparing Luhn-invalid digits', () => {
    const form = sanitizeRequestBody(
      {
        contentType: 'application/x-www-form-urlencoded',
        size: 26,
        truncated: false,
        captured: true,
        masked: {},
        body: 'user=amy&password=hunter2',
      },
      'allow'
    )
    expect(form?.captured).toBe(true)
    expect(form?.body).toContain('password=[REDACTED]')
    expect(form?.body).not.toContain('hunter2')
    expect(form?.masked?.key).toBe(1)

    const valid = remaskRequestBody('card 4111 1111 1111 1111 end', 'text/plain')
    expect(valid.body).toBe('card [REDACTED:card] end')
    expect(valid.masked.card).toBe(1)
    const invalid = remaskRequestBody('card 4111 1111 1111 1112 end', 'text/plain')
    expect(invalid.body).toBe('card 4111 1111 1111 1112 end')
    expect(invalid.masked.card).toBeUndefined()
  })

  it('does not double count values the runtime already redacted', () => {
    const stored = sanitizeRequestBody(
      {
        contentType: 'application/json',
        size: 26,
        truncated: false,
        captured: true,
        masked: { key: 1, jwt: 1 },
        body: JSON.stringify({ password: '[REDACTED]', auth: '[REDACTED:jwt]' }),
      },
      'allow'
    )
    expect(stored?.masked).toEqual({ key: 1, jwt: 1 })
  })

  it('rejects unknown request body shapes and uncaptured bodies', () => {
    const base = {
      contentType: 'application/json',
      size: 10,
      truncated: false,
      captured: true,
      masked: {},
      body: '{}',
    }
    expect(sanitizeRequestBody({ ...base, evil: 'x' }, 'allow')).toBeUndefined()
    expect(sanitizeRequestBody({ ...base, masked: { nope: 1 } }, 'allow')).toBeUndefined()
    expect(sanitizeRequestBody({ ...base, body: 'x'.repeat(16_385) }, 'allow')).toBeUndefined()
    expect(
      sanitizeRequestBody(
        {
          contentType: 'application/json',
          size: 1,
          captured: false,
          reason: 'too_large',
          body: 'x',
        },
        'allow'
      )
    ).toBeUndefined()
    expect(
      sanitizeRequestBody(
        { contentType: 'application/json', size: 1, captured: false, reason: 'mystery' },
        'allow'
      )
    ).toBeUndefined()
    expect(
      sanitizeRequestBody(
        {
          contentType: 'application/json',
          size: 99_999,
          truncated: false,
          captured: false,
          reason: 'too_large',
        },
        'allow'
      )
    ).toEqual({
      contentType: 'application/json',
      size: 99_999,
      truncated: false,
      captured: false,
      reason: 'too_large',
    })
  })

  it('strips captured bodies when the instance kill switch is off', () => {
    const stored = sanitizeRequestBody(
      {
        contentType: 'application/json',
        size: 26,
        truncated: false,
        captured: true,
        masked: { key: 1 },
        body: JSON.stringify({ password: '[REDACTED]' }),
      },
      'off'
    )
    expect(stored).toEqual({
      contentType: 'application/json',
      size: 26,
      truncated: false,
      captured: false,
      reason: 'disabled',
    })
    const parsed = parsePushRecords(
      [
        {
          workerId: 'team-a:api',
          seq: 1,
          tsMs: now,
          message: 'x',
          meta: {
            requestBody: {
              contentType: 'text/plain',
              size: 5,
              truncated: false,
              captured: true,
              masked: {},
              body: 'hello',
            },
          },
        },
      ],
      () => 'team-a',
      { requestBodyMode: 'off', now: () => now, retentionDays: 7 }
    )
    expect((parsed.records[0]!.meta!.requestBody as { reason?: string }).reason).toBe('disabled')
  })

  it('filters live tail by exact status or status class', () => {
    const row = (status: number | null) =>
      ({ ...record(), status }) as unknown as Parameters<typeof tailMatches>[1]
    expect(tailMatches({ status: '503' }, row(503))).toBe(true)
    expect(tailMatches({ status: '503' }, row(500))).toBe(false)
    expect(tailMatches({ status: '5xx' }, row(502))).toBe(true)
    expect(tailMatches({ status: '5xx' }, row(404))).toBe(false)
    expect(tailMatches({ status: '5xx' }, row(null))).toBe(false)
    expect(tailMatches({}, row(null))).toBe(true)
  })
})

describe('internal runtime polls', () => {
  const appOutcome = (overrides: Partial<LogWriteRecord> = {}): LogWriteRecord =>
    record({
      kind: 'outcome',
      outcome: 'ok',
      status: 200,
      message: 'GET https://example.com/',
      invocationId: 'inv-app',
      meta: { trigger: 'http', method: 'GET', url: 'https://example.com/' },
      ...overrides,
    })
  const waituntilPoll = (overrides: Partial<LogWriteRecord> = {}): LogWriteRecord =>
    record({
      kind: 'outcome',
      outcome: 'ok',
      status: 200,
      message: 'GET http://of-wu/of/waituntil',
      invocationId: 'inv-poll-waituntil',
      meta: { trigger: 'http', method: 'GET', url: 'http://of-wu/of/waituntil' },
      ...overrides,
    })
  const blankDoUsagePoll = (overrides: Partial<LogWriteRecord> = {}): LogWriteRecord =>
    record({
      kind: 'outcome',
      outcome: 'ok',
      status: 200,
      message: '',
      invocationId: 'inv-poll-do-usage',
      meta: { entrypoint: 'OfWaituntilProbe' },
      ...overrides,
    })

  function pollFixture() {
    const f = fixture()
    const written = f.store.writeBatchInline('cell-a', 'boot-1', [
      appOutcome({ seq: 1, tsMs: now }),
      waituntilPoll({ seq: 2, tsMs: now + 1 }),
      blankDoUsagePoll({ seq: 3, tsMs: now + 2 }),
      record({
        seq: 4,
        tsMs: now + 3,
        kind: 'outcome',
        outcome: 'ok',
        message: 'GET http://of-wu/of/do-usage',
        invocationId: 'inv-poll-message',
      }),
      // A tenant worker fetched over a service binding with a
      // probe-shaped URL: application traffic on its own entrypoint,
      // so it must stay visible. It is the newest row overall.
      record({
        seq: 5,
        tsMs: now + 4,
        kind: 'outcome',
        outcome: 'ok',
        status: 200,
        message: 'GET http://of-wu/of/waituntil',
        invocationId: 'inv-app-2',
        meta: {
          method: 'GET',
          url: 'http://of-wu/of/waituntil',
          entrypoint: 'default',
        },
      }),
    ])
    return { ...f, written }
  }

  it('classifies probe URLs by host and path, not by path alone', () => {
    expect(isInternalPollUrl('http://of-wu/of/waituntil')).toBe(true)
    expect(isInternalPollUrl('http://of-wu/of/do-usage?token=[REDACTED]')).toBe(true)
    expect(isInternalPollUrl('https://OF-WU-PROBE/of/waituntil')).toBe(true)
    // A tenant worker serving the same path on its own domain is traffic.
    expect(isInternalPollUrl('https://example.com/of/waituntil')).toBe(false)
    expect(isInternalPollUrl('http://of-wu/some-other-path')).toBe(false)
    expect(isInternalPollUrl('/of/waituntil')).toBe(false)
    // Userinfo cannot smuggle the probe host past a tenant host.
    expect(isInternalPollUrl('http://of-wu@evil.example/of/waituntil')).toBe(false)
    expect(isInternalPollUrl('not a url')).toBe(false)
    expect(isInternalPollUrl(null)).toBe(false)
    expect(isInternalPollUrl(42)).toBe(false)
  })

  it('trusts poll signals only on outcome rows', () => {
    const probe = { message: 'GET http://of-wu/of/waituntil', meta: null }
    expect(isInternalPollRecord({ kind: 'outcome', ...probe })).toBe(true)
    expect(isInternalPollRecord({ kind: 'log', ...probe })).toBe(false)
    expect(isInternalPollRecord({ kind: 'cron', ...probe })).toBe(false)
    expect(
      isInternalPollRecord({
        kind: 'outcome',
        message: '',
        meta: { entrypoint: 'OfWaituntilProbe' },
      })
    ).toBe(true)
    // A captured non-probe entrypoint wins over a probe-shaped URL.
    expect(
      isInternalPollRecord({
        kind: 'outcome',
        message: 'GET http://of-wu/of/waituntil',
        meta: { url: 'http://of-wu/of/waituntil', entrypoint: 'default' },
      })
    ).toBe(false)
    expect(
      isInternalPollRecord({
        kind: 'outcome',
        message: 'GET https://example.com/',
        meta: { url: 'https://example.com/' },
      })
    ).toBe(false)
    expect(isInternalPollRecord({ kind: INTERNAL_LOG_KIND, message: 'anything' })).toBe(true)
  })

  it('relabels polls at ingest and hides them from default listings', () => {
    const f = pollFixture()
    try {
      expect(f.written.map((row) => row.kind)).toEqual([
        'outcome',
        INTERNAL_LOG_KIND,
        INTERNAL_LOG_KIND,
        INTERNAL_LOG_KIND,
        'outcome',
      ])
      const team = { teamIds: ['team-a'], since: now - 1000, until: now + 1000 }
      // Default listing: application rows only, including the newest
      // service-binding row that merely uses a probe-shaped URL.
      expect(f.store.query({ ...team, limit: 10 }).logs.map((row) => row.seq)).toEqual([5, 1])
      // An explicit kind filter for outcome rows stays application-only.
      expect(
        f.store.query({ ...team, kind: 'outcome', limit: 10 }).logs.map((row) => row.seq)
      ).toEqual([5, 1])
      // kind=internal returns only the polls, and the blank-message row
      // is recognizable by its kind alone.
      const internal = f.store.query({ ...team, kind: 'internal', limit: 10 }).logs
      expect(internal.map((row) => row.seq)).toEqual([4, 3, 2])
      expect(internal.every((row) => row.kind === INTERNAL_LOG_KIND)).toBe(true)
      expect(internal.find((row) => row.seq === 3)?.message).toBe('')
      // includeInternal returns the mixed view, polls relabelled.
      const mixed = f.store.query({ ...team, includeInternal: true, limit: 10 }).logs
      expect(mixed.map((row) => row.seq)).toEqual([5, 4, 3, 2, 1])
      expect(
        mixed
          .filter((row) => row.seq !== 1 && row.seq !== 5)
          .every((row) => row.kind === INTERNAL_LOG_KIND)
      ).toBe(true)
      // A where clause naming the internal kind is an explicit request too.
      expect(
        f.store
          .query({
            ...team,
            limit: 10,
            where: [{ key: 'kind', op: '=', value: 'internal' }],
          })
          .logs.map((row) => row.seq)
      ).toEqual([4, 3, 2])
      // A conflicting explicit kind parameter still applies on top.
      expect(
        f.store.query({
          ...team,
          kind: 'outcome',
          limit: 10,
          where: [{ key: 'kind', op: '=', value: 'internal' }],
        }).logs
      ).toEqual([])
    } finally {
      f.cleanup()
    }
  })

  it('does not let polls shorten default pages or enter default aggregations', () => {
    const f = pollFixture()
    try {
      const team = { teamIds: ['team-a'], since: now - 1000, until: now + 1000 }
      const first = f.store.query({ ...team, limit: 1 })
      // Three polls sit between the two application rows by time; the
      // pages must step over them without coming back short.
      expect(first.logs.map((row) => row.seq)).toEqual([5])
      expect(first.hasMore).toBe(true)
      const second = f.store.query({ ...team, limit: 10, before: first.nextCursor! })
      expect(second.logs.map((row) => row.seq)).toEqual([1])
      expect(second.hasMore).toBe(false)

      const invocations = f.store.invocationPage({ ...team, limit: 10 })
      expect(invocations.invocations.map((row) => row.invocationId)).toEqual([
        'inv-app-2',
        'inv-app',
      ])
      const internalInvocations = f.store.invocationPage({
        ...team,
        kind: 'internal',
        limit: 10,
      })
      expect(internalInvocations.invocations.map((row) => row.invocationId).sort()).toEqual([
        'inv-poll-do-usage',
        'inv-poll-message',
        'inv-poll-waituntil',
      ])
      expect(internalInvocations.invocations.every((row) => row.outcome === 'ok')).toBe(true)
      // A specific poll invocation is not an application invocation.
      expect(f.store.invocationRecords('inv-poll-waituntil', team)).toEqual([])

      const stats = f.store.stats(
        { ...team, since: now - 1000, until: now + 1000, limit: 10 },
        { intervalMs: 60_000, groupBy: 'level' }
      )
      expect(stats.reduce((sum, bucket) => sum + bucket.total, 0)).toBe(2)
      const internalStats = f.store.stats(
        { ...team, kind: 'internal', since: now - 1000, until: now + 1000, limit: 10 },
        { intervalMs: 60_000, groupBy: 'level' }
      )
      expect(internalStats.reduce((sum, bucket) => sum + bucket.total, 0)).toBe(3)
    } finally {
      f.cleanup()
    }
  })

  it('recognizes polls stored before the ingest relabelling', () => {
    const f = fixture()
    try {
      f.store.writeBatchInline('cell-a', 'boot-1', [
        appOutcome({ seq: 1, tsMs: now }),
        waituntilPoll({ seq: 2, tsMs: now + 1 }),
      ])
      // Simulate a row stored before polls were relabelled at ingest:
      // still `outcome`, with the blank message and upper-case URL the
      // walkthrough rows carried. Only the URL column and the meta JSON
      // (left untouched) still identify it.
      const db = new DatabaseSync(join(f.dir, `${dayForTs(now)}.db`))
      db.prepare(
        "update logs set kind = 'outcome', message = '', url = 'HTTP://OF-WU/OF/WAITUNTIL' where seq = 2"
      ).run()
      db.close()

      const team = { teamIds: ['team-a'], since: now - 1000, until: now + 1000 }
      expect(f.store.query({ ...team, limit: 10 }).logs.map((row) => row.seq)).toEqual([1])
      expect(
        f.store.query({ ...team, kind: 'outcome', limit: 10 }).logs.map((row) => row.seq)
      ).toEqual([1])
      const internal = f.store.query({ ...team, kind: 'internal', limit: 10 }).logs
      expect(internal.map((row) => row.seq)).toEqual([2])
      // The read path presents the legacy row under the internal kind.
      expect(internal[0]!.kind).toBe(INTERNAL_LOG_KIND)
      // Stats grouped by kind report the presented kind, not the
      // stored legacy column value.
      const byKind = f.store.stats(
        { ...team, includeInternal: true, limit: 10 },
        { intervalMs: 60_000, groupBy: 'kind' }
      )
      expect(byKind).toHaveLength(1)
      expect(byKind[0]!.groups).toEqual({ internal: 1, outcome: 1 })
    } finally {
      f.cleanup()
    }
  })

  it('relabels polls in pushed records without touching tenant log lines', () => {
    const parsed = parsePushRecords(
      [
        {
          workerId: 'team-a:api',
          seq: 1,
          tsMs: now,
          level: 'info',
          kind: 'outcome',
          message: 'GET http://of-wu/of/waituntil',
          outcome: 'ok',
          status: 200,
          meta: { method: 'GET', url: 'http://of-wu/of/waituntil' },
        },
        {
          workerId: 'team-a:api',
          seq: 2,
          tsMs: now,
          level: 'info',
          kind: 'outcome',
          message: 'GET https://example.com/',
          outcome: 'ok',
          status: 200,
          meta: { method: 'GET', url: 'https://example.com/' },
        },
        {
          workerId: 'team-a:api',
          seq: 3,
          tsMs: now,
          level: 'info',
          kind: 'log',
          message: 'saw a probe at http://of-wu/of/waituntil once',
        },
        {
          workerId: 'team-a:api',
          seq: 4,
          tsMs: now,
          level: 'info',
          kind: 'outcome',
          message: 'GET http://of-wu/of/waituntil',
          outcome: 'ok',
          status: 200,
          meta: {
            method: 'GET',
            url: 'http://of-wu/of/waituntil',
            entrypoint: 'default',
          },
        },
      ],
      () => 'team-a',
      { now: () => now, retentionDays: 7 }
    )
    expect(parsed.malformed).toEqual([])
    expect(parsed.records.map((row) => row.kind)).toEqual([
      INTERNAL_LOG_KIND,
      'outcome',
      'log',
      'outcome',
    ])
  })

  it('holds poll rows back from live tail subscriptions by default', () => {
    const written = (overrides: Partial<LogWriteRecord>) =>
      ({
        ...record(overrides),
        id: '2026-01-10:9',
        rowId: 9,
        day: '2026-01-10',
        cellId: 'cell-a',
        trigger: null,
        method: null,
        url: null,
        cpuMs: null,
        wallMs: null,
        scriptVersion: null,
        clientIp: null,
        country: null,
        asn: null,
      }) as unknown as Parameters<typeof tailMatches>[1]
    const poll = written({ kind: INTERNAL_LOG_KIND, message: '' })
    const legacyPoll = written({
      kind: 'outcome',
      message: 'GET http://of-wu/of/do-usage',
      meta: { url: 'http://of-wu/of/do-usage' },
    })
    const app = written({ kind: 'outcome', message: 'GET https://example.com/' })
    const spoofedUrlAppRow = written({
      kind: 'outcome',
      message: 'GET http://of-wu/of/waituntil',
      meta: { url: 'http://of-wu/of/waituntil', entrypoint: 'default' },
    })
    expect(tailMatches({}, spoofedUrlAppRow)).toBe(true)
    expect(tailMatches({}, poll)).toBe(false)
    expect(tailMatches({}, legacyPoll)).toBe(false)
    expect(tailMatches({}, app)).toBe(true)
    expect(tailMatches({ kind: 'outcome' }, legacyPoll)).toBe(false)
    expect(tailMatches({ kind: 'outcome', includeInternal: true }, legacyPoll)).toBe(true)
    expect(tailMatches({ kind: 'outcome', includeInternal: true }, poll)).toBe(false)
    expect(tailMatches({ kind: 'outcome' }, app)).toBe(true)
    expect(tailMatches({ kind: 'internal' }, poll)).toBe(true)
    expect(tailMatches({ kind: 'internal' }, legacyPoll)).toBe(true)
    expect(tailMatches({ kind: 'internal' }, app)).toBe(false)
    expect(tailMatches({ includeInternal: true }, poll)).toBe(true)
  })

  it('applies the same default on the cells logs listing', async () => {
    const f = pollFixture()
    try {
      const deps = { logstore: f.store } as unknown as AdminDeps
      const query = (raw: Record<string, string>) =>
        logQuery.parse(
          numericLogQuery({
            workerId: 'team-a:api',
            since: String(now - 1000),
            until: String(now + 1000),
            ...raw,
          })
        )
      const all = await listLogs(deps, 'cell-a', undefined, query({}))
      expect(all.logs.map((row) => row.seq)).toEqual([5, 1])
      const internal = await listLogs(deps, 'cell-a', undefined, query({ kind: 'internal' }))
      expect(internal.logs.map((row) => row.seq)).toEqual([4, 3, 2])
      expect(internal.logs.every((row) => row.kind === INTERNAL_LOG_KIND)).toBe(true)
      const mixed = await listLogs(deps, 'cell-a', undefined, query({ includeInternal: 'true' }))
      expect(mixed.logs.map((row) => row.seq)).toEqual([5, 4, 3, 2, 1])
    } finally {
      f.cleanup()
    }
  })

  it('excludes polls on the legacy postgres listing path', async () => {
    const seen: string[] = []
    const deps = {
      pool: {
        query: async (sql: string) => {
          seen.push(sql)
          return { rows: [] }
        },
      },
    } as unknown as AdminDeps
    const query = (raw: Record<string, string>) =>
      logQuery.parse(numericLogQuery({ workerId: 'team-a:api', ...raw }))
    await listLogs(deps, 'cell-a', undefined, query({}))
    expect(seen.at(-1)).toContain(`not (kind='${INTERNAL_LOG_KIND}'`)
    await listLogs(deps, 'cell-a', undefined, query({ kind: 'internal' }))
    expect(seen.at(-1)).toContain(`kind='${INTERNAL_LOG_KIND}'`)
    expect(seen.at(-1)).not.toContain('not (kind=')
    await listLogs(deps, 'cell-a', undefined, query({ includeInternal: 'true' }))
    expect(seen.at(-1)).not.toContain(INTERNAL_LOG_KIND)
  })
})
