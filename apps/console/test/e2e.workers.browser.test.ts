// @vitest-environment node
/**
 * Browser e2e for the Workers surfaces: list (filter/sort/paging/row menu/
 * create dialog), the worker detail shell (header actions, Deploy dialog,
 * module manager, delete, 404, tabs) and its Overview, Deployments, Files,
 * Cron and Bindings tabs. Real plane + real console server + real Chromium.
 */
import { existsSync } from 'node:fs'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { chromium, type Browser, type Page } from 'playwright'
import { api, bootHarness, type Harness, signedInContext } from './harness.js'
import { startFakeCell, type FakeCell } from './fakeCell.js'

const run = !!process.env.DATABASE_URL && existsSync('.output/public/index.html')

describe.skipIf(!run)('workers browser e2e', () => {
  let h: Harness
  let browser: Browser
  let fakeCell: FakeCell
  const suffix = Math.random().toString(16).slice(2, 7)
  const cell = `wk-${suffix}`
  const jsonCell = `wj-${suffix}`
  const depCell = `wd-${suffix}`
  const capCell = `wc-${suffix}`
  const cronCell = `wcr-${suffix}`
  const team = `wt-${suffix}`
  const main = 'alpha-main'
  const base = (c = cell) => `/api/v1/cells/${c}/teams/${team}`
  const workerApi = (name: string, c = cell) => `${base(c)}/workers/${name}`
  const src = (body: string) => [
    {
      name: 'main.js',
      type: 'esModule',
      text: `export default{fetch(){return new Response(${JSON.stringify(body)})}}`,
    },
  ]

  async function ok<T = Record<string, unknown>>(method: string, path: string, body?: unknown) {
    const r = await api(h.consolePort, method, path, body)
    expect(r.status, `${method} ${path}: ${r.body?.error?.message}`).toBeLessThan(300)
    return r.body?.data as unknown as T
  }
  async function createWorker(name: string, c = cell) {
    await ok('POST', `/api/v1/cells/${c}/workers`, { teamId: team, name })
  }
  async function deploy(name: string, modules: unknown, c = cell, extra: object = {}) {
    return ok<{ version: { versionId: string }; revision?: number }>(
      'POST',
      workerApi(name, c) + '/deploy-source',
      { modules, ...extra }
    )
  }
  async function detail(name: string, c = cell) {
    return api(h.consolePort, 'GET', workerApi(name, c))
  }
  async function activeVersion(name: string, c = cell) {
    const d = (await detail(name, c)).body.data as never as {
      worker: { activeVersionId: string | null }
      versions: { versionId: string }[]
    }
    return d
  }

  beforeAll(async () => {
    h = await bootHarness()
    browser = await chromium.launch()
    for (const c of [cell, jsonCell, depCell, capCell, cronCell])
      await ok('POST', '/api/v1/cells', { cellId: c })
    // Every cell but capCell models one whose controller has acked with its
    // inventory: null capabilities fail closed (#911), so cron and resource
    // bindings need reported bits. capCell stays unreported on purpose.
    await h.pool.query('update plane_cells set capabilities=$1::jsonb where cell_id = any($2)', [
      JSON.stringify({
        cron: true,
        assets: true,
        kv: true,
        d1: true,
        r2: true,
        queue: true,
        workflows: true,
        analyticsEngine: true,
      }),
      [cell, jsonCell, depCell, cronCell],
    ])
    fakeCell = await startFakeCell(h, cronCell)
    await ok('POST', '/api/v1/teams', { teamId: team, name: 'Workers E2E' })
    await createWorker(main)
    await deploy(main, src('alpha'))
  }, 60_000)

  afterAll(async () => {
    await fakeCell?.stop()
    await browser?.close()
    await h?.close()
  })

  async function openPage(
    path: string,
    c = cell,
    opts: {
      locale?: string
      viewport?: { width: number; height: number }
    } = {}
  ): Promise<Page> {
    const origin = `http://127.0.0.1:${h.consolePort}`
    const ctx = await signedInContext(browser, h.consolePort, {
      baseURL: origin,
      ...(opts.viewport ? { viewport: opts.viewport } : {}),
      // The context locale drives the browser language the app detects.
      ...(opts.locale ? { locale: opts.locale } : {}),
    })
    await ctx.grantPermissions(['clipboard-read', 'clipboard-write'], { origin })
    await ctx.addCookies([
      { name: 'openflare-cell', value: c, url: origin },
      { name: 'openflare-team', value: team, url: origin },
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
  const clipboard = (page: Page) => page.evaluate(() => navigator.clipboard.readText())

  /* ------------------------------------------------------------------ */
  /* Workers list                                                       */
  /* ------------------------------------------------------------------ */

  it('list: status segments, sort, pagination', async () => {
    // 23 never-deployed workers + the deployed main one = 24 → two pages of 20
    for (let i = 0; i < 23; i++) await createWorker(`w-${String(i).padStart(2, '0')}`)
    await h.pool.query(
      `update plane_workers set status='FAILED' where cluster_id=$1 and name='w-00'`,
      [cell]
    )
    await h.pool.query(
      `update plane_workers set status='DISABLED' where cluster_id=$1 and name in ('w-01','w-02')`,
      [cell]
    )

    const page = await openPage('/workers')
    const footer = page.getByText(/worker(s)? · page \d+ of \d+/)
    await expect
      .poll(() => footer.textContent())
      .toBe('24 workers · page 1 of 2 · sorted by recently deployed')
    const rows = page.locator('tbody tr')
    const firstName = () => rows.first().locator('.nm').textContent()
    // recently-deployed sort puts the only deployed worker first
    expect(await firstName()).toBe(main)
    expect(await rows.count()).toBe(20)

    const prev = page.getByRole('button', { name: 'Previous', exact: true })
    const next = page.getByRole('button', { name: 'Next', exact: true })
    expect(await prev.isDisabled()).toBe(true)
    await next.click()
    await expect.poll(() => footer.textContent()).toContain('page 2 of 2')
    expect(await rows.count()).toBe(4)
    expect(await next.isDisabled()).toBe(true)
    await prev.click()
    await expect.poll(() => footer.textContent()).toContain('page 1 of 2')

    // sort is a dropdown: pick any order directly
    const sort = page.getByLabel('Sort workers')
    await sort.selectOption('name')
    await expect.poll(() => footer.textContent()).toContain('sorted by name')
    expect(await firstName()).toBe(main) // "alpha-main" < "w-00"
    expect(await rows.nth(1).locator('.nm').textContent()).toBe('w-00')
    // changing sort while on page 2 resets to page 1
    await next.click()
    await expect.poll(() => footer.textContent()).toContain('page 2 of 2')
    await sort.selectOption('requests')
    await expect
      .poll(() => footer.textContent())
      .toBe('24 workers · page 1 of 2 · sorted by requests')
    for (const key of ['errors', 'p99']) await sort.selectOption(key)
    await sort.selectOption('deployed')
    await expect.poll(() => footer.textContent()).toContain('sorted by recently deployed')

    const status = page.getByRole('group', { name: 'Status' })
    const seg = (n: string) => status.getByRole('button', { name: new RegExp(`^${n}`) })
    expect(await seg('All').textContent()).toContain('24')
    expect(await seg('Active').textContent()).toContain('21')
    expect(await seg('Errors').textContent()).toContain('1')
    expect(await seg('Other').textContent()).toContain('2')

    await seg('Errors').click()
    expect(await seg('Errors').getAttribute('aria-pressed')).toBe('true')
    expect(await seg('All').getAttribute('aria-pressed')).toBe('false')
    await expect.poll(() => footer.textContent()).toContain('1 worker · page 1 of 1')
    expect(await rows.locator('.nm').allTextContents()).toEqual(['w-00'])
    expect(await rows.first().textContent()).toContain('FAILED')

    await seg('Other').click()
    await expect.poll(() => rows.locator('.nm').allTextContents()).toEqual(['w-01', 'w-02'])
    await seg('Active').click()
    await expect.poll(() => footer.textContent()).toContain('21 workers · page 1 of 2')
    expect(await rows.locator('.nm').allTextContents()).not.toContain('w-00')
    await seg('All').click()
    await expect.poll(() => footer.textContent()).toContain('24 workers')
    await page.context().close()
  }, 90_000)

  it('list: More actions row menu opens details and copies the URL', async () => {
    const page = await openPage('/workers')
    const row = page
      .getByRole('row')
      .filter({ has: page.getByRole('link', { name: main, exact: true }) })
    await row.getByRole('button', { name: 'More actions' }).click()
    const menu = page.getByRole('menu')
    expect(await menu.getByRole('menuitem').allTextContents()).toEqual([
      'Open details',
      'Copy URL',
      'Delete worker',
    ])
    // The menu is teleported outside `.app`; its items must not be underlined.
    expect(
      await menu
        .getByRole('menuitem')
        .evaluateAll((els) => els.map((el) => getComputedStyle(el).textDecorationLine))
    ).toEqual(['none', 'none', 'none'])
    await menu.getByRole('menuitem', { name: 'Copy URL' }).click()
    await expect.poll(() => clipboard(page)).toBe(`https://${main}.workers.example.com`)
    await page.getByText('copied', { exact: true }).waitFor()
    expect(await menu.count()).toBe(0)

    // the menu also opens on right-click; Open details navigates
    await row.locator('.sm').first().click({ button: 'right' })
    await page.getByRole('menuitem', { name: 'Open details' }).click()
    await page.waitForURL(`**/workers/${main}?team=${team}`)
    await page.getByRole('heading', { name: main, level: 1 }).waitFor()
    await page.context().close()
  }, 60_000)

  it('list: create dialog validates the name, cancels, and creates from a template card', async () => {
    const page = await openPage('/workers')
    await page.getByRole('button', { name: 'Create worker', exact: true }).click()
    const dialog = page.getByRole('dialog', { name: 'Create worker' })
    await dialog.getByPlaceholder('my-worker').fill('Bad_Name')
    await dialog.getByRole('button', { name: 'Create and deploy' }).click()
    await dialog.getByRole('alert').filter({ hasText: 'Invalid worker name.' }).waitFor()
    expect(await dialog.getByPlaceholder('my-worker').getAttribute('aria-invalid')).toBe('true')
    expect((await detail('Bad_Name')).status).toBe(404)
    await dialog.getByRole('button', { name: 'Cancel', exact: true }).click()
    await dialog.waitFor({ state: 'detached' })

    // reopening resets the form
    await page.getByRole('button', { name: 'Create worker', exact: true }).click()
    expect(await dialog.getByPlaceholder('my-worker').inputValue()).toBe('')
    expect(await dialog.getByRole('alert').count()).toBe(0)
    await dialog.getByRole('button', { name: 'Cancel', exact: true }).click()
    await dialog.waitFor({ state: 'detached' })

    // every template card opens the dialog with its source preselected --
    // except Container: it is an opt-in feature card that renders only when
    // the cell reports the containers capability, which this harness cell
    // never does (the capability gating itself is covered below).
    expect(await page.getByRole('button', { name: /^Container/ }).count()).toBe(0)
    const cards: [string, string][] = [
      ['Hello World', 'hello'],
      ['JSON API', 'json-api'],
      ['Edge redirect', 'redirect'],
      ['Cron job', 'cron'],
      ['Durable Object', 'durable-object'],
      ['KV + D1', 'kv-d1'],
      ['Analytics Engine', 'analytics-engine'],
      ['R2 object storage', 'r2'],
      ['Workflow', 'workflow'],
      ['Queue', 'queue'],
    ]
    for (const [title, key] of cards) {
      await page.getByRole('button', { name: new RegExp(`^${title.replace('+', '\\+')}`) }).click()
      expect(await dialog.getByLabel('Source', { exact: true }).inputValue()).toBe(key)
      await dialog.getByRole('button', { name: 'Cancel', exact: true }).click()
      await dialog.waitFor({ state: 'detached' })
    }

    await page.getByRole('button', { name: /^Cron job/ }).click()
    await dialog.getByPlaceholder('my-worker').fill('cron-from-card')
    await dialog.getByRole('button', { name: 'Create and deploy' }).click()
    await dialog.waitFor({ state: 'detached', timeout: 20_000 })
    const created = await activeVersion('cron-from-card')
    expect(created.worker.activeVersionId).toBeTruthy()
    await page.getByRole('link', { name: 'cron-from-card', exact: true }).waitFor()
    await page.context().close()
  }, 60_000)

  it('list: the Container template card follows the cell containers capability', async () => {
    // capCell never reported capabilities: the opt-in Container card stays
    // hidden, and the capability-gated cards are disabled just as the plane
    // refuses them -- an unreported cell supports no optional bit.
    const bare = await openPage('/workers', capCell)
    await bare.getByRole('button', { name: /^Hello World/ }).waitFor()
    expect(await bare.getByRole('button', { name: /^Container/ }).count()).toBe(0)
    const bareCron = bare.getByRole('button', { name: /^Cron job/ })
    await expect
      .poll(
        async () =>
          (await bareCron.isDisabled()) && (await bareCron.innerText()).includes('lacks cron')
      )
      .toBe(true)
    await expect.poll(() => bare.getByRole('button', { name: /^KV \+ D1/ }).isDisabled()).toBe(true)
    await bare.context().close()

    // Once the cell reports containers the card shows and preselects the
    // container source -- and the cards whose requirements the reported
    // capabilities do not cover flip to disabled.
    await h.pool.query('update plane_cells set capabilities=$1::jsonb where cell_id=$2', [
      JSON.stringify({ containers: true }),
      capCell,
    ])
    const page = await openPage('/workers', capCell)
    const card = page.getByRole('button', { name: /^Container/ })
    await card.waitFor()
    expect(await card.isDisabled()).toBe(false)
    const cron = page.getByRole('button', { name: /^Cron job/ })
    expect(await cron.isDisabled()).toBe(true)
    expect(await cron.innerText()).toContain('lacks cron')
    const analytics = page.getByRole('button', { name: /^Analytics Engine/ })
    expect(await analytics.isDisabled()).toBe(true)
    expect(await analytics.innerText()).toContain('lacks analyticsEngine')
    const r2 = page.getByRole('button', { name: /^R2 object storage/ })
    expect(await r2.isDisabled()).toBe(true)
    expect(await r2.innerText()).toContain('lacks r2')
    const workflow = page.getByRole('button', { name: /^Workflow/ })
    expect(await workflow.isDisabled()).toBe(true)
    expect(await workflow.innerText()).toContain('lacks workflows')
    const queue = page.getByRole('button', { name: /^Queue/ })
    expect(await queue.isDisabled()).toBe(true)
    expect(await queue.innerText()).toContain('lacks d1, queue')
    await card.click()
    const dialog = page.getByRole('dialog', { name: 'Create worker' })
    expect(await dialog.getByLabel('Source', { exact: true }).inputValue()).toBe('container')
    await dialog.getByRole('button', { name: 'Cancel', exact: true }).click()
    await dialog.waitFor({ state: 'detached' })
    await page.context().close()
  }, 60_000)

  it('list: create dialog git source shows Retry on load failure and the Manage link', async () => {
    const page = await openPage('/workers')
    let failures = 0
    await page.route('**/api/v1/git-deploy/installations', (route) => {
      failures++
      return route.fulfill({
        status: 500,
        contentType: 'application/json',
        body: JSON.stringify({ error: { message: 'installations exploded' } }),
      })
    })
    await page.getByRole('button', { name: 'Create worker', exact: true }).click()
    const dialog = page.getByRole('dialog', { name: 'Create worker' })
    await dialog.getByLabel('Source', { exact: true }).selectOption('git')
    const alert = dialog.getByRole('alert')
    await alert.filter({ hasText: 'installations exploded' }).waitFor()
    expect(await dialog.getByRole('button', { name: 'Create and queue build' }).isDisabled()).toBe(
      true
    )
    expect(failures).toBeGreaterThanOrEqual(1)

    // the plane works again → Retry clears the error; no installations
    // exist, so the dialog offers the settings link instead of a picker
    await page.unroute('**/api/v1/git-deploy/installations')
    await alert.getByRole('button', { name: 'Retry' }).click()
    await alert.waitFor({ state: 'detached' })
    const manage = dialog.getByRole('link', { name: 'Manage GitHub installations' })
    expect(await manage.getAttribute('href')).toBe('/settings#github')
    await manage.click()
    // Switching the source to git is unsaved create-dialog work, so leaving
    // for settings asks first.
    const guard = page.getByRole('alertdialog', { name: 'Discard unsaved changes?' })
    await guard.getByRole('button', { name: 'Discard', exact: true }).click()
    await page.waitForURL('**/settings#github')
    await page.locator('#github').waitFor()
    await page.context().close()
  }, 60_000)

  /* ------------------------------------------------------------------ */
  /* Worker detail shell                                                */
  /* ------------------------------------------------------------------ */

  it('detail: Copy URL, Visit, tab navigation and unknown-worker 404', async () => {
    const page = await openPage(`/workers/${main}?team=${team}`)
    await page.getByRole('heading', { name: main, level: 1 }).waitFor()
    const url = `https://${main}.workers.example.com`
    await page.getByRole('button', { name: 'Copy URL', exact: true }).click()
    await expect.poll(() => clipboard(page)).toBe(url)

    await page.evaluate(() => {
      const w = window as unknown as { __opened: unknown[] }
      w.__opened = []
      window.open = (...args: unknown[]) => {
        w.__opened.push(args)
        return null
      }
    })
    await page.getByRole('button', { name: 'Visit', exact: true }).click()
    expect(
      await page.evaluate(() => (window as unknown as { __opened: unknown[] }).__opened)
    ).toEqual([[url, '_blank', 'noopener']])

    const tabs = [
      ['Deployments', '/deployments'],
      ['Logs', '/logs'],
      ['Cron', '/cron'],
      ['Variables', '/variables'],
      ['Bindings', '/bindings'],
      ['Files', '/files'],
      ['Domains', '/domains'],
      ['Settings', '/settings'],
      ['Overview', ''],
    ]
    const tabBar = page.locator('.sub', {
      has: page.getByRole('link', { name: 'Deployments', exact: true }),
    })
    for (const [label, suffixPath] of tabs) {
      const tab = tabBar.getByRole('link', { name: label, exact: true })
      await tab.click()
      await page.waitForURL(`**/workers/${main}${suffixPath}?team=${team}`)
      await expect.poll(() => tab.getAttribute('aria-current')).toBe('page')
    }

    await page.goto(`/workers/no-such-worker?team=${team}`, { waitUntil: 'domcontentloaded' })
    await page.getByRole('heading', { name: 'Worker not found' }).waitFor()
    expect(await page.locator('main').textContent()).toContain(
      'No worker named no-such-worker exists'
    )
    await page.getByRole('link', { name: '← Back to workers' }).click()
    await page.waitForURL('**/workers')
    await page.context().close()
  }, 60_000)

  it('detail: Deploy dialog edits source and manages modules (add/replace/upload/remove)', async () => {
    const name = 'dlg-edit'
    await createWorker(name)
    await deploy(name, src('v1'))
    const before = (await activeVersion(name)).worker.activeVersionId
    const page = await openPage(`/workers/${name}?team=${team}`)
    await page.getByRole('button', { name: 'Deploy', exact: true }).click()
    const dialog = page.getByRole('dialog', { name: 'Deploy worker' })
    const editor = dialog.locator('textarea.mono:not(.inp)')
    await expect.poll(() => editor.inputValue()).toContain('"v1"')
    await editor.fill(
      'import h from "./lib/util.js"\nexport default{fetch(){return new Response(h())}}'
    )

    const mods = dialog.locator('details', { hasText: 'Manage modules' })
    await mods.locator('summary').click()
    const moduleSelect = dialog.getByLabel('Module', { exact: true })
    const pathInput = mods.getByLabel('Module path')
    // add an empty JS module by path
    await pathInput.fill('lib/util.js')
    await mods.getByRole('button', { name: 'Add module' }).click()
    await expect.poll(() => moduleSelect.inputValue()).toBe('lib/util.js')
    expect(await editor.inputValue()).toBe('')
    // adding the same path again is rejected client-side; the button flips to Replace
    await pathInput.fill('lib/util.js')
    expect(await mods.getByRole('button', { name: 'Replace module' }).count()).toBe(1)
    // replace requires a file
    await mods.getByRole('button', { name: 'Replace module' }).click()
    await mods.getByRole('alert').filter({ hasText: 'Choose a replacement file' }).waitFor()
    await mods.getByLabel('File').setInputFiles({
      name: 'util.js',
      mimeType: 'text/javascript',
      buffer: Buffer.from('export default () => "from-file"'),
    })
    await mods.getByRole('button', { name: 'Replace module' }).click()
    await expect.poll(() => editor.inputValue()).toBe('export default () => "from-file"')
    // upload a file as a new text module; its name fills the path
    await mods.getByLabel('File').setInputFiles({
      name: 'notes.txt',
      mimeType: 'text/plain',
      buffer: Buffer.from('plain notes'),
    })
    expect(await pathInput.inputValue()).toBe('notes.txt')
    await mods.getByLabel('Type').selectOption('text')
    await mods.getByRole('button', { name: 'Add module' }).click()
    await expect.poll(() => moduleSelect.inputValue()).toBe('notes.txt')
    expect(await moduleSelect.locator('option').allTextContents()).toEqual([
      'main.js · esModule',
      'lib/util.js · esModule',
      'notes.txt · text',
    ])
    // the entrypoint cannot be removed; others can
    await moduleSelect.selectOption('main.js')
    expect(await mods.getByRole('button', { name: 'Remove main.js' }).isDisabled()).toBe(true)
    await moduleSelect.selectOption('notes.txt')
    await mods.getByRole('button', { name: 'Remove notes.txt' }).click()
    await expect
      .poll(() => moduleSelect.locator('option').allTextContents())
      .toEqual(['main.js · esModule', 'lib/util.js · esModule'])
    expect(await moduleSelect.inputValue()).toBe('main.js')

    await dialog.getByRole('button', { name: 'Save and deploy', exact: true }).click()
    await dialog.waitFor({ state: 'detached', timeout: 15_000 })
    const after = (await activeVersion(name)).worker.activeVersionId!
    expect(after).not.toBe(before)
    const source = await ok<{ mainModule: string; modules: { name: string; text?: string }[] }>(
      'GET',
      `${workerApi(name)}/versions/${after}/source`
    )
    expect(source.mainModule).toBe('main.js')
    expect(Object.fromEntries(source.modules.map((m) => [m.name, m.text]))).toEqual({
      'main.js': 'import h from "./lib/util.js"\nexport default{fetch(){return new Response(h())}}',
      'lib/util.js': 'export default () => "from-file"',
    })
    await page.getByText(after, { exact: false }).first().waitFor()
    await page.context().close()
  }, 60_000)

  it('detail: Deploy dialog shows deployError for invalid source/modules and Cancel discards', async () => {
    const name = 'dlg-err'
    await createWorker(name)
    await deploy(name, src('v1'))
    const versionsBefore = (await activeVersion(name)).versions.length
    const page = await openPage(`/workers/${name}?team=${team}`)
    await page.getByRole('button', { name: 'Deploy', exact: true }).click()
    const dialog = page.getByRole('dialog', { name: 'Deploy worker' })
    const editor = dialog.locator('textarea.mono:not(.inp)')
    await expect.poll(() => editor.inputValue()).toContain('"v1"')
    const error = dialog.locator('[data-deploy-error]')

    // empty ES module source: the plane rejects it, the dialog stays open
    await editor.fill('')
    await dialog.getByRole('button', { name: 'Save and deploy', exact: true }).click()
    await expect
      .poll(async () => ((await error.textContent().catch(() => '')) ?? '').length)
      .toBeGreaterThan(0)
    expect(await dialog.isVisible()).toBe(true)

    // fix main.js, but add an invalid (empty) JS module → also rejected
    await editor.fill('export default{fetch(){return new Response("v2")}}')
    const mods = dialog.locator('details', { hasText: 'Manage modules' })
    await mods.locator('summary').click()
    await mods.getByLabel('Module path').fill('empty.js')
    await mods.getByRole('button', { name: 'Add module' }).click()
    await expect
      .poll(() => dialog.getByLabel('Module', { exact: true }).inputValue())
      .toBe('empty.js')
    await dialog.getByRole('button', { name: 'Save and deploy', exact: true }).click()
    await expect
      .poll(async () => ((await error.textContent().catch(() => '')) ?? '').length)
      .toBeGreaterThan(0)
    // client-side module path validation
    await mods.getByLabel('Module path').fill('../escape.js')
    await mods.getByRole('button', { name: 'Add module' }).click()
    await mods.getByRole('alert').filter({ hasText: 'Enter a relative module path' }).waitFor()

    // Cancel with edited source asks in an alert dialog before discarding.
    // Dismiss the persistent error toasts first so they do not cover the
    // dialog footer in the browser viewport.
    while ((await page.getByRole('button', { name: 'Dismiss', exact: true }).count()) > 0)
      await page.getByRole('button', { name: 'Dismiss', exact: true }).first().click()
    await dialog.getByRole('button', { name: 'Cancel', exact: true }).click()
    let discard = page.getByRole('alertdialog')
    await expect
      .poll(() => discard.textContent())
      .toContain('You have unsaved changes. Leaving now will discard them.')
    await discard.getByRole('button', { name: 'Cancel' }).click()
    await discard.waitFor({ state: 'detached' })
    expect(await dialog.isVisible()).toBe(true)
    await dialog.getByRole('button', { name: 'Cancel', exact: true }).click()
    discard = page.getByRole('alertdialog')
    await discard.getByRole('button', { name: 'Discard' }).click()
    await dialog.waitFor({ state: 'detached' })
    await discard.waitFor({ state: 'detached' })
    expect((await activeVersion(name)).versions.length).toBe(versionsBefore)

    // reopening reloads the live source, discarding the cancelled edits
    await page.getByRole('button', { name: 'Deploy', exact: true }).click()
    await expect
      .poll(() => dialog.locator('textarea.mono:not(.inp)').inputValue())
      .toContain('"v1"')
    expect(await dialog.getByLabel('Module', { exact: true }).locator('option').count()).toBe(1)
    expect(await error.count()).toBe(0)
    await page.context().close()
  }, 60_000)

  it('detail: Deploy dialog blocks activation of JSON vars on a cell without jsonBindings', async () => {
    const name = 'json-w'
    const setCaps = (caps: object) =>
      h.pool.query(
        "update plane_cells set capabilities=coalesce(capabilities,'{}'::jsonb)||$1::jsonb where cell_id=$2",
        [JSON.stringify(caps), jsonCell]
      )
    await createWorker(name, jsonCell)
    await setCaps({ jsonBindings: true })
    const base0 = (await deploy(name, src('json'), jsonCell)).version.versionId
    await deploy(name, src('json'), jsonCell, { baseVersionId: base0, jsonVars: { CFG: { a: 1 } } })
    await setCaps({ jsonBindings: false })
    const page = await openPage(`/workers/${name}?team=${team}`, jsonCell)
    await page.getByRole('button', { name: 'Deploy', exact: true }).click()
    const dialog = page.getByRole('dialog', { name: 'Deploy worker' })
    await dialog
      .getByText('This cell supports saving JSON variables as a candidate only.')
      .waitFor()
    expect(
      await dialog.getByRole('button', { name: 'Save and deploy', exact: true }).isDisabled()
    ).toBe(true)
    const save = dialog.getByRole('button', { name: 'Save version', exact: true })
    expect(await save.isDisabled()).toBe(false)
    expect(
      await dialog.getByText(/Save version keeps the current active version live/).count()
    ).toBe(1)
    await dialog.getByRole('button', { name: 'Cancel', exact: true }).click()
    await dialog.waitFor({ state: 'detached' })
    await page.context().close()
  }, 60_000)

  it('detail: delete opens the confirm dialog and removes the worker', async () => {
    const name = 'doomed'
    await createWorker(name)
    const page = await openPage(`/workers/${name}?team=${team}`)
    expect(await page.getByRole('button', { name: 'More', exact: true }).count()).toBe(0)
    const directDelete = page.getByRole('button', { name: 'Delete worker', exact: true })
    await directDelete.click()
    const confirm = page.getByRole('alertdialog', { name: `Delete ${name}?` })
    await confirm.getByText(`Delete ${name}?`).waitFor()
    // cancel first: nothing happens and focus returns to the trigger
    await confirm.getByRole('button', { name: 'Cancel' }).click()
    await confirm.waitFor({ state: 'detached' })
    expect((await detail(name)).status).toBe(200)
    await directDelete.click()
    await confirm.getByRole('button', { name: 'Delete worker' }).click()
    await page.waitForURL((u) => u.pathname === '/workers')
    await expect.poll(async () => (await detail(name)).status).toBe(404)
    await page.getByRole('heading', { name: 'Workers', level: 1 }).waitFor()
    await expect.poll(() => page.getByRole('link', { name, exact: true }).count()).toBe(0)
    await page.context().close()
  }, 60_000)

  /* ------------------------------------------------------------------ */
  /* Overview                                                           */
  /* ------------------------------------------------------------------ */

  it('overview: hostname link + copy and both manage links', async () => {
    const page = await openPage(`/workers/${main}?team=${team}`)
    const host = `${main}.workers.example.com`
    const card = page.locator('section.card', { hasText: 'Hostnames' })
    const link = card.getByRole('link', { name: host, exact: true })
    expect(await link.getAttribute('href')).toBe(`https://${host}`)
    expect(await link.getAttribute('target')).toBe('_blank')
    expect(await link.getAttribute('rel')).toBe('noopener')
    await card.getByRole('button', { name: `Copy ${host} URL` }).click()
    await expect.poll(() => clipboard(page)).toBe(`https://${host}`)

    await card.getByRole('link', { name: 'manage →' }).click()
    await page.waitForURL(`**/workers/${main}/domains?team=${team}`)
    await page.getByRole('link', { name: 'Overview', exact: true }).click()
    await page.waitForURL(`**/workers/${main}?team=${team}`)
    const git = page.locator('section.card', { hasText: 'GitHub deployment' })
    await git.getByText('Not configured').waitFor()
    await git.getByRole('link', { name: 'manage →' }).click()
    await page.waitForURL(`**/workers/${main}/settings?team=${team}`)
    await page.context().close()
  }, 60_000)

  it('overview: shows and edits Worker labels', async () => {
    const name = 'label-w'
    await createWorker(name)
    const page = await openPage(`/workers/${name}?team=${team}`)
    const section = page.locator('[data-test="worker-labels"]')
    await section.getByText('No labels on this Worker yet.').waitFor()

    await section.getByRole('button', { name: 'Edit', exact: true }).click()
    await section.getByRole('button', { name: 'Add label', exact: true }).click()
    await section.getByLabel('Label key').fill('env')
    await section.getByLabel('Label value').fill('prod')
    const saved = page.waitForResponse(
      (r) => r.url().includes('/labels') && r.request().method() === 'PATCH',
      { timeout: 15_000 }
    )
    await section.getByRole('button', { name: 'Save', exact: true }).click()
    expect((await saved).status()).toBe(200)
    await section.getByText('env=prod', { exact: true }).waitFor()
    const afterSet = await detail(name)
    expect(
      (afterSet.body.data as { worker: { labels: Record<string, string> } }).worker.labels
    ).toEqual({ env: 'prod' })

    await section.getByRole('button', { name: 'Edit', exact: true }).click()
    await section.getByRole('button', { name: 'Remove label', exact: true }).click()
    const removed = page.waitForResponse(
      (r) => r.url().includes('/labels') && r.request().method() === 'PATCH',
      { timeout: 15_000 }
    )
    await section.getByRole('button', { name: 'Save', exact: true }).click()
    expect((await removed).status()).toBe(200)
    await section.getByText('No labels on this Worker yet.').waitFor()
    const afterRemove = await detail(name)
    expect(
      (afterRemove.body.data as { worker: { labels: Record<string, string> } }).worker.labels
    ).toEqual({})
    await page.context().close()
  }, 60_000)

  it('overview: cancels a queued GitHub deployment', async () => {
    const name = 'git-w'
    await createWorker(name)
    const installationId = String(100_000_000 + Math.floor(Math.random() * 800_000_000))
    await ok('PUT', `/api/v1/git-deploy/installations/${installationId}`, {
      appId: '123456',
      accountLogin: 'workers-e2e',
      accountType: 'Organization',
      privateKeySecretRef: 'file:/run/secrets/github_app_private_key',
      webhookSecretRef: 'file:/run/secrets/github_webhook_secret',
    })
    const scoped = `${workerApi(name)}/git-deploy`
    const { binding } = await ok<{ binding: { bindingId: string } }>('PUT', `${scoped}/binding`, {
      installationId,
      repository: 'OpenFlare-Test/workers-e2e',
      branch: 'main',
      rootDirectory: '.',
    })
    const deploymentId = `gd${Math.random().toString(16).slice(2).padEnd(24, '0').slice(0, 24)}`
    await h.pool.query(
      `insert into plane_git_deployments
         (deployment_id, binding_id, delivery_id, installation_id, team_id, cell_id,
          worker_id, worker_name, repo_owner, repo_name, branch, ref, commit_sha,
          root_directory, status, attempt_count, created_at, updated_at)
       values ($1,$2,$3,$4,$5,$6,$7,$8,'OpenFlare-Test','workers-e2e','main','refs/heads/main',$9,
               '.','QUEUED',0,now(),now())`,
      [
        deploymentId,
        binding.bindingId,
        `delivery-${deploymentId}`,
        installationId,
        team,
        cell,
        `${team}:${name}`,
        name,
        'f'.repeat(40),
      ]
    )
    const page = await openPage(`/workers/${name}?team=${team}`)
    const git = page.locator('section.card', { hasText: 'GitHub deployment' })
    await git.getByText('QUEUED', { exact: true }).waitFor()
    await git.getByText('fffffff', { exact: false }).first().waitFor()
    await git.getByRole('button', { name: 'Cancel', exact: true }).click()
    await expect
      .poll(async () => {
        const r = await api(h.consolePort, 'GET', `${scoped}/jobs?limit=5`)
        const jobs = (r.body.data as never as { jobs: { deploymentId: string; status: string }[] })
          .jobs
        return jobs.find((j) => j.deploymentId === deploymentId)?.status
      })
      .toBe('CANCELED')
    await git.getByText('CANCELED', { exact: true }).waitFor()
    await page.getByText('Deployment canceled').waitFor()
    expect(await git.getByRole('button', { name: 'Cancel', exact: true }).count()).toBe(0)
    await page.context().close()
  }, 60_000)

  /* ------------------------------------------------------------------ */
  /* Deployments tab                                                    */
  /* ------------------------------------------------------------------ */

  it('deployments: stuck-rollout banner polling, per-row compare dialog', async () => {
    const name = 'dep-w'
    await createWorker(name, depCell)
    const v1 = (await deploy(name, src('one'), depCell)).version.versionId
    const v2 = (await deploy(name, src('two'), depCell)).version.versionId
    const v3 = (await deploy(name, src('three'), depCell)).version.versionId
    const workerId = `${team}:${name}`
    // newest cell publication REJECTED with a tenant failure → stuck banner
    await h.pool.query(`update plane_publications set ack_status='APPLIED' where cell_id=$1`, [
      depCell,
    ])
    await h.pool.query(
      `update plane_publications set ack_status='REJECTED', ack_reason='tenant boot failed',
         ack_tenant_failures=$2::jsonb
       where cell_id=$1 and revision=(select max(revision) from plane_publications where cell_id=$1)`,
      [
        depCell,
        JSON.stringify([
          { tenant: workerId, code: 'BOOT', detail: 'ReferenceError: x is not defined' },
        ]),
      ]
    )

    const page = await openPage(`/workers/${name}/deployments?team=${team}`, depCell)
    const bannerBox = page.getByRole('status', { name: 'Rollout status' })
    const banner = bannerBox.getByText(/^Rollout rejected/)
    await banner.waitFor()
    await page.getByText('Live on all cells').first().waitFor()
    // the banner states the cell's reason exactly once, plus the tenant's own
    // error and what to do next (the inline history may repeat the reason)
    expect(await bannerBox.getByText('tenant boot failed', { exact: true }).count()).toBe(1)
    await bannerBox.getByText('ReferenceError: x is not defined').waitFor()
    await bannerBox.getByText(/^Review the cell-reported error/).waitFor()
    expect(await bannerBox.isVisible()).toBe(true)

    // REJECTED is terminal, so that banner does not poll. A rollout still in
    // flight (PENDING) does: once the cell reports APPLIED the banner
    // disappears by itself.
    await h.pool.query(
      `update plane_publications set ack_status='PENDING', ack_reason=null, ack_tenant_failures=null
       where cell_id=$1 and revision=(select max(revision) from plane_publications where cell_id=$1)`,
      [depCell]
    )
    await page.reload()
    const pendingBanner = page.getByText(/^Rollout pending/)
    await pendingBanner.waitFor()
    const polled = page.waitForRequest((r) =>
      r.url().includes(`/cells/${depCell}/publications?limit=1`)
    )
    await h.pool.query(`update plane_publications set ack_status='APPLIED' where cell_id=$1`, [
      depCell,
    ])
    await polled
    await pendingBanner.waitFor({ state: 'detached', timeout: 10_000 })

    // the rollout history is inline; the diff stays inside the dialog
    expect(await page.getByText('Publication history').count()).toBeGreaterThan(0)
    expect(await page.locator('details.version-diff').count()).toBe(0)
    // the active row has no Review; another row opens the dialog comparing
    // the active version (From) to that row's version (To)
    expect(
      await page
        .locator('tr', { hasText: v3 })
        .getByRole('button', { name: 'Review', exact: true })
        .count()
    ).toBe(0)
    await page
      .locator('tr', { hasText: v1 })
      .getByRole('button', { name: 'Review', exact: true })
      .click()
    const diff = page.getByRole('dialog', { name: 'Compare versions' })
    await diff.waitFor()
    // Anchored, case-sensitive: the accessible name includes the selected
    // version id, so a plain 'To' substring also matches 'From v-…to…'.
    const from = diff.getByLabel(/^From\b/)
    const to = diff.getByLabel(/^To\b/)
    expect(await from.inputValue()).toBe(v3)
    expect(await to.inputValue()).toBe(v1)
    const fieldRows = () => diff.locator('tbody th .vd-key').allTextContents()
    await expect.poll(fieldRows).toContain('bundleSha256')
    await to.selectOption(v3)
    await diff.getByText('No configuration or bundle changes').waitFor()
    await to.selectOption(v2)
    await expect.poll(fieldRows).toContain('bundleSha256')
    await diff.getByRole('button', { name: 'Close', exact: true }).click()
    await diff.waitFor({ state: 'detached' })

    // direct rollback action on an inactive row names both versions before posting
    expect(
      await page
        .locator('tr', { hasText: v3 })
        .getByRole('button', { name: 'Roll back to this version', exact: true })
        .count()
    ).toBe(0)
    const inactiveRow = page.locator('tr', { hasText: v1 })
    await inactiveRow
      .getByRole('button', { name: 'Roll back to this version', exact: true })
      .click()
    const rollback = page.getByRole('alertdialog', { name: `Roll back to version ${v1}?` })
    await rollback.waitFor()
    expect(await rollback.textContent()).toContain(`currently-serving version ${v3}`)
    expect(await rollback.textContent()).toContain(v1)
    await rollback.getByRole('button', { name: 'Cancel', exact: true }).click()
    await rollback.waitFor({ state: 'detached' })
    expect((await activeVersion(name, depCell)).worker.activeVersionId).toBe(v3)

    await inactiveRow
      .getByRole('button', { name: 'Roll back to this version', exact: true })
      .click()
    await rollback.waitFor()
    await rollback.getByRole('button', { name: 'Roll back', exact: true }).click()
    await expect
      .poll(async () => (await activeVersion(name, depCell)).worker.activeVersionId)
      .toBe(v1)
    await page.context().close()
  }, 120_000)

  /* ------------------------------------------------------------------ */
  /* Files / Cron / Bindings                                            */
  /* ------------------------------------------------------------------ */

  it('files: select a file, edit, Save & deploy creates a publication', async () => {
    const name = 'files-w'
    await createWorker(name)
    await deploy(name, [
      {
        name: 'main.js',
        type: 'esModule',
        text: 'import m from "./msg.js"\nexport default{fetch(){return new Response(m)}}',
      },
      { name: 'msg.js', type: 'esModule', text: 'export default "hello"' },
    ])
    const before = (await activeVersion(name)).worker.activeVersionId
    const page = await openPage(`/workers/${name}/files?team=${team}`)
    const fileButton = (n: string) =>
      page.getByRole('button', { name: new RegExp(`^${n.replace('.', '\\.')}`) })
    await fileButton('msg.js').waitFor()
    await expect.poll(() => page.locator('.cm-content').textContent()).toContain('import m from')
    await fileButton('msg.js').click()
    await expect
      .poll(() => page.locator('.cm-content').textContent())
      .toBe('export default "hello"')
    await page.locator('.cm-content').click()
    await page.keyboard.press('ControlOrMeta+a')
    await page.keyboard.type('export default "edited"')
    await page.getByText('unsaved changes').waitFor()
    const pubsBefore = await h.pool.query(
      'select max(revision) r from plane_publications where cell_id=$1',
      [cell]
    )
    await page.getByRole('button', { name: 'Save & deploy' }).click()
    const review = page.getByRole('dialog', { name: 'Review changes before deploying' })
    await review.waitFor()
    await review.getByText('export default "edited"').waitFor()
    await review.getByText('export default "hello"').waitFor()
    await review.getByRole('button', { name: 'Save version only' }).waitFor()
    await review.getByRole('button', { name: 'Save & deploy', exact: true }).click()
    await page.getByText('deployed — waiting for the edge').waitFor()
    await expect
      .poll(async () => (await activeVersion(name)).worker.activeVersionId)
      .not.toBe(before)

    const after = (await activeVersion(name)).worker.activeVersionId!
    expect(after).not.toBe(before)
    const source = await ok<{ modules: { name: string; text: string }[] }>(
      'GET',
      `${workerApi(name)}/versions/${after}/source`
    )
    expect(source.modules.find((m) => m.name === 'msg.js')?.text).toBe('export default "edited"')
    const pubs = await ok<{
      publications: { revision: number; versionId: string; workerId: string }[]
    }>(
      'GET',
      `/api/v1/cells/${cell}/publications?limit=5&workerId=${encodeURIComponent(`${team}:${name}`)}`
    )
    const pub = pubs.publications[0]!
    expect(pub.versionId).toBe(after)
    expect(pub.revision).toBeGreaterThan(Number(pubsBefore.rows[0].r))
    // the reloaded tab shows the saved text
    await fileButton('msg.js').click()
    await expect
      .poll(() => page.locator('.cm-content').textContent())
      .toBe('export default "edited"')
    await page.context().close()
  }, 60_000)

  it('files: Save version only saves a new version without changing the active one', async () => {
    const name = 'files-w3'
    await createWorker(name)
    await deploy(name, src('one'))
    const before = (await activeVersion(name)).worker.activeVersionId
    const page = await openPage(`/workers/${name}/files?team=${team}`)
    try {
      await expect.poll(() => page.locator('.cm-content').textContent()).toContain('one')
      await page.locator('.cm-content').click()
      await page.keyboard.press('ControlOrMeta+a')
      await page.keyboard.type('export default{fetch(){return new Response("staged")}}')
      await page.getByRole('button', { name: 'Save & deploy' }).click()
      const review = page.getByRole('dialog', { name: 'Review changes before deploying' })
      await review.waitFor()
      await review.getByRole('button', { name: 'Save version only' }).click()
      await page.getByText('Version saved without deploying').waitFor()
      await expect.poll(async () => (await activeVersion(name)).versions.length).toBeGreaterThan(1)
      expect((await activeVersion(name)).worker.activeVersionId).toBe(before)
    } finally {
      await page.context().close()
    }
  }, 60_000)

  // Regression: [name].vue keys <NuxtPage> on detail.versions.length; the Files
  // tab must be exempt, or the version created by "Save & deploy" remounts it
  // and wipes the "rolling out to the edge…" / "live · rev N" status.
  it('files: Save & deploy shows rollout progress until the cell applies it', async () => {
    const name = 'files-w2'
    await createWorker(name)
    await deploy(name, [
      {
        name: 'main.js',
        type: 'esModule',
        text: 'export default{fetch(){return new Response("a")}}',
      },
    ])
    const page = await openPage(`/workers/${name}/files?team=${team}`)
    try {
      await expect.poll(() => page.locator('.cm-content').textContent()).toContain('Response("a")')
      await page.locator('.cm-content').click()
      await page.keyboard.press('ControlOrMeta+a')
      await page.keyboard.type('export default{fetch(){return new Response("b")}}')
      await page.getByRole('button', { name: 'Save & deploy' }).click()
      const review = page.getByRole('dialog', { name: 'Review changes before deploying' })
      await review.waitFor()
      await review.getByRole('button', { name: 'Save & deploy', exact: true }).click()
      await page.getByText('deployed — waiting for the edge').waitFor()
      await page.getByText('rolling out to the edge…').waitFor({ timeout: 5_000 })
      await h.pool.query(`update plane_publications set ack_status='APPLIED' where cell_id=$1`, [
        cell,
      ])
      await page.getByText(/^live · rev \d+$/).waitFor({ timeout: 10_000 })
    } finally {
      await page.context().close()
    }
  }, 60_000)

  it('cron: lists the active triggers and links into cron-filtered logs', async () => {
    const name = 'cron-w'
    await createWorker(name)
    await deploy(name, src('cron'), cell, {
      crons: [
        { scheduleId: 'five', expression: '*/5 * * * *' },
        { scheduleId: 'hourly', expression: '0 * * * *' },
      ],
    })
    const workerId = `${team}:${name}`
    let seq = 0
    const t0 = Date.now() - 3_600_000
    async function seedRun(at: number, outcome: string) {
      await h.seedLogs(cell, [
        {
          workerId,
          bootId: 'b',
          seq: ++seq,
          tsMs: at + 500,
          level: outcome === 'ok' ? 'info' : 'error',
          kind: 'cron',
          message: `cron */5 * * * * scheduled ${new Date(at).toISOString()}`,
          outcome,
        },
      ])
    }
    await seedRun(t0, 'ok')
    await seedRun(t0 + 300_000, 'exception')

    const page = await openPage(`/workers/${name}/cron?team=${team}`)
    await page.getByText('2 schedules').waitFor()
    const rows = page.locator('tbody tr')
    expect(await rows.count()).toBe(2)
    // last run = newest run-closing record of that expression
    await expect.poll(() => rows.nth(0).textContent()).toContain('exception')
    // each row loads its last run independently, so this one may still be loading
    await expect.poll(() => rows.nth(1).textContent()).toContain('never')

    const all = page.getByRole('link', { name: 'View cron events in Logs' })
    expect(await all.getAttribute('href')).toContain('kind=cron')

    await rows.nth(0).getByRole('link', { name: 'View runs →' }).click()
    await page.waitForURL(/\/logs\?/)
    const url = new URL(page.url())
    expect(url.searchParams.get('kind')).toBe('cron')
    expect(url.searchParams.get('q')).toBe('cron */5 * * * * scheduled')
    await page
      .getByText(/cron \*\/5 \* \* \* \* scheduled/)
      .first()
      .waitFor()
    // the worker's Observability link sits beside Refresh, not on its own row,
    // and histogram bars stay slim however few buckets the window has
    const obs = await page.getByRole('link', { name: 'Open in Observability' }).boundingBox()
    const refresh = await page.getByRole('button', { name: 'Refresh' }).boundingBox()
    expect(Math.abs(obs!.y - refresh!.y)).toBeLessThan(4)
    const widths = await page
      .locator('[data-hist-bucket] > div')
      .evaluateAll((els) => els.map((e) => e.getBoundingClientRect().width))
    expect(widths.length).toBeGreaterThan(0)
    expect(Math.max(...widths)).toBeLessThanOrEqual(24)
    if (process.env.LOGS_SHOT) await page.screenshot({ path: process.env.LOGS_SHOT })
    await page.context().close()
  }, 60_000)

  it('cron page fits a narrow viewport in both locales, with and without schedules', async () => {
    // No schedules: the ad hoc hint alone used to stretch the document.
    const emptyName = 'cronnarrow-w'
    await createWorker(emptyName)
    await deploy(emptyName, src('cronnarrow'))
    // One schedule: the wide table must scroll in its own region instead.
    const tableName = 'cronnarrow2-w'
    await createWorker(tableName)
    await deploy(tableName, src('cronnarrow'), cell, {
      crons: [{ scheduleId: 'five', expression: '*/5 * * * *' }],
    })

    for (const locale of ['en', 'zh-CN'] as const) {
      const narrow = { locale, viewport: { width: 375, height: 800 } }
      let page = await openPage(`/workers/${emptyName}/cron?team=${team}`, cell, narrow)
      try {
        const hint = page.locator('.cron-adhoc-hint')
        await hint.waitFor()
        // The section title proves the requested locale took effect (the
        // static html lang attribute is not rewritten by the app).
        await expect
          .poll(() => page.locator('section.card .sec-t').first().textContent())
          .toBe(locale === 'zh-CN' ? '\u5b9a\u65f6\u89e6\u53d1\u5668' : 'Cron triggers')
        const widths = await page.evaluate(() => ({
          scroll: document.documentElement.scrollWidth,
          client: document.documentElement.clientWidth,
        }))
        expect(widths.scroll, locale).toBeLessThanOrEqual(widths.client + 1)
        expect(await hint.evaluate((el) => getComputedStyle(el).whiteSpace), locale).toBe('normal')
        const hintBox = await hint.boundingBox()
        expect(hintBox, locale).not.toBeNull()
        expect(hintBox!.x + hintBox!.width, locale).toBeLessThanOrEqual(376)
        // The ad hoc form below the hint stays inside the viewport.
        const inputBox = await page.locator('section.card form input').boundingBox()
        expect(inputBox, locale).not.toBeNull()
        expect(inputBox!.x + inputBox!.width, locale).toBeLessThanOrEqual(376)
      } finally {
        await page.context().close()
      }

      page = await openPage(`/workers/${tableName}/cron?team=${team}`, cell, narrow)
      try {
        await page.locator('.cron-table-wrap tbody tr').first().waitFor()
        // The section title proves the requested locale took effect (the
        // static html lang attribute is not rewritten by the app).
        await expect
          .poll(() => page.locator('section.card .sec-t').first().textContent())
          .toBe(locale === 'zh-CN' ? '\u5b9a\u65f6\u89e6\u53d1\u5668' : 'Cron triggers')
        const widths = await page.evaluate(() => ({
          scroll: document.documentElement.scrollWidth,
          client: document.documentElement.clientWidth,
        }))
        expect(widths.scroll, locale).toBeLessThanOrEqual(widths.client + 1)
        const wrap = page.locator('.cron-table-wrap')
        const info = await wrap.evaluate((el) => ({
          overflowX: getComputedStyle(el).overflowX,
          scrollWidth: el.scrollWidth,
          clientWidth: el.clientWidth,
        }))
        expect(info.overflowX, locale).toBe('auto')
        expect(info.scrollWidth, locale).toBeGreaterThan(info.clientWidth)
        // Row actions are reachable by scrolling the region to its end.
        const action = page.locator('.cron-table-wrap tbody .tbl-acts button').first()
        await action.waitFor()
        await wrap.evaluate((el) => {
          el.scrollLeft = el.scrollWidth
        })
        const box = await action.boundingBox()
        expect(box, locale).not.toBeNull()
        expect(box!.x, locale).toBeGreaterThanOrEqual(0)
        expect(box!.x + box!.width, locale).toBeLessThanOrEqual(376)
      } finally {
        await page.context().close()
      }
    }
  }, 60_000)

  it('cron page keeps its width on a narrow viewport while the last runs load', async () => {
    const name = 'cronloading-w'
    await createWorker(name)
    await deploy(name, src('cronloading'), cell, {
      // Wide enough to push the last-run column past the viewport.
      crons: [{ scheduleId: 'every-five-minutes-all-day', expression: '*/5 * * * *' }],
    })
    const page = await openPage(`/workers/${name}?team=${team}`, cell, {
      locale: 'en',
      viewport: { width: 375, height: 800 },
    })
    try {
      // Hold the last-run query so the skeleton stays in the table cell.
      await page.route(/\/logs\?.*kind=cron/, () => undefined)
      await page.goto(`/workers/${name}/cron?team=${team}`)
      await page.locator('.cron-table-wrap tbody .sk-stack').first().waitFor()
      const widths = await page.evaluate(() => ({
        scroll: document.documentElement.scrollWidth,
        client: document.documentElement.clientWidth,
      }))
      expect(widths.scroll).toBeLessThanOrEqual(widths.client + 1)
    } finally {
      await page.unrouteAll({ behavior: 'ignoreErrors' })
      await page.context().close()
    }
  }, 60_000)

  it('cron Run now: enqueues a CRON_RUN op and reports the executed outcome honestly', async () => {
    const name = 'cronrun-w'
    await createWorker(name, cronCell)
    await deploy(name, src('cron'), cronCell, {
      crons: [
        { scheduleId: 'five', expression: '*/5 * * * *' },
        { scheduleId: 'hourly', expression: '0 * * * *' },
      ],
    })
    // the cell executes CRON_RUN ops: five succeeds, hourly's handler throws,
    // and the adhoc expression run succeeds — all through the real op channel.
    fakeCell.on('CRON_RUN', (op) => {
      if (op.payload.scheduleId === 'hourly')
        return {
          status: 'DONE',
          result: {
            delivered: true,
            outcome: 'exception',
            cron: '0 * * * *',
            scheduledTime: '2026-12-05T10:23:41.000Z',
          },
        }
      return {
        status: 'DONE',
        result: {
          delivered: true,
          outcome: 'ok',
          cron: op.payload.expression ?? '*/5 * * * *',
          scheduledTime: '2026-12-05T10:23:41.000Z',
        },
      }
    })

    const page = await openPage(`/workers/${name}/cron?team=${team}`, cronCell)
    try {
      await page.getByText('2 schedules').waitFor()

      // configured trigger, happy path — feedback lands in the row expansion
      await page.getByRole('button', { name: 'Run five now' }).click()
      await page.getByText('This runs the handler against production data.').waitFor()
      expect(fakeCell.seen.filter((o) => o.kind === 'CRON_RUN')).toHaveLength(0)
      await page.getByRole('button', { name: 'Confirm running five now' }).click()
      await page.getByText('executed — outcome: ok').waitFor()
      const op = await fakeCell.waitFor(
        (o) => o.kind === 'CRON_RUN' && o.payload.scheduleId === 'five'
      )
      expect(op.workerId).toBe(`${team}:${name}`)
      expect(op.resourceKey).toBe('five')
      expect(op.payload).toEqual({ scheduleId: 'five' })
      await expect
        .poll(() => page.getByRole('link', { name: 'view in logs →' }).count())
        .toBeGreaterThan(0)

      // a throwing scheduled() handler is still a delivered trigger — the
      // outcome is reported, not hidden behind a generic success
      await page.getByRole('button', { name: 'Run hourly now' }).click()
      await page.getByRole('button', { name: 'Confirm running hourly now' }).click()
      await page.getByText('executed — outcome: exception').waitFor()

      // adhoc expression run (test-scheduled): payload is the expression only
      await page.getByLabel('Test cron expression').fill('15 3 * * MON-FRI')
      await page.getByRole('button', { name: 'Run expression' }).click()
      await page.getByRole('button', { name: 'Confirm production run' }).click()
      const adhocOp = await fakeCell.waitFor(
        (o) => o.kind === 'CRON_RUN' && o.payload.expression !== undefined
      )
      expect(adhocOp.payload).toEqual({ expression: '15 3 * * MON-FRI' })
      expect(adhocOp.resourceKey).toBe('')
      await expect
        .poll(async () => await page.locator('text=executed — outcome: ok').count())
        .toBe(2)

      // an invalid expression never reaches the queue — the plane rejects it
      // and the honest server error surfaces inline
      const before = fakeCell.seen.filter((o) => o.kind === 'CRON_RUN').length
      await page.getByLabel('Test cron expression').fill('not a cron')
      await page.getByRole('button', { name: 'Run expression' }).click()
      await page.getByRole('button', { name: 'Confirm production run' }).click()
      await page
        .getByText(/execution failed|Invalid cron expression/)
        .first()
        .waitFor()
      expect(fakeCell.seen.filter((o) => o.kind === 'CRON_RUN').length).toBe(before)
    } finally {
      await page.context().close()
    }
  }, 60_000)

  it('cron Run now: a cell without executor support leaves the run honestly queued', async () => {
    const name = 'cronrun-pending-w'
    await createWorker(name, cronCell)
    await deploy(name, src('cron'), cronCell, {
      crons: [{ scheduleId: 'five', expression: '*/5 * * * *' }],
    })
    // no CRON_RUN handler — the op stays PENDING exactly as it would on a
    // cell whose runtime predates manual-trigger support
    fakeCell.on('CRON_RUN', () => undefined)

    const page = await openPage(`/workers/${name}/cron?team=${team}`, cronCell)
    try {
      await page.getByText('1 schedule').waitFor()
      await page.getByRole('button', { name: 'Run five now' }).click()
      await page.getByRole('button', { name: 'Confirm running five now' }).click()
      // immediate honest feedback: queued, not a fake success
      await page.getByText('trigger queued — waiting for the cell…').waitFor()
      // after the poll budget the still-queued truth replaces it
      await page
        .getByText(/still queued — the cell did not pick it up/)
        .waitFor({ timeout: 25_000 })
    } finally {
      await page.context().close()
    }
  }, 45_000)

  it('cron Run now: a FAILED op surfaces the cell-reported error', async () => {
    const name = 'cronrun-fail-w'
    await createWorker(name, cronCell)
    await deploy(name, src('cron'), cronCell, {
      crons: [{ scheduleId: 'five', expression: '*/5 * * * *' }],
    })
    fakeCell.on('CRON_RUN', () => ({ status: 'FAILED', error: 'worker.undeployed' }))

    const page = await openPage(`/workers/${name}/cron?team=${team}`, cronCell)
    try {
      await page.getByText('1 schedule').waitFor()
      await page.getByRole('button', { name: 'Run five now' }).click()
      await page.getByRole('button', { name: 'Confirm running five now' }).click()
      await page.getByText('execution failed — worker.undeployed').waitFor()

      // a cell whose runtime predates manual triggers acks 'unknown op kind' —
      // the page translates that wire error into plain language
      fakeCell.on('CRON_RUN', () => ({ status: 'FAILED', error: 'unknown op kind' }))
      await page.getByLabel('Test cron expression').fill('*/5 * * * *')
      await page.getByRole('button', { name: 'Run expression' }).click()
      await page.getByRole('button', { name: 'Confirm production run' }).click()
      await page
        .getByText(
          'execution failed — this cell’s runtime does not support manual cron triggers yet'
        )
        .waitFor()
    } finally {
      await page.context().close()
    }
  }, 60_000)

  it('bindings: resource links navigate to each resource', async () => {
    const name = 'bind-w'
    await createWorker(name)
    const kv = await ok<{ namespace: { namespaceId: string } }>(
      'POST',
      `/api/v1/cells/${cell}/kv/namespaces`,
      {
        teamId: team,
        title: 'bind-kv',
      }
    )
    await ok('POST', `/api/v1/cells/${cell}/r2/buckets`, {
      teamId: team,
      bucketName: 'bind-bucket',
    })
    const d1 = await ok<Record<string, unknown>>('POST', `/api/v1/cells/${cell}/d1/databases`, {
      teamId: team,
      name: 'bind-db',
    })
    const q = await ok<Record<string, unknown>>('POST', `/api/v1/cells/${cell}/queues`, {
      teamId: team,
      name: 'bind-queue',
    })
    const pick = (o: Record<string, unknown>, keys: string[]): string => {
      for (const v of Object.values(o)) {
        if (v && typeof v === 'object') {
          const found = pick(v as Record<string, unknown>, keys)
          if (found) return found
        }
      }
      for (const k of keys) if (typeof o[k] === 'string') return o[k] as string
      return ''
    }
    const dbId = pick(d1, ['database_id', 'databaseId', 'uuid'])
    const queueId = pick(q, ['queue_id', 'queueId'])
    expect(dbId && queueId).toBeTruthy()
    await deploy(name, src('bind'), cell, {
      bindings: [
        { name: 'KV', type: 'KV', resourceId: kv.namespace.namespaceId },
        { name: 'BUCKET', type: 'R2', resourceId: 'bind-bucket' },
        { name: 'DB', type: 'D1', resourceId: dbId },
        { name: 'Q', type: 'QUEUE', resourceId: queueId },
        { name: 'SVC', type: 'SERVICE', resourceId: `${team}:${main}` },
      ],
    })
    const page = await openPage(`/workers/${name}/bindings?team=${team}`)
    await page.getByText('5 on this version').waitFor()
    const targets: [string, string, RegExp][] = [
      ['KV', kv.namespace.namespaceId, new RegExp(`/kv/${kv.namespace.namespaceId}$`)],
      ['BUCKET', 'bind-bucket', /\/r2\/bind-bucket\/objects$/],
      ['DB', 'bind-db', /\/d1\/bind-db$/],
      ['Q', 'bind-queue', /\/queues\/bind-queue$/],
      ['SVC', main, new RegExp(`/workers/${main}`)],
    ]
    for (const [binding, label, dest] of targets) {
      const row = page.getByRole('row').filter({ has: page.getByText(binding, { exact: true }) })
      await row.getByRole('link', { name: label, exact: true }).click()
      await page.waitForURL((u) => dest.test(u.pathname))
      await page.getByRole('main').first().waitFor()
      await page.goBack({ waitUntil: 'domcontentloaded' })
      await page.getByText('5 on this version').waitFor()
    }
    await page.context().close()
  }, 90_000)

  it('bindings: shows observed resource sizes with exact tooltips', async () => {
    const name = 'bind-size-w'
    const sampled = '2026-12-12T10:00:00.000Z'
    const doSampled = '2026-12-12T10:00:05.000Z'
    const r2Sampled = '2026-12-12T10:01:00.000Z'
    await createWorker(name)
    const kv = await ok<{ namespace: { namespaceId: string } }>(
      'POST',
      `/api/v1/cells/${cell}/kv/namespaces`,
      { teamId: team, title: 'size-kv' }
    )
    const d1 = await ok<Record<string, unknown>>('POST', `/api/v1/cells/${cell}/d1/databases`, {
      teamId: team,
      name: 'size-db',
    })
    const q = await ok<Record<string, unknown>>('POST', `/api/v1/cells/${cell}/queues`, {
      teamId: team,
      name: 'size-queue',
    })
    const pick = (o: Record<string, unknown>, keys: string[]): string => {
      for (const v of Object.values(o)) {
        if (v && typeof v === 'object') {
          const found = pick(v as Record<string, unknown>, keys)
          if (found) return found
        }
      }
      for (const k of keys) if (typeof o[k] === 'string') return o[k] as string
      return ''
    }
    const dbId = pick(d1, ['database_id', 'databaseId', 'uuid'])
    const queueId = pick(q, ['queue_id', 'queueId'])
    expect(dbId && queueId).toBeTruthy()
    await ok('POST', `/api/v1/cells/${cell}/r2/buckets`, {
      teamId: team,
      bucketName: 'size-bucket',
    })
    const [bucket] = (
      await h.pool.query(
        'select bucket_id from plane_r2_buckets where bucket_name=$1 and cluster_id=$2',
        ['size-bucket', cell]
      )
    ).rows as { bucket_id: string }[]
    await ok('POST', `${workerApi(name)}/durable-object-classes`, {
      className: 'Counter',
      enableSql: true,
    })
    await deploy(name, src('bind-size'), cell, {
      bindings: [
        { name: 'BUCKET', type: 'R2', resourceId: 'size-bucket' },
        { name: 'DB', type: 'D1', resourceId: dbId },
        { name: 'DOB', type: 'DO', resourceId: `${team}:${name}:Counter` },
        { name: 'KV', type: 'KV', resourceId: kv.namespace.namespaceId },
        { name: 'Q', type: 'QUEUE', resourceId: queueId },
        { name: 'SVC', type: 'SERVICE', resourceId: `${team}:${main}` },
      ],
    })
    await h.pool.query(
      `insert into plane_cell_resources (cell_id, sampled_at, payload)
       values ($1, $2, $3)
       on conflict (cell_id) do update set sampled_at=excluded.sampled_at, payload=excluded.payload`,
      [
        cell,
        new Date(sampled),
        JSON.stringify({
          sampledAtMs: Date.parse(sampled),
          d1: {
            [dbId]: {
              sizeBytes: 1536,
              pageCount: 1,
              pageSize: 4096,
              tableCount: 1,
              tables: ['t'],
              indexCount: 0,
              userVersion: 0,
            },
          },
          queues: {},
          workflows: {},
          durableObjects: {
            [`${team}:${name}`]: {
              Counter: {
                declared: true,
                instances: [],
                instanceCount: 0,
                storageBytes: 2048,
                truncated: false,
                sampledAtMs: Date.parse(doSampled),
              },
            },
          },
          errors: [],
        }),
      ]
    )
    await h.pool.query(
      `insert into plane_cell_ops
         (id, cell_id, worker_id, resource_key, kind, payload, status, result, created_at)
       values ($1, $2, '', $3, 'R2_STATS', '{}'::jsonb, 'DONE', $4, $5)`,
      [
        `size-r2-${suffix}`,
        cell,
        bucket!.bucket_id,
        { objects: 2, sizeBytes: 1048576, truncated: false, sampledAtMs: Date.parse(r2Sampled) },
        new Date(r2Sampled),
      ]
    )

    const page = await openPage(`/workers/${name}/bindings?team=${team}`)
    await page.getByText('6 on this version').waitFor()
    const row = (binding: string) =>
      page.getByRole('row').filter({ has: page.getByText(binding, { exact: true }) })
    const size = async (binding: string, label: string, title: string) => {
      const cellText = row(binding).getByText(label, { exact: true })
      await cellText.waitFor()
      expect(await cellText.getAttribute('title')).toBe(title)
    }
    await size('BUCKET', '1.0 MiB', '1,048,576 bytes · sampled 2026-12-12T10:01:00.000Z')
    await size('DB', '1.5 KiB', '1,536 bytes · sampled 2026-12-12T10:00:00.000Z')
    await size('DOB', '2.0 KiB', '2,048 bytes · sampled 2026-12-12T10:00:05.000Z')
    for (const binding of ['KV', 'Q', 'SVC']) {
      await row(binding).getByText('—', { exact: true }).waitFor()
    }
    await page.context().close()
  }, 90_000)
})
