// @vitest-environment node
/**
 * Browser e2e for the storage surfaces: /storage, /r2 (list + object
 * browser + bucket stats), /queues (list + detail) and /hyperdrive.
 *
 * Real plane + real console server + real Chromium. Cell ops (R2 data ops,
 * R2 proxy probes/detach, R2_STATS, QUEUE_SEND, queue DROP) are executed by
 * the fake cell (test/fakeCell.ts) against an in-memory object store, over
 * the plane's real internal pull/ack routes, so the plane's ack side-effects
 * (mount state, bucket retirement, queue row deletion) run for real.
 */
import { existsSync, readFileSync } from 'node:fs'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { chromium, type Browser, type BrowserContext, type Page } from 'playwright'
import { api, bootHarness, type Harness, signedInContext } from './harness.js'
import { startFakeCell, type CellOp, type FakeCell, type OpReply } from './fakeCell.js'

const run = !!process.env.DATABASE_URL && existsSync('.output/public/index.html')

describe.skipIf(!run)('storage console browser e2e (r2, queues, hyperdrive)', () => {
  let h: Harness
  let browser: Browser
  let cell: FakeCell
  const contexts: BrowserContext[] = []
  const sfx = Math.random().toString(16).slice(2, 8)
  const cellId = `sq-${sfx}`
  const team = `sq-team-${sfx}`
  const base = `/api/v1/cells/${cellId}`

  // ---- in-memory R2 store driven by the fake cell -------------------------
  type Obj = { body: Buffer; contentType?: string; customMetadata?: Record<string, string> }
  const store = new Map<string, Map<string, Obj>>() // bucketId -> key -> object
  const LIST_PAGE = 3
  const bucketOf = (op: CellOp) => {
    const id = String(op.payload.bucketId)
    if (!store.has(id)) store.set(id, new Map())
    return store.get(id)!
  }
  const describeObj = (key: string, o: Obj) => ({
    key,
    size: o.body.length,
    uploaded: new Date().toISOString(),
    httpMetadata: o.contentType ? { contentType: o.contentType } : {},
    customMetadata: o.customMetadata ?? {},
  })
  const r2Handlers = {
    R2_PUT: (op: CellOp): OpReply => {
      const p = op.payload as {
        key: string
        bodyBase64: string
        contentType?: string
        customMetadata?: Record<string, string>
      }
      bucketOf(op).set(p.key, {
        body: Buffer.from(p.bodyBase64, 'base64'),
        contentType: p.contentType,
        customMetadata: p.customMetadata,
      })
      return { status: 'DONE', result: { key: p.key } }
    },
    R2_HEAD: (op: CellOp): OpReply => {
      const key = String(op.payload.key)
      const o = bucketOf(op).get(key)
      if (!o) return { status: 'DONE', result: { found: false } }
      return { status: 'DONE', result: { found: true, object: describeObj(key, o) } }
    },
    R2_GET: (op: CellOp): OpReply => {
      const key = String(op.payload.key)
      const o = bucketOf(op).get(key)
      if (!o) return { status: 'DONE', result: { found: false } }
      return {
        status: 'DONE',
        result: { found: true, bodyBase64: o.body.toString('base64'), object: describeObj(key, o) },
      }
    },
    R2_DELETE: (op: CellOp): OpReply => {
      for (const k of op.payload.keys as string[]) bucketOf(op).delete(k)
      return { status: 'DONE', result: {} }
    },
    R2_LIST: (op: CellOp): OpReply => {
      const p = op.payload as { prefix?: string; delimiter?: string; cursor?: string }
      const prefix = p.prefix ?? ''
      const entries: { kind: 'obj' | 'dir'; key: string }[] = []
      const dirs = new Set<string>()
      for (const key of [...bucketOf(op).keys()].sort()) {
        if (!key.startsWith(prefix)) continue
        const rest = key.slice(prefix.length)
        const cut = p.delimiter ? rest.indexOf(p.delimiter) : -1
        if (cut >= 0) {
          const dir = prefix + rest.slice(0, cut + 1)
          if (!dirs.has(dir)) {
            dirs.add(dir)
            entries.push({ kind: 'dir', key: dir })
          }
        } else entries.push({ kind: 'obj', key })
      }
      const start = Number(p.cursor ?? 0)
      const page = entries.slice(start, start + LIST_PAGE)
      const truncated = start + LIST_PAGE < entries.length
      return {
        status: 'DONE',
        result: {
          objects: page
            .filter((e) => e.kind === 'obj')
            .map((e) => describeObj(e.key, bucketOf(op).get(e.key)!)),
          delimitedPrefixes: page.filter((e) => e.kind === 'dir').map((e) => e.key),
          truncated,
          cursor: truncated ? String(start + LIST_PAGE) : null,
        },
      }
    },
    R2_STATS: (op: CellOp): OpReply => {
      const objs = [...bucketOf(op).values()]
      return {
        status: 'DONE',
        result: {
          objects: objs.length,
          sizeBytes: objs.reduce((n, o) => n + o.body.length, 0),
          truncated: false,
          sampledAtMs: Date.now(),
        },
      }
    },
    STORAGE_PURGE: (op: CellOp): OpReply => {
      store.delete(String((op.payload as { storageId?: string }).storageId))
      return { status: 'DONE', result: { complete: true } }
    },
  }
  // Per-test switchable proxy-probe behaviour.
  let probeReply: (op: CellOp) => OpReply = () => ({
    status: 'DONE',
    result: { reachable: true, empty: true },
  })

  beforeAll(async () => {
    h = await bootHarness()
    browser = await chromium.launch()
    expect((await api(h.consolePort, 'POST', '/api/v1/cells', { cellId })).status).toBe(201)
    expect(
      (await api(h.consolePort, 'POST', '/api/v1/teams', { teamId: team, name: 'SQ' })).status
    ).toBe(201)
    await h.pool.query(
      "update plane_cells set capabilities=coalesce(capabilities,'{}'::jsonb)||$1::jsonb where cell_id=$2",
      [JSON.stringify({ r2: true, storagePurge: true }), cellId]
    )
    cell = await startFakeCell(h, cellId, {
      ...r2Handlers,
      R2_PROXY_PROBE: (op) => probeReply(op),
      R2_PROXY_DETACH: () => ({ status: 'DONE', result: { emptyUploads: true } }),
      QUEUE_SEND: () => ({ status: 'DONE', result: { published: 1 } }),
      // of-sql always states whether the DROP removed storage; the plane rejects
      // a queue DROP ack without that field.
      DROP: () => ({ status: 'DONE', result: { success: true, dropped: true } }),
    })
  }, 60_000)

  afterAll(async () => {
    for (const c of contexts) await c.close().catch(() => undefined)
    await browser?.close()
    await cell?.stop()
    await h?.close()
  })

  async function openPage(path: string, opts: { clipboard?: boolean } = {}): Promise<Page> {
    const ctx = await signedInContext(browser, h.consolePort, {
      baseURL: `http://127.0.0.1:${h.consolePort}`,
      acceptDownloads: true,
    })
    if (opts.clipboard) {
      await ctx.grantPermissions(['clipboard-read', 'clipboard-write'], {
        origin: `http://127.0.0.1:${h.consolePort}`,
      })
    }
    contexts.push(ctx)
    // pin the cell + team selection cookies so every page targets our cell
    await ctx.addCookies([
      { name: 'openflare-cell', value: cellId, url: `http://127.0.0.1:${h.consolePort}` },
      { name: 'openflare-team', value: team, url: `http://127.0.0.1:${h.consolePort}` },
    ])
    const page = await ctx.newPage()
    page.on('pageerror', (err) => console.error('[pageerror]', String(err).slice(0, 200)))
    // no `networkidle`: pages that poll never reach network silence. The SPA
    // is client-rendered, so wait for `<main>` (present only once Vue has
    // mounted) and let the tests' explicit waits do the fine-grained
    // synchronization.
    await page.goto(path, { waitUntil: 'domcontentloaded', timeout: 20_000 })
    await page.getByRole('main').first().waitFor()
    return page
  }
  const call = async (method: string, path: string, body?: unknown) => {
    const r = await api(h.consolePort, method, path, body)
    expect(r.status, `${method} ${path}: ${r.body?.error?.message}`).toBeLessThan(300)
    return r.body.data as never as Record<string, unknown>
  }
  const buckets = async () =>
    ((await call('GET', `${base}/r2/buckets`)).buckets as Record<string, unknown>[]) ?? []
  const bucketRow = async (name: string) => (await buckets()).find((b) => b.bucket_name === name)
  const toast = (page: Page, text: string | RegExp) =>
    page.locator('.toasts .toast', { hasText: text }).first()
  const T = { timeout: 15_000 }
  async function rowMenu(page: Page, rowText: string, item: string) {
    const row = page.locator('tbody tr', { hasText: rowText }).first()
    await row.getByRole('button', { name: 'More' }).click()
    await page.getByRole('menuitem', { name: item, exact: true }).click()
  }
  /** Fill the Hyperdrive Edit-connection dialog; omitted fields keep their prefill. */
  async function fillConnection(
    dlg: ReturnType<Page['getByRole']>,
    f: { host?: string; port?: string; database?: string; user: string; password: string }
  ) {
    if (f.host !== undefined) await dlg.getByLabel('Host').fill(f.host)
    if (f.port !== undefined) await dlg.getByLabel('Port').fill(f.port)
    if (f.database !== undefined) await dlg.getByLabel('Database').fill(f.database)
    await dlg.getByLabel('Username').fill(f.user)
    await dlg.getByLabel('Password', { exact: true }).fill(f.password)
  }

  // -------------------------------------------------------------------------
  it('/storage overview shows live counts and its cards navigate', async () => {
    await call('POST', `${base}/kv/namespaces`, { teamId: team, title: `kv-${sfx}` })
    await call('POST', `${base}/d1/databases`, { teamId: team, name: `d1-${sfx}` })
    await call('POST', `${base}/r2/buckets`, { teamId: team, bucketName: `seed-a-${sfx}` })
    await call('POST', `${base}/r2/buckets`, { teamId: team, bucketName: `seed-b-${sfx}` })
    await call('POST', `${base}/queues`, { teamId: team, name: `seed-q-${sfx}` })
    const expected = {
      KV: ((await call('GET', `${base}/kv/namespaces`)).namespaces as unknown[]).length,
      'D1 SQL': ((await call('GET', `${base}/d1/databases`)).databases as unknown[]).length,
      'R2 Object Storage': (await buckets()).length,
      Queues: ((await call('GET', `${base}/queues`)).queues as unknown[]).length,
      Hyperdrive: ((await call('GET', `${base}/hyperdrive`)).hyperdrives as unknown[]).length,
    }
    expect(expected).toEqual({
      KV: 1,
      'D1 SQL': 1,
      'R2 Object Storage': 2,
      Queues: 1,
      Hyperdrive: 0,
    })
    const page = await openPage('/storage')
    await expect.poll(() => page.locator('h1').first().textContent()).toMatch(/Storage & Databases/)
    for (const [label, count] of Object.entries(expected)) {
      const card = page.locator('a .card.pc', {
        has: page.locator('.nmx', { hasText: new RegExp(`^${label}$`) }),
      })
      await expect.poll(() => card.locator('.big').textContent()).toBe(String(count))
    }
    const routes: [string, string, RegExp][] = [
      ['KV', '/kv', /KV/i],
      ['D1 SQL', '/d1', /D1/i],
      ['R2 Object Storage', '/r2', /R2 buckets/],
      ['Queues', '/queues', /Queues/],
      ['Hyperdrive', '/hyperdrive', /Hyperdrive/],
      ['Durable Objects', '/durable-objects', /Durable Objects/i],
    ]
    for (const [label, path, heading] of routes) {
      await page.goto('/storage', { waitUntil: 'domcontentloaded' })
      await page
        .locator('a', { has: page.locator('.nmx', { hasText: new RegExp(`^${label}$`) }) })
        .click()
      await page.waitForURL((u) => u.pathname === path)
      await expect.poll(() => page.locator('h1').first().textContent()).toMatch(heading)
    }
    await page.context().close()
  }, 60_000)

  // -------------------------------------------------------------------------
  const remoteName = `remote-${sfx}`
  const accountId = 'a'.repeat(32)

  it('/r2 create dialog: Test connection (fail, list, read/write) then create with backend fields', async () => {
    const page = await openPage('/r2')
    await page.getByRole('button', { name: 'Create bucket', exact: true }).click()
    const dlg = page.getByRole('dialog', { name: 'Create bucket' })
    await dlg.getByLabel('Bucket name').fill(remoteName)
    await dlg.getByLabel('Backend').selectOption('cloudflare-r2')
    await dlg.getByLabel('Remote bucket').fill('upstream-bucket')
    await dlg.getByLabel('Prefix').fill('e2e/')
    await dlg.getByLabel('Account ID').fill(accountId)
    await dlg.getByLabel('Jurisdiction').selectOption('eu')
    await dlg.getByLabel('Access Key ID').fill('AKIDFIRST')
    await dlg.getByLabel('Secret Access Key').fill('secret-first')

    // 1. the cell reports the remote as unreachable: honest error surfaces
    probeReply = () => ({ status: 'FAILED', error: 'AccessDenied: bad key' })
    await dlg.getByRole('button', { name: 'Test connection' }).click()
    await expect
      .poll(() => dlg.getByRole('status').textContent(), { timeout: 15_000 })
      .toContain('AccessDenied: bad key')
    // 2. reachable + empty prefix: list verified
    probeReply = () => ({ status: 'DONE', result: { reachable: true, empty: true } })
    await dlg.getByRole('button', { name: 'Test connection' }).click()
    await expect
      .poll(() => dlg.getByRole('status').textContent(), { timeout: 15_000 })
      .toBe('List verified')
    // 3. write test requested: payload carries writeTest, UI reports r/w
    probeReply = () => ({
      status: 'DONE',
      result: { reachable: true, empty: true, readWrite: true },
    })
    await dlg.getByLabel('Test write and cleanup').check()
    await dlg.getByRole('button', { name: 'Test connection' }).click()
    await expect
      .poll(() => dlg.getByRole('status').textContent(), { timeout: 15_000 })
      .toBe('Read/write verified')
    expect(
      cell.seen.filter((o) => o.kind === 'R2_PROXY_PROBE' && o.payload.writeTest === true).length
    ).toBeGreaterThanOrEqual(1)
    // temporary test mounts are cleaned up on ack
    await expect
      .poll(
        async () =>
          (
            await h.pool.query(
              'select count(*)::int n from plane_r2_mounts where temporary_until is not null'
            )
          ).rows[0].n
      )
      .toBe(0)

    // submit: the backend fields reach the plane and the mount is probed
    await dlg.getByRole('button', { name: 'Create', exact: true }).click()
    await expect.poll(() => toast(page, 'bucket created').isVisible(), T).toBe(true)
    await expect.poll(() => dlg.isVisible()).toBe(false)
    const {
      rows: [mount],
    } = await h.pool.query(
      `select m.target, m.state, m.initialized, m.namespace from plane_r2_mounts m
         join plane_r2_buckets b using(bucket_id) where b.bucket_name=$1`,
      [remoteName]
    )
    expect(mount.target).toMatchObject({
      type: 'cloudflare-r2',
      bucket: 'upstream-bucket',
      prefix: 'e2e/',
      accountId,
      jurisdiction: 'eu',
    })
    expect(mount.namespace).toBe(`r2/${accountId}/eu/upstream-bucket`)
    // the create probe is acked by the cell → mount ready, row shows it
    await expect
      .poll(async () => (await bucketRow(remoteName))?.backend_state, { timeout: 15_000 })
      .toBe('ready')
    const row = page.locator('tbody tr', { hasText: remoteName })
    await expect
      .poll(() => row.textContent(), { timeout: 15_000 })
      .toMatch(/Cloudflare R2.*upstream-bucket\/e2e\/ · ready/)
    await page.context().close()
  }, 90_000)

  it('/r2 row menu: Test connection (probe) and Rotate credentials', async () => {
    const page = await openPage('/r2')
    const row = page.locator('tbody tr', { hasText: remoteName })
    await expect.poll(() => row.textContent()).toContain('· ready')

    // Probe: the cell now fails → row reports the failed probe honestly
    probeReply = () => ({ status: 'FAILED', error: 'remote unreachable' })
    const before = cell.seen.filter((o) => o.kind === 'R2_PROXY_PROBE').length
    await rowMenu(page, remoteName, 'Test connection')
    await expect.poll(() => toast(page, 'Connection test queued').isVisible(), T).toBe(true)
    await expect
      .poll(() => cell.seen.filter((o) => o.kind === 'R2_PROXY_PROBE').length)
      .toBeGreaterThan(before)
    await expect
      .poll(async () => (await bucketRow(remoteName))?.last_probe, { timeout: 15_000 })
      .toBe('failed')
    await page.reload({ waitUntil: 'domcontentloaded' })
    await expect.poll(() => row.textContent()).toContain('· ready · failed')

    // Rotate credentials: test-and-rotate probe with write test, then swap
    probeReply = () => ({
      status: 'DONE',
      result: { reachable: true, empty: false, readWrite: true },
    })
    const {
      rows: [{ version: oldVersion }],
    } = await h.pool.query(
      'select m.version from plane_r2_mounts m join plane_r2_buckets b using(bucket_id) where b.bucket_name=$1',
      [remoteName]
    )
    await rowMenu(page, remoteName, 'Rotate credentials')
    const dlg = page.getByRole('dialog', { name: 'Rotate credentials' })
    await expect.poll(() => dlg.textContent()).toContain(remoteName)
    await dlg.getByLabel('Access Key ID').fill('AKIDROTATED')
    await dlg.getByLabel('Secret Access Key').fill('secret-rotated')
    await dlg.getByRole('button', { name: 'Test and rotate' }).click()
    await expect.poll(() => dlg.isVisible()).toBe(false)
    const rotateOp = await cell.waitFor(
      (o) =>
        o.kind === 'R2_PROXY_PROBE' &&
        o.payload.writeTest === true &&
        o.seq > 0 &&
        cell.seen.indexOf(o) >= before + 1
    )
    expect(rotateOp.payload.writeTest).toBe(true)
    await expect
      .poll(async () => (await bucketRow(remoteName))?.last_probe, { timeout: 15_000 })
      .toBe('connected')
    const {
      rows: [after],
    } = await h.pool.query(
      `select m.version, m.next_credentials from plane_r2_mounts m
         join plane_r2_buckets b using(bucket_id) where b.bucket_name=$1`,
      [remoteName]
    )
    // credentials swapped: the mount version moved to the rotation probe id
    expect(after.version).not.toBe(oldVersion)
    expect(after.next_credentials).toBeNull()
    await page.reload({ waitUntil: 'domcontentloaded' })
    await expect.poll(() => row.textContent()).not.toContain('failed')
    await page.context().close()
  }, 60_000)

  const pubName = `pub-${sfx}`
  it('/r2 Public access toggle plus add and remove a domain', async () => {
    await call('POST', `${base}/r2/buckets`, { teamId: team, bucketName: pubName })
    const page = await openPage('/r2')
    await rowMenu(page, pubName, 'Public access')
    const dlg = page.getByRole('dialog', { name: 'Public access' })
    await expect.poll(() => dlg.textContent()).toContain('No domains attached.')
    const toggle = dlg.getByLabel('Public access')
    expect(await toggle.isChecked()).toBe(false)

    await toggle.click()
    // enabling public access confirms first; nothing is exposed yet
    await expect
      .poll(() => dlg.getByRole('button', { name: 'Enable public access' }).isVisible())
      .toBe(true)
    expect((await bucketRow(pubName))?.public_access).toBe(false)
    await dlg.getByRole('button', { name: 'Enable public access' }).click()
    await expect.poll(() => toast(page, 'Public access enabled').isVisible(), T).toBe(true)
    const managed = `${pubName}.workers.example.com`
    await expect.poll(() => dlg.textContent()).toContain(managed)
    expect(await toggle.isChecked()).toBe(true)
    expect((await bucketRow(pubName))?.public_access).toBe(true)

    const custom = `files-${sfx}.example.org`
    await dlg.getByLabel('Domain hostname (leave blank for automatic)').fill(custom)
    await dlg.getByRole('button', { name: 'Add', exact: true }).click()
    await expect.poll(() => toast(page, 'Domain attached').isVisible(), T).toBe(true)
    await expect.poll(() => dlg.textContent()).toContain(custom)
    expect((await bucketRow(pubName))?.domains).toEqual([managed, custom].sort())
    // the domain is claimed as a real hostname for the system worker
    await expect
      .poll(
        async () =>
          (await h.pool.query('select 1 from plane_hostnames where hostname=$1', [custom])).rowCount
      )
      .toBe(1)

    const customRow = dlg
      .locator('div', { has: page.locator('span.mono', { hasText: custom }) })
      .last()
    await customRow.getByRole('button', { name: 'Remove' }).click()
    await customRow.getByRole('button', { name: 'Confirm remove' }).click()
    await expect.poll(() => toast(page, 'Domain removed').isVisible(), T).toBe(true)
    await expect.poll(() => dlg.textContent()).not.toContain(custom)
    expect((await bucketRow(pubName))?.domains).toEqual([managed])

    await toggle.uncheck()
    await expect.poll(() => toast(page, 'Public access disabled').isVisible(), T).toBe(true)
    await expect.poll(async () => (await bucketRow(pubName))?.public_access).toBe(false)
    expect(await toggle.isChecked()).toBe(false)
    await dlg.getByRole('button', { name: 'Close' }).click()
    await expect.poll(() => dlg.isVisible()).toBe(false)
    await page.context().close()
  }, 60_000)

  it('/r2 Delete (cell default bucket) and Detach (remote-backed bucket)', async () => {
    const page = await openPage('/r2')
    // Delete
    await rowMenu(page, pubName, 'Delete')
    const confirm = page.getByRole('alertdialog')
    await expect.poll(() => confirm.textContent()).toContain(`Delete ${pubName}?`)
    await confirm.getByRole('button', { name: 'Delete', exact: true }).click()
    await expect.poll(() => toast(page, 'bucket deletion started').isVisible(), T).toBe(true)
    // The row stays until the cell acks the async purge; the list keeps
    // refreshing while a bucket this tab deleted is still listed.
    await expect.poll(() => page.locator('tbody tr', { hasText: pubName }).count(), T).toBe(0)
    expect(await bucketRow(pubName)).toBeUndefined()

    // Detach: the remote-backed bucket asks the cell to verify no unfinished
    // uploads before retiring the row.
    await rowMenu(page, remoteName, 'Detach')
    await expect.poll(() => confirm.textContent()).toContain(`Detach ${remoteName}?`)
    await expect.poll(() => confirm.textContent()).toContain('keep the remote objects')
    await confirm.getByRole('button', { name: 'Detach', exact: true }).click()
    await expect.poll(() => toast(page, 'Detach requested').isVisible(), T).toBe(true)
    const row = page.locator('tbody tr', { hasText: remoteName })
    await expect.poll(() => row.textContent()).toContain('· detaching')
    // The plane holds R2_PROXY_DETACH back from the cell for 35s (in-flight
    // grace window). Age the op instead of sleeping through it.
    await h.pool.query(
      "update plane_cell_ops set created_at=now()-interval '1 minute' where kind='R2_PROXY_DETACH' and cell_id=$1",
      [cellId]
    )
    await cell.waitFor((o) => o.kind === 'R2_PROXY_DETACH', 15_000)
    // the page polls while a row is detaching; the row disappears on ack
    await expect.poll(() => row.count(), { timeout: 15_000 }).toBe(0)
    expect(await bucketRow(remoteName)).toBeUndefined()
    const retired = await h.pool.query(
      'select 1 from plane_retired_r2_buckets where bucket_name=$1',
      [remoteName]
    )
    expect(retired.rowCount).toBe(1)
    await page.context().close()
  }, 60_000)

  // -------------------------------------------------------------------------
  const objBucket = `objs-${sfx}`
  it('/r2/:bucket/objects: upload, list, folders/breadcrumbs, view, download, delete, load more, stats scan', async () => {
    await call('POST', `${base}/r2/buckets`, { teamId: team, bucketName: objBucket })
    const page = await openPage(`/r2/${objBucket}/objects`)
    await expect
      .poll(() => page.locator('tbody').textContent(), { timeout: 15_000 })
      .toContain('Empty here — upload the first object.')
    // R2BucketStats: no sample before a scan
    const stats = page.getByRole('region', { name: 'Bucket statistics' })
    await expect.poll(() => stats.textContent()).toContain('No sample yet')

    // upload a text object into a folder, with custom metadata
    await page.getByRole('button', { name: 'Upload object' }).click()
    let dlg = page.getByRole('dialog').filter({ hasText: 'Upload object' })
    await dlg.getByPlaceholder('notes/hello.txt').fill('docs/readme.txt')
    await dlg.getByLabel('Custom metadata (JSON)').fill('{"owner":"e2e"}')
    await dlg.getByLabel('Text content').fill('read me please')
    await dlg.getByRole('button', { name: 'Upload', exact: true }).click()
    await expect.poll(() => toast(page, 'object docs/readme.txt written').isVisible(), T).toBe(true)
    const put = await cell.waitFor(
      (o) => o.kind === 'R2_PUT' && o.payload.key === 'docs/readme.txt'
    )
    expect(put.payload.customMetadata).toEqual({ owner: 'e2e' })
    expect(put.payload.contentType).toBe('text/plain')
    expect(Buffer.from(String(put.payload.bodyBase64), 'base64').toString()).toBe('read me please')

    // upload a file at the root
    await page.getByRole('button', { name: 'Upload object' }).click()
    dlg = page.getByRole('dialog').filter({ hasText: 'Upload object' })
    await dlg.locator('input[type=file]').setInputFiles({
      name: 'hello.txt',
      mimeType: 'text/plain',
      buffer: Buffer.from('hello from a file'),
    })
    await expect.poll(() => dlg.getByPlaceholder('notes/hello.txt').inputValue()).toBe('hello.txt')
    await dlg.getByRole('button', { name: 'Upload', exact: true }).click()
    await expect.poll(() => toast(page, 'object hello.txt written').isVisible(), T).toBe(true)

    // list: a folder row and an object row
    const tbody = page.locator('tbody')
    const folderLink = tbody.getByRole('link', { name: 'docs/' })
    await expect.poll(() => folderLink.isVisible()).toBe(true)
    const helloRow = tbody.locator('tr', { hasText: 'hello.txt' })
    await expect.poll(() => helloRow.textContent()).toMatch(/hello\.txt\s*17 B\s*text\/plain/)

    // folder navigation + breadcrumbs
    await folderLink.click()
    await page.waitForURL((u) => u.pathname === `/r2/${objBucket}/objects/docs`)
    await expect.poll(() => tbody.textContent()).toContain('readme.txt')
    expect(await tbody.textContent()).not.toContain('hello.txt')
    const crumbs = page.locator('h1 + p')
    await expect.poll(() => crumbs.getByRole('link', { name: 'docs' }).isVisible()).toBe(true)
    await crumbs.getByRole('link', { name: 'root' }).click()
    await page.waitForURL((u) => u.pathname === `/r2/${objBucket}/objects`)
    await expect.poll(() => helloRow.isVisible()).toBe(true)

    // view + download
    await tbody.getByRole('link', { name: 'hello.txt' }).click()
    const viewer = page.getByRole('dialog').filter({ hasText: 'Download' })
    await expect
      .poll(() => viewer.getByLabel('Text preview').textContent())
      .toBe('hello from a file')
    // metadata comes from R2_HEAD; the body is fetched separately for the preview
    await cell.waitFor((o) => o.kind === 'R2_HEAD' && o.payload.key === 'hello.txt')
    const [download] = await Promise.all([
      page.waitForEvent('download'),
      viewer.getByRole('button', { name: 'Download' }).click(),
    ])
    expect(download.suggestedFilename()).toBe('hello.txt')
    expect(readFileSync((await download.path())!, 'utf8')).toBe('hello from a file')
    await viewer.getByRole('button', { name: 'Close' }).click()
    await expect.poll(() => viewer.isVisible()).toBe(false)

    // delete
    await helloRow.getByRole('button', { name: 'Delete' }).click()
    const confirm = page.getByRole('alertdialog')
    await expect.poll(() => confirm.textContent()).toContain('hello.txt')
    await confirm.getByRole('button', { name: 'Delete', exact: true }).click()
    await expect.poll(() => toast(page, 'object hello.txt deleted').isVisible(), T).toBe(true)
    await expect.poll(() => helloRow.count()).toBe(0)
    const bucketId = String((await bucketRow(objBucket))?.bucket_id)
    expect(store.get(bucketId)?.has('hello.txt')).toBe(false)

    // Load more: seed more objects than one LIST page holds
    for (const k of ['a1.txt', 'a2.txt', 'a3.txt', 'a4.txt'])
      store.get(bucketId)!.set(k, { body: Buffer.from(k), contentType: 'text/plain' })
    await page
      .locator('section.card', { has: page.locator('table') })
      .getByRole('button', { name: 'Refresh' })
      .click()
    const more = page.getByRole('button', { name: 'Load more objects' })
    await expect.poll(() => more.isVisible()).toBe(true)
    // first page: a1, a2, a3 (sorted; docs/ sorts after)
    await expect.poll(() => tbody.locator('tr').count()).toBe(3)
    expect(await tbody.textContent()).not.toContain('a4.txt')
    await more.click()
    await expect.poll(() => tbody.textContent()).toContain('a4.txt')
    await expect.poll(() => tbody.getByRole('link', { name: 'docs/' }).isVisible()).toBe(true)
    await expect.poll(() => more.isVisible()).toBe(false)
    const listOps = cell.seen.filter((o) => o.kind === 'R2_LIST' && o.payload.cursor === '3')
    expect(listOps.length).toBeGreaterThanOrEqual(1)

    // R2BucketStats Scan → R2_STATS cell op
    await stats.getByRole('button', { name: 'Scan bucket' }).click()
    await expect
      .poll(() => stats.textContent(), { timeout: 15_000 })
      .toMatch(/5 objects ·\s+38 B\s+·/)
    await cell.waitFor((o) => o.kind === 'R2_STATS')
    expect(await stats.textContent()).toMatch(/Class A [1-9]/)
    // a sampled bucket shows only the sample — never the empty-state line
    expect(await stats.textContent()).not.toContain('No sample yet')
    await page.context().close()
  }, 120_000)

  it('/r2/:bucket/objects: replacement and shrink update only automatic upload keys', async () => {
    const bucket = `keys-${sfx}`
    await call('POST', `${base}/r2/buckets`, { teamId: team, bucketName: bucket })
    const page = await openPage(`/r2/${bucket}/objects`)
    await expect
      .poll(() => page.locator('tbody').textContent(), { timeout: 15_000 })
      .toContain('Empty here')

    await page.getByRole('button', { name: 'Upload object' }).click()
    let dlg = page.getByRole('dialog').filter({ hasText: 'Upload object' })
    const input = dlg.locator('input[type=file]')
    const original = `auto-original-${sfx}.txt`
    const replacement = `auto-replacement-${sfx}.txt`
    await input.setInputFiles({
      name: original,
      mimeType: 'text/plain',
      buffer: Buffer.from('original bytes'),
    })
    await expect.poll(() => dlg.getByPlaceholder('notes/hello.txt').inputValue()).toBe(original)
    await input.setInputFiles({
      name: replacement,
      mimeType: 'text/plain',
      buffer: Buffer.from('replacement bytes'),
    })
    await expect.poll(() => dlg.getByPlaceholder('notes/hello.txt').inputValue()).toBe(replacement)
    const clearedReplacement = `auto-cleared-${sfx}.txt`
    await dlg.getByPlaceholder('notes/hello.txt').fill('')
    await input.setInputFiles({
      name: clearedReplacement,
      mimeType: 'text/plain',
      buffer: Buffer.from('replacement bytes'),
    })
    await expect
      .poll(() => dlg.getByPlaceholder('notes/hello.txt').inputValue())
      .toBe(clearedReplacement)
    await input.setInputFiles({
      name: replacement,
      mimeType: 'text/plain',
      buffer: Buffer.from('replacement bytes'),
    })
    await expect.poll(() => dlg.getByPlaceholder('notes/hello.txt').inputValue()).toBe(replacement)
    await dlg.getByRole('button', { name: 'Upload', exact: true }).click()
    const replacementPut = await cell.waitFor(
      (o) => o.kind === 'R2_PUT' && o.payload.key === replacement
    )
    expect(Buffer.from(String(replacementPut.payload.bodyBase64), 'base64').toString()).toBe(
      'replacement bytes'
    )
    expect(cell.seen.filter((o) => o.kind === 'R2_PUT' && o.payload.key === original)).toHaveLength(
      0
    )
    await expect.poll(() => dlg.count(), T).toBe(0)

    await page.getByRole('button', { name: 'Upload object' }).click()
    dlg = page.getByRole('dialog').filter({ hasText: 'Upload object' })
    const customKey = `custom-${sfx}.txt`
    await dlg.locator('input[type=file]').setInputFiles({
      name: `custom-original-${sfx}.txt`,
      mimeType: 'text/plain',
      buffer: Buffer.from('original bytes'),
    })
    await dlg.getByPlaceholder('notes/hello.txt').fill(customKey)
    await dlg.locator('input[type=file]').setInputFiles({
      name: `custom-replacement-${sfx}.txt`,
      mimeType: 'text/plain',
      buffer: Buffer.from('custom replacement bytes'),
    })
    await expect.poll(() => dlg.getByPlaceholder('notes/hello.txt').inputValue()).toBe(customKey)
    await dlg.getByRole('button', { name: 'Upload', exact: true }).click()
    const customPut = await cell.waitFor((o) => o.kind === 'R2_PUT' && o.payload.key === customKey)
    expect(Buffer.from(String(customPut.payload.bodyBase64), 'base64').toString()).toBe(
      'custom replacement bytes'
    )
    await expect.poll(() => dlg.count(), T).toBe(0)

    await page.getByRole('button', { name: 'Upload object' }).click()
    dlg = page.getByRole('dialog').filter({ hasText: 'Upload object' })
    const shrinkOne = `shrink-one-${sfx}.txt`
    const shrinkTwo = `shrink-two-${sfx}.txt`
    await dlg.locator('input[type=file]').setInputFiles([
      { name: shrinkOne, mimeType: 'text/plain', buffer: Buffer.from('one') },
      { name: shrinkTwo, mimeType: 'text/plain', buffer: Buffer.from('two') },
    ])
    await dlg.getByRole('button', { name: `Remove ${shrinkTwo}` }).click()
    await expect.poll(() => dlg.getByPlaceholder('notes/hello.txt').inputValue()).toBe(shrinkOne)
    await dlg.getByRole('button', { name: 'Cancel' }).click()
    await page.context().close()
  }, 60_000)

  it('/r2/:bucket/objects: retrying a failed batch item never reposts a pending write', async () => {
    const bucket = `retry-${sfx}`
    await call('POST', `${base}/r2/buckets`, { teamId: team, bucketName: bucket })
    const bucketId = String((await bucketRow(bucket))?.bucket_id)
    const page = await openPage(`/r2/${bucket}/objects`)
    await expect
      .poll(() => page.locator('tbody').textContent(), { timeout: 15_000 })
      .toContain('Empty here')

    const one = `one-${sfx}.txt`
    const two = `two-${sfx}.txt`
    let releaseFirst = false
    cell.on('R2_PUT', (op) => {
      if (op.payload.key === one && !releaseFirst) return undefined
      return r2Handlers.R2_PUT(op)
    })
    const postCounts = new Map<string, number>()
    const postSequence: string[] = []
    await page.route(`**${base}/r2/buckets/${bucket}/ops`, async (route) => {
      const request = route.request()
      if (request.method() !== 'POST') return route.continue()
      const body = request.postDataJSON() as {
        kind?: string
        payload?: { key?: unknown }
      }
      const key = body.kind === 'R2_PUT' ? String(body.payload?.key ?? '') : ''
      if (!key) return route.continue()
      postCounts.set(key, (postCounts.get(key) ?? 0) + 1)
      postSequence.push(key)
      if (key === two && postCounts.get(key) === 1) {
        return route.fulfill({
          status: 400,
          contentType: 'application/json',
          body: JSON.stringify({ error: { message: 'test reject' } }),
        })
      }
      return route.continue()
    })

    try {
      await page.getByRole('button', { name: 'Upload object' }).click()
      const dlg = page.getByRole('dialog').filter({ hasText: 'Upload object' })
      await dlg.locator('input[type=file]').setInputFiles([
        { name: one, mimeType: 'text/plain', buffer: Buffer.from('first body') },
        { name: two, mimeType: 'text/plain', buffer: Buffer.from('second body') },
      ])
      const upload = dlg.getByRole('button', { name: 'Upload', exact: true })
      await upload.click()
      await expect.poll(() => dlg.textContent(), { timeout: 25_000 }).toContain('Waiting for cell')
      await expect.poll(() => dlg.textContent(), { timeout: 5_000 }).toContain('test reject')
      expect(postSequence).toEqual([one, two])

      await upload.click()
      await expect.poll(() => postCounts.get(two) ?? 0, { timeout: 10_000 }).toBe(2)
      await expect
        .poll(() => store.get(bucketId)?.get(two)?.body.toString(), { timeout: 10_000 })
        .toBe('second body')
      expect(postCounts.get(one)).toBe(1)
      expect(postSequence).toEqual([one, two, two])

      releaseFirst = true
      await expect
        .poll(() => store.get(bucketId)?.get(one)?.body.toString(), { timeout: 10_000 })
        .toBe('first body')
      await expect
        .poll(() => page.locator('tbody').textContent(), { timeout: 15_000 })
        .toContain(one)
      expect(postCounts.get(one)).toBe(1)
    } finally {
      cell.on('R2_PUT', r2Handlers.R2_PUT)
    }
    await page.context().close()
  }, 60_000)

  it('/r2/:bucket/objects: Refresh reloads the listing after an out-of-band change', async () => {
    const bucket = `refresh-${sfx}`
    await call('POST', `${base}/r2/buckets`, { teamId: team, bucketName: bucket })
    const page = await openPage(`/r2/${bucket}/objects`)
    await expect
      .poll(() => page.locator('tbody').textContent(), { timeout: 15_000 })
      .toContain('Empty here')
    // an object appears out of band (another client, a Worker write): the
    // listing is stale until the operator refreshes it
    const putRes = await api(h.consolePort, 'POST', `${base}/r2/buckets/${bucket}/ops`, {
      kind: 'R2_PUT',
      payload: { key: 'late.txt', body: 'written elsewhere', contentType: 'text/plain' },
    })
    expect(putRes.status).toBeLessThan(300)
    await cell.waitFor((o) => o.kind === 'R2_PUT' && o.payload.key === 'late.txt')
    await expect
      .poll(async () => (await page.locator('tbody').textContent()) ?? '', { timeout: 5_000 })
      .not.toContain('late.txt')
    // the listing has its own Refresh next to Upload, distinct from the stats-card one
    const list = page.locator('section', { has: page.locator('tbody') })
    await list.getByRole('button', { name: 'Refresh' }).click()
    await expect
      .poll(() => page.locator('tbody').textContent(), { timeout: 15_000 })
      .toContain('late.txt')
    await page.context().close()
  }, 60_000)

  it('/r2/:bucket/objects: bucket public access, object public links, and delete bucket', async () => {
    const page = await openPage(`/r2/${objBucket}/objects`)
    await page.context().grantPermissions(['clipboard-read', 'clipboard-write'])

    // Bucket-level actions live beside Upload on the detail page.
    const publicButton = page.getByRole('button', { name: 'Public access', exact: true })
    await expect.poll(() => publicButton.isEnabled()).toBe(true)
    await expect
      .poll(() => page.getByRole('button', { name: 'Delete bucket', exact: true }).isVisible())
      .toBe(true)

    await publicButton.click()
    const publicDlg = page.getByRole('dialog', { name: 'Public access' })
    await publicDlg.getByLabel('Public access').click()
    await publicDlg.getByRole('button', { name: 'Enable public access' }).click()
    await expect.poll(() => toast(page, 'Public access enabled').isVisible(), T).toBe(true)
    const managed = `${objBucket}.workers.example.com`
    await expect.poll(() => publicDlg.textContent()).toContain(managed)
    await publicDlg.getByRole('button', { name: 'Close' }).click()
    await expect.poll(() => publicDlg.isVisible()).toBe(false)

    // The object viewer exposes the complete public URL for every attached domain.
    await page.locator('tbody').getByRole('link', { name: 'a1.txt' }).click()
    const viewer = page.getByRole('dialog').filter({ hasText: 'a1.txt' })
    const url = `https://${managed}/a1.txt`
    const publicLink = viewer.getByRole('link', { name: url })
    await expect.poll(() => publicLink.count()).toBe(1)
    expect(await publicLink.getAttribute('href')).toBe(url)
    expect(await publicLink.getAttribute('target')).toBe('_blank')
    await viewer.getByRole('button', { name: `Copy public URL for ${managed}` }).click()
    // the toast is a fixed label by design — the URL itself is verified through the clipboard, never echoed on screen
    await expect.poll(() => toast(page, 'copied').isVisible(), T).toBe(true)
    await viewer.getByRole('button', { name: 'Close' }).click()

    // Delete is available in place and returns the operator to the bucket list.
    await page.getByRole('button', { name: 'Delete bucket', exact: true }).click()
    const confirm = page.getByRole('alertdialog')
    await expect.poll(() => confirm.textContent()).toContain(`Delete ${objBucket}?`)
    // the bucket name must be typed before the destructive button arms
    const confirmBucket = confirm.getByRole('button', { name: 'Delete bucket', exact: true })
    expect(await confirmBucket.isDisabled()).toBe(true)
    await confirm.getByLabel('Bucket name').fill(objBucket)
    await confirmBucket.click()
    await expect.poll(() => new URL(page.url()).pathname, { timeout: 15_000 }).toBe('/r2')
    await expect.poll(() => toast(page, 'bucket deletion started').isVisible(), T).toBe(true)
    await expect.poll(() => bucketRow(objBucket), T).toBeUndefined()
    await page.context().close()
  }, 60_000)

  // -------------------------------------------------------------------------
  it('/r2/:bucket/objects: folder delete needs typing, a lost response is unknown (never "not deleted"), and a refusal frees a fresh retry', async () => {
    const bucket = `folderdel-${sfx}`
    await call('POST', `${base}/r2/buckets`, { teamId: team, bucketName: bucket })
    const page = await openPage(`/r2/${bucket}/objects`)
    await expect
      .poll(() => page.locator('tbody').textContent(), { timeout: 15_000 })
      .toContain('Empty here')
    const bucketId = String((await bucketRow(bucket))?.bucket_id)
    const seed = (...keys: string[]) => {
      if (!store.has(bucketId)) store.set(bucketId, new Map())
      for (const k of keys)
        store.get(bucketId)!.set(k, { body: Buffer.from(k), contentType: 'text/plain' })
    }
    const inBucket = (prefix: string) =>
      [...(store.get(bucketId)?.keys() ?? [])].filter((k) => k.startsWith(prefix)).length
    const refreshListing = async () => {
      await page
        .locator('section', { has: page.locator('tbody') })
        .getByRole('button', { name: 'Refresh' })
        .click()
    }
    // Error toasts stay until dismissed (by design) and stack bottom-centre
    // over dialog footers; the operator dismisses each acknowledged error
    // before the next dialog action, and so does this test. The recovery
    // banner, not the toast, is the persistent record.
    const dismissErrorToasts = async () => {
      for (;;) {
        const x = page.locator('.toasts .toast.err button.x').first()
        if ((await x.count()) === 0) return
        await x.click()
      }
    }
    // Intercept only R2_DELETE submits: drop-next forwards the request, waits
    // for the real plane answer, then drops that response before the page;
    // refuse-next answers 403 without forwarding anything.
    let mode: 'pass' | 'drop' | 'refuse' = 'pass'
    const droppedStatuses: number[] = []
    await page.route(`**/r2/buckets/${bucket}/ops`, async (route) => {
      const request = route.request()
      let kind: string | undefined
      if (request.method() === 'POST') {
        try {
          kind = (request.postDataJSON() as { kind?: string }).kind
        } catch {
          kind = undefined
        }
      }
      if (kind !== 'R2_DELETE' || mode === 'pass') return route.continue()
      if (mode === 'refuse')
        return route.fulfill({
          status: 403,
          contentType: 'application/json',
          body: JSON.stringify({ error: { code: 'OF_FORBIDDEN', message: 'refused by test' } }),
        })
      const response = await route.fetch()
      droppedStatuses.push(response.status())
      return route.abort('failed')
    })

    // Lost response after acceptance: the cell really deletes, the page must
    // say "unknown", clear its confirmation, and gate the next delete.
    seed('docs/a.txt', 'docs/b.txt', 'docs/c.txt')
    await refreshListing()
    await expect.poll(() => page.locator('tbody').textContent()).toContain('docs/')
    mode = 'drop'
    await rowMenu(page, 'docs/', 'Delete folder…')
    const confirm = page.getByRole('alertdialog')
    await expect.poll(() => confirm.textContent()).toContain('3 objects under')
    const deleteFolder = confirm.getByRole('button', { name: 'Delete folder', exact: true })
    await expect.poll(() => deleteFolder.isDisabled()).toBe(true)
    await confirm.getByLabel('Folder prefix').fill('docs/')
    await expect.poll(() => deleteFolder.isDisabled()).toBe(false)
    await deleteFolder.click()
    await expect.poll(() => droppedStatuses).toHaveLength(1)
    expect(droppedStatuses[0]).toBeLessThan(300)
    await expect.poll(() => inBucket('docs/'), T).toBe(0)
    await expect.poll(() => toast(page, 'outcome unknown').isVisible(), T).toBe(true)
    await expect.poll(() => confirm.isVisible()).toBe(false)
    const banner = page.locator('[role="alert"]', { hasText: 'Delete outcome unresolved.' })
    await expect
      .poll(() => banner.textContent())
      .toContain('0 of 3 confirmed deleted; 3 outcome unknown')
    await dismissErrorToasts()

    // An object recreated under a deleted key must not fall to a stale retry.
    seed('docs/a.txt')
    mode = 'pass'
    await refreshListing()
    await expect.poll(() => page.locator('tbody').textContent()).toContain('docs/')
    await rowMenu(page, 'docs/', 'Delete folder…')
    await expect.poll(() => toast(page, 'still unresolved').isVisible(), T).toBe(true)
    await expect.poll(() => page.getByLabel('Folder prefix').count()).toBe(0)
    expect(inBucket('docs/')).toBe(1)
    await dismissErrorToasts()

    // Reconciling re-lists: fresh scope (1 object), fresh typing, and only
    // the current key is submitted.
    await page.getByRole('button', { name: 'Re-list folder and review' }).click()
    await expect.poll(() => confirm.textContent()).toContain('1 object under')
    await expect.poll(() => deleteFolder.isDisabled()).toBe(true)
    await confirm.getByLabel('Folder prefix').fill('docs/')
    await expect.poll(() => deleteFolder.isDisabled()).toBe(false)
    await deleteFolder.click()
    await expect.poll(() => inBucket('docs/'), T).toBe(0)
    await expect.poll(() => toast(page, 'object docs/a.txt deleted').isVisible(), T).toBe(true)
    await expect.poll(() => banner.count()).toBe(0)

    // Rejection before acceptance: nothing is forwarded, the outcome is
    // known (refused), no recovery gate is raised, and a fresh typed retry
    // from a fresh scan deletes.
    seed('keep/x.txt', 'keep/y.txt')
    await refreshListing()
    await expect.poll(() => page.locator('tbody').textContent()).toContain('keep/')
    mode = 'refuse'
    await rowMenu(page, 'keep/', 'Delete folder…')
    await expect.poll(() => confirm.textContent()).toContain('2 objects under')
    await confirm.getByLabel('Folder prefix').fill('keep/')
    await expect.poll(() => deleteFolder.isDisabled()).toBe(false)
    await deleteFolder.click()
    await expect.poll(() => toast(page, 'refused before acceptance').isVisible(), T).toBe(true)
    await expect.poll(() => confirm.isVisible()).toBe(false)
    await expect.poll(() => banner.count()).toBe(0)
    expect(inBucket('keep/')).toBe(2)
    await dismissErrorToasts()
    mode = 'pass'
    await rowMenu(page, 'keep/', 'Delete folder…')
    await expect.poll(() => confirm.textContent()).toContain('2 objects under')
    await expect.poll(() => deleteFolder.isDisabled()).toBe(true)
    await confirm.getByLabel('Folder prefix').fill('keep/')
    await deleteFolder.click()
    await expect.poll(() => inBucket('keep/'), T).toBe(0)
    await expect.poll(() => toast(page, '2 objects deleted').isVisible(), T).toBe(true)
    await page.context().close()
  }, 180_000)

  // -------------------------------------------------------------------------
  const q1 = `orders-${sfx}`
  const q2 = `emails-${sfx}`
  it('/queues list: create, filter, open, delete', async () => {
    // queue deletion enqueues a of-sql DROP, which the plane only allows on
    // cells that advertise D1 cell-op support (ofSqlDrop.ts)
    await h.pool.query(
      "update plane_cells set capabilities=coalesce(capabilities,'{}'::jsonb)||$1::jsonb where cell_id=$2",
      [JSON.stringify({ d1: true, d1CellOps: true }), cellId]
    )
    const page = await openPage('/queues')
    for (const name of [q1, q2]) {
      await page.getByRole('button', { name: 'Create queue' }).click()
      const dlg = page.getByRole('dialog').filter({ hasText: 'Create queue' })
      await dlg.getByPlaceholder('my-queue').fill(name)
      await dlg.getByRole('button', { name: 'Create', exact: true }).click()
      await expect.poll(() => dlg.isVisible()).toBe(false)
      await expect.poll(() => page.locator('tbody tr', { hasText: name }).count()).toBe(1)
    }
    const queues = (await call('GET', `${base}/queues`)).queues as Record<string, unknown>[]
    expect(queues.filter((q) => [q1, q2].includes(String(q.name))).length).toBe(2)

    // filter
    const filter = page.getByLabel('Filter')
    await filter.fill('orders')
    await expect.poll(() => page.locator('tbody tr').count()).toBe(1)
    expect(await page.locator('tbody').textContent()).toContain(q1)
    await expect.poll(() => page.getByText(/^1 of \d+$/).isVisible()).toBe(true)
    await filter.fill('no-such-queue')
    // A filter with no hits is not the empty state: it offers to clear itself.
    await expect.poll(() => page.locator('tbody').textContent()).toContain('No matches')
    await page.locator('tbody').getByRole('button', { name: 'Clear filters' }).click()
    expect(await filter.inputValue()).toBe('')
    await expect.poll(() => page.locator('tbody tr', { hasText: q1 }).count()).toBe(1)

    // open (row link)
    const q1Row = queues.find((q) => q.name === q1)!
    await page.getByRole('link', { name: q1 }).click()
    await page.waitForURL((u) => u.pathname === `/queues/${q1}`)
    expect(new URL(page.url()).searchParams.get('id')).toBe(q1Row.queue_id)
    await expect.poll(() => page.locator('h1').first().textContent()).toBe(q1)
    await page.goBack({ waitUntil: 'domcontentloaded' })

    // open via the row menu
    await rowMenu(page, q2, 'Open')
    await page.waitForURL((u) => u.pathname === `/queues/${q2}`)
    await expect.poll(() => page.locator('h1').first().textContent()).toBe(q2)
    await page.goto('/queues', { waitUntil: 'domcontentloaded' })

    // delete q2 from the list → DROP op acked by the cell → row removed
    await rowMenu(page, q2, 'Delete')
    const confirm = page.getByRole('alertdialog')
    await expect.poll(() => confirm.textContent()).toContain(`Delete ${q2}?`)
    await confirm.getByRole('button', { name: 'Delete', exact: true }).click()
    await expect.poll(() => toast(page, 'queue deleted').isVisible(), T).toBe(true)
    await cell.waitFor((o) => o.kind === 'DROP' && o.payload.kind === 'queue')
    await expect
      .poll(async () =>
        ((await call('GET', `${base}/queues`)).queues as Record<string, unknown>[]).some(
          (q) => q.name === q2
        )
      )
      .toBe(false)
    await page.reload({ waitUntil: 'domcontentloaded' })
    await expect.poll(() => page.locator('tbody tr', { hasText: q1 }).count()).toBe(1)
    expect(await page.locator('tbody tr', { hasText: q2 }).count()).toBe(0)
    await page.context().close()
  }, 60_000)

  it('/queues/:name: send message (cell op), edit delivery delay, delete queue', async () => {
    const queues = (await call('GET', `${base}/queues`)).queues as Record<string, unknown>[]
    const q = queues.find((x) => x.name === q1)!
    const page = await openPage(`/queues/${q1}?id=${q.queue_id}`)
    await expect.poll(() => page.locator('h1').first().textContent()).toBe(q1)

    // send message → QUEUE_SEND → fake cell DONE
    await page.getByRole('button', { name: 'Send message' }).click()
    const dlg = page.getByRole('dialog').filter({ hasText: `Send message to ${q1}` })
    await dlg.getByPlaceholder('message payload').fill('{"order":42}')
    await dlg.locator('select').selectOption('json')
    await dlg.locator('input[type=number]').fill('7')
    await dlg.getByRole('button', { name: 'Publish' }).click()
    const sendOp = await cell.waitFor((o) => o.kind === 'QUEUE_SEND')
    expect(sendOp.payload.queueId).toBe(q.queue_id)
    expect(sendOp.payload.messages).toEqual([
      { body: Buffer.from('{"order":42}').toString('hex'), contentType: 'json', delaySecs: 7 },
    ])
    // DONE → success toast, dialog closes
    await expect.poll(() => toast(page, 'message sent').isVisible(), T).toBe(true)
    await expect.poll(() => dlg.count()).toBe(0)

    // delivery delay edit → PATCH
    const settings = page.locator('section', { hasText: 'Delivery delay' })
    await expect.poll(() => settings.textContent()).toContain('0 s')
    await settings.getByRole('button', { name: 'Edit' }).click()
    await settings.locator('input[type=number]').fill('15')
    await settings.getByRole('button', { name: 'Save' }).click()
    await expect.poll(() => toast(page, 'delivery delay set to 15s').isVisible(), T).toBe(true)
    await expect.poll(() => settings.textContent()).toContain('15 s')
    expect(
      ((await call('GET', `${base}/queues`)).queues as Record<string, unknown>[]).find(
        (x) => x.name === q1
      )?.delivery_delay_seconds
    ).toBe(15)

    // delete queue → back to /queues, DROP acked, row gone
    await page.getByRole('button', { name: 'Delete queue' }).click()
    const confirm = page.getByRole('alertdialog')
    // type-the-name confirmation gates the destructive button
    expect(await confirm.getByRole('button', { name: 'Delete queue' }).isDisabled()).toBe(true)
    await confirm.getByLabel('Confirm queue name').fill(q1)
    await confirm.getByRole('button', { name: 'Delete queue' }).click()
    await expect.poll(() => new URL(page.url()).pathname).toBe('/queues')
    // deletion is asynchronous (PURGE_PENDING) — the toast says so
    await expect.poll(() => toast(page, `queue ${q1} is being deleted`).isVisible(), T).toBe(true)
    await cell.waitFor(
      (o) => o.kind === 'DROP' && o.payload.kind === 'queue' && o.resourceKey === q.queue_id
    )
    await expect
      .poll(async () =>
        ((await call('GET', `${base}/queues`)).queues as Record<string, unknown>[]).some(
          (x) => x.name === q1
        )
      )
      .toBe(false)
    await page.context().close()
  }, 60_000)

  // -------------------------------------------------------------------------
  it('/queues/:name: HTTP pull consumer — gate, enable/save/disable, pull, ack/retry', async () => {
    // pull ops are answered by the fake cell; the pull result is switchable per phase
    const messages = [
      {
        id: 'msg-1',
        body: 'hello queue',
        lease_id: 'lease-1',
        attempts: 1,
        metadata: { 'CF-Content-Type': 'text' },
      },
      {
        id: 'msg-2',
        body: '{"order":42}',
        lease_id: 'lease-2',
        attempts: 3,
        metadata: { 'CF-Content-Type': 'json' },
      },
    ]
    let pullMessages: typeof messages | [] = messages
    cell.on('QUEUE_HTTP_CONFIG', () => ({ status: 'DONE', result: {} }))
    cell.on('QUEUE_PULL', () => ({ status: 'DONE', result: { messages: pullMessages } }))
    cell.on('QUEUE_ACK', () => ({ status: 'DONE', result: {} }))

    const mainQ = `pull-${sfx}`
    const dlqName = `pull-dlq-${sfx}`
    await call('POST', `${base}/queues`, { teamId: team, name: mainQ })
    const queues = (await call('GET', `${base}/queues`)).queues as Record<string, unknown>[]
    const q = queues.find((x) => x.name === mainQ)!
    expect(q.http_pull).toBe(false)

    const page = await openPage(`/queues/${mainQ}?id=${q.queue_id}`)
    await expect.poll(() => page.locator('h1').first().textContent()).toBe(mainQ)
    const consumer = page.locator('section', { hasText: 'HTTP pull consumer' })

    // initial state: disabled, no pull form
    await expect.poll(() => consumer.textContent()).toContain('disabled')
    expect(await consumer.getByRole('button', { name: 'Enable', exact: true }).isVisible()).toBe(
      true
    )
    expect(await consumer.getByRole('button', { name: 'Pull messages' }).count()).toBe(0)

    // ---- capability gate: the cell has not reported queueHttpPull → honest 409
    await consumer.getByRole('button', { name: 'Enable', exact: true }).click()
    await expect
      .poll(() => toast(page, 'Cell does not support HTTP pull consumers').isVisible())
      .toBe(true)
    await expect.poll(() => consumer.textContent()).toContain('disabled')
    expect(
      (await h.pool.query('select http_pull from plane_queues where queue_id=$1', [q.queue_id]))
        .rows[0].http_pull
    ).toBe(false)

    // grant the capabilities (pull + dead-letter), then Enable goes through
    await h.pool.query(
      "update plane_cells set capabilities=coalesce(capabilities,'{}'::jsonb)||$1::jsonb where cell_id=$2",
      [JSON.stringify({ queueHttpPull: true, queueHttpDlq: true }), cellId]
    )
    await consumer.getByRole('button', { name: 'Enable', exact: true }).click()
    const enableOp = await cell.waitFor((o) => o.kind === 'QUEUE_HTTP_CONFIG')
    expect(enableOp.payload).toMatchObject({
      enabled: true,
      max_retries: 3,
      deadLetterQueueId: null,
      tenantId: team,
      queueId: q.queue_id,
    })
    await expect.poll(() => consumer.textContent()).toContain('enabled')
    await consumer.getByRole('button', { name: 'Pull messages' }).waitFor()

    // ---- save consumer with retries + dead-letter queue; the plane auto-creates the DLQ
    await consumer.getByLabel('Maximum retries').fill('5')
    await consumer.getByLabel('Dead-letter queue').fill(dlqName)
    await consumer.getByRole('button', { name: 'Save consumer' }).click()
    const saveOp = await cell.waitFor(
      (o) => o.kind === 'QUEUE_HTTP_CONFIG' && o.payload.max_retries === 5
    )
    expect(saveOp.payload.enabled).toBe(true)
    expect(saveOp.payload.dead_letter_queue).toBe(dlqName)
    const {
      rows: [dlqRow],
    } = await h.pool.query(
      'select queue_id from plane_queues where team_id=$1 and cluster_id=$2 and name=$3',
      [team, cellId, dlqName]
    )
    expect(dlqRow, 'the plane auto-creates the dead-letter queue').toBeDefined()
    expect(saveOp.payload.deadLetterQueueId).toBe(dlqRow.queue_id)
    await expect
      .poll(
        async () =>
          (
            await h.pool.query(
              'select http_max_retries, http_dead_letter_queue from plane_queues where queue_id=$1',
              [q.queue_id]
            )
          ).rows[0].http_max_retries
      )
      .toBe(5)

    // ---- pull two messages with explicit batch/visibility parameters.
    // Let the save (and its background refresh) settle first, and confirm both
    // inputs hold the typed values before submitting: a fill racing that
    // re-render occasionally left visibility at its 30 s default (flaky CI).
    await expect
      .poll(() => consumer.getByRole('button', { name: 'Save consumer' }).isEnabled())
      .toBe(true)
    const batchInput = consumer.getByLabel('Batch size')
    const visibilityInput = consumer.getByLabel('Visibility timeout (seconds)')
    await expect
      .poll(async () => {
        if ((await batchInput.inputValue()) !== '2') await batchInput.fill('2')
        if ((await visibilityInput.inputValue()) !== '45') await visibilityInput.fill('45')
        return [await batchInput.inputValue(), await visibilityInput.inputValue()]
      })
      .toEqual(['2', '45'])
    await consumer.getByRole('button', { name: 'Pull messages' }).click()
    const pullOp = await cell.waitFor((o) => o.kind === 'QUEUE_PULL')
    expect(pullOp.payload).toMatchObject({
      batch_size: 2,
      visibility_timeout_ms: 45000,
      tenantId: team,
      queueId: q.queue_id,
    })
    // message cards are div.card nested inside the section.card container
    const card = (body: string) => consumer.locator('div.card', { hasText: body })
    await expect
      .poll(() => consumer.locator('div.card', { hasText: 'hello queue' }).count())
      .toBe(1)
    await expect
      .poll(() => consumer.locator('div.card', { hasText: '"order": 42' }).count())
      .toBe(1)
    expect(await consumer.textContent()).toContain('1 attempts')
    expect(await consumer.textContent()).toContain('3 attempts')
    // a non-empty pull disables further pulls until the batch is settled (or cleared)
    expect(await consumer.getByRole('button', { name: 'Pull messages' }).isDisabled()).toBe(true)
    expect(await consumer.textContent()).toMatch(/lease \d+ s/)

    // ---- acknowledge the first message
    await card('hello queue').getByRole('button', { name: 'Acknowledge' }).click()
    const ackOp = await cell.waitFor(
      (o) => o.kind === 'QUEUE_ACK' && (o.payload.acks as unknown[]).length > 0
    )
    expect(ackOp.payload).toMatchObject({ acks: [{ lease_id: 'lease-1' }], queueId: q.queue_id })
    await expect
      .poll(() => consumer.locator('div.card', { hasText: 'hello queue' }).count())
      .toBe(0)
    expect(await consumer.locator('div.card', { hasText: '"order": 42' }).count()).toBe(1)

    // ---- retry the second with an explicit delay
    await consumer.getByLabel('Retry delay (seconds)').fill('30')
    await card('"order": 42').getByRole('button', { name: 'Retry' }).click()
    const retryOp = await cell.waitFor(
      (o) => o.kind === 'QUEUE_ACK' && (o.payload.retries as unknown[]).length > 0
    )
    expect(retryOp.payload).toMatchObject({
      retries: [{ lease_id: 'lease-2', delay_seconds: 30 }],
    })
    await expect
      .poll(() => consumer.locator('div.card', { hasText: '"order": 42' }).count())
      .toBe(0)

    // ---- empty pull reports honestly instead of rendering nothing
    pullMessages = []
    await consumer.getByRole('button', { name: 'Pull messages' }).click()
    await expect
      .poll(() => consumer.getByRole('status').textContent())
      .toBe('No messages available')

    // ---- disable: the pull form disappears and the row flips back
    await consumer.getByRole('button', { name: 'Disable', exact: true }).click()
    const disableOp = await cell.waitFor(
      (o) => o.kind === 'QUEUE_HTTP_CONFIG' && o.payload.enabled === false
    )
    expect(disableOp.payload.queueId).toBe(q.queue_id)
    await expect.poll(() => consumer.textContent()).toContain('disabled')
    await expect.poll(() => consumer.getByRole('button', { name: 'Pull messages' }).count()).toBe(0)
    expect(
      (await h.pool.query('select http_pull from plane_queues where queue_id=$1', [q.queue_id]))
        .rows[0].http_pull
    ).toBe(false)
    await page.context().close()
  }, 60_000)

  // -------------------------------------------------------------------------
  it('/hyperdrive: create, filter, edit connection, delete', async () => {
    const page = await openPage('/hyperdrive')
    const hd1 = `shopdb-${sfx}`
    const hd2 = `analytics-${sfx}`
    // hd1: credentials embedded in the URI are split out of the origin
    await page.getByRole('button', { name: 'Create config' }).click()
    let dlg = page.getByRole('dialog').filter({ hasText: 'Create config' })
    await dlg.getByPlaceholder('config name').fill(hd1)
    await dlg
      .getByPlaceholder('postgres://user:pass@host:5432/dbname')
      .fill('postgres://app:s3cret@db.example.com:5432/shop')
    await dlg.getByRole('button', { name: 'Create', exact: true }).click()
    await expect.poll(() => toast(page, 'config created').isVisible(), T).toBe(true)
    await expect.poll(() => dlg.isVisible()).toBe(false)
    // hd2: credentials in the separate fields
    await page.getByRole('button', { name: 'Create config' }).click()
    dlg = page.getByRole('dialog').filter({ hasText: 'Create config' })
    await dlg.getByPlaceholder('config name').fill(hd2)
    await dlg
      .getByPlaceholder('postgres://user:pass@host:5432/dbname')
      .fill('postgres://warehouse.example.com:5432/events')
    await dlg.getByLabel('Username').fill('reader')
    await dlg.getByLabel('Password', { exact: true }).fill('pw')
    await dlg.getByRole('button', { name: 'Create', exact: true }).click()
    await expect.poll(() => page.locator('tbody tr', { hasText: hd2 }).count()).toBe(1)

    const row1 = page.locator('tbody tr', { hasText: hd1 })
    await expect.poll(() => row1.textContent()).toContain('configured')
    expect(await row1.textContent()).not.toContain('s3cret')
    const {
      rows: [db1],
    } = await h.pool.query(
      'select origin, credential_user, credential_version from plane_hyperdrives where name=$1',
      [hd1]
    )
    expect(db1.origin).toBe('postgres://db.example.com:5432/shop')
    expect(db1.credential_user).toBe('app')

    // filter
    await page.getByLabel('Filter').fill('analytics')
    await expect.poll(() => page.locator('tbody tr').count()).toBe(1)
    expect(await page.locator('tbody').textContent()).toContain(hd2)
    await expect.poll(() => page.getByText('1 of 2').isVisible()).toBe(true)
    await page.getByLabel('Filter').fill('')
    await expect.poll(() => page.locator('tbody tr').count()).toBe(2)

    // edit connection: the whole URL replaces origin + credentials
    await rowMenu(page, hd1, 'Edit connection')
    const rot = page.getByRole('dialog').filter({ hasText: `Edit connection · ${hd1}` })
    await fillConnection(rot, {
      host: 'db2.example.com',
      port: '6543',
      database: 'app2',
      user: 'app2',
      password: 'n3w-pass',
    })
    await rot.getByRole('button', { name: 'Save connection' }).click()
    await expect.poll(() => toast(page, 'Connection updated').isVisible(), T).toBe(true)
    await expect.poll(() => rot.isVisible()).toBe(false)
    const {
      rows: [db1b],
    } = await h.pool.query(
      'select origin, credential_user, credential_version from plane_hyperdrives where name=$1',
      [hd1]
    )
    expect(db1b.origin).toBe('postgres://db2.example.com:6543/app2')
    expect(db1b.credential_user).toBe('app2')
    expect(Number(db1b.credential_version)).toBe(Number(db1.credential_version) + 1)

    // delete
    await rowMenu(page, hd1, 'Delete')
    const confirm = page.getByRole('alertdialog')
    await expect.poll(() => confirm.textContent()).toContain(`Delete ${hd1}?`)
    await confirm.getByRole('button', { name: 'Delete', exact: true }).click()
    await expect.poll(() => toast(page, 'config deleted').isVisible(), T).toBe(true)
    await expect.poll(() => row1.count()).toBe(0)
    const left = (await call('GET', `${base}/hyperdrive`)).hyperdrives as Record<string, unknown>[]
    expect(left.map((x) => x.name)).toEqual([hd2])

    // detail page: Deploy to Worker creates a bound starter and opens it
    const detail = await openPage(`/hyperdrive/${hd2}`)
    await detail.getByRole('button', { name: 'Deploy to Worker' }).click()
    const dep = detail.getByRole('dialog').filter({ hasText: `Deploy to Worker · ${hd2}` })
    const workerName = `hdw-${sfx}`
    await dep.getByLabel('Worker name').fill(workerName)
    await dep.getByRole('button', { name: 'Deploy', exact: true }).click()
    await expect
      .poll(() => new URL(detail.url()).pathname, { timeout: 15_000 })
      .toContain(workerName)
    const {
      rows: [bound],
    } = await h.pool.query(
      `select v.row->'bindings' as bindings
         from plane_workers w join plane_versions v on v.version_id=w.active_version_id
        where w.name=$1`,
      [workerName]
    )
    const hdId = left[0]!.hyperdrive_id as string
    expect(bound.bindings).toContainEqual(
      expect.objectContaining({ type: 'HYPERDRIVE', resourceId: `ofdb:${hdId}` })
    )
    await detail.context().close()
    await page.context().close()
  }, 60_000)

  // -------------------------------------------------------------------------
  it('/hyperdrive/:name detail: snippets, credential banner, bound workers, edit/delete from detail', async () => {
    // the plane allows creating a config without credentials — the console
    // create form demands them, but rotated-out or api-seeded configs exist,
    // and the detail page must surface that state honestly
    const nocred = `nocred-${sfx}`
    await call('POST', `${base}/hyperdrive`, {
      teamId: team,
      name: nocred,
      origin: 'postgres://db.example.com:5432/shop',
    })
    const list = (await call('GET', `${base}/hyperdrive`)).hyperdrives as Record<string, unknown>[]
    const nc = list.find((x) => x.name === nocred)!
    expect(nc.credentialConfigured).toBe(false)

    const page = await openPage(`/hyperdrive/${nocred}?id=${nc.hyperdrive_id}`, { clipboard: true })
    await expect.poll(() => page.locator('h1').first().textContent()).toBe(nocred)

    // ---- credential-missing banner → Set connection → configured
    const banner = page.locator('.bn', { hasText: 'No database credentials are stored' })
    await banner.waitFor()
    await banner.getByRole('button', { name: 'Set connection' }).click()
    let conn = page.getByRole('dialog').filter({ hasText: `Edit connection · ${nocred}` })
    // the dialog prefills host/port/database from the stored origin; the
    // credentials are write-only and always re-entered
    expect(await conn.getByLabel('Host').inputValue()).toBe('db.example.com')
    await fillConnection(conn, { user: 'app', password: 's3cret' })
    await conn.getByRole('button', { name: 'Save connection' }).click()
    await expect.poll(() => toast(page, 'Connection updated').isVisible(), T).toBe(true)
    await expect.poll(() => banner.count()).toBe(0)
    const {
      rows: [cred],
    } = await h.pool.query(
      'select credential_user, credential_version from plane_hyperdrives where hyperdrive_id=$1',
      [nc.hyperdrive_id]
    )
    // credential_version starts at the schema default 1 even for credential-less configs;
    // postgres returns bigint as a string
    expect(cred.credential_user).toBe('app')
    expect(Number(cred.credential_version)).toBe(2)

    // ---- copy snippets put the binding TOML and starter code on the clipboard
    const bindingName = nocred.toUpperCase().replace(/[^A-Z0-9]/g, '_')
    const snippet = (title: string) => page.locator('.hd-snip', { hasText: title })
    await snippet('wrangler.toml').getByRole('button', { name: 'Copy' }).click()
    await expect
      .poll(() => snippet('wrangler.toml').getByRole('button', { name: 'Copied' }).isVisible())
      .toBe(true)
    const clipToml = await page.evaluate(() => navigator.clipboard.readText())
    expect(clipToml).toContain('[[hyperdrive]]')
    expect(clipToml).toContain(`binding = "${bindingName}"`)
    // the of CLI resolves database_tenant (config name or id); it ignores `id`
    expect(clipToml).toContain(`database_tenant = "${nocred}"`)
    expect(clipToml).not.toMatch(/^id\s*=/m)
    await snippet('src/index.js').getByRole('button', { name: 'Copy' }).click()
    await expect
      .poll(() => snippet('src/index.js').getByRole('button', { name: 'Copied' }).isVisible())
      .toBe(true)
    const clipCode = await page.evaluate(() => navigator.clipboard.readText())
    expect(clipCode).toContain(`env.${bindingName}.connectionString`)

    // ---- edit connection from the detail page (the list row-menu is not the only entry)
    await page.getByRole('button', { name: 'Edit connection' }).first().click()
    conn = page.getByRole('dialog').filter({ hasText: `Edit connection · ${nocred}` })
    await fillConnection(conn, {
      host: 'db2.example.com',
      port: '6543',
      database: 'shop2',
      user: 'app2',
      password: 'n3w',
    })
    await conn.getByRole('button', { name: 'Save connection' }).click()
    await expect.poll(() => toast(page, 'Connection updated').isVisible(), T).toBe(true)
    // the save is applied through the cell op pipeline — poll the row
    let conn2: Record<string, unknown> = {}
    await expect
      .poll(async () => {
        const {
          rows: [row],
        } = await h.pool.query(
          'select origin, credential_user, credential_version from plane_hyperdrives where hyperdrive_id=$1',
          [nc.hyperdrive_id]
        )
        conn2 = row
        return row?.origin
      }, T)
      .toBe('postgres://db2.example.com:6543/shop2')
    expect(conn2).toMatchObject({ credential_user: 'app2' })
    expect(Number(conn2.credential_version)).toBe(3)
    // the origin card re-renders the parsed target
    await expect
      .poll(() => page.locator('.card', { hasText: 'Origin database' }).textContent())
      .toContain('db2.example.com')

    // ---- bound workers table: a worker deployed with the binding shows up linked + active
    const bw = `hdwd-${sfx}`
    const { binding } = (await call(
      'GET',
      `${base}/hyperdrive/${encodeURIComponent(nc.hyperdrive_id)}/binding`
    )) as never as { binding: { resourceId: string } }
    await call('POST', `${base}/workers`, { teamId: team, name: bw })
    await call('POST', `${base}/teams/${team}/workers/${bw}/deploy-source`, {
      baseVersionId: null,
      compatibilityDate: '2025-01-01',
      mainModule: 'index.js',
      modules: [
        {
          name: 'index.js',
          type: 'esModule',
          text: 'export default {fetch(){return new Response("ok")}}',
        },
      ],
      bindings: [{ name: bindingName, type: 'HYPERDRIVE', resourceId: binding.resourceId }],
      activate: true,
      publish: true,
    })
    await page.reload({ waitUntil: 'domcontentloaded' })
    await page.getByRole('main').first().waitFor()
    const bwTable = page.locator('table', { hasText: 'Binding' })
    const bwRow = bwTable.locator('tbody tr', { hasText: bw })
    await bwRow.waitFor()
    expect(await bwRow.textContent()).toContain(bindingName)
    expect(await bwRow.textContent()).toContain('active')
    // the delete confirm refuses while versions still bind the config and lists them
    await page.getByRole('button', { name: 'Delete', exact: true }).first().click()
    const delDlg = page.getByRole('alertdialog')
    await expect.poll(() => delDlg.textContent()).toContain("can't be deleted while")
    expect(await delDlg.textContent()).toContain(bw)
    expect(await delDlg.getByRole('button', { name: 'Delete', exact: true }).isDisabled()).toBe(
      true
    )
    await delDlg.getByRole('button', { name: 'Cancel' }).click()
    await page.context().close()

    // ---- delete from the detail page: unbound config redirects to the list, row gone
    const delme = `delme-${sfx}`
    await call('POST', `${base}/hyperdrive`, {
      teamId: team,
      name: delme,
      origin: 'postgres://db.example.com:5432/shop',
      credentials: { user: 'u', password: 'p' },
    })
    const list2 = (await call('GET', `${base}/hyperdrive`)).hyperdrives as Record<string, unknown>[]
    const dm = list2.find((x) => x.name === delme)!
    const del = await openPage(`/hyperdrive/${delme}?id=${dm.hyperdrive_id}`)
    await expect.poll(() => del.locator('h1').first().textContent()).toBe(delme)
    await del.getByRole('button', { name: 'Delete', exact: true }).first().click()
    const confirm = del.getByRole('alertdialog')
    await expect.poll(() => confirm.textContent()).toContain('No Worker binds this config')
    await confirm.getByRole('button', { name: 'Delete', exact: true }).click()
    await expect.poll(() => new URL(del.url()).pathname).toBe('/hyperdrive')
    await expect.poll(() => toast(del, `config ${delme} deleted`).isVisible(), T).toBe(true)
    await expect
      .poll(async () =>
        ((await call('GET', `${base}/hyperdrive`)).hyperdrives as Record<string, unknown>[]).some(
          (x) => x.name === delme
        )
      )
      .toBe(false)
    await del.context().close()

    // ---- not-found state navigates back
    const nf = await openPage(`/hyperdrive/nope-${sfx}`)
    await expect.poll(() => nf.locator('h1').first().textContent()).toBe('Config not found')
    await nf.getByRole('link', { name: '← Back to Hyperdrive' }).click()
    await expect.poll(() => new URL(nf.url()).pathname).toBe('/hyperdrive')
    await nf.context().close()

    // ---- same name in two teams without ?id: the page refuses to guess
    const shared = `shared-${sfx}`
    await call('POST', `${base}/hyperdrive`, {
      teamId: team,
      name: shared,
      origin: 'postgres://a.example.com:5432/x',
      credentials: { user: 'u', password: 'p' },
    })
    await call('POST', '/api/v1/teams', { teamId: `${team}-b`, name: 'SQ B' })
    await call('POST', `${base}/hyperdrive`, {
      teamId: `${team}-b`,
      name: shared,
      origin: 'postgres://b.example.com:5432/y',
      credentials: { user: 'u', password: 'p' },
    })
    const amb = await openPage(`/hyperdrive/${shared}`)
    await expect
      .poll(() => amb.getByRole('alert').textContent())
      .toContain('Several teams have a config with this name')
    await amb.context().close()
  }, 90_000)
})
