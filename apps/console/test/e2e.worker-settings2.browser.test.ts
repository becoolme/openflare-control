// @vitest-environment node
/**
 * Browser e2e for worker settings components the other suites do not click:
 * panel Refresh buttons, JSON variable discard/reload/cancel, the traffic
 * window select, Durable Object migrations (rename/transfer/delete, history
 * paging), project environments (save/compare/unlink), queue consumers
 * (edit/remove/apply) and Workers Cache purges in worker and team mode.
 * Real plane + console + Chromium; cell ops are acked by the fake cell.
 */
import { existsSync } from 'node:fs'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { chromium, type Browser, type Page } from 'playwright'
import { api, bootHarness, type Harness, signedInContext } from './harness.js'
import { startFakeCell, type FakeCell } from './fakeCell.js'

const run = !!process.env.DATABASE_URL && existsSync('.output/public/index.html')

describe.skipIf(!run)('worker settings components, part 2 (real chromium)', () => {
  let h: Harness
  let browser: Browser
  let fake: FakeCell
  const suffix = Math.random().toString(16).slice(2, 8)
  const cell = `ws2-${suffix}`
  const team = `ws2-team-${suffix}`
  const root = `/api/v1/cells/${cell}`
  const teamBase = `${root}/teams/${team}`
  const wpath = (name: string) => `${teamBase}/workers/${name}`

  async function ok(method: string, path: string, body?: unknown) {
    const res = await api(h.consolePort, method, path, body)
    expect(res.status, `${method} ${path}: ${JSON.stringify(res.body).slice(0, 300)}`).toBeLessThan(
      300
    )
    return res.body.data as never as Record<string, unknown>
  }
  const source = {
    name: 'main.js',
    type: 'esModule',
    text: 'export default{fetch(){return new Response("ok")}}',
  }
  async function createWorker(name: string, deploy: Record<string, unknown> | false = {}) {
    await ok('POST', `${root}/workers`, { teamId: team, name })
    if (deploy) await ok('POST', wpath(name) + '/deploy-source', { modules: [source], ...deploy })
  }
  async function setCapabilities(caps: Record<string, boolean>) {
    await h.pool.query(
      "update plane_cells set capabilities=coalesce(capabilities,'{}'::jsonb) || $2::jsonb where cell_id=$1",
      [cell, JSON.stringify(caps)]
    )
  }

  beforeAll(async () => {
    h = await bootHarness()
    browser = await chromium.launch()
    expect((await api(h.consolePort, 'POST', '/api/v1/cells', { cellId: cell })).status).toBe(201)
    expect(
      (await api(h.consolePort, 'POST', '/api/v1/teams', { teamId: team, name: 'WS2' })).status
    ).toBe(201)
    fake = await startFakeCell(h, cell, {
      CACHE_PURGE: () => ({ status: 'DONE', result: {} }),
    })
  }, 60_000)

  afterAll(async () => {
    await browser?.close()
    await fake?.stop()
    await h?.close()
  })

  async function openPage(path: string, before?: (page: Page) => Promise<void>): Promise<Page> {
    const origin = `http://127.0.0.1:${h.consolePort}`
    const ctx = await signedInContext(browser, h.consolePort, {
      baseURL: origin,
    })
    await ctx.addCookies([
      { name: 'openflare-cell', value: cell, url: origin },
      { name: 'openflare-team', value: team, url: origin },
    ])
    const page = await ctx.newPage()
    page.setDefaultTimeout(10_000)
    page.on('pageerror', (err) => console.error('[pageerror]', String(err).slice(0, 200)))
    if (before) await before(page)
    // no `networkidle`: pages that poll never reach network silence. The SPA
    // is client-rendered, so wait for `<main>` (present only once Vue has
    // mounted) and let the tests' explicit waits do the fine-grained
    // synchronization.
    await page.goto(path, { waitUntil: 'domcontentloaded', timeout: 20_000 })
    await page.getByRole('main').first().waitFor()
    return page
  }

  /** Fail matching GETs with a 500 until healed ($fetch retries a failed GET
   *  once, so a single failure is invisible). After healing, the panel's
   *  Refresh button is the only way back to data. */
  async function breakRoute(page: Page, pathSuffix: string) {
    let broken = true
    await page.route(
      (u) => u.pathname.endsWith(pathSuffix),
      async (route) => {
        if (broken && route.request().method() === 'GET') {
          await route.fulfill({
            status: 500,
            contentType: 'application/json',
            body: JSON.stringify({ error: { message: 'injected outage' } }),
          })
        } else await route.continue()
      }
    )
    return () => {
      broken = false
    }
  }

  /* ------------------------------------------------------------------ */
  it('overview: traffic window select + Refresh, dependencies Refresh', async () => {
    const name = `ov-${suffix}`
    await createWorker(name)
    const seriesUrls: string[] = []
    let healSeries = () => {}
    let healDeps = () => {}
    const page = await openPage(`/workers/${name}?team=${team}`, async (p) => {
      healSeries = await breakRoute(p, '/usage/series')
      healDeps = await breakRoute(p, '/dependencies')
      p.on('request', (r) => {
        if (r.url().includes('/usage/series?')) seriesUrls.push(r.url())
      })
    })
    try {
      const traffic = page.locator('section.traffic-series')
      await traffic.getByRole('alert').filter({ hasText: 'injected outage' }).waitFor()
      healSeries()
      const firstLoads = seriesUrls.length
      await traffic.getByRole('button', { name: 'Refresh' }).click()
      await traffic.getByText('No reported meter windows').waitFor()
      expect(await traffic.getByRole('alert').count()).toBe(0)
      expect(seriesUrls.length).toBe(firstLoads + 1)
      expect(seriesUrls.every((u) => u.includes('windowMs=86400000'))).toBe(true)

      // window select drives the request window
      const window = traffic.getByLabel('Window')
      expect(await window.inputValue()).toBe('86400000')
      const hour = page.waitForRequest((r) => r.url().includes('/usage/series?windowMs=3600000'))
      await window.selectOption({ label: '1 hour' })
      await hour
      await traffic.getByText('No reported meter windows').waitFor()
      // Refresh re-reads the selected window, not the default
      const again = page.waitForRequest((r) => r.url().includes('/usage/series?windowMs=3600000'))
      await traffic.getByRole('button', { name: 'Refresh' }).click()
      await again
      expect(seriesUrls.filter((u) => u.includes('windowMs=3600000')).length).toBe(2)
      const week = page.waitForRequest((r) => r.url().includes('/usage/series?windowMs=604800000'))
      await window.selectOption({ label: '7 days' })
      await week

      // dependencies: first load failed, Refresh recovers
      const deps = page.getByRole('region', { name: 'Worker dependencies' })
      await deps.getByRole('alert').filter({ hasText: 'injected outage' }).waitFor()
      healDeps()
      await deps.getByRole('button', { name: 'Refresh' }).click()
      await deps.getByText('No cross-Worker references').waitFor()
      expect(await deps.getByRole('alert').count()).toBe(0)
    } finally {
      await page.context().close()
    }
  }, 60_000)

  /* ------------------------------------------------------------------ */
  it('JSON variables: Cancel edit, Discard changes, Reload variables after a stale save', async () => {
    await setCapabilities({ jsonBindings: true })
    const name = `jv-${suffix}`
    await createWorker(name, { vars: { ALPHA: { x: 1 }, BETA: [1, 2] } })
    expect((await ok('GET', wpath(name))).jsonVars).toEqual({ ALPHA: { x: 1 }, BETA: [1, 2] })
    const page = await openPage(`/workers/${name}/variables?team=${team}`)
    try {
      const panel = page.getByRole('region', { name: 'JSON variables', exact: true })
      const discard = panel.getByRole('button', { name: 'Discard changes' })
      const rowText = (key: string) =>
        panel.locator('.json-row', {
          has: page.locator('code', { hasText: new RegExp(`^${key}$`) }),
        })

      // Cancel edit leaves the value and the draft untouched
      await panel.getByRole('button', { name: 'Edit ALPHA' }).click()
      await panel.getByLabel('JSON value', { exact: true }).fill('{"x":2}')
      await panel.getByRole('button', { name: 'Cancel edit' }).click()
      await panel.getByLabel('JSON value', { exact: true }).waitFor({ state: 'detached' })
      expect((await rowText('ALPHA').locator('pre').textContent())!.replace(/\s/g, '')).toBe(
        '{"x":1}'
      )
      expect(await discard.count()).toBe(0)
      await panel.getByRole('button', { name: 'Add JSON variable' }).waitFor()

      // Discard changes restores a removed key
      await panel.getByRole('button', { name: 'Remove BETA' }).click()
      await panel.getByRole('button', { name: 'Confirm remove BETA' }).click()
      await rowText('BETA').waitFor({ state: 'detached' })
      await discard.click()
      await rowText('BETA').waitFor()
      await discard.waitFor({ state: 'detached' })
      expect((await ok('GET', wpath(name))).jsonVars).toEqual({ ALPHA: { x: 1 }, BETA: [1, 2] })

      // A stale base: someone deploys meanwhile; Save fails, Reload variables recovers
      await panel.getByRole('button', { name: 'Edit ALPHA' }).click()
      await panel.getByLabel('JSON value', { exact: true }).fill('{"x":3}')
      await panel.getByRole('button', { name: 'Apply variable' }).click()
      await ok('POST', wpath(name) + '/deploy-source', {
        modules: [source],
        vars: { ALPHA: { x: 9 } },
      })
      await panel.getByRole('button', { name: 'Save version' }).click()
      const alert = panel.getByRole('alert').filter({ hasText: /Active version changed/ })
      await alert.waitFor()
      // Reloading over the unsaved local edit asks before discarding it.
      await alert.getByRole('button', { name: 'Reload variables' }).click()
      const discardDialog = page.getByRole('alertdialog')
      await expect
        .poll(() => discardDialog.textContent())
        .toContain('Reloading discards the unsaved JSON edits.')
      await discardDialog.getByRole('button', { name: 'Reload variables', exact: true }).click()
      await discardDialog.waitFor({ state: 'detached' })
      await alert.waitFor({ state: 'detached' })
      await expect
        .poll(async () => (await rowText('ALPHA').locator('pre').textContent())!.replace(/\s/g, ''))
        .toBe('{"x":9}')
      expect(await rowText('BETA').count()).toBe(0)
      expect(await discard.count()).toBe(0)
      expect((await ok('GET', wpath(name))).jsonVars).toEqual({ ALPHA: { x: 9 } })
    } finally {
      await page.context().close()
    }
  }, 60_000)

  /* ------------------------------------------------------------------ */
  it('Durable Object migrations: rename, transfer, delete, Refresh history and Older migrations', async () => {
    const owner = `mig-${suffix}`
    const other = `mig-src-${suffix}`
    await createWorker(owner)
    await createWorker(other)
    await ok('POST', wpath(owner) + '/durable-object-classes', {
      className: 'Alpha',
      enableSql: true,
    })
    await ok('POST', wpath(owner) + '/durable-object-classes', {
      className: 'Gone',
      enableSql: true,
    })
    await ok('POST', wpath(other) + '/durable-object-classes', {
      className: 'Moved',
      enableSql: true,
    })
    const ownerId = `${team}:${owner}`
    const otherId = `${team}:${other}`
    const classesOf = async (worker: string) =>
      (
        (await ok('GET', wpath(worker) + '/durable-object-classes')).classes as {
          className: string
        }[]
      )
        .map((c) => c.className)
        .sort()

    const page = await openPage(`/workers/${owner}/settings?team=${team}`)
    try {
      const panel = page.locator('details.migrations')
      await panel.locator('summary', { hasText: 'Durable Object migrations' }).click()
      await panel.getByText('No recorded migrations.').waitFor()
      const operation = panel.getByLabel('Operation')
      const sourceClass = panel.getByLabel('Source class')
      const target = panel.getByLabel('Target class')
      const entries = panel.locator('ul > li')
      const status = panel.getByRole('status')

      async function previewAndApply(description: string, apply: string) {
        await panel.getByRole('button', { name: 'Preview migration' }).click()
        await panel.locator('.preview strong', { hasText: description }).waitFor()
        await panel.getByRole('button', { name: apply }).click()
        if (apply === 'Apply deletion') {
          // deleting asks to type the class name before it applies
          const dialog = page.getByRole('alertdialog')
          const confirm = dialog.getByRole('button', { name: 'Delete class' })
          expect(await confirm.isDisabled()).toBe(true)
          await dialog.getByLabel('Type the class name to confirm').fill('Gone')
          await confirm.click()
        }
        await status
          .filter({ hasText: /Submitted · revision \d+|Saved in control plane/ })
          .waitFor()
        await entries.filter({ hasText: description }).first().waitFor()
      }

      // Rename: sources are the owner's own classes
      await operation.selectOption('Rename')
      await sourceClass.locator(`option[value="${ownerId}:Alpha"]`).waitFor({ state: 'attached' })
      expect(await sourceClass.locator(`option[value="${otherId}:Moved"]`).count()).toBe(0)
      await sourceClass.selectOption(`${ownerId}:Alpha`)
      await target.fill('Beta')
      await previewAndApply('Rename Alpha → Beta', 'Apply migration')
      expect(await classesOf(owner)).toEqual(['Beta', 'Gone'])

      // Transfer: sources are other workers' classes
      await operation.selectOption('Transfer')
      await sourceClass.locator(`option[value="${otherId}:Moved"]`).waitFor({ state: 'attached' })
      expect(await sourceClass.locator(`option[value="${ownerId}:Gone"]`).count()).toBe(0)
      await sourceClass.selectOption(`${otherId}:Moved`)
      await target.fill('Arrived')
      await previewAndApply(`Transfer ${other}/Moved → Arrived`, 'Apply migration')
      expect(await classesOf(owner)).toEqual(['Arrived', 'Beta', 'Gone'])
      expect(await classesOf(other)).not.toContain('Moved')

      // Delete: no target field, distinct apply label
      await operation.selectOption('Delete')
      expect(await target.count()).toBe(0)
      await sourceClass.selectOption(`${ownerId}:Gone`)
      await panel.getByRole('button', { name: 'Preview migration' }).click()
      await panel
        .getByText('Applying schedules deletion of the class and its stored objects.')
        .waitFor()
      expect(await panel.getByRole('button', { name: 'Apply migration' }).count()).toBe(0)
      await previewAndApply('Delete Gone', 'Apply deletion')
      expect(await classesOf(owner)).toEqual(['Arrived', 'Beta'])
      expect(await entries.count()).toBe(3)

      // Refresh history picks up rows written elsewhere; >50 rows pages with a cursor
      await h.pool.query(
        `insert into plane_do_migrations (cell_id, worker_id, source_worker_ids, revision, changes)
           select $1, $2, '{}', 1, jsonb_build_object('newClasses', jsonb_build_array('Seed' || g))
           from generate_series(1, 52) g`,
        [cell, ownerId]
      )
      const older = panel.getByRole('button', { name: 'Older migrations' })
      expect(await older.count()).toBe(0)
      await panel.getByRole('button', { name: 'Refresh history' }).click()
      await entries.filter({ hasText: 'Create KV class Seed52' }).waitFor()
      expect(await entries.count()).toBe(50)
      await older.click()
      await expect.poll(() => entries.count()).toBe(55)
      await older.waitFor({ state: 'detached' })
      await entries.filter({ hasText: 'Rename Alpha → Beta' }).waitFor()
    } finally {
      await page.context().close()
    }
  }, 90_000)

  /* ------------------------------------------------------------------ */
  it('project environments: Save, Compare, Unlink', async () => {
    const here = `env-a-${suffix}`
    const prod = `env-b-${suffix}`
    const dev = `env-c-${suffix}`
    for (const w of [here, prod, dev]) await createWorker(w, false)
    await ok('PUT', wpath(here) + '/vars/MODE', { value: 'same' })
    await ok('PUT', wpath(dev) + '/vars/MODE', { value: 'same' })
    await ok('PUT', wpath(prod) + '/vars/MODE', { value: 'loud' })
    // default hostnames are per-worker, so turn them off where settings should match
    for (const w of [here, dev])
      await ok('PUT', wpath(w) + '/default-hostname', {
        hostname: `${w}.workers.example.com`,
        enabled: false,
      })
    await ok('PUT', wpath(prod) + '/environment', { project: 'shop', environment: 'production' })
    await ok('PUT', wpath(dev) + '/environment', { project: 'shop', environment: 'dev' })

    const page = await openPage(`/workers/${here}/settings?team=${team}`)
    try {
      const card = page.locator('section.environments')
      await card.getByRole('button', { name: 'Assign environment' }).click()
      // Projects and existing environments are selectors; a new environment
      // name is typed only after the explicit create-new choice.
      await card.getByLabel('Project').selectOption('shop')
      await card.getByLabel('Environment').selectOption('__create_new__')
      await card.getByLabel('New environment name').fill('staging')
      expect(await card.getByRole('button', { name: 'Unlink Worker' }).count()).toBe(0)
      await card.getByRole('button', { name: 'Review create and move' }).click()
      // The create-new path must be confirmed explicitly before anything is created.
      // The confirmation is a modal teleported to the document body.
      await page.getByText('Create the missing project or environment?').waitFor()
      expect((await ok('GET', wpath(here) + '/environment')).project).toBeNull()
      await page.getByRole('button', { name: 'Create and move', exact: true }).click()
      await card.getByText('shop / staging').waitFor()
      await card.getByLabel('Project').waitFor({ state: 'detached' })
      const view = await ok('GET', wpath(here) + '/environment')
      expect(view.project).toBe('shop')
      expect(view.environment).toBe('staging')
      expect(await card.locator('table').first().locator('tbody tr').count()).toBe(3)

      // Compare with each peer environment
      await card.locator('summary', { hasText: 'Compare environments' }).click()
      const compare = card.getByLabel('Compare with')
      await compare.selectOption('production')
      const diff = card.locator('details table')
      const modeRow = diff.locator('tr', {
        has: page.locator('th', { hasText: 'Variable · MODE' }),
      })
      await modeRow.waitFor()
      expect(await modeRow.locator('td').allTextContents()).toEqual(['"same"', '"loud"'])
      await compare.selectOption('dev')
      await card.getByText('Bindings, variables, secret names and domains match.').waitFor()
      expect(await diff.count()).toBe(0)

      // Unlink
      await card.getByRole('button', { name: 'Edit', exact: true }).click()
      expect(
        await card.getByLabel('Project').evaluate((el) => (el as HTMLSelectElement).value)
      ).toBe('shop')
      await card.getByRole('button', { name: 'Unlink Worker' }).click()
      await card.getByText('Unlink this worker from shop/staging?').waitFor()
      expect((await ok('GET', wpath(here) + '/environment')).project).toBe('shop')
      await card.getByRole('button', { name: 'Confirm unlink' }).click()
      await card.getByRole('button', { name: 'Assign environment' }).waitFor()
      expect(await card.getByText('shop / staging').count()).toBe(0)
      expect((await ok('GET', wpath(here) + '/environment')).project).toBeNull()
      expect(
        ((await ok('GET', wpath(prod) + '/environment')).members as { name: string }[]).map(
          (m) => m.name
        )
      ).not.toContain(here)
    } finally {
      await page.context().close()
    }
  }, 60_000)

  /* ------------------------------------------------------------------ */
  it('queue consumers: Edit, Remove, Apply and deploy them', async () => {
    const ids: Record<string, string> = {}
    for (const q of ['q1', 'q2', 'q3']) {
      const qn = `${q}-${suffix}`
      ids[q] = (
        (await ok('POST', root + '/queues', { teamId: team, name: qn })).queue as {
          queue_id: string
        }
      ).queue_id
    }
    await setCapabilities({ queue: true })
    const name = `qc-${suffix}`
    await createWorker(name, {
      queueConsumers: [
        { queueId: ids.q1, queueName: `q1-${suffix}`, maxBatchSize: 5 },
        { queueId: ids.q2, queueName: `q2-${suffix}` },
      ],
    })
    const page = await openPage(`/workers/${name}?team=${team}`)
    try {
      await page.getByRole('button', { name: 'Deploy', exact: true }).click()
      const dialog = page.getByRole('dialog', { name: 'Deploy worker' })
      await dialog.locator('summary', { hasText: 'Version settings' }).click()
      await dialog.locator('summary', { hasText: 'Queue consumers · 2' }).click()
      const box = dialog.locator('fieldset.consumer-fields')
      const row = (q: string) =>
        box.locator('div', { has: page.locator('code', { hasText: `${q}-${suffix}` }) })
      // the label's text includes its option names, so address the first select
      const queueSelect = box.locator('label', { hasText: /^\s*Queue/ }).locator('select')
      await queueSelect.locator(`option[value="${ids.q3}"]`).waitFor({ state: 'attached' })

      // Edit loads the existing settings into the form
      await row('q1').getByRole('button', { name: 'Edit' }).click()
      expect(await queueSelect.inputValue()).toBe(ids.q1)
      const batch = box.getByLabel('Batch size')
      expect(await batch.inputValue()).toBe('5')
      await batch.fill('10')
      await box.getByRole('button', { name: 'Apply consumer' }).click()
      await batch.waitFor({ state: 'detached' })

      // Remove
      await row('q2').getByRole('button', { name: 'Remove' }).click()
      await dialog.locator('summary', { hasText: 'Queue consumers · 1' }).waitFor()

      // Apply a new consumer with a dead letter queue and retries
      await queueSelect.selectOption(ids.q3)
      await box.getByLabel('Dead letter queue').selectOption(ids.q1)
      await box.getByLabel('Retries').fill('3')
      await box.getByLabel('Batch timeout (ms)').fill('2000')
      await box.getByRole('button', { name: 'Apply consumer' }).click()
      await dialog.locator('summary', { hasText: 'Queue consumers · 2' }).waitFor()
      await row('q3').waitFor()

      await dialog.getByLabel('Activate on save').uncheck()
      const posted = page.waitForResponse(
        (r) => r.url().endsWith('/deploy-source') && r.request().method() === 'POST'
      )
      await dialog.getByRole('button', { name: 'Save version', exact: true }).click()
      const response = await posted
      expect(response.status(), await response.text()).toBe(201)
      const version = (await response.json()).data.version as { queueConsumers: unknown[] }
      const byQueue = Object.fromEntries(version.queueConsumers.map((c) => [c.queueId, c]))
      expect(Object.keys(byQueue).sort()).toEqual([ids.q1, ids.q3].sort())
      expect(byQueue[ids.q1!]).toMatchObject({ maxBatchSize: 10 })
      expect(byQueue[ids.q3!]).toMatchObject({
        queueName: `q3-${suffix}`,
        maxRetries: 3,
        maxBatchTimeoutMs: 2000,
        deadLetterQueueId: ids.q1,
      })
    } finally {
      await page.context().close()
    }
  }, 60_000)

  /* ------------------------------------------------------------------ */
  it('settings: execution limits Refresh, worker cache purge Cancel/Confirm and Refresh', async () => {
    await setCapabilities({ cachePurge: true })
    const name = `cp-${suffix}`
    await createWorker(name)
    const purgeOps = async (where = '') =>
      Number(
        (
          await h.pool.query(
            `select count(*) from plane_cell_ops where cell_id=$1 and kind='CACHE_PURGE' and payload->>'tenantId'=$2 ${where}`,
            [cell, team]
          )
        ).rows[0].count
      )
    const before = await purgeOps()
    let healLimits = () => {}
    const page = await openPage(`/workers/${name}/settings?team=${team}`, async (p) => {
      healLimits = await breakRoute(p, '/limits')
    })
    try {
      // Execution limits: the injected failure is cleared by Refresh
      const limits = page.locator('section.limits')
      await limits.getByRole('alert').filter({ hasText: 'injected outage' }).waitFor()
      healLimits()
      await limits.getByRole('button', { name: 'Refresh' }).click()
      await limits.getByRole('rowheader', { name: 'CPU (ms)' }).waitFor()
      expect(await limits.getByRole('alert').count()).toBe(0)

      const cache = page.locator('section.cache-purge')
      expect(await cache.locator('select').count()).toBe(0)
      // Cancel writes nothing
      await cache.getByRole('button', { name: 'Purge cache' }).click()
      await cache.getByText(`Purge ${team}/${name}?`).waitFor()
      await cache.getByRole('button', { name: 'Cancel' }).click()
      await cache.getByRole('button', { name: 'Purge cache' }).waitFor()
      expect(await purgeOps()).toBe(before)
      // Confirm mints a worker-scoped op that the cell acks
      await cache.getByRole('button', { name: 'Purge cache' }).click()
      await cache.getByRole('button', { name: 'Confirm purge' }).click()
      const rows = cache.locator('tbody tr')
      await rows
        .filter({ hasText: `${team}:${name}` })
        .filter({ hasText: 'DONE' })
        .waitFor()
      const op = await fake.waitFor(
        (o) => o.kind === 'CACHE_PURGE' && o.payload.workerId === `${team}:${name}`
      )
      expect(op.payload).toEqual({ tenantId: team, workerId: `${team}:${name}` })
      expect(await rows.count()).toBe(1)

      // Refresh shows a purge issued elsewhere
      await ok('POST', teamBase + '/cache/purge', { workerName: name })
      await expect.poll(() => purgeOps(`and payload->>'workerId'='${team}:${name}'`)).toBe(2)
      await cache.getByRole('button', { name: 'Refresh' }).click()
      await expect.poll(() => rows.count()).toBe(2)
    } finally {
      await page.context().close()
    }
  }, 60_000)

  /* ------------------------------------------------------------------ */
  it('team cache purges: mode select, Purge/Cancel/Confirm for tags, path prefix and all', async () => {
    await setCapabilities({ cachePurge: true })
    const page = await openPage('/binding-resources')
    try {
      const cache = page.locator('section.cache-purge')
      const mode = cache.locator('select')
      await mode.waitFor()
      const rows = cache.locator('tbody tr')
      const purgeButton = cache.getByRole('button', { name: 'Purge cache' })
      const seen = () => fake.seen.filter((o) => o.kind === 'CACHE_PURGE').length

      // tags: button disabled until there is input
      expect(await mode.inputValue()).toBe('tags')
      expect(await purgeButton.isDisabled()).toBe(true)
      await cache.getByRole('textbox', { name: 'tags' }).fill('static, images')
      await purgeButton.click()
      await cache.getByText(`Purge ${team} · static, images?`).waitFor()
      expect(await cache.getByRole('textbox', { name: 'tags' }).isDisabled()).toBe(true)
      await cache.getByRole('button', { name: 'Confirm purge' }).click()
      await rows.filter({ hasText: 'static, images' }).filter({ hasText: 'DONE' }).waitFor()
      expect(
        (await fake.waitFor((o) => o.kind === 'CACHE_PURGE' && Array.isArray(o.payload.tags)))
          .payload
      ).toEqual({ tenantId: team, tags: ['static', 'images'] })

      // path prefix: Cancel first, then Confirm
      await mode.selectOption('pathPrefix')
      await expect.poll(() => cache.getByRole('textbox', { name: 'tags' }).count()).toBe(0)
      await cache.getByRole('textbox', { name: 'Path prefix to purge' }).fill('/assets/')
      const beforeCancel = seen()
      await purgeButton.click()
      await cache.getByRole('button', { name: 'Cancel' }).click()
      await purgeButton.waitFor()
      expect(await cache.getByRole('textbox', { name: 'Path prefix to purge' }).inputValue()).toBe(
        '/assets/'
      )
      expect(
        Number(
          (
            await h.pool.query(
              "select count(*) from plane_cell_ops where cell_id=$1 and kind='CACHE_PURGE' and payload->>'pathPrefix' is not null",
              [cell]
            )
          ).rows[0].count
        )
      ).toBe(0)
      expect(seen()).toBe(beforeCancel)
      await purgeButton.click()
      await cache.getByRole('button', { name: 'Confirm purge' }).click()
      await rows.filter({ hasText: '/assets/' }).filter({ hasText: 'DONE' }).waitFor()

      // all entries: no input, enabled immediately
      await mode.selectOption('all')
      // The mode switch re-renders asynchronously: poll instead of reading once.
      await expect.poll(() => cache.locator('input').count()).toBe(0)
      await expect.poll(() => purgeButton.isEnabled()).toBe(true)
      await purgeButton.click()
      await cache.getByText(`Purge ${team} · all entries?`).waitFor()
      await cache.getByRole('button', { name: 'Confirm purge' }).click()
      await rows.filter({ hasText: 'All team entries' }).filter({ hasText: 'DONE' }).waitFor()
      expect(
        (await fake.waitFor((o) => o.kind === 'CACHE_PURGE' && o.payload.all === true)).payload
      ).toEqual({ tenantId: team, all: true })
    } finally {
      await page.context().close()
    }
  }, 60_000)
})
