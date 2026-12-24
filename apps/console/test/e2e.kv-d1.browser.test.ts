// @vitest-environment node
/**
 * Browser e2e for the KV and D1 console surfaces: real plane + real console
 * server + real Chromium, with a fake cell (test/fakeCell.ts) executing the
 * cell ops (KV_* on the cell channel; EXECUTE / MIGRATIONS_APPLY / PROMOTE on
 * the d1 channel) so the success paths are reachable. Every interaction is a
 * real click/keypress; results are asserted in the DOM, in the op payloads the
 * fake cell received, and through the plane API.
 */
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it, onTestFailed } from 'vitest'
import { chromium, type Browser, type BrowserContext, type Locator, type Page } from 'playwright'
import { api, bootHarness, type Harness, signedInContext } from './harness.js'
import { startFakeCell, type CellOp, type FakeCell, type OpHandler } from './fakeCell.js'

const run =
  Boolean(process.env.DATABASE_URL) && existsSync(join(process.cwd(), '.output/public/index.html'))

describe.skipIf(!run)('KV + D1 console browser e2e (fake cell)', () => {
  let h: Harness
  let browser: Browser
  let cell: FakeCell
  const contexts: BrowserContext[] = []
  const suffix = Math.random().toString(16).slice(2, 8)
  const cellId = `kd-${suffix}`
  const team = `kdt-${suffix}`
  const base = `/api/v1/cells/${cellId}`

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
        entries: { key: string; valueBase64: string }[]
      }
      for (const e of p.entries)
        kvStore(p.namespaceId).set(e.key, {
          value: Buffer.from(e.valueBase64, 'base64').toString('utf8'),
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

  /* ---------------- helpers ---------------- */
  async function create(path: string, body: unknown) {
    const res = await api(h.consolePort, 'POST', path, body)
    expect(res.status, `${path}: ${res.body?.error?.message}`).toBeLessThan(300)
    return res.body.data as unknown as Record<string, Record<string, string>>
  }
  async function createKv(title: string) {
    return (await create(base + '/kv/namespaces', { teamId: team, title })).namespace!
  }
  async function createD1(name: string) {
    return (await create(base + '/d1/databases', { teamId: team, name })).database!
  }
  async function listD1() {
    const res = await api(h.consolePort, 'GET', base + '/d1/databases')
    return (res.body.data as unknown as { databases: { name: string; database_id: string }[] })
      .databases
  }
  async function listKv() {
    const res = await api(h.consolePort, 'GET', base + '/kv/namespaces')
    return (res.body.data as unknown as { namespaces: { title: string }[] }).namespaces
  }

  async function openPage(path: string, beforeOpen?: (page: Page) => Promise<void>): Promise<Page> {
    const ctx = await signedInContext(browser, h.consolePort)
    contexts.push(ctx)
    const origin = `http://127.0.0.1:${h.consolePort}`
    await ctx.grantPermissions(['clipboard-read', 'clipboard-write'], { origin })
    const page = await ctx.newPage()
    if (beforeOpen) await beforeOpen(page)
    page.on('pageerror', (err) => console.error('[pageerror]', String(err).slice(0, 200)))
    // no `networkidle`: pages that poll never reach network silence. The SPA
    // is client-rendered, so wait for `<main>` (present only once Vue has
    // mounted) and let the tests' explicit waits do the fine-grained
    // synchronization.
    await page.goto(origin + path, { waitUntil: 'domcontentloaded', timeout: 20_000 })
    await page.getByRole('main').first().waitFor()
    return page
  }
  const shown = (l: Locator, timeout = 15_000) => l.first().waitFor({ state: 'visible', timeout })
  const gone = (l: Locator, timeout = 15_000) => l.first().waitFor({ state: 'hidden', timeout })
  const toast = (page: Page, text: string | RegExp) => page.locator('.toast', { hasText: text })
  const clipboard = (page: Page) => page.evaluate(() => navigator.clipboard.readText())
  const opsOf = (kind: string, pred: (op: CellOp) => boolean = () => true) =>
    cell.seen.filter((op) => op.kind === kind && pred(op))

  beforeAll(async () => {
    h = await bootHarness()
    browser = await chromium.launch()
    await create('/api/v1/cells', { cellId })
    await create('/api/v1/teams', { teamId: team, name: 'KV D1 e2e' })
    // D1 delete enqueues a storage purge, which needs the d1 cell-op capability
    await h.pool.query(
      `update plane_cells set capabilities=coalesce(capabilities,'{}'::jsonb)||$1::jsonb
        where cell_id=$2`,
      [JSON.stringify({ d1: true, d1CellOps: true, kv: true, storagePurge: true }), cellId]
    )
    cell = await startFakeCell(h, cellId, kvHandlers, { d1Handlers, intervalMs: 100 })
  }, 60_000)

  afterAll(async () => {
    for (const ctx of contexts) await ctx.close().catch(() => undefined)
    await browser?.close()
    await cell?.stop()
    await h?.close()
  })

  /* =============================== KV =============================== */

  it('KV list: filter, open from the row menu, delete a namespace', async () => {
    const keep = await createKv(`alpha-kv-${suffix}`)
    await createKv(`beta-kv-${suffix}`)
    const page = await openPage('/kv')
    const rows = page.locator('tbody tr')
    await shown(page.getByRole('link', { name: `alpha-kv-${suffix}` }))
    await shown(page.getByRole('link', { name: `beta-kv-${suffix}` }))

    // filter by title
    await page.getByLabel('Filter namespaces').fill('beta')
    await gone(page.getByRole('link', { name: `alpha-kv-${suffix}` }))
    expect(await rows.count()).toBe(1)
    await shown(page.getByText(/^1 of \d+$/))
    // filter by id
    await page.getByLabel('Filter namespaces').fill(keep.namespaceId)
    await shown(page.getByRole('link', { name: `alpha-kv-${suffix}` }))
    await gone(page.getByRole('link', { name: `beta-kv-${suffix}` }))
    // no matches
    await page.getByLabel('Filter namespaces').fill('zzz-nothing')
    await shown(page.getByText('No matches.'))
    await page.getByLabel('Filter namespaces').fill('')

    // open via the row "More" menu
    await rows
      .filter({ hasText: `alpha-kv-${suffix}` })
      .getByRole('button', { name: 'More' })
      .click()
    await page.getByRole('menuitem', { name: 'Open namespace' }).click()
    await page.waitForURL(`**/kv/${keep.namespaceId}`)
    await shown(page.getByRole('heading', { name: `alpha-kv-${suffix}` }))

    // back to the list, delete beta via the row menu
    await page.goBack()
    await shown(page.getByRole('link', { name: `beta-kv-${suffix}` }))
    await rows
      .filter({ hasText: `beta-kv-${suffix}` })
      .getByRole('button', { name: 'More' })
      .click()
    await page.getByRole('menuitem', { name: 'Delete namespace' }).click()
    const confirm = page.getByRole('alertdialog')
    await shown(confirm.getByText(`Delete beta-kv-${suffix}?`))
    await confirm.getByRole('button', { name: 'Delete', exact: true }).click()
    await shown(toast(page, 'namespace deletion started'))
    await gone(page.getByRole('link', { name: `beta-kv-${suffix}` }))
    await shown(page.getByRole('link', { name: `alpha-kv-${suffix}` }))
    expect((await listKv()).map((n) => n.title)).not.toContain(`beta-kv-${suffix}`)
  }, 60_000)

  it('KV detail: add key with TTL + metadata, list/get round-trip, view, delete key', async () => {
    const ns = await createKv(`detail-kv-${suffix}`)
    const physical = ns.physicalId!
    const page = await openPage(`/kv/${ns.namespaceId}`)
    await shown(page.getByText('No keys.'))
    // the initial list went through the cell with the server-injected scope
    const firstList = await cell.waitFor(
      (op) => op.kind === 'KV_LIST' && op.payload.namespaceId === physical
    )
    expect(firstList.payload).toMatchObject({ tenantId: team, namespaceId: physical, limit: 200 })

    // add a key (DONE path)
    await page.getByRole('button', { name: 'Add key' }).click()
    const dlg = page.getByRole('dialog')
    await dlg.getByPlaceholder('key name').fill('greeting')
    await dlg.getByLabel('TTL (seconds)').fill('3600')
    await dlg.getByLabel('Metadata (JSON)').fill('{"owner":"qa","v":2}')
    await dlg.getByPlaceholder('value').fill('hello kv ✓')
    await dlg.getByRole('button', { name: 'Write key' }).click()
    await shown(toast(page, 'key greeting written'))
    await gone(dlg)
    const put = opsOf('KV_PUT', (op) => op.payload.namespaceId === physical)
    expect(put).toHaveLength(1)
    expect(put[0]!.payload).toEqual({
      key: 'greeting',
      valueBase64: Buffer.from('hello kv ✓').toString('base64'),
      expirationTtl: 3600,
      metadata: { owner: 'qa', v: 2 },
      tenantId: team,
      namespaceId: physical,
    })

    // list re-ran and renders the key with its metadata + expiration
    const row = page
      .locator('tbody tr')
      .filter({ has: page.getByRole('link', { name: 'greeting' }) })
    await shown(row)
    expect(await row.locator('td').nth(2).textContent()).toContain('"owner":"qa"')
    expect(await row.locator('td').nth(3).textContent()).not.toBe('—')

    // adding the same name again warns before overwriting
    await page.getByRole('button', { name: 'Add key' }).click()
    await dlg.getByPlaceholder('key name').fill('greeting')
    await shown(dlg.getByText('A key with this name already exists', { exact: false }))
    await dlg.getByRole('button', { name: 'Cancel' }).click()
    await gone(dlg)

    // view the key: KV_GET round-trip shows value + metadata + expiry
    await page.getByRole('link', { name: 'greeting' }).click()
    const viewer = page.getByRole('dialog')
    await shown(viewer.getByText('hello kv ✓'))
    expect(await viewer.textContent()).toContain('"owner": "qa"')
    await shown(viewer.getByText('Expires', { exact: true }))
    const get = opsOf('KV_GET', (op) => op.payload.namespaceId === physical)
    expect(get.at(-1)!.payload).toEqual({ key: 'greeting', tenantId: team, namespaceId: physical })

    // edit from the viewer: prefilled with value + metadata, writes a KV_PUT
    await viewer.getByRole('button', { name: 'Edit' }).click()
    const editor = page.getByRole('dialog', { name: 'Edit key' })
    await shown(editor)
    expect(await editor.getByPlaceholder('value').inputValue()).toBe('hello kv ✓')
    expect(JSON.parse(await editor.getByLabel('Metadata (JSON)').inputValue())).toEqual({
      owner: 'qa',
      v: 2,
    })
    await editor.getByLabel('Expires at').fill('')
    await editor.getByPlaceholder('value').fill('{"edited":true}')
    await editor.getByRole('button', { name: 'Write key' }).click()
    await shown(toast(page, 'key greeting written').last())
    await gone(editor)
    const edited = opsOf('KV_PUT', (op) => op.payload.namespaceId === physical)
    expect(edited).toHaveLength(2)
    expect(edited[1]!.payload).toMatchObject({
      key: 'greeting',
      valueBase64: Buffer.from('{"edited":true}').toString('base64'),
      metadata: { owner: 'qa', v: 2 },
    })

    // JSON values are pretty-printed in the viewer
    await page.getByRole('link', { name: 'greeting' }).click()
    await shown(viewer.getByText('"edited": true'))
    await viewer.getByRole('button', { name: 'Close' }).click()
    await gone(viewer)

    // delete the key from its row, after confirming
    await row.getByRole('button', { name: 'Delete greeting', exact: true }).click()
    const confirm = page.getByRole('alertdialog')
    await shown(confirm.getByText('Delete key?'))
    await confirm.getByRole('button', { name: 'Delete' }).click()
    await shown(toast(page, 'key greeting deleted'))
    await gone(page.getByRole('link', { name: 'greeting' }))
    await shown(page.getByText('No keys.'))
    expect(opsOf('KV_DELETE', (op) => op.payload.namespaceId === physical)[0]!.payload).toEqual({
      key: 'greeting',
      tenantId: team,
      namespaceId: physical,
    })
    expect(kvStore(physical).has('greeting')).toBe(false)
  }, 60_000)

  it('KV detail: bulk write, bulk delete, prefix filter', async () => {
    const ns = await createKv(`bulk-kv-${suffix}`)
    const physical = ns.physicalId!
    const page = await openPage(`/kv/${ns.namespaceId}`)
    await shown(page.getByText('No keys.'))

    // bulk write
    await page.getByRole('button', { name: 'Bulk write' }).click()
    const dlg = page.getByRole('dialog')
    await dlg.getByLabel('Entries (JSON)').fill(
      JSON.stringify([
        { key: 'user:1', value: 'ada' },
        { key: 'user:2', value: 'grace' },
        { key: 'cfg:theme', value: 'dark' },
      ])
    )
    await dlg.getByRole('button', { name: 'Write keys' }).click()
    await shown(toast(page, '3 keys written'))
    await gone(dlg)
    for (const k of ['user:1', 'user:2', 'cfg:theme'])
      await shown(page.getByRole('link', { name: k }))
    const bulkPut = opsOf('KV_BULK_PUT', (op) => op.payload.namespaceId === physical)
    expect(bulkPut[0]!.payload).toEqual({
      entries: [
        { key: 'user:1', valueBase64: Buffer.from('ada').toString('base64') },
        { key: 'user:2', valueBase64: Buffer.from('grace').toString('base64') },
        { key: 'cfg:theme', valueBase64: Buffer.from('dark').toString('base64') },
      ],
      tenantId: team,
      namespaceId: physical,
    })

    // prefix filter (Enter in the prefix box)
    const prefix = page.getByLabel('Filter keys by prefix')
    await prefix.fill('user:')
    await prefix.press('Enter')
    await gone(page.getByRole('link', { name: 'cfg:theme' }))
    await shown(page.getByRole('link', { name: 'user:1' }))
    expect(await page.locator('tbody tr').count()).toBe(2)
    expect(
      opsOf('KV_LIST', (op) => op.payload.namespaceId === physical && op.payload.prefix === 'user:')
    ).not.toHaveLength(0)
    // a prefix with no keys says so; Refresh button applies the prefix too
    await prefix.fill('zzz')
    await page.getByRole('button', { name: 'Refresh' }).click()
    await shown(page.getByText('No keys with prefix "zzz".'))
    await prefix.fill('')
    await page.getByRole('button', { name: 'Refresh' }).click()
    await shown(page.getByRole('link', { name: 'cfg:theme' }))

    // bulk delete
    await page.getByRole('button', { name: 'Bulk delete' }).click()
    await dlg.getByLabel('Keys to delete (JSON)').fill(JSON.stringify(['user:1', 'cfg:theme']))
    await dlg.getByRole('button', { name: 'Delete keys' }).click()
    // bulk delete confirms the parsed count before anything is submitted
    await shown(dlg.getByText('Delete 2 keys? This cannot be undone.'))
    await dlg.getByRole('button', { name: 'Confirm delete' }).click()
    await shown(toast(page, '2 keys deleted'))
    await gone(page.getByRole('link', { name: 'cfg:theme' }))
    await gone(page.getByRole('link', { name: 'user:1' }))
    await shown(page.getByRole('link', { name: 'user:2' }))
    expect(
      opsOf('KV_BULK_DELETE', (op) => op.payload.namespaceId === physical)[0]!.payload
    ).toEqual({ keys: ['user:1', 'cfg:theme'], tenantId: team, namespaceId: physical })

    // select rows + "Delete selected" goes through one KV_BULK_DELETE
    await page.getByRole('checkbox', { name: 'Select user:2' }).check()
    await page.getByRole('button', { name: 'Delete selected (1)' }).click()
    const confirm = page.getByRole('alertdialog')
    await confirm.getByRole('button', { name: 'Delete keys' }).click()
    await shown(toast(page, '1 key deleted'))
    await gone(page.getByRole('link', { name: 'user:2' }))
    expect(
      opsOf('KV_BULK_DELETE', (op) => op.payload.namespaceId === physical).at(-1)!.payload
    ).toEqual({ keys: ['user:2'], tenantId: team, namespaceId: physical })
  }, 60_000)

  it('KV detail: load more pages with complete:false + cursor, Copy ID', async () => {
    const ns = await createKv(`page-kv-${suffix}`)
    const physical = ns.physicalId!
    for (const k of ['p1', 'p2', 'p3', 'p4', 'p5']) kvStore(physical).set(k, { value: k })
    kvPageSize = 2
    try {
      const page = await openPage(`/kv/${ns.namespaceId}`)
      const links = page.locator('tbody a')
      await shown(page.getByRole('link', { name: 'p2' }))
      expect(await links.allTextContents()).toEqual(['p1', 'p2'])
      const more = page.getByRole('button', { name: 'Load more keys' })
      await more.click()
      await shown(page.getByRole('link', { name: 'p4' }))
      expect(await links.allTextContents()).toEqual(['p1', 'p2', 'p3', 'p4'])
      await more.click()
      await shown(page.getByRole('link', { name: 'p5' }))
      await gone(more)
      expect(await links.allTextContents()).toEqual(['p1', 'p2', 'p3', 'p4', 'p5'])
      const cursors = opsOf('KV_LIST', (op) => op.payload.namespaceId === physical).map(
        (op) => op.payload.cursor ?? null
      )
      expect(cursors).toEqual([null, '2', '4'])

      // Copy ID
      await page.getByRole('button', { name: 'Copy ID' }).click()
      await shown(toast(page, 'namespace id copied'))
      expect(await clipboard(page)).toBe(ns.namespaceId)
    } finally {
      kvPageSize = 1000
    }
  }, 60_000)

  it('KV detail: unknown namespace shows not-found with a working back link', async () => {
    const page = await openPage('/kv/doesnotexist0000000000000')
    await shown(page.getByRole('heading', { name: 'Namespace not found' }))
    await page.getByRole('link', { name: '← Back to KV' }).click()
    await page.waitForURL(/\/kv$/)
    await shown(page.getByRole('heading', { name: 'KV namespaces' }))
  }, 30_000)

  /* =============================== D1 =============================== */

  it('D1 list: stats, filter, open and delete from the row menu', async () => {
    const alpha = await createD1(`alpha-db-${suffix}`)
    const beta = await createD1(`beta-db-${suffix}`)
    await createD1(`gamma-db-${suffix}`)
    // runtime-reported size/tables for alpha (what a real cell's report writes)
    await h.pool.query(
      `insert into plane_cell_resources (cell_id, sampled_at, payload) values ($1, now(), $2)
       on conflict (cell_id) do update set payload=excluded.payload, sampled_at=now()`,
      [
        cellId,
        JSON.stringify({
          sampledAtMs: Date.now(),
          d1: {
            [alpha.database_id!]: {
              sizeBytes: 2048,
              pageCount: 2,
              pageSize: 1024,
              tableCount: 3,
              tables: ['a', 'b', 'c'],
              indexCount: 0,
              userVersion: 0,
            },
          },
          queues: {},
          workflows: {},
          durableObjects: {},
          errors: [],
        }),
      ]
    )
    // a migration the cell has not executed yet on beta → pending stats
    holdMigrationsFor.add(beta.database_id!)
    const mig = await api(
      h.consolePort,
      'POST',
      `${base}/d1/databases/${beta.database_id}/migrations`,
      {
        migrations: [{ name: '0001_hold.sql', sql: 'create table t(x);' }],
      }
    )
    expect(mig.status).toBe(202)

    const page = await openPage('/d1')
    const rowOf = (name: string) =>
      page.locator('tbody tr').filter({ has: page.getByRole('link', { name, exact: true }) })
    await shown(rowOf(`gamma-db-${suffix}`))

    // stats: per-row and the summary metric cards
    await expect
      .poll(() => rowOf(`alpha-db-${suffix}`).textContent(), { timeout: 10_000 })
      .toContain('2.0 KiB')
    const alphaCells = await rowOf(`alpha-db-${suffix}`).locator('td').allTextContents()
    expect(alphaCells[3]!.trim()).toBe('3')
    expect(alphaCells[4]).toContain('0 pending')
    const betaCells = await rowOf(`beta-db-${suffix}`).locator('td').allTextContents()
    expect(betaCells[2]!.trim()).toBe('—')
    expect(betaCells[4]).toContain('1 pending')
    expect(betaCells[6]).toContain('1 ops')
    const metric = (label: string) => page.locator('.card.met', { hasText: label })
    expect(await metric('Storage').locator('.val').textContent()).toBe('2.0 KiB')
    expect(await metric('Tables').locator('.val').textContent()).toBe('3')
    expect(await metric('Tables').textContent()).toContain('1 pending migration')
    expect(await metric('Migrations').locator('.val').textContent()).toBe('1')

    // filter
    const filter = page.getByLabel('Filter databases')
    await filter.fill('beta')
    await gone(rowOf(`alpha-db-${suffix}`))
    expect(await page.locator('tbody tr').count()).toBe(1)
    await filter.fill(alpha.database_id!)
    await shown(rowOf(`alpha-db-${suffix}`))
    expect(await page.locator('tbody tr').count()).toBe(1)
    await filter.fill('')
    await shown(rowOf(`gamma-db-${suffix}`))

    // open via row menu
    await rowOf(`alpha-db-${suffix}`).getByRole('button', { name: 'More' }).click()
    await page.getByRole('menuitem', { name: 'Open database' }).click()
    await page.waitForURL(`**/d1/alpha-db-${suffix}?id=${alpha.database_id}`)
    await shown(page.getByRole('heading', { name: `alpha-db-${suffix}` }))
    await page.goBack()

    // rename beta via row menu → same database_id under the new name
    await rowOf(`beta-db-${suffix}`).getByRole('button', { name: 'More' }).click()
    await page.getByRole('menuitem', { name: 'Rename database' }).click()
    const rename = page.getByRole('dialog', { name: 'Rename D1 database' })
    await shown(rename)
    await rename.locator('input').fill(`beta-renamed-${suffix}`)
    await rename.getByRole('button', { name: 'Rename database' }).click()
    await shown(toast(page, `database beta-renamed-${suffix} renamed`))
    await shown(rowOf(`beta-renamed-${suffix}`))
    await expect
      .poll(async () => (await listD1()).find((d) => d.database_id === beta.database_id)?.name, {
        timeout: 10_000,
      })
      .toBe(`beta-renamed-${suffix}`)

    // delete gamma via row menu → DROP op on the cell → row retired
    await rowOf(`gamma-db-${suffix}`).getByRole('button', { name: 'More' }).click()
    await page.getByRole('menuitem', { name: 'Delete database' }).click()
    const confirm = page.getByRole('alertdialog', { name: `Delete gamma-db-${suffix}?` })
    await shown(confirm.getByText(`Delete gamma-db-${suffix}?`))
    await confirm.getByRole('button', { name: 'Delete database' }).click()
    await shown(toast(page, `database gamma-db-${suffix} deleted`))
    await gone(confirm)
    const drop = await cell.waitFor((op) => op.kind === 'DROP')
    expect(drop.payload).toEqual({ kind: 'd1', tenantId: team })
    await expect
      .poll(async () => (await listD1()).map((d) => d.name), { timeout: 10_000 })
      .not.toContain(`gamma-db-${suffix}`)
    await page.reload({ waitUntil: 'domcontentloaded' })
    await shown(rowOf(`alpha-db-${suffix}`))
    expect(await rowOf(`gamma-db-${suffix}`).count()).toBe(0)
  }, 60_000)

  it('D1 list and detail mark failed stats unavailable and retry them', async () => {
    for (let i = 0; i < 101; i++) {
      await createD1(`part-${suffix}-${String(i).padStart(3, '0')}`)
    }
    const listResponse = await api(h.consolePort, 'GET', `${base}/d1/databases`)
    const databases = (listResponse.body.data as { databases: Record<string, string>[] }).databases
    const failed = databases[0]!
    const failedName = failed.name!
    const databaseCount = databases.length
    let failStats = true
    const statsPath = `${base}/d1/databases/${failed.database_id}/stats`
    const page = await openPage('/d1', async (newPage) => {
      await newPage.route(
        (url) => url.pathname === statsPath,
        (route) => {
          if (!failStats) return route.continue()
          return route.fulfill({
            status: 503,
            contentType: 'application/json',
            body: JSON.stringify({ error: { message: 'stats temporarily unavailable' } }),
          })
        }
      )
    })
    const rowOf = (name: string) =>
      page.locator('tbody tr').filter({ has: page.getByRole('link', { name, exact: true }) })

    await shown(rowOf(failedName))
    await expect
      .poll(() => rowOf(failedName).innerText(), { timeout: 15_000 })
      .toContain('unavailable')
    expect(await rowOf(failedName).innerText()).not.toContain('0 pending')
    await expect
      .poll(() => page.locator('.card.met', { hasText: 'Storage' }).innerText())
      .toContain(`partial — stats reported for 99 of ${databaseCount} databases`)
    await shown(page.locator('[data-d1-stats-error]'))
    expect(await page.locator('[data-d1-stats-error]').innerText()).toContain(
      '1 database excluded from totals'
    )
    await shown(page.getByText('Stats shown for the first 100 databases.'))

    failStats = false
    await page.locator('[data-d1-stats-error]').getByRole('button', { name: 'Retry' }).click()
    await expect
      .poll(() => rowOf(failedName).innerText(), { timeout: 15_000 })
      .toContain('0 pending')
    expect(await rowOf(failedName).innerText()).not.toContain('unavailable')
    await expect
      .poll(() => page.locator('.card.met', { hasText: 'Storage' }).innerText())
      .toContain(`partial — stats reported for 100 of ${databaseCount} databases`)

    failStats = true
    await rowOf(failedName).getByRole('link', { name: failedName, exact: true }).click()
    await page.waitForURL(`**/d1/${failedName}?id=${failed.database_id}`)
    await shown(page.locator('[data-d1-stats-error]'))
    // the section context stays visible; the plane's 5xx text sits in Details
    expect(await page.locator('[data-d1-stats-error]').innerText()).toContain(
      'Could not load database stats'
    )
    expect(await page.locator('[data-d1-stats-error]').textContent()).toContain(
      'stats temporarily unavailable'
    )
    const sizeMetric = page.locator('.card.met', { hasText: 'Database size' })
    expect(await sizeMetric.innerText()).toContain('stats unavailable')
    expect(await sizeMetric.innerText()).not.toContain('not reported yet')
    const operationsMetric = page.locator('.card.met', { hasText: 'Operations' })
    expect(await operationsMetric.innerText()).toContain('stats unavailable')
    expect(await operationsMetric.innerText()).not.toContain('last never')
    failStats = false
    await page.locator('[data-d1-stats-error]').getByRole('button', { name: 'Retry' }).click()
    await expect.poll(() => page.locator('[data-d1-stats-error]').count()).toBe(0)
  }, 90_000)

  it('D1 detail: tabs, console (button + ⌘/Ctrl+Enter, multi-statement, history, export), raw json, create table, table explorer, cell viewer, Copy ID', async () => {
    const db = await createD1(`main-db-${suffix}`)
    const id = db.database_id!
    dbTables(id).set('users', [{ id: 1, name: 'ada', profile: { role: 'admin' } }])
    const page = await openPage(`/d1/main-db-${suffix}?id=${id}`)
    const tab = (name: string) => page.locator('.sub').getByRole('link', { name, exact: true })
    // overview lists the tables (schema loaded through an EXECUTE op on the d1 channel)
    await shown(page.locator('.card.met', { hasText: 'Database size' }))
    await shown(page.getByRole('link', { name: 'users', exact: true }))
    expect(await tab('Overview').getAttribute('aria-current')).toBe('page')

    // ---- console ----
    await tab('Console').click()
    await page.waitForURL(/[?&]tab=console/)
    const sqlBox = page.getByRole('textbox', { name: 'SQL' })
    const resultCell = (text: string) =>
      page.locator('td.mono').filter({ hasText: new RegExp(`^${text.replace(/[{}"]/g, '\\$&')}$`) })

    // run by button
    await sqlBox.fill('SELECT 42 AS answer')
    await page.getByRole('button', { name: 'Run query' }).click()
    await shown(page.locator('thead th', { hasText: /^answer$/ }))
    await shown(resultCell('42'))
    await shown(page.getByText('1 row · 0 changes · 1 read · 3 ms'))
    const exec = await cell.waitFor(
      (op) => op.kind === 'EXECUTE' && op.payload.sql === 'SELECT 42 AS answer'
    )
    expect(exec.databaseId).toBe(id)
    expect(exec.payload).toEqual({ sql: 'SELECT 42 AS answer', params: [] })

    // run by Ctrl+Enter, then ⌘+Enter
    await sqlBox.fill('SELECT 7 AS seven')
    await sqlBox.press('Control+Enter')
    await shown(page.locator('thead th', { hasText: /^seven$/ }))
    await shown(resultCell('7'))
    await sqlBox.fill('SELECT 9 AS nine')
    await sqlBox.press('Meta+Enter')
    await shown(page.locator('thead th', { hasText: /^nine$/ }))
    expect(opsOf('EXECUTE', (op) => op.payload.sql === 'SELECT 7 AS seven')).toHaveLength(1)
    expect(opsOf('EXECUTE', (op) => op.payload.sql === 'SELECT 9 AS nine')).toHaveLength(1)

    // raw json viewer of the last result
    await page.getByRole('link', { name: 'raw json' }).click()
    const viewer = page.getByRole('dialog', { name: 'Value viewer' })
    await shown(viewer.getByText('Raw query result'))
    const raw = JSON.parse((await viewer.locator('pre').textContent())!)
    expect(raw).toEqual(envelope([{ nine: 9 }]))
    await viewer.getByRole('button', { name: 'Close' }).click()
    await gone(viewer)

    // multi-statement: one result block per statement
    await sqlBox.fill('SELECT 1 AS one; SELECT 2 AS two')
    await page.getByRole('button', { name: 'Run query' }).click()
    await shown(page.getByLabel('Statement 2 result').locator('thead th', { hasText: /^two$/ }))
    expect(await page.getByLabel('Statement 1 result').textContent()).toContain('Statement 1')
    expect(
      await page.getByLabel('Statement 1 result').locator('thead th').allTextContents()
    ).toEqual(['one'])

    // export the second statement as CSV / JSON
    const csv = page.waitForEvent('download')
    await page.getByLabel('Statement 2 result').getByRole('button', { name: 'Export CSV' }).click()
    const csvFile = await csv
    expect(csvFile.suggestedFilename()).toBe(`main-db-${suffix}-result-2.csv`)
    expect(readFileSync((await csvFile.path())!, 'utf8')).toBe('two\r\n2\r\n')
    const json = page.waitForEvent('download')
    await page.getByLabel('Statement 2 result').getByRole('button', { name: 'Export JSON' }).click()
    expect(JSON.parse(readFileSync((await (await json).path())!, 'utf8'))).toEqual([{ two: 2 }])

    // history: newest first, de-duplicated, click to load, survives reload
    await page.getByRole('button', { name: /^History/ }).click()
    const hist = page.getByRole('list', { name: 'Query history' }).getByRole('listitem')
    await shown(hist.first())
    expect(await hist.allTextContents()).toEqual([
      'SELECT 1 AS one; SELECT 2 AS two',
      'SELECT 9 AS nine',
      'SELECT 7 AS seven',
      'SELECT 42 AS answer',
    ])
    await hist.nth(3).click()
    expect(await sqlBox.inputValue()).toBe('SELECT 42 AS answer')
    await page.reload({ waitUntil: 'domcontentloaded' })
    await page.getByRole('button', { name: /^History/ }).click()
    await shown(hist.first())
    expect(await hist.count()).toBe(4)

    // ---- tables ----
    await tab('Tables').click()
    await page.waitForURL(/[?&]tab=tables/)
    await shown(page.getByText('Select a table to browse its rows and schema.'))

    // create table through the dialog → opens the new table
    await page.getByRole('button', { name: 'New table' }).click()
    const create = page.getByRole('dialog', { name: 'Create table' })
    await create.getByLabel('Table name').fill('orders')
    await create.getByRole('button', { name: 'Add column' }).click()
    await create.getByPlaceholder('name').nth(1).fill('total')
    await create.locator('select').nth(1).selectOption('REAL')
    await create.locator('input[type=checkbox]').nth(3).check() // not null on "total"
    const expectedSql =
      'CREATE TABLE "orders" (\n  "id" INTEGER PRIMARY KEY NOT NULL,\n  "total" REAL NOT NULL\n);'
    expect(await create.locator('pre').textContent()).toBe(expectedSql)
    await create.getByRole('button', { name: 'Create table' }).click()
    await shown(toast(page, 'table created'))
    await gone(create)
    await page.waitForURL(/[?&]table=orders/)
    await shown(page.getByText('This table has no rows.'))
    expect(opsOf('EXECUTE', (op) => op.payload.sql === expectedSql)).toHaveLength(1)

    // schema reload picks up a table that appeared on the cell
    dbTables(id).set('audit', [])
    await page.getByRole('button', { name: 'Reload', exact: true }).click()
    await shown(page.getByRole('link', { name: 'audit', exact: true }))

    // browse a table: count + first page in one op
    await page.getByRole('link', { name: 'users', exact: true }).click()
    await page.waitForURL(/[?&]table=users/)
    const explorer = page.getByRole('region', { name: 'Table users' })
    await shown(explorer.locator('td.mono', { hasText: /^ada$/ }))
    await shown(explorer.getByText('1–1 of 1 rows'))
    const pageSql = 'SELECT * FROM "users" LIMIT 50 OFFSET 0;'
    expect(
      opsOf('EXECUTE', (op) => op.payload.sql === `SELECT COUNT(*) AS n FROM "users"; ${pageSql}`)
    ).toHaveLength(1)
    expect(await explorer.getByRole('button', { name: 'Next' }).isDisabled()).toBe(true)

    // cell viewer on an object column, copy its JSON
    await explorer.locator('td.mono', { hasText: '{"role":"admin"}' }).click()
    await shown(viewer.getByText('profile — row 1'))
    expect(await viewer.locator('pre').textContent()).toBe('{\n  "role": "admin"\n}')
    await viewer.getByRole('button', { name: 'Copy' }).click()
    await shown(toast(page, /^copied/))
    expect(await clipboard(page)).toBe('{\n  "role": "admin"\n}')
    await viewer.getByRole('button', { name: 'Close' }).click()
    await gone(viewer)

    // schema view: PRAGMAs + definition in one op
    await explorer.getByRole('button', { name: 'Schema' }).click()
    await shown(explorer.getByText('users_name'))
    const colRows = explorer.locator('table').first().locator('tbody tr')
    expect(await colRows.count()).toBe(3)
    expect(await colRows.first().textContent()).toContain('PK')
    await shown(explorer.getByText('CREATE TABLE "users" (...)'))
    const schemaOp = opsOf('EXECUTE', (op) =>
      String(op.payload.sql).startsWith('PRAGMA table_info("users")')
    )
    expect(schemaOp).toHaveLength(1)

    // ---- add data ----
    await explorer.getByRole('button', { name: 'Add data' }).click()
    const nameInput = explorer.getByLabel('name', { exact: true })
    await shown(nameInput)
    // an INTEGER PRIMARY KEY starts on "default" so SQLite assigns the rowid
    expect(
      await explorer.getByRole('button', { name: 'id default' }).getAttribute('aria-pressed')
    ).toBe('true')
    await nameInput.fill(`O'Brien; SELECT ✓`)
    await explorer.getByRole('button', { name: 'profile default' }).click()
    await explorer.getByRole('button', { name: 'Insert', exact: true }).click()
    await shown(explorer.getByText('1 row inserted'))
    const insert = await cell.waitFor(
      (op) => op.kind === 'EXECUTE' && String(op.payload.sql).startsWith('INSERT INTO "users"')
    )
    expect(insert.payload).toEqual({
      sql: 'INSERT INTO "users" ("name") VALUES (?)',
      params: [`O'Brien; SELECT ✓`],
    })

    // Copy as SQL emits the same literal statement
    await nameInput.fill('copy me')
    await explorer.getByRole('button', { name: 'Copy as SQL' }).click()
    await shown(toast(page, 'SQL copied'))
    expect(await clipboard(page)).toBe(`INSERT INTO "users" ("name") VALUES ('copy me');`)

    // View rows invalidates and reloads Data with the new total
    await explorer.getByRole('link', { name: 'View rows' }).click()
    await shown(explorer.locator('td.mono', { hasText: `O'Brien; SELECT ✓` }))
    await shown(explorer.getByText('1–2 of 2 rows'))

    // "Query in console" carries the page query over and runs it
    await explorer.getByRole('button', { name: 'Query in console' }).click()
    await page.waitForURL(/[?&]tab=console/)
    expect(await sqlBox.inputValue()).toBe(pageSql)
    await shown(resultCell('ada'))

    // Copy ID
    await page.getByRole('button', { name: 'Copy ID' }).click()
    await shown(toast(page, 'database id copied'))
    expect(await clipboard(page)).toBe(id)
  }, 90_000)

  it('D1 detail settings: identity, bound workers, writer promote, delete danger zone', async () => {
    const db = await createD1(`set-db-${suffix}`)
    const id = db.database_id!
    const page = await openPage(`/d1/set-db-${suffix}?id=${id}&tab=settings`)
    await shown(page.getByText(id, { exact: true }).last())
    const workers = page.getByRole('region', { name: 'Bound Workers' })
    await shown(workers.getByText('No Worker binds this database.'))

    // promotion is refused while any op is pending: let the page's schema query settle
    // (settleOps first waits for the schema op to provably exist — see its comment)
    await settleOps(id)

    // writer state + promote through the dialog
    const writer = page.getByRole('region', { name: 'Writer' })
    await shown(writer.getByText('Epoch'))
    expect(await writer.getByRole('link', { name: 'Promotion history' }).getAttribute('href')).toBe(
      `/d1-writer?db=${id}`
    )
    await writer.getByRole('button', { name: 'Promote writer' }).click()
    const promote = page.getByRole('dialog', { name: 'Promote writer' })
    await promote.getByLabel(/Reason/).fill('e2e failover')
    await promote.getByRole('button', { name: 'Promote' }).click()
    await shown(toast(page, 'writer promoted'))
    const op = await cell.waitFor((o) => o.kind === 'PROMOTE' && o.databaseId === id)
    expect(op.payload).toMatchObject({ reason: 'e2e failover' })
    await shown(writer.getByText('DONE'))

    // delete: typed confirmation, DROP on the cell, back to the list
    await page.getByRole('button', { name: 'Delete database' }).click()
    const confirm = page.getByRole('alertdialog', { name: `Delete set-db-${suffix}?` })
    const submit = confirm.getByRole('button', { name: 'Delete database' })
    expect(await submit.isDisabled()).toBe(true)
    await confirm.getByRole('textbox').fill(`set-db-${suffix}`)
    await submit.click()
    await shown(toast(page, `database set-db-${suffix} deleted`))
    await page.waitForURL(/\/d1$/)
    await expect
      .poll(async () => (await listD1()).map((d) => d.name), { timeout: 10_000 })
      .not.toContain(`set-db-${suffix}`)
  }, 60_000)

  it('D1Migrations: apply (MIGRATIONS_APPLY) success + failure, status table, refresh', async () => {
    const db = await createD1(`mig-db-${suffix}`)
    const id = db.database_id!
    // The plane refuses MIGRATIONS_APPLY with 409 OF_D1_OPS_PENDING while any op
    // is pending, and the detail page fires a schema query on load. Hold that
    // query PENDING so the first apply always meets the 409: the panel must
    // wait and resubmit instead of failing the click.
    holdExecuteFor.add(id)
    const page = await openPage(`/d1/mig-db-${suffix}?id=${id}&tab=migrations`)
    const section = page
      .locator('section.card')
      .filter({ has: page.getByLabel('Migration SQL file') })
    await shown(section)
    // a seen op is an inserted op: the schema query now provably blocks the gate
    await cell.waitFor((op) => op.kind === 'EXECUTE' && op.databaseId === id)
    const apply = section.getByRole('button', { name: 'Apply migration' })
    expect(await apply.isDisabled()).toBe(true)

    // success, after the pending schema query drains
    const sql1 = 'CREATE TABLE notes (id INTEGER PRIMARY KEY, body TEXT);'
    await section.getByLabel('Migration SQL file').setInputFiles({
      name: '0001_notes.sql',
      mimeType: 'text/plain',
      buffer: Buffer.from(sql1),
    })
    await apply.click()
    await shown(section.getByRole('status').filter({ hasText: 'Waiting for a pending operation' }))
    expect(opsOf('MIGRATIONS_APPLY', (op) => op.databaseId === id)).toHaveLength(0)
    holdExecuteFor.delete(id)
    await shown(section.getByRole('status').filter({ hasText: 'migration applied successfully' }))
    await gone(section.getByRole('status').filter({ hasText: 'Waiting for a pending operation' }))
    const applied = section.locator('tr').filter({ hasText: '0001_notes.sql' })
    await shown(applied)
    expect(await applied.textContent()).toContain('Applied')
    const op1 = await cell.waitFor((op) => op.kind === 'MIGRATIONS_APPLY' && op.databaseId === id)
    expect(op1.payload).toEqual({ migrations: [{ name: '0001_notes.sql', sql: sql1 }] })
    expect(await section.getByLabel('Migration SQL file').inputValue()).toBe('')

    // re-applying the same file is a no-op on the plane
    await section.getByLabel('Migration SQL file').setInputFiles({
      name: '0001_notes.sql',
      mimeType: 'text/plain',
      buffer: Buffer.from(sql1),
    })
    await apply.click()
    await shown(section.getByRole('status').filter({ hasText: 'Already applied' }))
    expect(opsOf('MIGRATIONS_APPLY', (op) => op.databaseId === id)).toHaveLength(1)

    // failure: the cell rejects the SQL; status lists the failed op
    await section.getByLabel('Migration SQL file').setInputFiles({
      name: '0002_bad.sql',
      mimeType: 'text/plain',
      buffer: Buffer.from('BOGUS STATEMENT;'),
    })
    await apply.click()
    await shown(section.getByRole('alert').filter({ hasText: 'near "BOGUS": syntax error' }))
    const op2 = await cell.waitFor(
      (op) =>
        op.kind === 'MIGRATIONS_APPLY' &&
        op.databaseId === id &&
        (op.payload.migrations as { name: string }[])[0]!.name === '0002_bad.sql'
    )
    const failedRow = section.locator('tr').filter({ hasText: op2.id })
    await shown(failedRow)
    expect(await failedRow.textContent()).toContain('FAILED')
    expect(await failedRow.textContent()).toContain('syntax error')

    // Refresh re-reads status: an applied row recorded out-of-band shows up
    await h.pool.query(
      `insert into plane_d1_migrations (id, cell_id, database_id, name, op_id)
       values (gen_random_uuid()::text, $1, $2, '0000_manual.sql', null)`,
      [cellId, id]
    )
    await section.getByRole('button', { name: 'Refresh' }).click()
    await shown(section.locator('tr').filter({ hasText: '0000_manual.sql' }))
    const status = await api(h.consolePort, 'GET', `${base}/d1/databases/${id}/migrations/status`)
    const data = status.body.data as unknown as {
      applied: { name: string }[]
      failed: { id: string }[]
    }
    expect(data.applied.map((m) => m.name).sort()).toEqual(['0000_manual.sql', '0001_notes.sql'])
    expect(data.failed.map((f) => f.id)).toEqual([op2.id])
  }, 60_000)

  /* ---------- Time Travel ---------- */

  /** the detail page fires a schema EXECUTE on load; time travel is refused
   *  while ANY op is pending, so tests must let it settle first. The settle
   *  is only sound once that op provably EXISTS in the plane ledger — a bare
   *  "no pending ops" poll can pass while the submission is still in flight
   *  (the op INSERT is a write racing the poll reads, and writes lose those
   *  races under CI load). The fake cell's ledger is the proof of existence:
   *  the cell pulls ops out of the plane's ledger, so a seen op is an
   *  inserted op. `minExec` counts the page's schema reloads (a restore
   *  re-fires the introspection), letting later phases wait for the Nth
   *  submission rather than the first. */
  const execSeen = (id: string) =>
    cell.seen.filter((op) => op.kind === 'EXECUTE' && op.databaseId === id).length
  async function settleOps(id: string, minExec = 1) {
    await expect.poll(() => execSeen(id), { timeout: 10_000 }).toBeGreaterThanOrEqual(minExec)
    await expect
      .poll(
        async () =>
          (await api(h.consolePort, 'GET', `${base}/d1/databases/${id}/stats`)).body.data
            ?.pendingOps,
        { timeout: 10_000 }
      )
      .toBe(0)
  }
  /** Failure forensics for the time-travel tests: when an assertion times out
   *  the interesting question is always where the chain broke — submission
   *  (no TIME_TRAVEL row at all: the 409 gate or a slammed form), execution
   *  (row PENDING: the cell never acked), or rendering (row terminal with the
   *  right error but the DOM shows something else). Dump the plane ledger
   *  (source of truth), the fake cell's view and the live DOM state. */
  function ttDiagnostics(id: string, page: Page, timings: [string, number][]) {
    return async () => {
      const lines: string[] = []
      try {
        const ops = await h.pool.query(
          `select seq, kind, status, coalesce(error,'') as error, payload,
                  extract(epoch from created_at)*1000 as created_ms
             from plane_d1_ops where database_id=$1 order by seq`,
          [id]
        )
        lines.push(
          'plane_d1_ops: ' +
            (ops.rows.length
              ? ops.rows
                  .map(
                    (r) =>
                      `${r.seq}:${r.kind}:${r.status}${r.error ? `:"${r.error}"` : ''}@t+${Math.round(r.created_ms - (timings[0]?.[1] ?? r.created_ms))}ms ${JSON.stringify(r.payload)}`
                  )
                  .join(' | ')
              : '(none)')
        )
      } catch (e) {
        lines.push(`plane_d1_ops query failed: ${e}`)
      }
      lines.push(
        'cell seen: ' +
          (cell.seen
            .filter((op) => op.databaseId === id)
            .map((op) => `${op.seq}:${op.kind}`)
            .join(', ') || '(none)')
      )
      lines.push(
        'test timings: ' +
          timings.map(([label, t]) => `${label}@t+${t - timings[0]![1]}ms`).join(' ')
      )
      try {
        const previewEl = page.locator('[data-test=tt-preview-result]')
        const previewText = (await previewEl.count())
          ? (await previewEl.textContent())?.replace(/\s+/g, ' ').trim()
          : '<absent>'
        const gate = await page.locator('[data-test=tt-gate]').count()
        const btnDisabled = await page
          .getByRole('button', { name: 'Preview restore' })
          .isDisabled()
          .catch(() => '?')
        lines.push(
          `dom: preview="${previewText}" tt-gate=${gate ? 'visible' : 'absent'} previewBtnDisabled=${btnDisabled}`
        )
      } catch {
        lines.push('dom: page unreadable')
      }
      console.error(`[tt-diag] database ${id}\n  ${lines.join('\n  ')}`)
    }
  }
  /** env-gated unconditional dump: TT_DIAG=1 prints the timing geometry of
   *  passing runs too (op insert times vs test interaction times). */
  function ttTrace(id: string, timings: [string, number][]) {
    if (!process.env.TT_DIAG) return
    const timings0 = timings[0]?.[1] ?? Date.now()
    const rel = (ms: number) => `t+${Math.round(ms - timings0)}ms`
    void Promise.resolve()
      .then(async () => {
        const ops = await h.pool.query(
          `select seq, kind, status, coalesce(error,'') as error,
                  extract(epoch from created_at)*1000 as created_ms
             from plane_d1_ops where database_id=$1 order by seq`,
          [id]
        )
        console.error(
          `[tt-trace] ${id}\n  ops: ` +
            ops.rows.map((r) => `${r.seq}:${r.kind}:${r.status}@${rel(r.created_ms)}`).join(' | ') +
            `\n  timings: ` +
            timings.map(([label, t]) => `${label}@${rel(t)}`).join(' ') +
            `\n  cell-seen: ` +
            cell.seen
              .filter((op) => op.databaseId === id)
              .map((op) => `${op.seq}:${op.kind}`)
              .join(',')
        )
      })
      .catch(() => undefined)
  }
  /** lsn N of the fake timeline as a UTC datetime-local input value */
  const ttInputTime = (lsn: number) => new Date(ttTime(lsn)).toISOString().slice(0, 16)
  const ttUtc = (ms: number) => new Date(ms).toISOString().replace('T', ' ').slice(0, 19) + ' UTC'
  /** textContent keeps the template's raw line breaks; collapse before matching */
  const squash = (s: string | null) => (s ?? '').replace(/\s+/g, ' ')

  it('D1 time travel: bookmark read, timestamp dry run → restore, undo round-trip, history', async () => {
    const timings: [string, number][] = [['start', Date.now()]]
    const db = await createD1(`tt-db-${suffix}`)
    const id = db.database_id!
    const page = await openPage(`/d1/tt-db-${suffix}?id=${id}&tab=time-travel`)
    onTestFailed(ttDiagnostics(id, page, timings))
    await shown(page.getByRole('region', { name: 'Current bookmark' }))
    await settleOps(id)
    // a completed restore re-fires the page's schema introspection (@restored
    // → loadSchema), so each restore re-arms the same pending-op window:
    // count the introspection ops and wait out the Nth one before the next
    // time-travel submission (see settleOps)
    const execBaseline = execSeen(id)

    /* ---- current bookmark: explicit read shows the signed head position ---- */
    const bmCard = page.getByRole('region', { name: 'Current bookmark' })
    await bmCard.getByRole('button', { name: 'Read current bookmark' }).click()
    const headBookmark = ttBookmark(2, 96)
    await shown(bmCard.locator('[data-test=tt-current-bookmark]'))
    expect(await bmCard.locator('[data-test=tt-current-bookmark]').textContent()).toBe(headBookmark)
    // the read went through a metadata-only dry-run op aimed at "now"
    const readOp = opsOf(
      'TIME_TRAVEL',
      (op) => op.databaseId === id && op.payload.dryRun === true
    )[0]
    expect(readOp).toBeTruthy()
    expect(typeof readOp!.payload.atMs).toBe('number')
    // copy puts the full bookmark on the clipboard
    await bmCard.getByRole('button', { name: 'Copy current bookmark' }).click()
    await shown(toast(page, 'bookmark copied'))
    expect(await clipboard(page)).toBe(headBookmark)

    /* ---- timestamp mode: dry run resolves the commit and the discard count ---- */
    const target = ttInputTime(40) // lsn 40 + 30s → resolves to lsn 40
    await page.getByLabel('Target time (UTC)').fill(target)
    await page.getByRole('button', { name: 'Preview restore' }).click()
    const preview = page.locator('[data-test=tt-preview-result]')
    await shown(preview.getByText('dry run'))
    await shown(preview.getByText('nothing was changed'))
    expect(squash(await preview.textContent())).toContain(ttUtc(ttTime(40)))
    expect(squash(await preview.textContent())).toContain('commit lsn 40')
    // head at lsn 96 − target lsn 40 = 56 commits would be discarded
    expect(squash(await preview.textContent())).toContain('56 commits written after that point')
    // the payload that reached the cell is the UTC-pinned timestamp + dryRun
    const dryOp = opsOf(
      'TIME_TRAVEL',
      (op) => op.databaseId === id && op.payload.dryRun === true && op.payload.atMs !== undefined
    ).at(-1)
    expect(dryOp!.payload).toEqual({ atMs: ttTime(40), dryRun: true })

    /* ---- confirm dialog: consequences + typed db name ---- */
    await page.getByRole('button', { name: 'Restore to this point…' }).click()
    const confirm = page.getByRole('alertdialog', { name: `Restore tt-db-${suffix}?` })
    await shown(confirm.getByText(`Restore tt-db-${suffix}?`))
    expect(squash(await confirm.textContent())).toContain(
      '56 commits written after that point discarded'
    )
    expect(squash(await confirm.textContent())).toContain('cannot be undone')
    const submit = confirm.getByRole('button', { name: 'Restore database' })
    expect(await submit.isDisabled()).toBe(true)
    await confirm.getByRole('textbox').fill('wrong-name')
    expect(await submit.isDisabled()).toBe(true)
    await confirm.getByRole('textbox').fill(`tt-db-${suffix}`)
    await submit.click()
    await shown(toast(page, `database tt-db-${suffix} restored`))
    await gone(confirm)

    /* ---- result: the undo bookmark is the pre-restore head, copied in full ---- */
    const result = page.locator('[data-test=tt-restore-result]')
    await shown(result.getByText('restored'))
    expect(await result.textContent()).toContain(ttUtc(ttTime(40)))
    const undo = result.locator('[data-test=tt-undo-bookmark]')
    expect(await undo.textContent()).toBe(headBookmark) // pre-restore head was epoch2/lsn96
    await result.getByRole('button', { name: 'Copy undo bookmark' }).click()
    await shown(toast(page, 'undo bookmark copied'))
    expect(await clipboard(page)).toBe(headBookmark)
    // the real restore op carries no dryRun — and republished the head at lsn 97
    const restoreOps = opsOf(
      'TIME_TRAVEL',
      (op) => op.databaseId === id && op.payload.dryRun === undefined
    )
    expect(restoreOps).toHaveLength(1)
    expect(restoreOps[0]!.payload).toEqual({ atMs: ttTime(40) })

    /* ---- undo round-trip: restoring to the undo bookmark targets it exactly ---- */
    // the restore above re-armed the schema introspection op; a dry run
    // submitted while it is still pending would hit the plane's honest 409
    await settleOps(id, execBaseline + 1)
    await page.getByRole('radio', { name: 'Bookmark' }).check()
    await page.getByLabel('Target bookmark').fill(headBookmark)
    await page.getByRole('button', { name: 'Preview restore' }).click()
    await shown(preview.getByText('dry run'))
    // head is now lsn 97, the undo target is lsn 96 → exactly 1 commit discarded
    expect(squash(await preview.textContent())).toContain('1 commit written after that point')
    await page.getByRole('button', { name: 'Restore to this point…' }).click()
    await confirm.getByRole('textbox').fill(`tt-db-${suffix}`)
    await submit.click()
    // the dialog closes when the restore acks DONE — not just any toast (the
    // first restore's toast can still be visible)
    await gone(confirm)
    const undoRestore = await cell.waitFor(
      (op) =>
        op.kind === 'TIME_TRAVEL' &&
        op.databaseId === id &&
        op.payload.bookmark === headBookmark &&
        op.payload.dryRun === undefined
    )
    expect(undoRestore.payload).toEqual({ bookmark: headBookmark })
    // the round trip landed on the pre-restore position
    expect(squash(await result.textContent())).toContain(ttUtc(ttTime(96)))

    /* ---- history: every op listed with mode, status and the undo bookmark ---- */
    const history = page.locator('[data-test=tt-history]')
    await shown(history)
    const rows = history.locator('tbody tr')
    expect(await rows.count()).toBeGreaterThanOrEqual(4) // read + dry + restore + undo dry/restore
    const texts = await rows.allTextContents()
    expect(texts.some((t) => t.includes('dry run') && t.includes('DONE'))).toBe(true)
    expect(texts.some((t) => t.includes('restore') && t.includes('DONE'))).toBe(true)
    expect(texts.some((t) => squash(t).includes('discarded 56 commits'))).toBe(true)
    // rows carry the truncated undo bookmark with a copy button
    expect(texts.some((t) => t.includes('undo'))).toBe(true)
  }, 90_000)

  it('D1 time travel: failure surfaces, gate while ops pending, 409 race, validation', async () => {
    const timings: [string, number][] = [['start', Date.now()]]
    const db = await createD1(`ttf-db-${suffix}`)
    const id = db.database_id!
    const page = await openPage(`/d1/ttf-db-${suffix}?id=${id}&tab=time-travel`)
    onTestFailed(ttDiagnostics(id, page, timings))
    timings.push(['page-open', Date.now()])
    await shown(page.getByRole('region', { name: 'Current bookmark' }))
    await settleOps(id)
    timings.push(['settled', Date.now()])

    /* ---- empty history on a fresh database ---- */
    await shown(page.getByText('No restores yet'))

    /* ---- future timestamp validation: no op is submitted ---- */
    await page.getByLabel('Target time (UTC)').fill('2099-01-01T00:00')
    await shown(page.getByText('the target is in the future'))
    expect(await page.getByRole('button', { name: 'Preview restore' }).isDisabled()).toBe(true)

    /* ---- failed dry run (unresolvable target): error, no restore button ---- */
    await page.getByLabel('Target time (UTC)').fill('2020-01-01T00:00')
    timings.push(['preview-click', Date.now()])
    await page.getByRole('button', { name: 'Preview restore' }).click()
    timings.push(['preview-clicked', Date.now()])
    const preview = page.locator('[data-test=tt-preview-result]')
    await shown(preview.getByText('Dry run failed: no indexed commit at or before the target time'))
    timings.push(['failure-shown', Date.now()])
    ttTrace(id, timings)
    expect(await page.getByRole('button', { name: 'Restore to this point…' }).count()).toBe(0)
    // the failure is in the history with its error, honestly terminal
    const history = page.locator('[data-test=tt-history]')
    await shown(history.locator('tr', { hasText: 'FAILED' }))
    expect(await history.textContent()).toContain('no indexed commit')

    /* ---- malformed bookmark: the cell rejects it, the error is shown ---- */
    await page.getByRole('radio', { name: 'Bookmark' }).check()
    await page.getByLabel('Target bookmark').fill('not-a-bookmark')
    await page.getByRole('button', { name: 'Preview restore' }).click()
    await shown(preview.getByText('Dry run failed: bookmark invalid'))

    /* ---- 409 race: an op becomes pending after the page loaded ---- */
    holdMigrationsFor.add(id)
    const mig = await api(h.consolePort, 'POST', `${base}/d1/databases/${id}/migrations`, {
      migrations: [{ name: '0001_hold.sql', sql: 'create table t(x);' }],
    })
    expect(mig.status).toBe(202)
    await cell.waitFor((op) => op.kind === 'MIGRATIONS_APPLY' && op.databaseId === id)
    // the form does not know yet — submission hits the plane's 409 honestly
    await page.getByLabel('Target bookmark').fill(ttBookmark(2, 90))
    await page.getByRole('button', { name: 'Preview restore' }).click()
    await shown(
      preview.getByText(
        'Dry run failed: another operation is pending on this database — time travel is refused until it finishes'
      )
    )
    // the ops reload after the 409 brings up the gate with the migrations link
    const gate = page.locator('[data-test=tt-gate]')
    await shown(gate)
    expect(squash(await gate.textContent())).toContain('pending on this database')
    await gate.getByRole('link', { name: 'migrations tab' }).click()
    await page.waitForURL(/[?&]tab=migrations/)
    // back on the time-travel tab the gate still disables the form
    await page.locator('.sub').getByRole('link', { name: 'Time Travel', exact: true }).click()
    await page.waitForURL(/[?&]tab=time-travel/)
    await shown(gate)
    expect(
      await page
        .getByRole('region', { name: 'Current bookmark' })
        .getByRole('button', { name: 'Read current bookmark' })
        .isDisabled()
    ).toBe(true)

    /* ---- the gate lifts once the pending op finishes ---- */
    holdMigrationsFor.delete(id)
    await settleOps(id)
    await page.getByRole('button', { name: 'Refresh' }).click()
    await gone(gate)
    // (tab switches remount the component — the target input needs filling again)
    await page.getByLabel('Target time (UTC)').fill(ttInputTime(40))
    expect(await page.getByRole('button', { name: 'Preview restore' }).isDisabled()).toBe(false)
    // and a dry run goes through to the cell again
    await page.getByRole('button', { name: 'Preview restore' }).click()
    await shown(preview.getByText('dry run'))
  }, 90_000)

  it('/d1-writer: select a database, Refresh shows a promotion and the new writer', async () => {
    const dbs = await listD1()
    const target = dbs.find((d) => d.name === `alpha-db-${suffix}`)
    expect(target).toBeTruthy()
    const page = await openPage('/d1-writer')
    const select = page.locator('.pg-d1 select')
    await shown(select)
    await select.selectOption(target!.database_id)
    await shown(page.getByText('No promotions yet.'))
    const card = (label: string) => page.locator('.card.met', { hasText: label })
    expect((await card('Writer epoch').locator('.val').textContent())!.trim()).toBe('1')
    expect(await card('Writer epoch').textContent()).toContain(target!.database_id)
    expect(await card('Writer address').textContent()).toContain('static [ofSql].addr')

    // a promotion runs on the cell; Refresh reflects it
    const promote = await api(
      h.consolePort,
      'POST',
      `${base}/d1/databases/${target!.database_id}/promote`,
      { reason: 'e2e' }
    )
    expect(promote.status).toBe(202)
    await expect
      .poll(
        async () => {
          const r = await api(
            h.consolePort,
            'GET',
            `${base}/d1/databases/${target!.database_id}/promotions`
          )
          return (r.body.data as unknown as { promotions: { status: string }[] }).promotions[0]
            ?.status
        },
        { timeout: 10_000 }
      )
      .toBe('DONE')
    await page.getByRole('button', { name: 'Refresh' }).click()
    const promoRow = page.locator('tbody tr').filter({ hasText: 'DONE' })
    await shown(promoRow)
    const cells = await promoRow.locator('td').allTextContents()
    expect(cells[2]!.trim()).toBe('5')
    expect(cells[3]!.trim()).toBe('11')
    await expect
      .poll(() => card('Writer address').textContent())
      .toContain('https://w2.example.com')
    expect((await card('Writer epoch').locator('.val').textContent())!.trim()).toBe('5')
    expect(opsOf('PROMOTE', (op) => op.databaseId === target!.database_id)[0]!.payload).toEqual({
      reason: 'e2e',
    })
  }, 60_000)
})
