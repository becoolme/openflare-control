import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { applyClientIpMode } from './logstore/clientIp.js'
import { logStoreConfigFromEnv } from './logstore/config.js'
import {
  LogStore,
  LogWhereError,
  MAX_AGGREGATION_WINDOW_MS,
  MAX_STATS_GROUPS,
  dayForTs,
} from './logstore/store.js'
import { parsePushRecords } from './logstore/push.js'
import { remaskRequestBody, sanitizeRequestBody } from './logstore/requestBody.js'
import { TailHub, tailMatches } from './logstore/tail.js'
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
  return {
    dir,
    store,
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
      const first = f.store.writeBatch('cell-a', 'boot-1', [input])
      const second = f.store.writeBatch('cell-a', 'boot-1', [input])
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
      f.store.writeBatch('cell-a', 'boot-1', [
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

  it('summarizes invocations and produces stats buckets', () => {
    const f = fixture()
    try {
      f.store.writeBatch('cell-a', 'boot-1', [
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
      f.store.writeBatch(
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
      f.store.writeBatch('cell-a', 'boot-1', [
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
      f.store.writeBatch('cell-a', 'boot-1', [record({ invocationId: 'inv-1' })])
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

  it('rejects stats aggregation with too many distinct groups', () => {
    const f = fixture()
    try {
      f.store.writeBatch(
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

  it('deletes expired and over-cap UTC day files', () => {
    const f = fixture({ retentionDays: 7, maxBytes: 0 })
    try {
      f.store.writeBatch('cell-a', 'boot-1', [
        record({ seq: 1, tsMs: now - 9 * DAY }),
        record({ seq: 2, tsMs: now - 2 * DAY }),
        record({ seq: 3, tsMs: now }),
      ])
      const report = f.store.maintain()
      expect(report.deletedFiles).toBeGreaterThanOrEqual(1)
      expect(dayForTs(now - 9 * DAY) < dayForTs(now - 7 * DAY)).toBe(true)
      const remaining = f.store
        .query({ teamIds: ['team-a'], limit: 10 })
        .logs.map((row) => row.seq)
        .sort()
      expect(remaining).toEqual([2, 3])

      const capped = fixture({ retentionDays: 0, maxBytes: 1 })
      try {
        capped.store.writeBatch('cell-a', 'boot-1', [record({ seq: 1 })])
        const capReport = capped.store.maintain()
        expect(capReport.trimmedForSize).toBe(true)
      } finally {
        capped.cleanup()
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
      f.store.writeBatch('cell-a', 'boot-1', [record({ meta: { clientIp: '203.0.113.99' } })])
      expect(f.store.query({ teamIds: ['team-a'], limit: 1 }).logs[0]!.clientIp).toBe('203.0.113.0')
    } finally {
      f.cleanup()
    }
  })
})

describe('push parsing and tail hub', () => {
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
      () => 'team-a'
    )
    expect(parsed.malformed).toEqual([])
    expect(parsed.records[0]!.meta?.url).not.toContain('secret')
    expect(parsed.records[0]!.meta?.headers).toEqual({ 'user-agent': 'ua' })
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
      () => 'team-a'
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
      { requestBodyMode: 'off' }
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
