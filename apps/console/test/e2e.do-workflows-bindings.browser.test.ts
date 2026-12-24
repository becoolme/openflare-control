// @vitest-environment node
/**
 * Browser e2e for Durable Objects, DO alarms, Workflows (list, settings
 * dialog, instance detail driven through a fake cell), the binding-resources
 * page (Vectorize, K2, Secrets Store, Flagship) and ResourceMetricHistory for
 * the d1/do/workflow/r2 kinds. Real plane + real console server + Chromium.
 * The only stand-in is the fake cell (test/fakeCell.ts), which answers the
 * cell ops the plane queues.
 */
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { chromium, type Browser, type BrowserContextOptions, type Page } from 'playwright'
import {
  adminCookie,
  api,
  bootHarness,
  seedResourceSample,
  type Harness,
  signedInContext,
} from './harness.js'
import { startFakeCell, type FakeCell } from './fakeCell.js'
// @ts-expect-error -- plane has no exported types entrypoint for its src
import { createSecretsCipher } from '../../plane/src/secretsCipher.js'
// @ts-expect-error -- plane has no exported types entrypoint for its src
import { secretContexts } from '../../plane/src/secretContexts.js'

const run =
  !!process.env.DATABASE_URL && existsSync(join(process.cwd(), '.output/public/index.html'))

