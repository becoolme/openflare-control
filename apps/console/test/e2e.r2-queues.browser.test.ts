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
import { api, bootHarness, PASSWORD, type Harness } from './harness.js'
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
      [JSON.stringify({ r2: true }), cellId]
    )
    cell = await startFakeCell(h, cellId, {
      ...r2Handlers,
      R2_PROXY_PROBE: (op) => probeReply(op),
      R2_PROXY_DETACH: () => ({ status: 'DONE', result: { emptyUploads: true } }),
      QUEUE_SEND: () => ({ status: 'DONE', result: { published: 1 } }),
      DROP: () => ({ status: 'DONE', result: { success: true } }),
    })
  }, 60_000)

  afterAll(async () => {
    for (const c of contexts) await c.close().catch(() => undefined)
    await browser?.close()
    await cell?.stop()
    await h?.close()
  })

  async function openPage(path: string): Promise<Page> {
    const ctx = await browser.newContext({
      httpCredentials: { username: 'admin', password: PASSWORD },
      baseURL: `http://127.0.0.1:${h.consolePort}`,
      acceptDownloads: true,
    })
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
  async function rowMenu(page: Page, rowText: string, item: string) {
    const row = page.locator('tbody tr', { hasText: rowText }).first()
    await row.getByRole('button', { name: 'More' }).click()
    await page.getByRole('menuitem', { name: item, exact: true }).click()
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
    await expect.poll(() => toast(page, 'bucket created').isVisible()).toBe(true)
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
    await expect.poll(() => toast(page, 'Connection test queued').isVisible()).toBe(true)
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

    await toggle.check()
    await expect.poll(() => toast(page, 'Public access enabled').isVisible()).toBe(true)
    const managed = `${pubName}.workers.example.com`
    await expect.poll(() => dlg.textContent()).toContain(managed)
    expect(await toggle.isChecked()).toBe(true)
    expect((await bucketRow(pubName))?.public_access).toBe(true)

    const custom = `files-${sfx}.example.org`
    await dlg.getByPlaceholder('Automatic hostname').fill(custom)
    await dlg.getByRole('button', { name: 'Add', exact: true }).click()
    await expect.poll(() => toast(page, 'Domain attached').isVisible()).toBe(true)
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
    await expect.poll(() => toast(page, 'Domain removed').isVisible()).toBe(true)
    await expect.poll(() => dlg.textContent()).not.toContain(custom)
    expect((await bucketRow(pubName))?.domains).toEqual([managed])

    await toggle.uncheck()
    await expect.poll(() => toast(page, 'Public access disabled').isVisible()).toBe(true)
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
    await expect.poll(() => toast(page, 'Bucket deleted').isVisible()).toBe(true)
    await expect.poll(() => page.locator('tbody tr', { hasText: pubName }).count()).toBe(0)
    expect(await bucketRow(pubName)).toBeUndefined()

    // Detach: the remote-backed bucket asks the cell to verify no unfinished
    // uploads before retiring the row.
    await rowMenu(page, remoteName, 'Detach')
    await expect.poll(() => confirm.textContent()).toContain(`Detach ${remoteName}?`)
    await expect.poll(() => confirm.textContent()).toContain('keep the remote objects')
    await confirm.getByRole('button', { name: 'Detach', exact: true }).click()
    await expect.poll(() => toast(page, 'Detach requested').isVisible()).toBe(true)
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
    await expect.poll(() => toast(page, 'object docs/readme.txt written').isVisible()).toBe(true)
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
    await expect.poll(() => toast(page, 'object hello.txt written').isVisible()).toBe(true)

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
    await expect.poll(() => toast(page, 'object hello.txt deleted').isVisible()).toBe(true)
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
      .toMatch(/5 objects ·\s+38 B ·/)
    await cell.waitFor((o) => o.kind === 'R2_STATS')
    expect(await stats.textContent()).toMatch(/Class A [1-9]/)
    await page.context().close()
  }, 120_000)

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
    await publicDlg.getByLabel('Public access').check()
    await expect.poll(() => toast(page, 'Public access enabled').isVisible()).toBe(true)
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
    await expect.poll(() => toast(page, `copied ${url}`).isVisible()).toBe(true)
    await viewer.getByRole('button', { name: 'Close' }).click()

    // Delete is available in place and returns the operator to the bucket list.
    await page.getByRole('button', { name: 'Delete bucket', exact: true }).click()
    const confirm = page.getByRole('alertdialog')
    await expect.poll(() => confirm.textContent()).toContain(`Delete ${objBucket}?`)
    await confirm.getByRole('button', { name: 'Delete bucket', exact: true }).click()
    await expect.poll(() => new URL(page.url()).pathname, { timeout: 15_000 }).toBe('/r2')
    await expect.poll(() => toast(page, 'Bucket deleted').isVisible()).toBe(true)
    expect(await bucketRow(objBucket)).toBeUndefined()
    await page.context().close()
  }, 60_000)

  // -------------------------------------------------------------------------
  const q1 = `orders-${sfx}`
  const q2 = `emails-${sfx}`
  it('/queues list: create, filter, open, delete', async () => {
    // queue deletion enqueues a vrt-sql DROP, which the plane only allows on
    // cells that advertise D1 cell-op support (vrtSqlDrop.ts)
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
    await expect.poll(() => page.locator('tbody').textContent()).toContain('No queues')
    await filter.fill('')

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
    await expect.poll(() => toast(page, 'queue deleted').isVisible()).toBe(true)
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
    const status = page.locator('p[role=status]')
    await expect.poll(() => status.textContent(), { timeout: 15_000 }).toBe(`DONE · ${sendOp.id}`)

    // delivery delay edit → PATCH
    const settings = page.locator('section', { hasText: 'Delivery delay' })
    await expect.poll(() => settings.textContent()).toContain('0s')
    await settings.getByRole('button', { name: 'Edit' }).click()
    await settings.locator('input[type=number]').fill('15')
    await settings.getByRole('button', { name: 'Save' }).click()
    await expect.poll(() => toast(page, 'delivery delay set to 15s').isVisible()).toBe(true)
    await expect.poll(() => settings.textContent()).toContain('15s')
    expect(
      ((await call('GET', `${base}/queues`)).queues as Record<string, unknown>[]).find(
        (x) => x.name === q1
      )?.delivery_delay_seconds
    ).toBe(15)

    // delete queue → back to /queues, DROP acked, row gone
    await page.getByRole('button', { name: 'Delete queue' }).click()
    const confirm = page.getByRole('alertdialog')
    await confirm.getByRole('button', { name: 'Delete queue' }).click()
    await expect.poll(() => new URL(page.url()).pathname).toBe('/queues')
    await expect.poll(() => toast(page, `queue ${q1} deleted`).isVisible()).toBe(true)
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
      .fill('postgres://app:s3cret@db.internal:5432/shop')
    await dlg.getByRole('button', { name: 'Create', exact: true }).click()
    await expect.poll(() => toast(page, 'config created').isVisible()).toBe(true)
    await expect.poll(() => dlg.isVisible()).toBe(false)
    // hd2: credentials in the separate fields
    await page.getByRole('button', { name: 'Create config' }).click()
    dlg = page.getByRole('dialog').filter({ hasText: 'Create config' })
    await dlg.getByPlaceholder('config name').fill(hd2)
    await dlg
      .getByPlaceholder('postgres://user:pass@host:5432/dbname')
      .fill('postgres://warehouse.internal:5432/events')
    await dlg.getByLabel('Username').fill('reader')
    await dlg.getByLabel('Password').fill('pw')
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
    expect(db1.origin).toBe('postgres://db.internal:5432/shop')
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
    await rot.getByLabel('Connection URL').fill('postgres://app2:n3w-pass@db2.internal:6543/app2')
    await rot.getByRole('button', { name: 'Save connection' }).click()
    await expect.poll(() => toast(page, 'Connection updated').isVisible()).toBe(true)
    await expect.poll(() => rot.isVisible()).toBe(false)
    const {
      rows: [db1b],
    } = await h.pool.query(
      'select origin, credential_user, credential_version from plane_hyperdrives where name=$1',
      [hd1]
    )
    expect(db1b.origin).toBe('postgres://db2.internal:6543/app2')
    expect(db1b.credential_user).toBe('app2')
    expect(Number(db1b.credential_version)).toBe(Number(db1.credential_version) + 1)

    // delete
    await rowMenu(page, hd1, 'Delete')
    const confirm = page.getByRole('alertdialog')
    await expect.poll(() => confirm.textContent()).toContain(`Delete ${hd1}?`)
    await confirm.getByRole('button', { name: 'Delete', exact: true }).click()
    await expect.poll(() => toast(page, 'config deleted').isVisible()).toBe(true)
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
      expect.objectContaining({ type: 'HYPERDRIVE', resourceId: `vrtdb:${hdId}` })
    )
    await detail.context().close()
    await page.context().close()
  }, 60_000)
})
