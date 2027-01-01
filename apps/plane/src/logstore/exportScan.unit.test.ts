import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { LogStore, dayForTs } from './store.js'
import { SCHEMA } from './schema.js'
import { DatabaseSync } from 'node:sqlite'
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
  const dir = mkdtempSync(join(tmpdir(), 'log-export-scan-test-'))
  const store = new LogStore(dir, {
    clientIpMode: 'full',
    // Keep forever so the test can write rows into older UTC day files; the
    // scan correctness under test is independent of the retention sweeper.
    retentionDays: 0,
    maxBytes: 0,
    now: () => now,
  })
  return {
    store,
    cleanup() {
      store.close()
      rmSync(dir, { recursive: true, force: true })
    },
  }
}

describe('LogStore scanForExport', () => {
  it('catches a matching row ingested late into an older day file', () => {
    const f = fixture()
    try {
      const oldTs = now - 2 * DAY
      const oldDay = dayForTs(oldTs)
      // Seed the older file with another team's row and cover it in a first
      // scan. This advances that day's watermark even though the export has
      // no matching rows yet.
      f.store.writeBatchInline('cell-a', 'boot-other', [
        record({ workerId: 'team-b:api', teamId: 'team-b', tsMs: oldTs, seq: 1 }),
      ])
      const first = f.store.scanForExportInline({
        teamIds: ['team-a'],
        since: now - 3 * DAY,
        until: now,
        includeInternal: false,
        limit: 10,
      })
      expect(first.logs).toEqual([])
      expect(first.positions[oldDay]?.orderId).toBeGreaterThan(0)

      // The row's event time belongs to the already-covered day file, but it
      // is appended with a new ingestion-order id. At-least-once export must
      // still find it; a timestamp cursor would not.
      f.store.writeBatchInline('cell-a', 'boot-1', [record({ tsMs: oldTs, seq: 2 })])
      const second = f.store.scanForExportInline({
        teamIds: ['team-a'],
        since: now - 3 * DAY,
        until: now,
        includeInternal: false,
        limit: 10,
        cursors: first.positions,
      })
      expect(second.logs.map((row) => row.seq)).toEqual([2])
      expect(second.logs[0]?.day).toBe(oldDay)
    } finally {
      f.cleanup()
    }
  })

  it('keeps ingestion watermarks monotonic when rows are deleted and rowids can be reused', () => {
    const f = fixture()
    try {
      f.store.writeBatchInline('cell-a', 'boot-1', [record({ seq: 1 })])
      const first = f.store.scanForExportInline({
        teamIds: ['team-a'],
        since: now - DAY,
        until: now,
        includeInternal: false,
        limit: 10,
      })
      expect(first.logs).toHaveLength(1)

      // Worker deletion removes the log rows and their sidecar entries.
      // SQLite may reuse the logs rowid for the same unique key, while the
      // AUTOINCREMENT sidecar sequence still increases; the second write must
      // not be hidden behind the first watermark.
      expect(f.store.deleteWorkerRowsInline('cell-a', 'team-a:api')).toBe(1)
      f.store.writeBatchInline('cell-a', 'boot-1', [record({ seq: 1 })])
      const second = f.store.scanForExportInline({
        teamIds: ['team-a'],
        since: now - DAY,
        until: now,
        includeInternal: false,
        limit: 10,
        cursors: first.positions,
      })
      expect(second.logs.map((row) => row.seq)).toEqual([1])
      for (const [day, position] of Object.entries(second.positions)) {
        expect(position.orderId).toBeGreaterThan(first.positions[day]?.orderId ?? 0)
      }
    } finally {
      f.cleanup()
    }
  })

  it('paginates by ingestion order without skipping rows at the count boundary', () => {
    const f = fixture()
    try {
      f.store.writeBatchInline('cell-a', 'boot-1', [
        record({ seq: 1 }),
        record({ seq: 2 }),
        record({ seq: 3 }),
      ])
      const input = {
        teamIds: ['team-a'],
        since: now - DAY,
        until: now,
        includeInternal: false,
        limit: 2,
      }
      const first = f.store.scanForExportInline(input)
      expect(first.logs.map((row) => row.seq)).toEqual([1, 2])
      expect(first.hasMore).toBe(true)
      const second = f.store.scanForExportInline({ ...input, cursors: first.positions })
      expect(second.logs.map((row) => row.seq)).toEqual([3])
      expect(second.hasMore).toBe(false)
    } finally {
      f.cleanup()
    }
  })

  it('treats a deleted and recreated day file as a new ingestion-order generation', () => {
    const dir = mkdtempSync(join(tmpdir(), 'log-export-scan-generation-'))
    const day = dayForTs(now)
    const makeStore = () =>
      new LogStore(dir, {
        clientIpMode: 'full',
        retentionDays: 0,
        maxBytes: 0,
        now: () => now,
      })
    let store = makeStore()
    try {
      store.writeBatchInline('cell-a', 'boot-1', [record({ seq: 1, message: 'before-reset' })])
      const input = {
        teamIds: ['team-a'],
        since: now - DAY,
        until: now,
        includeInternal: false,
        limit: 10,
      }
      const first = store.scanForExportInline(input)
      expect(first.logs).toHaveLength(1)
      expect(first.positions[day]?.orderId).toBeGreaterThan(0)
      store.close()

      // Byte-cap maintenance can remove a day file even while its event day is
      // still inside time retention. A later write recreates the SQLite file,
      // so its AUTOINCREMENT ingestion sequence starts again at one. The old
      // watermark must not hide that row behind the previous file's high id.
      for (const suffix of ['', '-wal', '-shm']) {
        rmSync(join(dir, `${day}.db${suffix}`), { force: true })
      }
      store = makeStore()
      store.writeBatchInline('cell-a', 'boot-1', [record({ seq: 1, message: 'after-reset' })])
      const second = store.scanForExportInline({ ...input, cursors: first.positions })
      expect(second.logs.map((row) => row.message)).toEqual(['after-reset'])
      expect(second.positions[day]?.generation).not.toBe(first.positions[day]?.generation)
    } finally {
      store.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('migrates a version-1 day file into the ingestion-order scan format', () => {
    const dir = mkdtempSync(join(tmpdir(), 'log-export-scan-migration-'))
    const day = dayForTs(now)
    const db = new DatabaseSync(join(dir, `${day}.db`))
    try {
      // Recreate the essential properties of a pre-export day file: no
      // logs.export_order_id column and schema_version 1. The sidecar CREATE
      // may already have run harmlessly; the version row is what drives the
      // backfill under test.
      const versionOneSchema = SCHEMA.replace('  export_order_id integer,\n', '')
      db.exec(versionOneSchema)
      db.prepare('insert into meta (key, value) values (?, ?)').run('schema_version', '1')
      db.prepare(
        `insert into logs
           (cell_id, worker_id, team_id, boot_id, seq, ts_ms, level, kind, message,
            outcome, status, code, truncated, invocation_id, "trigger", method, url,
            cpu_ms, wall_ms, script_version, client_ip, country, asn, meta, fields)
         values ('cell-a','team-a:api','team-a','boot-1',1,?,'info','log','legacy',
                 null,null,null,0,null,null,null,null,null,null,null,null,null,null,null,null)`
      ).run(now)
      const versionOneColumns = db
        .prepare("select name from pragma_table_info('logs')")
        .all() as Array<{ name: string }>
      expect(versionOneColumns.some((column) => column.name === 'export_order_id')).toBe(false)
    } finally {
      db.close()
    }

    const store = new LogStore(dir, {
      clientIpMode: 'full',
      retentionDays: 0,
      maxBytes: 0,
      now: () => now,
    })
    try {
      const scan = store.scanForExportInline({
        teamIds: ['team-a'],
        since: now - DAY,
        until: now,
        includeInternal: false,
        limit: 10,
      })
      expect(scan.logs.map((row) => row.message)).toEqual(['legacy'])
      expect(scan.logs[0]?.exportOrderId).toBeGreaterThan(0)
    } finally {
      store.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('does not watermark past a future-dated row admitted for clock skew', () => {
    const f = fixture()
    try {
      f.store.writeBatchInline('cell-a', 'boot-1', [
        record({ seq: 1, tsMs: now + 60_000, message: 'future-skew-row' }),
      ])
      const scan = f.store.scanForExportInline({
        teamIds: ['team-a'],
        since: now - DAY,
        until: now,
        includeInternal: false,
        limit: 10,
      })
      // Ingest accepts rows up to one day in the future. Exporting such a row
      // immediately is intentional: filtering it out by event time while
      // advancing the ingestion watermark would make it permanently invisible
      // once time caught up.
      expect(scan.logs.map((row) => row.message)).toEqual(['future-skew-row'])
    } finally {
      f.cleanup()
    }
  })

  it('excludes internal poll rows like the default query API view', () => {
    const f = fixture()
    try {
      f.store.writeBatchInline('cell-a', 'boot-1', [
        record({ seq: 1, kind: 'internal', message: '' }),
        record({ seq: 2, kind: 'log', message: 'application row' }),
      ])
      const scan = f.store.scanForExportInline({
        teamIds: ['team-a'],
        since: now - DAY,
        until: now,
        includeInternal: false,
        limit: 10,
      })
      expect(scan.logs.map((row) => row.seq)).toEqual([2])
    } finally {
      f.cleanup()
    }
  })
})