describe.skipIf(!run)('console browser e2e: durable objects, workflows, binding resources', () => {
  let h: Harness
  let browser: Browser
  let cell: FakeCell
  const suffix = Math.random().toString(16).slice(2, 8)
  const cellId = `dwb-${suffix}`
  const team = `acme-${suffix}`
  const shop = 'shop'
  const ledger = 'ledger'
  const shopId = `${team}:${shop}`
  const ledgerId = `${team}:${ledger}`
  const base = `/api/v1/cells/${cellId}`
  const teamBase = `${base}/teams/${team}`
  const shopPath = `${teamBase}/workers/${shop}`
  const d1Name = 'hist-db'
  const bucketName = 'hist-bucket'
  /** fake engine state: instanceId -> status */
  const instances = new Map<string, string>()
  let instanceSeq = 0
  const createWorkflowInstance = () => {
    const id = `inst-${++instanceSeq}`
    instances.set(id, 'queued')
    return { status: 'DONE' as const, result: { instanceId: id, status: 'queued' } }
  }

  async function create(path: string, body: unknown, status = 300) {
    const res = await api(h.consolePort, 'POST', path, body)
    expect(res.status, path + ': ' + JSON.stringify(res.body)).toBeLessThan(status)
    return res.body.data as unknown as Record<string, unknown>
  }
  async function rawFetch(
    method: string,
    path: string,
    body: unknown,
    headers: Record<string, string>
  ) {
    const res = await fetch(`http://127.0.0.1:${h.consolePort}${path}`, {
      method,
      headers: {
        cookie: await adminCookie(h.consolePort),
        'x-openflare-console-request': '1',
        'content-type': 'application/json',
        ...headers,
      },
      body: JSON.stringify(body),
    })
    const text = await res.text()
    expect(res.ok, `${method} ${path}: ${text}`).toBe(true)
    return JSON.parse(text) as { data: Record<string, unknown> }
  }
  async function createWorkflow(name: string, className: string) {
    await rawFetch(
      'POST',
      shopPath + '/workflows',
      { name, className, binding: name.replace(/-/g, '_') },
      { 'if-none-match': '*' }
    )
  }
  async function q<T = Record<string, unknown>>(sql: string, params: unknown[] = []): Promise<T[]> {
    return (await h.pool.query(sql, params)).rows as T[]
  }

  beforeAll(async () => {
    h = await bootHarness()
    browser = await chromium.launch()
    await create('/api/v1/cells', { cellId })
    await create('/api/v1/teams', { teamId: team, name: 'Acme' })
    await h.pool.query(
      "update plane_cells set capabilities=coalesce(capabilities,'{}'::jsonb)||$1::jsonb where cell_id=$2",
      [
        JSON.stringify({
          workflows: true,
          workflowsCrossWorker: true,
          secretsStore: true,
          flagship: true,
          storagePurge: true,
          vectorizePurge: true,
          d1: true,
          d1CellOps: true,
          r2: true,
        }),
        cellId,
      ]
    )
    for (const [name, cls] of [
      [shop, 'Cart'],
      [ledger, 'Ledger'],
    ] as const) {
      await create(`${base}/workers`, { teamId: team, name })
      await create(`${teamBase}/workers/${name}/durable-object-classes`, {
        className: cls,
        enableSql: true,
      })
      await create(`${teamBase}/workers/${name}/deploy-source`, {
        modules: [
          {
            name: 'main.js',
            type: 'esModule',
            text: 'export default{fetch(){return new Response("ok")}}',
          },
        ],
      })
    }
    await create(`${base}/d1/databases`, { teamId: team, name: d1Name })
    await create(`${base}/r2/buckets`, { teamId: team, bucketName })
    await createWorkflow('order-flow', 'OrderFlow')
    await createWorkflow('temp-flow', 'TempFlow')

    cell = await startFakeCell(h, cellId, {
      WF_CREATE: createWorkflowInstance,
      WF_GET: (op) => {
        const id = String(op.payload.instanceId)
        if (!instances.has(id)) return { status: 'FAILED', error: 'instance not found' }
        return {
          status: 'DONE',
          result: { instanceId: id, status: instances.get(id), output: null },
        }
      },
      WF_ACTION: (op) => {
        const id = String(op.payload.instanceId)
        const next = (
          {
            pause: 'paused',
            resume: 'running',
            restart: 'queued',
            terminate: 'terminated',
          } as Record<string, string>
        )[String(op.payload.action)]
        if (!next || !instances.has(id)) return { status: 'FAILED', error: 'bad action' }
        instances.set(id, next)
        return { status: 'DONE', result: { instanceId: id, status: next } }
      },
      WF_EVENT: () => ({ status: 'DONE', result: { delivered: true } }),
      STORAGE_PURGE: () => ({ status: 'DONE', result: { complete: true } }),
      DROP: () => ({ status: 'DONE', result: { success: true } }),
      R2_LIST: () => ({ status: 'DONE', result: { objects: [], prefixes: [], truncated: false } }),
      R2_STATS: () => ({
        status: 'DONE',
        result: { objects: 7, sizeBytes: 2048, truncated: false, sampledAtMs: Date.now() },
      }),
    })
  }, 60_000)

  afterAll(async () => {
    await browser?.close()
    await cell?.stop()
    await h?.close()
  })

  async function openPage(
    path: string,
    beforeOpen?: (page: Page) => Promise<void>,
    contextOptions: BrowserContextOptions = {}
  ): Promise<Page> {
    const ctx = await signedInContext(browser, h.consolePort, contextOptions)
    const page = await ctx.newPage()
    if (beforeOpen) await beforeOpen(page)
    page.on('pageerror', (err) => console.error('[pageerror]', String(err).slice(0, 200)))
    // no `networkidle`: pages that poll never reach network silence. The SPA
    // is client-rendered, so wait for `<main>` (present only once Vue has
    // mounted) and let the tests' explicit waits do the fine-grained
    // synchronization.
    await page.goto(`http://127.0.0.1:${h.consolePort}${path}`, {
      waitUntil: 'domcontentloaded',
      timeout: 20_000,
    })
    await page.getByRole('main').first().waitFor()
    return page
  }
  const T = { timeout: 15_000 }

  // ---------------------------------------------------------------- Durable Objects
  it('DO list: filter narrows rows, metrics come from the cell snapshot, class link opens detail', async () => {
    const now = Date.now()
    const set = (instances: { id: string; bytes: number }[]) => ({
      declared: true,
      instances,
      instanceCount: instances.length,
      storageBytes: instances.reduce((n, i) => n + i.bytes, 0),
      truncated: false,
      sampledAtMs: now,
    })
    await h.pool.query(
      `insert into plane_cell_resources(cell_id,sampled_at,payload) values($1,$2,$3)
       on conflict(cell_id) do update set sampled_at=excluded.sampled_at,payload=excluded.payload`,
      [
        cellId,
        new Date(now),
        {
          sampledAtMs: now,
          d1: {},
          queues: {},
          workflows: {},
          durableObjects: {
            [shopId]: {
              Cart: set([
                { id: 'obj-aaaa-1111-2222', bytes: 4096 },
                { id: 'obj-bbbb-3333-4444', bytes: 2048 },
              ]),
            },
            [ledgerId]: { Ledger: set([{ id: 'obj-cccc-5555-6666', bytes: 1024 }]) },
          },
          errors: [],
        },
      ]
    )
    const page = await openPage('/durable-objects')
    const rows = page.locator('table.tbl tbody tr')
    await expect.poll(() => rows.count(), T).toBe(2)
    // totals across both classes: 3 instances, 7 KiB
    const instancesCard = page
      .locator('.card.met')
      .filter({ has: page.locator('.lbl', { hasText: /^Instances$/ }) })
    await expect
      .poll(() => instancesCard.textContent(), T)
      .toMatch(/Instances\s*3\s*7\.0 KiB on disk/)
    await expect.poll(() => rows.filter({ hasText: 'Cart' }).textContent(), T).toMatch(/6\.0 KiB/)

    const filter = page.getByRole('searchbox', { name: 'Filter classes' })
    await filter.fill('ledg')
    await expect.poll(() => rows.count(), T).toBe(1)
    expect(await rows.first().textContent()).toContain('Ledger')
    expect(await page.getByText('1 of 2').count()).toBeGreaterThan(0)
    // filter also matches on worker id
    await filter.fill(`${team}:shop`)
    await expect.poll(() => rows.first().textContent(), T).toContain('Cart')
    expect(await rows.count()).toBe(1)
    await filter.fill('no-such-class')
    await expect.poll(() => rows.count(), T).toBe(0)
    await filter.fill('')
    await expect.poll(() => rows.count(), T).toBe(2)

    await rows.filter({ hasText: 'Cart' }).getByRole('link', { name: 'Cart' }).click()
    await page.waitForURL(/\/durable-objects\/Cart\?workerId=/, T)
    await expect.poll(() => page.locator('h1').textContent(), T).toBe('Cart')
    await page.context().close()
  }, 60_000)

  it('DO detail: metrics, instances, metric history Refresh, Worker settings and All classes links', async () => {
    const page = await openPage(`/durable-objects/Cart?workerId=${encodeURIComponent(shopId)}`)
    await expect.poll(() => page.locator('h1').textContent(), T).toBe('Cart')
    const main = page.locator('.pg-durable-objects')
    await expect.poll(() => main.textContent(), T).toMatch(/1 worker\(s\) · 0 binding\(s\)/)
    const card = (label: string) =>
      main
        .locator('div')
        .filter({ hasText: new RegExp('^\\s*' + label) })
        .first()
    expect(await card('Instances').textContent()).toMatch(/2/)
    expect(await card('Storage').textContent()).toMatch(/6\.0 KiB/)
    const rows = main.locator('section.card table.tbl tbody tr')
    await expect.poll(() => rows.count(), T).toBe(2)
    expect(await rows.first().textContent()).toMatch(/obj-aaaa-1111-2222.*4\.0 KiB/)
    expect(await main.textContent()).toContain('2 of 2')

    // metric history: empty, then a sample lands and Refresh picks it up
    const history = page.getByRole('region', { name: 'Resource history' })
    await expect.poll(() => history.textContent(), T).toContain('No samples in this period')
    const ms = Date.now()
    seedResourceSample(cellId, 'do', `${shopId}/Cart`, ms, { instances: 2, storageBytes: 6144 })
    await history.getByRole('button', { name: 'Refresh' }).click()
    // Storage is the default DO metric; Instances is one switch away
    await expect.poll(() => history.textContent(), T).toMatch(/6\.0 KiB\s*Last sample · [^·]* UTC/)
    await history.getByRole('combobox', { name: 'History metric' }).selectOption('instances')
    await expect.poll(() => history.textContent(), T).toMatch(/\b2\s*Last sample · [^·]* UTC/)

    // Worker settings link
    await main.getByRole('link', { name: 'Worker settings' }).click()
    await page.waitForURL(
      (u) => u.pathname === `/workers/${shop}/settings` && u.searchParams.get('team') === team,
      T
    )
    await page.goBack()
    await expect.poll(() => page.locator('h1').textContent(), T).toBe('Cart')
    // All classes link
    await page.locator('.pg-durable-objects').getByRole('link', { name: 'All classes' }).click()
    await page.waitForURL((u) => u.pathname === '/durable-objects', T)
    await expect.poll(() => page.locator('h1').textContent(), T).toBe('Durable Objects')
    await page.context().close()
  }, 60_000)

  it('DO detail fits a narrow viewport in both locales; the unique key wraps and stays copyable', async () => {
    for (const locale of ['en', 'zh-CN'] as const) {
      const page = await openPage(
        `/durable-objects/Cart?workerId=${encodeURIComponent(shopId)}`,
        undefined,
        // The context locale drives the browser language the app detects.
        { viewport: { width: 375, height: 800 }, locale }
      )
      try {
        await expect.poll(() => page.locator('h1').textContent(), T).toBe('Cart')
        const keySpan = page.locator('.do-facts .do-id')
        await keySpan.waitFor()
        // The eyebrow proves the requested locale took effect (the static
        // html lang attribute is not rewritten by the app).
        await expect
          .poll(() => page.locator('.do-head .gl').textContent())
          .toContain(
            locale === 'zh-CN' ? '\u5b58\u50a8\u4e0e\u6570\u636e\u5e93' : 'Storage & Databases'
          )
        // The printed key is the full value (also in title and on the copy
        // button), even though it now wraps instead of overflowing.
        const title = await keySpan.getAttribute('title')
        expect(title, locale).toBeTruthy()
        expect(await keySpan.textContent(), locale).toBe(title)
        const widths = await page.evaluate(() => ({
          scroll: document.documentElement.scrollWidth,
          client: document.documentElement.clientWidth,
        }))
        expect(widths.scroll, locale).toBeLessThanOrEqual(widths.client + 1)
        const keyBox = await keySpan.boundingBox()
        expect(keyBox, locale).not.toBeNull()
        expect(keyBox!.x + keyBox!.width, locale).toBeLessThanOrEqual(376)
        expect(await keySpan.evaluate((el) => getComputedStyle(el).whiteSpace), locale).toBe(
          'normal'
        )
        // The copy affordance sits inside the viewport too, carrying the
        // full key in its accessible name.
        const copyButton = page.locator('.do-facts .do-copy').first()
        const copyBox = await copyButton.boundingBox()
        expect(copyBox, locale).not.toBeNull()
        expect(copyBox!.x + copyBox!.width, locale).toBeLessThanOrEqual(376)
        expect(await copyButton.getAttribute('aria-label'), locale).toContain(title!)
      } finally {
        await page.context().close()
      }
    }
  }, 60_000)

  it('/do-alarms: loads the cell snapshot and Refresh shows the newer one', async () => {
    const entry = (objectId: string, atMs: number) => ({
      tenantId: team,
      workerId: shopId,
      classKey: 'classkey0123456789abcdef',
      objectId,
      atMs,
      observedAtMs: Date.now(),
    })
    const ref = { tenantId: team, workerId: ledgerId, classKey: 'ledgerkey0123456789' }
    await h.pool.query('insert into plane_cell_alarm_snapshots(cell_id,payload) values($1,$2)', [
      cellId,
      {
        entries: [entry('alarmobject-one-xyz', Date.now() + 60_000)],
        unknown: [],
        truncated: [],
        observed: [ref],
      },
    ])
    const page = await openPage('/do-alarms')
    await expect.poll(() => page.locator('h1').textContent(), T).toMatch(/Alarm index/)
    const card = (label: string) =>
      page
        .locator('div')
        .filter({ hasText: new RegExp('^\\s*' + label) })
        .first()
    await expect.poll(() => card('Known alarms').textContent(), T).toMatch(/1/)
    expect(await card('Observed classes').textContent()).toMatch(/1/)
    const rows = page.locator('table.tbl tbody tr')
    expect(await rows.count()).toBe(1)
    expect(await rows.first().textContent()).toContain('alarmobject-')
    expect(await page.getByText('Unsafe classes').count()).toBe(0)

    await h.pool.query(
      'update plane_cell_alarm_snapshots set payload=$2, updated_at=now() where cell_id=$1',
      [
        cellId,
        {
          entries: [
            entry('alarmobject-one-xyz', Date.now() + 60_000),
            entry('alarmobject-two-xyz', Date.now() + 120_000),
          ],
          unknown: [ref],
          truncated: [],
          observed: [ref],
        },
      ]
    )
    await page.getByRole('button', { name: 'Refresh' }).click()
    await expect.poll(() => card('Known alarms').textContent(), T).toMatch(/2/)
    expect(await card('Unknown classes').textContent()).toMatch(/1/)
    await expect.poll(() => rows.count(), T).toBe(2)
    expect(await page.getByText('Unsafe classes').count()).toBe(1)
    expect(await page.locator('.mig').filter({ hasText: 'unknown' }).textContent()).toContain(
      ledgerId
    )
    await page.context().close()
  }, 60_000)

  // ---------------------------------------------------------------- Workflows list
  it('workflows list: filter, Workers tab, row menu Open and Delete', async () => {
    const page = await openPage('/workflows')
    const rows = page.locator('table.tbl tbody tr')
    await expect.poll(() => rows.count(), T).toBe(2)
    const filter = page.getByRole('searchbox', { name: 'Filter workflows' })
    await filter.fill('TempFlow') // matches by class name
    await expect.poll(() => rows.count(), T).toBe(1)
    expect(await rows.first().textContent()).toContain('temp-flow')
    await filter.fill('order')
    await expect.poll(() => rows.first().textContent(), T).toContain('order-flow')
    expect(await rows.count()).toBe(1)
    expect(await page.getByText('1 of 2').count()).toBeGreaterThan(0)
    await filter.fill('')
    await expect.poll(() => rows.count(), T).toBe(2)

    // Open via row menu
    await rows.filter({ hasText: 'order-flow' }).getByRole('button', { name: 'More' }).click()
    await page.getByRole('menuitem', { name: 'Open workflow' }).click()
    await page.waitForURL(
      (u) => u.pathname === '/workflows/order-flow' && u.searchParams.get('workerId') === shopId,
      T
    )
    await expect.poll(() => page.locator('h1').textContent(), T).toBe('order-flow')
    await page.goBack()
    await expect.poll(() => rows.count(), T).toBe(2)

    // Delete via row menu
    await rows.filter({ hasText: 'temp-flow' }).getByRole('button', { name: 'More' }).click()
    await page.getByRole('menuitem', { name: 'Delete workflow' }).click()
    const confirm = page.getByRole('alertdialog')
    expect(await confirm.textContent()).toContain('Delete temp-flow?')
    await confirm.getByLabel('Confirm temp-flow').fill('temp-flow')
    await confirm.getByRole('button', { name: 'Delete' }).click()
    await expect.poll(() => rows.count(), T).toBe(1)
    expect(await rows.first().textContent()).toContain('order-flow')
    expect(await q("select 1 from plane_workflows where name='temp-flow'")).toHaveLength(0)

    // Workers tab
    await page.locator('section.card').getByRole('link', { name: 'Workers' }).click()
    await page.waitForURL((u) => u.pathname === '/workers', T)
    await page.context().close()
  }, 60_000)

  // ---------------------------------------------------------------- WorkflowSettings
  it('WorkflowSettings: step limit + failure retention, Class exported by, Cancel', async () => {
    const page = await openPage('/workflows')
    await expect.poll(() => page.locator('table.tbl tbody tr').count(), T).toBeGreaterThan(0)

    // 1) step limit + failed-run retention on this worker
    await page.getByRole('button', { name: 'Create workflow' }).click()
    let dialog = page.getByRole('dialog', { name: 'Create workflow' })
    const workerSelect = dialog.getByRole('combobox', { name: 'Worker', exact: true })
    await expect.poll(() => workerSelect.locator('option').count(), T).toBe(3)
    await workerSelect.selectOption(shopId)
    await dialog.getByLabel('Workflow name').fill('settings-flow')
    await dialog.getByLabel('Class name').fill('SettingsFlow')
    expect(await dialog.getByLabel('Binding name').inputValue()).toBe('settings_flow')
    await dialog.getByText('Limits and retention').click()
    await dialog.getByLabel('Step limit').fill('250')
    await dialog.getByLabel('Failed run retention').fill('3 days')
    await dialog.getByRole('button', { name: 'Create', exact: true }).click()
    await expect.poll(() => dialog.count(), T).toBe(0)
    await expect
      .poll(
        async () =>
          (
            await q(
              "select limits_steps, error_retention_ms, success_retention_ms, service_worker_id from plane_workflows where name='settings-flow'"
            )
          )[0],
        T
      )
      .toEqual({
        limits_steps: 250,
        error_retention_ms: expect.anything(),
        success_retention_ms: null,
        service_worker_id: null,
      })
    const [row] = await q<{ error_retention_ms: string }>(
      "select error_retention_ms from plane_workflows where name='settings-flow'"
    )
    expect(Number(row!.error_retention_ms)).toBe(3 * 86_400_000)
    await expect
      .poll(
        () => page.locator('table.tbl tbody tr').filter({ hasText: 'settings-flow' }).count(),
        T
      )
      .toBe(1)

    // 2) Class exported by another worker in the same team
    await page.getByRole('button', { name: 'Create workflow' }).click()
    dialog = page.getByRole('dialog', { name: 'Create workflow' })
    await expect
      .poll(
        () =>
          dialog.getByRole('combobox', { name: 'Worker', exact: true }).locator('option').count(),
        T
      )
      .toBe(3)
    await dialog.getByRole('combobox', { name: 'Worker', exact: true }).selectOption(shopId)
    await dialog.getByLabel('Workflow name').fill('remote-flow')
    await dialog.getByLabel('Class name').fill('RemoteFlow')
    const exportedBy = dialog.getByRole('combobox', { name: 'Class exported by' })
    // the owner itself is never offered as a target
    expect(await exportedBy.locator('option').allTextContents()).toEqual(['This Worker', ledger])
    await dialog.getByText('Limits and retention').click()
    expect(await dialog.getByLabel('Failed run retention').count()).toBe(1)
    await exportedBy.selectOption(ledgerId)
    // retention is not configurable for a cross-worker target
    expect(await dialog.getByLabel('Failed run retention').isDisabled()).toBe(true)
    expect(await dialog.getByLabel('Successful run retention').isDisabled()).toBe(true)
    await dialog.getByRole('note').filter({ hasText: 'Retention applies only' }).waitFor()
    await dialog.getByRole('button', { name: 'Create', exact: true }).click()
    await expect.poll(() => dialog.count(), T).toBe(0)
    expect(
      await q(
        "select worker_id, service_worker_id, class_name from plane_workflows where name='remote-flow'"
      )
    ).toEqual([{ worker_id: shopId, service_worker_id: ledgerId, class_name: 'RemoteFlow' }])

    // 3) Cancel discards the form
    await page.getByRole('button', { name: 'Create workflow' }).click()
    dialog = page.getByRole('dialog', { name: 'Create workflow' })
    await expect
      .poll(
        () =>
          dialog.getByRole('combobox', { name: 'Worker', exact: true }).locator('option').count(),
        T
      )
      .toBe(3)
    await dialog.getByRole('combobox', { name: 'Worker', exact: true }).selectOption(shopId)
    await dialog.getByLabel('Workflow name').fill('cancelled-flow')
    await dialog.getByLabel('Class name').fill('CancelledFlow')
    await dialog.getByRole('button', { name: 'Cancel' }).click()
    await expect.poll(() => dialog.count(), T).toBe(0)
    expect(await q("select 1 from plane_workflows where name='cancelled-flow'")).toHaveLength(0)
    expect(
      await page.locator('table.tbl tbody tr').filter({ hasText: 'cancelled-flow' }).count()
    ).toBe(0)
    await page.context().close()
  }, 60_000)

  // ---------------------------------------------------------------- Workflow detail
  it('workflow detail shows an instances fetch failure with retry instead of an empty state', async () => {
    let failInstances = true
    const page = await openPage(
      `/workflows/order-flow?workerId=${encodeURIComponent(shopId)}`,
      async (newPage) => {
        await newPage.route(`**${shopPath}/workflows/order-flow/instances**`, async (route) => {
          if (!failInstances) return route.fallback()
          await route.fulfill({
            status: 503,
            contentType: 'application/json',
            body: JSON.stringify({ error: { message: 'workflow instances unavailable' } }),
          })
        })
      }
    )
    try {
      await expect.poll(() => page.locator('h1').textContent(), T).toBe('order-flow')
      const observed = page
        .locator('section.card')
        .filter({ hasText: 'Recently observed instances' })
      const failure = observed.getByRole('alert')
      await failure.waitFor()
      expect(await failure.textContent()).toContain('Could not load instances')
      expect(await failure.textContent()).toContain('workflow instances unavailable')
      expect(await observed.getByText('No instances observed', { exact: false }).count()).toBe(0)

      failInstances = false
      await failure.getByRole('button', { name: 'Retry', exact: true }).click()
      await expect.poll(() => failure.count(), T).toBe(0)
      await observed.getByText('No instances observed', { exact: false }).first().waitFor()
    } finally {
      await page.context().close()
    }
  }, 60_000)

  it('workflow detail: New instance, filter/Refresh, Inspect, Pause/Resume/Restart/Terminate, Send event', async () => {
    const page = await openPage(`/workflows/order-flow?workerId=${encodeURIComponent(shopId)}`)
    await expect.poll(() => page.locator('h1').textContent(), T).toBe('order-flow')
    const firstSeq = cell.seen.length

    // New instance
    await page.getByRole('button', { name: 'New instance' }).click()
    const dialog = page.getByRole('dialog').filter({ hasText: 'New instance of order-flow' })
    await dialog.locator('textarea').fill('{"order":42}')
    await dialog.getByRole('button', { name: 'Start instance' }).click()
    await expect.poll(() => dialog.count(), T).toBe(0)
    const createOp = await cell.waitFor(
      (op) => op.kind === 'WF_CREATE' && op.resourceKey === 'order-flow'
    )
    expect(createOp.workerId).toBe(shopId)
    expect(createOp.payload).toEqual({ workflow: 'order-flow', params: { order: 42 } })
    const inspectInput = page.getByPlaceholder('instance id')
    await expect.poll(() => inspectInput.inputValue(), T).toBe('inst-1')

    const observed = page.locator('section.card').filter({ hasText: 'Recently observed instances' })
    const obsRows = observed.locator('tbody tr')
    await expect.poll(() => obsRows.count(), T).toBe(1)
    expect(await obsRows.first().textContent()).toMatch(/inst-1.*queued/)

    // status filter
    const statusFilter = observed.getByRole('combobox', { name: 'Last observed status' })
    await statusFilter.selectOption('running')
    await expect.poll(() => obsRows.count(), T).toBe(0)
    await statusFilter.selectOption('queued')
    await expect.poll(() => obsRows.count(), T).toBe(1)
    await statusFilter.selectOption('')

    // Refresh picks up an instance created out-of-band
    const out = await api(h.consolePort, 'POST', shopPath + '/workflows/order-flow/ops', {
      kind: 'WF_CREATE',
      params: {},
    })
    expect(out.status).toBe(202)
    await expect
      .poll(
        async () =>
          (
            await q('select status from plane_cell_ops where id=$1', [
              (out.body.data as unknown as { opId: string }).opId,
            ])
          )[0]?.status,
        T
      )
      .toBe('DONE')
    expect(await obsRows.count()).toBe(1)
    await observed.getByRole('button', { name: 'Refresh' }).click()
    await expect.poll(() => obsRows.count(), T).toBe(2)
    expect(await observed.textContent()).toContain('inst-2')

    // Inspect
    const pre = page.locator('pre')
    await page.getByRole('button', { name: 'Inspect', exact: true }).click()
    await expect.poll(() => pre.textContent(), T).toContain('"status": "queued"')
    expect(await pre.textContent()).toContain('"instanceId": "inst-1"')

    // Pause / Resume / Restart / Terminate — each re-inspects after the action
    for (const [verb, status] of [
      ['Pause', 'paused'],
      ['Resume', 'running'],
      ['Restart', 'queued'],
      ['Terminate', 'terminated'],
    ] as const) {
      await page.getByRole('button', { name: verb, exact: true }).click()
      if (verb === 'Terminate') {
        // terminate confirms in a dialog naming the instance first
        const term = page.getByRole('alertdialog')
        await expect.poll(() => term.textContent(), T).toContain('Terminate instance inst-1?')
        expect(instances.get('inst-1')).toBe('queued')
        await term.getByRole('button', { name: 'Terminate instance' }).click()
      }
      await expect.poll(() => pre.textContent(), T).toContain(`"status": "${status}"`)
      expect(instances.get('inst-1')).toBe(status)
    }

    // Send event
    await page.getByRole('textbox', { name: 'Event type' }).fill('approval')
    await page.getByRole('textbox', { name: 'Event payload (JSON)' }).fill('{"approved":true}')
    await page.getByRole('button', { name: 'Send event' }).click()
    const eventOp = await cell.waitFor((op) => op.kind === 'WF_EVENT')
    // the page re-inspects after the event; wait for that op to finish before the next click
    await expect
      .poll(
        () =>
          cell.seen.filter((o) => o.kind === 'WF_GET' && o.payload.instanceId === 'inst-1').length,
        T
      )
      .toBe(6)
    await expect
      .poll(() => page.getByRole('button', { name: 'Send event' }).isEnabled(), T)
      .toBe(true)
    expect(eventOp.payload).toEqual({
      workflow: 'order-flow',
      instanceId: 'inst-1',
      eventType: 'approval',
      payload: { approved: true },
    })

    // inspecting an observed instance by clicking its id
    await observed.getByRole('button', { name: 'inst-2' }).click()
    await expect.poll(() => pre.textContent(), T).toContain('"instanceId": "inst-2"')
    expect(await inspectInput.inputValue()).toBe('inst-2')

    // the exact op sequence the cell received from this page
    await expect
      .poll(
        () =>
          cell.seen.filter((o) => o.kind === 'WF_GET' && o.payload.instanceId === 'inst-2').length,
        T
      )
      .toBe(1)
    const wfOps = cell.seen
      .slice(firstSeq)
      .filter((o) => o.kind.startsWith('WF_'))
      .map((o) => [o.kind, o.payload.instanceId ?? null, o.payload.action ?? null])
    expect(wfOps).toEqual([
      ['WF_CREATE', null, null],
      ['WF_CREATE', null, null],
      ['WF_GET', 'inst-1', null],
      ['WF_ACTION', 'inst-1', 'pause'],
      ['WF_GET', 'inst-1', null],
      ['WF_ACTION', 'inst-1', 'resume'],
      ['WF_GET', 'inst-1', null],
      ['WF_ACTION', 'inst-1', 'restart'],
      ['WF_GET', 'inst-1', null],
      ['WF_ACTION', 'inst-1', 'terminate'],
      ['WF_GET', 'inst-1', null],
      ['WF_EVENT', 'inst-1', null],
      ['WF_GET', 'inst-1', null],
      ['WF_GET', 'inst-2', null],
    ])
    // every op was acknowledged DONE by the cell
    const statuses = await q<{ kind: string; status: string }>(
      "select kind, status from plane_cell_ops where cell_id=$1 and resource_key='order-flow' order by seq",
      [cellId]
    )
    expect(statuses.length).toBe(14)
    expect(statuses.every((s) => s.status === 'DONE')).toBe(true)
    // the observed list now reflects the terminated status
    await observed.getByRole('button', { name: 'Refresh' }).click()
    await expect
      .poll(() => obsRows.filter({ hasText: 'inst-1' }).textContent(), T)
      .toContain('terminated')
    await page.context().close()
  }, 90_000)

  it('workflow detail resumes a pending start instead of enqueueing it again', async () => {
    const page = await openPage(`/workflows/order-flow?workerId=${encodeURIComponent(shopId)}`)
    const slowT = { timeout: 25_000 }
    try {
      await expect.poll(() => page.locator('h1').textContent(), T).toBe('order-flow')
      const createRows = async () =>
        await q<{ id: string; status: string; result: { instanceId?: string } | null }>(
          "select id, status, result from plane_cell_ops where cell_id=$1 and resource_key='order-flow' and kind='WF_CREATE' order by seq",
          [cellId]
        )
      const before = (await createRows()).length
      cell.on('WF_CREATE', () => undefined)

      await page.getByRole('button', { name: 'New instance' }).click()
      const dialog = page.getByRole('dialog').filter({ hasText: 'New instance of order-flow' })
      const params = dialog.locator('textarea')
      await params.fill('[1]')
      await dialog.getByRole('button', { name: 'Start instance', exact: true }).click()
      await dialog.getByText('Params must be a JSON object.').waitFor()
      expect(await params.inputValue()).toBe('[1]')

      await params.fill('{"order":77}')
      await dialog.getByRole('button', { name: 'Start instance', exact: true }).click()
      const createOp = await cell.waitFor((op) => {
        const createParams = op.payload.params as { order?: unknown } | undefined
        return op.kind === 'WF_CREATE' && createParams?.order === 77
      })
      expect((await createRows()).length).toBe(before + 1)
      await expect.poll(() => dialog.textContent(), T).toContain(createOp.id)
      const statusLink = dialog.getByRole('link', { name: 'operation status' })
      expect(await statusLink.getAttribute('href')).toBe(
        `/api/v1/cells/${cellId}/ops/${createOp.id}`
      )

      const resume = dialog.getByRole('button', { name: 'Resume observation', exact: true })
      await expect.poll(() => resume.count(), slowT).toBe(1)
      await dialog.getByRole('button', { name: 'Cancel', exact: true }).click()
      await expect.poll(() => dialog.count(), T).toBe(0)
      await page.getByRole('button', { name: 'New instance' }).click()
      await expect.poll(() => dialog.count(), T).toBe(1)
      await expect.poll(() => dialog.textContent(), T).toContain(createOp.id)
      await expect.poll(() => resume.count(), T).toBe(1)

      const separate = dialog.getByRole('button', { name: 'Start another instance', exact: true })
      expect(await separate.count()).toBe(1)
      expect((await createRows()).length).toBe(before + 1)

      await separate.click()
      await expect
        .poll(async () => ((await dialog.textContent()) ?? '').includes(createOp.id), T)
        .toBe(true)
      await dialog.getByText('Starting again submits a separate instance').waitFor()
      expect(await separate.count()).toBe(0)
      await dialog.getByRole('button', { name: 'Start instance', exact: true }).click()
      const secondCreateOp = await cell.waitFor((op) => {
        const createParams = op.payload.params as { order?: unknown } | undefined
        return op.id !== createOp.id && op.kind === 'WF_CREATE' && createParams?.order === 77
      })
      expect((await createRows()).length).toBe(before + 2)
      await expect.poll(() => resume.count(), slowT).toBe(1)

      cell.on('WF_CREATE', createWorkflowInstance)
      await resume.click()
      await expect.poll(() => dialog.count(), slowT).toBe(0)
      const rows = await createRows()
      expect(rows.length).toBe(before + 2)
      const firstRow = rows.find((candidate) => candidate.id === createOp.id)
      const secondRow = rows.find((candidate) => candidate.id === secondCreateOp.id)
      expect(firstRow?.status).toBe('DONE')
      expect(secondRow?.status).toBe('DONE')
      expect(secondRow?.result?.instanceId).toMatch(/^inst-\d+$/)
      await expect
        .poll(() => page.getByPlaceholder('instance id').inputValue(), T)
        .toBe(secondRow!.result!.instanceId!)
    } finally {
      cell.on('WF_CREATE', createWorkflowInstance)
      await page.context().close()
    }
  }, 60_000)

  // ---------------------------------------------------------------- binding resources
  async function bindingPage() {
    const page = await openPage('/binding-resources')
    await expect.poll(() => page.locator('h1').textContent(), T).toBe('Binding resources')
    const card = page
      .locator('section.card')
      .filter({ has: page.locator('header h2') })
      .first()
    return { page, card, rows: card.locator('table.tbl tbody tr') }
  }
  const tab = (page: Page, name: string) =>
    page
      .getByRole('navigation', { name: 'Resource type' })
      .getByRole('button', { name, exact: true })

  it('binding resources: Vectorize add and delete (purged through the cell)', async () => {
    const { page, card, rows } = await bindingPage()
    await expect.poll(() => card.textContent(), T).toContain('No resources.')
    await card.getByRole('button', { name: 'Add' }).click()
    const form = page.locator('form.resource-form')
    await form.getByLabel('Name').fill('embeddings')
    await form.getByLabel('Dimensions').fill('8')
    await form.getByLabel('Metric').selectOption('euclidean')
    await form.getByRole('button', { name: 'Save' }).click()
    await expect.poll(() => rows.count(), T).toBe(1)
    expect(await rows.first().textContent()).toMatch(/embeddings.*8 dimensions · euclidean/)
    const [idx] = await q<{ index_id: string; dimensions: number; metric: string }>(
      "select index_id, dimensions, metric from plane_vectorize_indexes where name='embeddings'"
    )
    expect(idx).toMatchObject({ dimensions: 8, metric: 'euclidean' })

    await rows.first().getByRole('button', { name: 'Delete' }).click()
    const confirm = page.getByRole('alertdialog')
    expect(await confirm.textContent()).toContain('Delete embeddings?')
    await confirm.getByLabel('Confirm embeddings').fill('embeddings')
    await confirm.getByRole('button', { name: 'Delete' }).click()
    await expect.poll(() => card.getByRole('status').textContent(), T).toMatch(/^DONE · /)
    await expect.poll(() => card.textContent(), T).toContain('No resources.')
    const purge = await cell.waitFor((op) => op.kind === 'STORAGE_PURGE')
    expect(purge.payload).toMatchObject({
      storage: 'vectorize',
      storageId: idx!.index_id,
      tenantId: team,
    })
    expect(await q("select 1 from plane_vectorize_indexes where name='embeddings'")).toHaveLength(0)
    await page.context().close()
  }, 60_000)

  it('binding resources: K2 add and delete (dropped through the cell)', async () => {
    const { page, card, rows } = await bindingPage()
    await tab(page, 'K2').click()
    await expect.poll(() => card.locator('h2').textContent(), T).toBe('K2')
    await expect.poll(() => card.textContent(), T).toContain('No resources.')
    await card.getByRole('button', { name: 'Add' }).click()
    const form = page.locator('form.resource-form')
    await form.getByLabel('Name').fill('click_stream')
    await form.getByRole('button', { name: 'Save' }).click()
    await expect.poll(() => rows.count(), T).toBe(1)
    const [stream] = await q<{ stream_id: string }>(
      "select stream_id from plane_k2_streams where name='click_stream'"
    )
    expect(await rows.first().textContent()).toContain(stream!.stream_id)

    // rename in place: same stream_id under the new name
    await rows.first().getByRole('button', { name: 'Edit' }).click()
    await form.getByLabel('Name').fill('clicks_renamed')
    await form.getByRole('button', { name: 'Save' }).click()
    await expect.poll(() => rows.first().textContent(), T).toContain('clicks_renamed')
    expect(await rows.first().textContent()).toContain(stream!.stream_id)
    const [renamedStream] = await q<{ stream_id: string }>(
      "select stream_id from plane_k2_streams where name='clicks_renamed'"
    )
    expect(renamedStream!.stream_id).toBe(stream!.stream_id)

    await rows.first().getByRole('button', { name: 'Delete' }).click()
    const k2Confirm = page.getByRole('alertdialog')
    await k2Confirm.getByLabel('Confirm clicks_renamed').fill('clicks_renamed')
    await k2Confirm.getByRole('button', { name: 'Delete' }).click()
    await expect.poll(() => card.getByRole('status').textContent(), T).toMatch(/^DONE · /)
    await expect.poll(() => card.textContent(), T).toContain('No resources.')
    const drop = await cell.waitFor(
      (op) => op.kind === 'DROP' && op.resourceKey === stream!.stream_id
    )
    expect(drop.payload).toEqual({ kind: 'k2', tenantId: team })
    expect(await q("select 1 from plane_k2_streams where name='clicks_renamed'")).toHaveLength(0)
    await page.context().close()
  }, 60_000)

  it('binding resources: Flagship Refresh, Edit and Delete', async () => {
    const { page, card, rows } = await bindingPage()
    // useLazyAsyncData keeps the previous product's (empty) data while the
    // flagship fetch is in flight, so 'No resources.' is visible before the
    // real load lands — wait for the response itself, or an out-of-band row
    // can arrive inside that first fetch
    const flagshipLoaded = page.waitForResponse(
      (r) => r.url().includes('/flagship/apps') && r.request().method() === 'GET' && r.ok()
    )
    await tab(page, 'Flagship').click()
    await flagshipLoaded
    await expect.poll(() => card.textContent(), T).toContain('No resources.')
    // created out-of-band; only Refresh brings it in
    await rawFetch('PUT', `${teamBase}/flagship/apps/checkout`, { config: { flags: {} } }, {})
    expect(await rows.count()).toBe(0)
    await card.locator('header').getByRole('button', { name: 'Refresh' }).click()
    await expect.poll(() => rows.count(), T).toBe(1)
    expect(await rows.first().textContent()).toContain('checkout')

    await rows.first().getByRole('button', { name: 'Edit' }).click()
    const form = page.locator('form.resource-form')
    expect(await form.getByLabel('Name').inputValue()).toBe('checkout')
    expect(JSON.parse(await form.getByLabel('Configuration').inputValue())).toEqual({
      appId: 'checkout',
      flags: {},
    })
    const config = {
      flags: {
        beta: {
          type: 'boolean',
          enabled: true,
          variants: { on: true, off: false },
          defaultVariant: 'off',
        },
      },
    }
    await form.getByLabel('Configuration').fill(JSON.stringify(config))
    await form.getByRole('button', { name: 'Save' }).click()
    await expect.poll(() => form.count(), T).toBe(0)
    const [app] = await q<{ config: string }>(
      "select config from plane_flagship_apps where app_id='checkout'"
    )
    expect(JSON.parse(app!.config)).toEqual({ appId: 'checkout', ...config })

    await rows.first().getByRole('button', { name: 'Delete' }).click()
    const flagshipConfirm = page.getByRole('alertdialog')
    await flagshipConfirm.getByLabel('Confirm checkout').fill('checkout')
    await flagshipConfirm.getByRole('button', { name: 'Delete' }).click()
    await expect.poll(() => card.textContent(), T).toContain('No resources.')
    expect(await card.getByRole('status').textContent()).toBe('Deleted')
    expect(await q("select 1 from plane_flagship_apps where app_id='checkout'")).toHaveLength(0)
    await page.context().close()
  }, 60_000)

  it('binding resources: Secrets Store rotate changes the stored value, then delete', async () => {
    const cipher = createSecretsCipher('console-e2e-cipher-key-00001')
    const stored = async () =>
      (
        await q<{ value: string; team_id: string }>(
          "select value, team_id from plane_secrets_store where store_id='vault' and secret_name='API_KEY'"
        )
      )[0]
    const storedPlaintext = async () => {
      const row = (await stored())!
      return cipher.decrypt(
        row.value,
        secretContexts.secretsStoreValue(row.team_id, 'vault', 'API_KEY')
      )
    }
    await rawFetch(
      'PUT',
      `${teamBase}/secrets-store/vault/API_KEY`,
      { value: 'old-secret-value' },
      { 'if-none-match': '*' }
    )
    expect(await storedPlaintext()).toBe('old-secret-value')

    const { page, card, rows } = await bindingPage()
    await tab(page, 'Secrets Store').click()
    await expect.poll(() => rows.count(), T).toBe(1)
    expect(await rows.first().textContent()).toMatch(/vault \/ API_KEY.*No active references/)

    await rows.first().getByRole('button', { name: 'Rotate' }).click()
    const form = page.locator('form.resource-form')
    expect(await form.getByLabel('Store').inputValue()).toBe('vault')
    expect(await form.getByLabel('Name').inputValue()).toBe('API_KEY')
    await expect
      .poll(() => form.getByRole('region', { name: 'Worker references' }).textContent(), T)
      .toContain('No saved or selected worker versions')
    const save = form.getByRole('button', { name: 'Save' })
    const value = form.getByLabel('Value')
    // Saving without a secret value is refused on submit: the field is
    // flagged and the form stays open instead of Save being disabled.
    expect(await value.getAttribute('aria-invalid')).not.toBe('true')
    await save.click()
    await expect.poll(() => value.getAttribute('aria-invalid'), T).toBe('true')
    expect(await form.count()).toBe(1)
    await value.fill('rotated-secret-value')
    await expect.poll(() => save.isEnabled(), T).toBe(true)
    await save.click()
    await expect.poll(() => form.count(), T).toBe(0)
    await expect.poll(() => storedPlaintext(), T).toBe('rotated-secret-value')

    await rows.first().getByRole('button', { name: 'Delete' }).click()
    const confirm = page.getByRole('alertdialog')
    expect(await confirm.textContent()).toContain('Delete API_KEY?')
    await expect
      .poll(() => confirm.getByRole('region', { name: 'Worker references' }).textContent(), T)
      .toContain('No saved or selected worker versions')
    const del = confirm.getByRole('button', { name: 'Delete' })
    await expect.poll(() => del.isDisabled(), T).toBe(true)
    await confirm.getByLabel('Confirm API_KEY').fill('API_KEY')
    await expect.poll(() => del.isEnabled(), T).toBe(true)
    await del.click()
    await expect.poll(() => card.textContent(), T).toContain('No resources.')
    expect(await stored()).toBeUndefined()
    await page.context().close()
  }, 60_000)

  // ---------------------------------------------------------------- ResourceMetricHistory kinds
  it('ResourceMetricHistory: d1 and workflow samples render, Refresh reloads', async () => {
    const [db] = await q<{ database_id: string }>(
      'select database_id from plane_d1_databases where name=$1',
      [d1Name]
    )
    const [wf] = await q<{ id: string }>(
      "select coalesce(service_worker_id, worker_id) as id from plane_workflows where name='order-flow'"
    )
    // keep the original and the updated sample (ms + 1s) in one 5-minute bucket and in the past
    let ms = Date.now() - 3000
    if (ms % 300_000 > 297_000) ms -= 3000
    seedResourceSample(cellId, 'd1', db!.database_id, ms, {
      sizeBytes: 12288,
      tableCount: 3,
      indexCount: 1,
      pageCount: 3,
      pageSize: 4096,
    })
    seedResourceSample(
      cellId,
      'workflow',
      `${wf!.id}/order-flow`,
      ms,
      { instances: 5, storageBytes: 9000 },
      true
    )

    // d1
    let page = await openPage(`/d1/${d1Name}?tab=metrics`)
    let history = page.getByRole('region', { name: 'Resource history' })
    await expect.poll(() => history.textContent(), T).toMatch(/12\.0 KiB\s*Last sample · [^·]* UTC/)
    const metric = history.getByRole('combobox', { name: 'History metric' })
    expect(await metric.locator('option').allTextContents()).toEqual([
      'Size',
      'Tables',
      'Indexes',
      'Pages',
      'Page size',
    ])
    await metric.selectOption('tableCount')
    await expect.poll(() => history.textContent(), T).toMatch(/\b3\s*Last sample · [^·]* UTC/)
    // a newer sample in the same bucket replaces the older one; Refresh shows it
    seedResourceSample(cellId, 'd1', db!.database_id, ms + 1000, {
      sizeBytes: 16384,
      tableCount: 4,
      indexCount: 1,
      pageCount: 4,
      pageSize: 4096,
    })
    await history.getByRole('button', { name: 'Refresh' }).click()
    await expect.poll(() => history.textContent(), T).toMatch(/\b4\s*Last sample · [^·]* UTC/)
    await history.getByRole('combobox', { name: 'History period' }).selectOption('1h')
    // 24h = hourly rows; 1h = 5-minute rows
    await expect.poll(() => history.locator('tbody tr').count(), T).toBeLessThan(14)
    expect(await history.locator('tbody tr').count()).toBeGreaterThanOrEqual(12)
    await page.context().close()

    // workflow (partial sample is labelled)
    page = await openPage(`/workflows/order-flow?workerId=${encodeURIComponent(shopId)}`)
    history = page.getByRole('region', { name: 'Resource history' })
    await expect
      .poll(() => history.textContent(), T)
      .toMatch(/\b5 · partial\s*Last sample · [^·]* UTC/)
    await history.getByRole('combobox', { name: 'History metric' }).selectOption('storageBytes')
    await expect.poll(() => history.textContent(), T).toMatch(/8\.8 KiB · partial/)
    await page.context().close()
  }, 60_000)

  it('ResourceMetricHistory: r2 history follows a bucket scan answered by the cell', async () => {
    const page = await openPage(`/r2/${bucketName}/objects`)
    const history = page.getByRole('region', { name: 'Resource history' })
    await expect.poll(() => history.textContent(), T).toContain('No samples in this period')
    const stats = page.getByRole('region', { name: 'Bucket statistics' })
    await stats.getByRole('button', { name: 'Scan bucket' }).click()
    await expect.poll(() => stats.textContent(), T).toMatch(/7 objects\s*·\s*2\.0 KiB/)
    const scan = await cell.waitFor((op) => op.kind === 'R2_STATS')
    expect(scan.payload).toMatchObject({ tenantId: team })
    await expect.poll(() => history.textContent(), T).toMatch(/\b7\s*Last sample · [^·]* UTC/)
    await history.getByRole('combobox', { name: 'History metric' }).selectOption('sizeBytes')
    await expect.poll(() => history.textContent(), T).toMatch(/2\.0 KiB\s*Last sample/)
    await history.getByRole('button', { name: 'Refresh' }).click()
    await expect.poll(() => history.textContent(), T).toMatch(/2\.0 KiB\s*Last sample/)
    await page.context().close()
  }, 60_000)
})
