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

describe('invocationPage aggregation queries', () => {
  it('aggregates invocation outcomes without a query per invocation row', () => {
    const dir = mkdtempSync(join(tmpdir(), 'logstore-invocation-page-'))
    const store = new LogStore(dir, {
      clientIpMode: 'full',
      retentionDays: 7,
      maxBytes: 0,
      now: () => now,
    })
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
      store.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
