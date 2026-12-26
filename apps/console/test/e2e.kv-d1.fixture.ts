import type { CellOp, OpHandler } from './fakeCell.js'

export function createKvD1Fixture() {
  /* ---------------- fake cell state ---------------- */
  type KvEntry = { value: string; metadata?: unknown; expirationTtl?: number }
  const kvStores = new Map<string, Map<string, KvEntry>>()
  const kvStore = (ns: string) => {
    if (!kvStores.has(ns)) kvStores.set(ns, new Map())
    return kvStores.get(ns)!
  }
  /** page size the fake cell answers KV_LIST with (drives complete:false + cursor) */
  let kvPageSize = 1000

  const kvHandlers: Record<string, OpHandler> = {
    KV_PUT: (op) => {
      const p = op.payload as {
        namespaceId: string
        key: string
        valueBase64: string
        expirationTtl?: number
        metadata?: unknown
      }
      kvStore(p.namespaceId).set(p.key, {
        value: Buffer.from(p.valueBase64, 'base64').toString('utf8'),
        metadata: p.metadata,
        expirationTtl: p.expirationTtl,
      })
      return { status: 'DONE', result: { ok: true } }
    },
    KV_GET: (op) => {
      const p = op.payload as { namespaceId: string; key: string }
      const e = kvStore(p.namespaceId).get(p.key)
      if (!e) return { status: 'DONE', result: { found: false } }
      return {
        status: 'DONE',
        result: {
          found: true,
          value: e.value,
          ...(e.metadata !== undefined ? { metadata: e.metadata } : {}),
          ...(e.expirationTtl ? { expiresAtMs: Date.UTC(2030, 0, 2, 3, 4, 5) } : {}),
        },
      }
    },
    KV_DELETE: (op) => {
      const p = op.payload as { namespaceId: string; key: string }
      kvStore(p.namespaceId).delete(p.key)
      return { status: 'DONE', result: { ok: true } }
    },
    KV_LIST: (op) => {
      const p = op.payload as {
        namespaceId: string
        prefix?: string
        cursor?: string
        limit?: number
      }
      const store = kvStore(p.namespaceId)
      const names = [...store.keys()].filter((k) => k.startsWith(p.prefix ?? '')).sort()
      const start = p.cursor ? Number(p.cursor) : 0
      const size = Math.min(p.limit ?? 1000, kvPageSize)
      const slice = names.slice(start, start + size)
      const complete = start + size >= names.length
      return {
        status: 'DONE',
        result: {
          // the real cell lists name + metadata + expiration (no sizes)
          keys: slice.map((name) => ({
            name,
            ...(store.get(name)!.metadata !== undefined
              ? { metadata: store.get(name)!.metadata }
              : {}),
            ...(store.get(name)!.expirationTtl ? { expiration: 1_900_000_000 } : {}),
          })),
          complete,
          cursor: complete ? null : String(start + size),
        },
      }
    },
    KV_BULK_PUT: (op) => {
      const p = op.payload as {
        namespaceId: string
        entries: {
          key: string
          valueBase64: string
          expirationTtl?: number
          metadata?: unknown
        }[]
      }
      for (const e of p.entries)
        kvStore(p.namespaceId).set(e.key, {
          value: Buffer.from(e.valueBase64, 'base64').toString('utf8'),
          metadata: e.metadata,
          expirationTtl: e.expirationTtl,
        })
      return { status: 'DONE', result: { stored: p.entries.length } }
    },
    KV_BULK_DELETE: (op) => {
      const p = op.payload as { namespaceId: string; keys: string[] }
      let deleted = 0
      for (const k of p.keys) if (kvStore(p.namespaceId).delete(k)) deleted++
      return { status: 'DONE', result: { deleted } }
    },
    STORAGE_PURGE: (op) => {
      kvStores.delete(String((op.payload as { storageId?: string }).storageId))
      return { status: 'DONE', result: { complete: true } }
    },
    // D1 delete purges storage through a cell DROP op; success retires the row
    DROP: () => ({ status: 'DONE', result: { success: true } }),
  }

  /** per-database fake SQLite: table name -> rows */
  const d1Tables = new Map<string, Map<string, Record<string, unknown>[]>>()
  const dbTables = (db: string) => {
    if (!d1Tables.has(db)) d1Tables.set(db, new Map())
    return d1Tables.get(db)!
  }
  const envelope = (rows: Record<string, unknown>[], changes = 0) => ({
    results: [
      { results: rows, success: true, meta: { changes, rows_read: rows.length, duration: 3 } },
    ],
  })
  /** mutable d1 handler table (fakeCell.on() only reaches the cell channel) */
  const d1: Record<string, OpHandler | undefined> = {
    EXECUTE: (op) => {
      if (holdExecuteFor.has(op.databaseId!)) return undefined
      const tables = dbTables(op.databaseId!)
      /** rows for one statement of the (possibly multi-statement) SQL */
      const one = (sql: string, params: unknown[] = []): Record<string, unknown>[] => {
        const ddl = /^SELECT (?:type, )?sql FROM sqlite_master .*name = '([^']+)'/i.exec(sql)
        if (ddl)
          return tables.has(ddl[1]!)
            ? [{ type: 'table', sql: `CREATE TABLE "${ddl[1]}" (...)` }]
            : []
        if (/sqlite_master/i.test(sql)) {
          const names = [...tables.keys()].sort()
          return /SELECT name, sql/i.test(sql)
            ? names.map((name) => ({ name, sql: `CREATE TABLE "${name}" (...)` }))
            : names.map((name) => ({ name }))
        }
        const insert = /^INSERT INTO "([^"]+)" \(([^)]*)\) VALUES (.+)$/i.exec(sql)
        if (insert) {
          const table = insert[1]!
          const cols = insert[2]!.split(',').map((c) => c.trim().replace(/^"|"$/g, ''))
          const rows = tables.get(table) ?? []
          let p = 0
          for (const tuple of insert[3]!.matchAll(/\(([^)]*)\)/g)) {
            const valueCount = tuple[1]!.split(',').filter((v) => v.trim() === '?').length
            const row: Record<string, unknown> = {}
            for (let i = 0; i < valueCount; i++) row[cols[i]!] = params[p++]
            if (!('id' in row)) {
              row.id = rows.reduce((max, r) => Math.max(max, Number(r.id) || 0), 0) + 1
            }
            rows.push(row)
          }
          tables.set(table, rows)
          return []
        }
        const defaultInsert = /^INSERT INTO "([^"]+)" DEFAULT VALUES$/i.exec(sql)
        if (defaultInsert) {
          const rows = tables.get(defaultInsert[1]!) ?? []
          rows.push({ id: rows.reduce((max, r) => Math.max(max, Number(r.id) || 0), 0) + 1 })
          tables.set(defaultInsert[1]!, rows)
          return []
        }
        const create = /^CREATE TABLE "([^"]+)"/i.exec(sql)
        if (create) {
          tables.set(create[1]!, [])
          return []
        }
        const info = /^PRAGMA table_info\("([^"]+)"\)/i.exec(sql)
        if (info)
          return Object.keys(tables.get(info[1]!)?.[0] ?? {}).map((name, cid) => ({
            cid,
            name,
            type: name === 'id' ? 'INTEGER' : 'TEXT',
            notnull: name === 'id' ? 1 : 0,
            dflt_value: null,
            pk: name === 'id' ? 1 : 0,
          }))
        if (/^PRAGMA index_list/i.test(sql))
          return [{ seq: 0, name: 'users_name', unique: 1, origin: 'c', partial: 0 }]
        const count = /^SELECT COUNT\(\*\) AS n FROM "([^"]+)"/i.exec(sql)
        if (count) return [{ n: tables.get(count[1]!)?.length ?? 0 }]
        const select = /^SELECT \* FROM "([^"]+)"/i.exec(sql)
        if (select) return tables.get(select[1]!) ?? []
        const lit = /^SELECT (\d+) AS (\w+)/i.exec(sql)
        if (lit) return [{ [lit[2]!]: Number(lit[1]) }]
        return []
      }
      const parts = String(op.payload.sql)
        .split(/;\s*/)
        .map((s) => s.trim())
        .filter(Boolean)
      return {
        status: 'DONE',
        result: {
          results: parts.flatMap(
            (p, i) =>
              envelope(one(p, i === 0 ? ((op.payload.params as unknown[]) ?? []) : [])).results
          ),
        },
      }
    },
    MIGRATIONS_APPLY: (op) => {
      if (holdMigrationsFor.has(op.databaseId!)) return undefined
      const migrations = op.payload.migrations as { name: string; sql: string }[]
      if (migrations.some((m) => /BOGUS/.test(m.sql)))
        return { status: 'FAILED', error: 'near "BOGUS": syntax error', result: { applied: [] } }
      return { status: 'DONE', result: { applied: migrations.map((m) => m.name) } }
    },
    PROMOTE: () => ({
      status: 'DONE',
      result: { epoch: 5, lsn: 11, writerAddr: 'https://w2.example.com' },
    }),
    /* Fake Time Travel, modeled on of-sql semantics: the database head starts
       at epoch 2 / lsn 96; commits are one minute apart on a fixed timeline
       (`ttTime`). A dry run only resolves and reports — its previousBookmark is
       the current head. A real restore republishes the target image as a NEW
       commit (head lsn + 1) under a fresh epoch and mints both bookmarks. */
    TIME_TRAVEL: (op) => {
      const p = op.payload as { atMs?: number; bookmark?: string; dryRun?: boolean }
      const st = ttState(op.databaseId!)
      let resolved: { epoch: number; lsn: number } | null = null
      let failure: string | null = null
      if (p.bookmark !== undefined) {
        const m = /^([0-9a-f]{16})-([0-9a-f]{16})-[0-9a-f]{16}$/.exec(p.bookmark)
        const epoch = m ? parseInt(m[1]!, 16) : 0
        const lsn = m ? parseInt(m[2]!, 16) : 0
        if (!m || lsn < 1 || lsn > st.lsn) failure = 'bookmark invalid'
        else resolved = { epoch, lsn }
      } else if (p.atMs !== undefined) {
        const lsn = Math.min(Math.floor((p.atMs - TT_T0) / 60_000), st.lsn)
        if (lsn < 1) failure = 'no indexed commit at or before the target time'
        else resolved = { epoch: 1, lsn }
      }
      if (failure || !resolved) return { status: 'FAILED', error: failure ?? 'no target' }
      const outcome = {
        databaseId: op.databaseId,
        targetMs: p.atMs ?? null,
        resolvedEpoch: resolved.epoch,
        resolvedLsn: resolved.lsn,
        resolvedAtMs: ttTime(resolved.lsn),
        snapshotLsn: Math.max(0, resolved.lsn - 10),
        segmentsReplayed: 10,
        previousEpoch: st.epoch,
        previousLsn: st.lsn,
        newEpoch: p.dryRun ? st.epoch : st.epoch + 1,
        newLsn: p.dryRun ? st.lsn : st.lsn + 1,
        previousBookmark: ttBookmark(st.epoch, st.lsn),
        newBookmark: p.dryRun ? null : ttBookmark(st.epoch + 1, st.lsn + 1),
        dryRun: p.dryRun === true,
      }
      if (!p.dryRun) {
        st.epoch += 1
        st.lsn += 1
      }
      return { status: 'DONE', result: outcome }
    },
  }
  const holdMigrationsFor = new Set<string>()
  /** databases whose EXECUTE (query) ops the fake cell leaves PENDING */
  const holdExecuteFor = new Set<string>()
  /* per-database head position for the fake Time Travel implementation */
  const ttStates = new Map<string, { epoch: number; lsn: number }>()
  const ttState = (db: string) => {
    if (!ttStates.has(db)) ttStates.set(db, { epoch: 2, lsn: 96 })
    return ttStates.get(db)!
  }
  /** commit timeline of the fake: lsn N committed one minute after lsn N-1 */
  const TT_T0 = 1_700_000_040_000 // minute-aligned: playwright fills datetime-local at minute precision
  const ttTime = (lsn: number) => TT_T0 + lsn * 60_000
  /** same shape as the runtime: `{epoch:016x}-{lsn:016x}-{hmac16hex}` */
  const ttBookmark = (epoch: number, lsn: number) =>
    `${epoch.toString(16).padStart(16, '0')}-${lsn.toString(16).padStart(16, '0')}-deadbeefcafe0000`
  const d1Handlers: Record<string, OpHandler> = Object.fromEntries(
    ['EXECUTE', 'MIGRATIONS_APPLY', 'PROMOTE', 'TIME_TRAVEL'].map((k) => [
      k,
      (op: CellOp) => d1[k]?.(op),
    ])
  )

  return {
    kvStore,
    dbTables,
    kvHandlers,
    d1Handlers,
    envelope,
    holdMigrationsFor,
    holdExecuteFor,
    ttTime,
    ttBookmark,
    setKvPageSize(size: number) {
      kvPageSize = size
    },
  }
}
