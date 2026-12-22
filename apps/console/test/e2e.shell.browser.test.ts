// @vitest-environment node
/**
 * Browser e2e for the console shell (side nav, theme, cell selector,
 * command palette, breadcrumbs, mobile drawer, toasts, `/` redirect), the
 * cell Usage page, the team monthly usage card and the member workspace.
 * Real plane + real console server + real Chromium; seeding goes through
 * the API or straight into the hermetic database (meter batches, logs).
 */
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { chromium, type Browser, type BrowserContextOptions, type Page } from 'playwright'
import { TOKEN, api, bootHarness, type Harness, signedInContext } from './harness.js'

const run =
  !!process.env.DATABASE_URL && existsSync(join(process.cwd(), '.output/public/index.html'))

describe.skipIf(!run)('console shell + usage browser e2e', { timeout: 30_000 }, () => {
  let h: Harness
  let browser: Browser
  const suffix = Math.random().toString(16).slice(2, 8)
  const cellA = `sha-${suffix}`
  const cellB = `shb-${suffix}`
  // team = the team whose monthly usage card is exercised; meterTeam owns
  // the worker metered on the cell Usage page (kept separate so the cell
  // batches never leak into the monthly per-worker table).
  const team = `sht-${suffix}`
  const meterTeam = `shm-${suffix}`
  const meterWorker = `meter-${suffix}`
  const memberWorker = `mw-${suffix}`
  const paletteWorker = `pal-${suffix}`
  let seq = 0

  const ok = async (method: string, path: string, body?: unknown) => {
    const res = await api(h.consolePort, method, path, body)
    if (res.status >= 300)
      throw new Error(`${method} ${path} -> ${res.status} ${JSON.stringify(res.body)}`)
    return res
  }

  /** insert a meter batch for `cell`; `at` is a SQL timestamptz expression */
  async function meter(
    cell: string,
    at: string,
    entries: { workerId: string; requests: number; errors?: number; responseBytes?: number }[]
  ) {
    await h.pool.query(
      `insert into plane_meter_batches(cell_id,pod_id,boot_id,seq,window_start,window_end,payload)
       values($1,'shell','e2e',$2,${at},${at},$3)`,
      [
        cell,
        ++seq,
        {
          entries: entries.map((e) => ({
            errors: 0,
            responseBytes: 0,
            cronInvocations: 0,
            ...e,
          })),
        },
      ]
    )
  }
  const MONTH_START = `(date_trunc('month', now() at time zone 'UTC') at time zone 'UTC' + interval '1 second')`

  beforeAll(async () => {
    h = await bootHarness()
    browser = await chromium.launch()
    await ok('POST', '/api/v1/cells', { cellId: cellA })
    await ok('POST', '/api/v1/cells', { cellId: cellB })
    await ok('POST', '/api/v1/teams', { teamId: team, name: team })
    await ok('POST', '/api/v1/teams', { teamId: meterTeam, name: meterTeam })
    for (const [t, name] of [
      [meterTeam, meterWorker],
      [team, memberWorker],
      [team, paletteWorker],
    ] as const)
      await ok('POST', `/api/v1/cells/${cellA}/workers`, { teamId: t, name })
    // two modules so the member source editor's Module select has a choice
    await ok('POST', `/api/v1/cells/${cellA}/teams/${team}/workers/${memberWorker}/deploy-source`, {
      mainModule: 'main.js',
      modules: [
        {
          name: 'main.js',
          type: 'esModule',
          text: 'import { msg } from "./util.js"\nexport default{fetch(){return new Response(msg)}}',
        },
        { name: 'util.js', type: 'esModule', text: 'export const msg = "util-module-text"' },
      ],
    })
    // monthly usage counts windows after team creation: backdate the team to
    // the start of the UTC month and meter it there (a different cell, so the
    // cell Usage page numbers stay exact)
    await h.pool.query(
      `update plane_teams set created_at = date_trunc('month', now() at time zone 'UTC') at time zone 'UTC' where team_id=$1`,
      [team]
    )
    await meter(cellB, MONTH_START, [
      { workerId: `${team}:month-a`, requests: 500, errors: 5 },
      { workerId: `${team}:month-b`, requests: 70 },
    ])
    // cell usage: 3 req in the last hour, +20 in 24h, +400 in 7d
    const w = `${meterTeam}:${meterWorker}`
    await meter(cellA, `now() - interval '30 minutes'`, [{ workerId: w, requests: 3 }])
    await meter(cellA, `now() - interval '5 hours'`, [{ workerId: w, requests: 20 }])
    await meter(cellA, `now() - interval '3 days'`, [{ workerId: w, requests: 400 }])
  }, 60_000)

  afterAll(async () => {
    await browser?.close()
    await h?.close()
  })

  async function openPage(
    path: string,
    opts: {
      cookies?: Record<string, string>
      context?: BrowserContextOptions
      beforeOpen?: (page: Page) => Promise<void>
    } = {}
  ): Promise<Page> {
    const ctx = await signedInContext(browser, h.consolePort, {
      baseURL: `http://127.0.0.1:${h.consolePort}`,
      ...opts.context,
    })
    if (opts.cookies)
      await ctx.addCookies(
        Object.entries(opts.cookies).map(([name, value]) => ({
          name,
          value,
          url: `http://127.0.0.1:${h.consolePort}`,
        }))
      )
    const page = await ctx.newPage()
    if (opts.beforeOpen) await opts.beforeOpen(page)
    page.on('pageerror', (err) => console.error('[pageerror]', String(err).slice(0, 200)))
    // no `networkidle`: pages that poll never reach network silence. The SPA
    // is client-rendered, so wait for `<main>` (present only once Vue has
    // mounted) and let the tests' explicit waits do the fine-grained
    // synchronization.
    await page.goto(path, { waitUntil: 'domcontentloaded', timeout: 20_000 })
    await page.getByRole('main').first().waitFor()
    return page
  }
  const pathOf = (page: Page) => {
    const u = new URL(page.url())
    return u.pathname + u.search
  }

  async function readFeature(id: string) {
    const planePort = (h.planeServer.address() as { port: number }).port
    const read = await fetch(`http://127.0.0.1:${planePort}/api/v1/features`, {
      headers: { authorization: `Bearer ${TOKEN}` },
    })
    if (!read.ok) throw new Error(`feature read failed: ${read.status}`)
    const list = (await read.json()) as {
      data: { features: { id: string; revision: number; status: string }[] }
    }
    const feature = list.data.features.find((entry) => entry.id === id)
    if (!feature) throw new Error(`feature not found: ${id}`)
    return feature
  }

  async function writeFeatureOverride(id: string, enabled: boolean | null) {
    const planePort = (h.planeServer.address() as { port: number }).port
    const feature = await readFeature(id)
    const write = await fetch(`http://127.0.0.1:${planePort}/api/v1/system/features/${id}`, {
      method: 'PUT',
      headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' },
      body: JSON.stringify({ enabled, revision: feature.revision }),
    })
    if (!write.ok) throw new Error(`feature write failed: ${write.status} ${await write.text()}`)
  }

  it('setup check failure renders an error with retry instead of the setup form', async () => {
    const ctx = await browser.newContext({
      baseURL: `http://127.0.0.1:${h.consolePort}`,
    })
    const page = await ctx.newPage()
    let failSetupCheck = true
    try {
      await page.route('**/api/v1/setup', async (route) => {
        if (!failSetupCheck || route.request().method() !== 'GET') return route.fallback()
        await route.fulfill({
          status: 503,
          contentType: 'application/json',
          body: JSON.stringify({ error: { message: 'setup state unavailable' } }),
        })
      })
      await page.goto('/setup', { waitUntil: 'domcontentloaded', timeout: 20_000 })
      const failure = page.locator('[data-test="setup-check-error"]')
      await failure.waitFor()
      expect(await failure.innerText()).toContain('control plane is unreachable')
      expect(await page.locator('[data-test="setup-token"]').count()).toBe(0)
      expect(await page.locator('[data-test="setup-closed"]').count()).toBe(0)

      failSetupCheck = false
      await page.locator('[data-test="setup-check-retry"]').click()
      await expect.poll(() => page.locator('[data-test="setup-check-error"]').count()).toBe(0)
      await page.locator('[data-test="setup-closed"]').waitFor()
    } finally {
      await ctx.close()
    }
  })

  it('`/` redirects to /workers', async () => {
    const page = await openPage('/')
    try {
      await page.waitForURL('**/workers')
      expect(new URL(page.url()).pathname).toBe('/workers')
    } finally {
      await page.context().close()
    }
  })

  it('side nav links navigate and mark the active section', async () => {
    const page = await openPage('/workers')
    try {
      const nav = page.getByRole('navigation', { name: 'Sections' })
      for (const [label, path, marksActive] of [
        ['KV', '/kv', true],
        ['Queues', '/queues', true],
        ['Metrics', '/observability/metrics', true],
        ['Workers', '/workers', true],
      ] as const) {
        const link = nav.getByRole('link', { name: label, exact: true })
        await link.click()
        await page.waitForURL((u) => u.pathname === path)
        if (marksActive) await expect.poll(() => link.getAttribute('aria-current')).toBe('page')
        // exactly one entry is marked current
        expect(await nav.locator('[aria-current="page"]').count()).toBe(1)
      }
      // Admin pages live in the Settings popover, rather than top-level links.
      const settings = nav.getByRole('button', { name: 'Settings', exact: true })
      await settings.click()
      const menu = nav.getByRole('menu', { name: 'Settings', exact: true })
      const cells = menu.getByRole('menuitem', { name: 'Cells', exact: true })
      await cells.click()
      await page.waitForURL((u) => u.pathname === '/cells')
      await expect.poll(() => settings.getAttribute('aria-expanded')).toBe('false')
      await expect.poll(() => settings.getAttribute('class')).toContain('on')
      await settings.click()
      await expect.poll(() => cells.getAttribute('aria-current')).toBe('page')
      expect(await nav.locator('[aria-current="page"]').count()).toBe(1)
      await page.keyboard.press('Escape')
      await expect.poll(() => settings.getAttribute('aria-expanded')).toBe('false')
      const workers = nav.getByRole('link', { name: 'Workers', exact: true })
      await workers.click()
      await page.waitForURL((u) => u.pathname === '/workers')
      await expect.poll(() => workers.getAttribute('aria-current')).toBe('page')
      await expect.poll(() => settings.getAttribute('class')).not.toContain('on')
      expect(await nav.locator('[aria-current="page"]').count()).toBe(1)
    } finally {
      await page.context().close()
    }
  })

  // Regression: the metrics page must declare `nav: 'Metrics'` (app/utils/nav.ts key)
  // or the side nav's Metrics entry is never marked current after the /usage redirect.
  it('side nav marks Metrics as the current section on /usage', async () => {
    const page = await openPage('/usage')
    try {
      const link = page
        .getByRole('navigation', { name: 'Sections' })
        .getByRole('link', { name: 'Metrics', exact: true })
      await expect.poll(() => link.getAttribute('aria-current'), { timeout: 2_000 }).toBe('page')
    } finally {
      await page.context().close()
    }
  })

  it('turning a feature off gates its route, navigation and palette for an administrator', async () => {
    const beforeCapabilities =
      (
        await h.pool.query<{ capabilities: unknown }>(
          'select capabilities from plane_cells where cell_id=$1',
          [cellA]
        )
      ).rows[0]?.capabilities ?? null
    await h.pool.query(
      "update plane_cells set capabilities=coalesce(capabilities,'{}'::jsonb)||$1::jsonb where cell_id=$2",
      [JSON.stringify({ browser: true }), cellA]
    )
    let page: Page | null = null
    try {
      expect((await readFeature('browserRun')).status).toBe('on')
      await writeFeatureOverride('browserRun', false)
      page = await openPage('/browser-run')
      await page.waitForURL((u) => u.pathname === '/feature-off')
      expect(new URL(page.url()).searchParams.get('feature')).toBe('browserRun')
      await page.getByRole('heading', { name: 'Feature turned off', exact: true }).waitFor()
      await expect
        .poll(() =>
          page
            .getByRole('navigation', { name: 'Sections' })
            .getByRole('link', { name: 'Browser Run', exact: true })
            .count()
        )
        .toBe(0)
      expect(
        await page
          .getByRole('link', { name: 'Open feature settings', exact: true })
          .getAttribute('href')
      ).toBe('/settings#features')

      await page.getByRole('button', { name: /Search or run a command/ }).click()
      const palette = page.getByRole('dialog', { name: 'Command palette' })
      await palette.waitFor()
      expect(await palette.getByRole('link', { name: 'Browser Run', exact: true }).count()).toBe(0)
    } finally {
      if (page) await page.context().close()
      await writeFeatureOverride('browserRun', null)
      await h.pool.query('update plane_cells set capabilities=$1::jsonb where cell_id=$2', [
        beforeCapabilities === null ? null : JSON.stringify(beforeCapabilities),
        cellA,
      ])
    }
  })

  it('theme toggle flips <html data-theme> and persists the choice', async () => {
    const page = await openPage('/workers')
    try {
      const before = await page.evaluate(() => document.documentElement.dataset.theme)
      const next = before === 'light' ? 'dark' : 'light'
      await page
        .getByRole('button', {
          name: before === 'light' ? 'Switch to dark theme' : 'Switch to light theme',
        })
        .click()
      await expect
        .poll(() => page.evaluate(() => document.documentElement.dataset.theme))
        .toBe(next)
      expect(await page.evaluate(() => localStorage.getItem('openflare-theme'))).toBe(next)
      // the label now offers the way back
      await page
        .getByRole('button', {
          name: next === 'light' ? 'Switch to dark theme' : 'Switch to light theme',
        })
        .click()
      await expect
        .poll(() => page.evaluate(() => document.documentElement.dataset.theme))
        .toBe(before)
    } finally {
      await page.context().close()
    }
  })

  it('document language, localized title and skip link follow the active page', async () => {
    const page = await openPage('/workers', { cookies: { 'openflare-cell': cellA } })
    const lang = () => page.evaluate(() => document.documentElement.lang)
    try {
      await expect.poll(lang).toBe('en')
      await expect.poll(() => page.title()).toBe('workers · OpenFlare')

      // Switch language through the real picker: <html lang> and the title
      // follow immediately, without a reload.
      await page.getByLabel('Language', { exact: true }).selectOption('zh-CN')
      await expect.poll(lang).toBe('zh-CN')
      await expect.poll(() => page.title()).toBe('Workers · OpenFlare')
      expect(await page.evaluate(() => localStorage.getItem('openflare-locale'))).toBe('zh-CN')

      // Reload: the saved locale is bound again, not reverted to the static
      // head default.
      await page.reload({ waitUntil: 'domcontentloaded' })
      await page.getByRole('main').first().waitFor()
      await expect.poll(lang).toBe('zh-CN')
      await expect.poll(() => page.title()).toBe('Workers · OpenFlare')

      // Client navigation keeps both in sync.
      const nav = page.getByRole('navigation', { name: '\u5bfc\u822a' })
      await nav.getByRole('link', { name: 'KV', exact: true }).click()
      await page.waitForURL((u) => u.pathname === '/kv')
      await expect.poll(lang).toBe('zh-CN')
      await expect.poll(() => page.title()).toBe('\u5b58\u50a8 · KV · OpenFlare')

      // A direct link (fresh load) to a list page and to a resource settings
      // page keeps the language and names the resource in the title.
      await page.goto('/users', { waitUntil: 'domcontentloaded' })
      await page.getByRole('main').first().waitFor()
      await expect.poll(lang).toBe('zh-CN')
      await expect.poll(() => page.title()).toBe('\u7528\u6237 · OpenFlare')

      await page.goto(`/workers/${memberWorker}/settings?team=${team}`, {
        waitUntil: 'domcontentloaded',
      })
      await page.getByRole('main').first().waitFor()
      await expect.poll(lang).toBe('zh-CN')
      await expect
        .poll(() => page.title())
        .toBe(`Workers · ${memberWorker} · \u8bbe\u7f6e · OpenFlare`)

      // Keyboard: the first Tab stop is the skip link, it becomes visible,
      // activating it moves focus into the main region, and the next Tab
      // reaches a control inside main rather than the shared navigation.
      await page.evaluate(() => {
        ;(document.activeElement as HTMLElement | null)?.blur()
        window.scrollTo(0, 0)
      })
      await page.keyboard.press('Tab')
      await expect
        .poll(() => page.evaluate(() => document.activeElement?.textContent?.trim() ?? ''))
        .toBe('\u8df3\u5230\u4e3b\u8981\u5185\u5bb9')
      const skipBox = await page.locator('.skip-link').boundingBox()
      expect(skipBox).not.toBeNull()
      expect(skipBox!.width).toBeGreaterThan(50)

      await page.keyboard.press('Enter')
      await expect
        .poll(() => page.evaluate(() => document.activeElement?.id ?? ''))
        .toBe('main-content')

      await page.keyboard.press('Tab')
      await expect
        .poll(() =>
          page.evaluate(() => {
            const active = document.activeElement
            const main = document.getElementById('main-content')
            return !!active && active !== main && !!main?.contains(active)
          })
        )
        .toBe(true)
    } finally {
      await page.context().close()
    }
  })

  it('cell selector switches the active cell', async () => {
    const page = await openPage('/usage', { cookies: { 'openflare-cell': cellA } })
    try {
      const select = page.getByLabel('Cell', { exact: true })
      await expect.poll(() => select.inputValue()).toBe(cellA)
      await page.getByText(`Cell · ${cellA}`, { exact: true }).waitFor()
      await select.selectOption(cellB)
      await page.getByText(`Cell · ${cellB}`, { exact: true }).waitFor()
      // cellB has no metered workers in the last 24h
      await page.getByText(/No metered traffic in this window yet/).waitFor()
      const cookies = await page.context().cookies()
      expect(cookies.find((c) => c.name === 'openflare-cell')?.value).toBe(cellB)
    } finally {
      await page.context().close()
    }
  })

  it('top bar surfaces team and cell fetch failures with retry', async () => {
    let failTeams = true
    let failCells = true
    const page = await openPage('/workers', {
      cookies: { 'openflare-cell': cellA },
      beforeOpen: async (newPage) => {
        await newPage.route('**/api/v1/teams', async (route) => {
          if (!failTeams) return route.fallback()
          await route.fulfill({
            status: 503,
            contentType: 'application/json',
            body: JSON.stringify({ error: { message: 'teams unavailable' } }),
          })
        })
        await newPage.route('**/api/v1/cells', async (route) => {
          if (!failCells) return route.fallback()
          await route.fulfill({
            status: 503,
            contentType: 'application/json',
            body: JSON.stringify({ error: { message: 'cells unavailable' } }),
          })
        })
      },
    })
    try {
      await page.locator('[data-test="team-load-error"]').waitFor()
      await page.locator('[data-test="cell-load-error"]').waitFor()
      expect(await page.getByLabel('Team', { exact: true }).count()).toBe(0)
      expect(await page.getByLabel('Cell', { exact: true }).count()).toBe(0)
      expect(await page.locator('[data-test="cell-status"]').count()).toBe(0)

      failTeams = false
      failCells = false
      await page
        .locator('.crumb:has([data-test="team-load-error"])')
        .getByRole('button', { name: 'Retry', exact: true })
        .click()
      await page
        .locator('.crumb:has([data-test="cell-load-error"])')
        .getByRole('button', { name: 'Retry', exact: true })
        .click()
      await expect.poll(() => page.locator('[data-test="team-load-error"]').count()).toBe(0)
      await expect.poll(() => page.locator('[data-test="cell-load-error"]').count()).toBe(0)
      await expect.poll(() => page.getByLabel('Cell', { exact: true }).inputValue()).toBe(cellA)
      await expect.poll(() => page.getByLabel('Team', { exact: true }).inputValue()).not.toBe('')
      await expect.poll(() => page.locator('[data-test="cell-status"]').innerText()).toBe('active')
    } finally {
      await page.context().close()
    }
  })

  it('analytics shows a capability fetch failure with retry instead of a disabled state', async () => {
    const beforeCapabilities =
      (
        await h.pool.query<{ capabilities: unknown }>(
          'select capabilities from plane_cells where cell_id=$1',
          [cellA]
        )
      ).rows[0]?.capabilities ?? null
    await h.pool.query(
      "update plane_cells set capabilities=coalesce(capabilities,'{}'::jsonb)||$1::jsonb where cell_id=$2",
      [JSON.stringify({ analyticsEngine: true }), cellA]
    )
    let failCells = true
    const page = await openPage('/observability/analytics', {
      cookies: { 'openflare-cell': cellA },
      beforeOpen: async (newPage) => {
        await newPage.route('**/api/v1/cells', async (route) => {
          if (!failCells) return route.fallback()
          await route.fulfill({
            status: 503,
            contentType: 'application/json',
            body: JSON.stringify({ error: { message: 'cells unavailable' } }),
          })
        })
      },
    })
    try {
      const failure = page.getByTestId('ae-capabilities-error')
      await failure.waitFor()
      expect(await failure.innerText()).toContain('Could not load cell capabilities')
      expect(await failure.innerText()).toContain('cells unavailable')
      expect(
        await page.getByText('Analytics Engine is not enabled', { exact: false }).count()
      ).toBe(0)

      failCells = false
      await failure.getByRole('button', { name: 'Retry', exact: true }).click()
      await expect.poll(() => page.getByTestId('ae-capabilities-error').count()).toBe(0)
      await page.getByRole('button', { name: 'Run query', exact: true }).waitFor()
    } finally {
      await page.context().close()
      await h.pool.query('update plane_cells set capabilities=$1::jsonb where cell_id=$2', [
        beforeCapabilities === null ? null : JSON.stringify(beforeCapabilities),
        cellA,
      ])
    }
  })

  it('analytics preserves edited SQL and scopes completed and in-flight runs to the cell', async () => {
    const beforeA =
      (
        await h.pool.query<{ capabilities: unknown }>(
          'select capabilities from plane_cells where cell_id=$1',
          [cellA]
        )
      ).rows[0]?.capabilities ?? null
    const beforeB =
      (
        await h.pool.query<{ capabilities: unknown }>(
          'select capabilities from plane_cells where cell_id=$1',
          [cellB]
        )
      ).rows[0]?.capabilities ?? null
    for (const cell of [cellA, cellB])
      await h.pool.query(
        "update plane_cells set capabilities=coalesce(capabilities,'{}'::jsonb)||$1::jsonb where cell_id=$2",
        [JSON.stringify({ analyticsEngine: true }), cell]
      )
    let opsMode: 'done-a' | 'pending' | 'done-b' = 'done-a'
    let opsPolls = 0
    let submissions = 0
    const page = await openPage('/observability/analytics', {
      cookies: { 'openflare-cell': cellA },
      beforeOpen: async (newPage) => {
        await newPage.route('**/analytics/datasets**', async (route) => {
          if (route.request().method() !== 'GET') return route.fallback()
          await route.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify({
              data: {
                datasets: [
                  { dataset: 'clicks', workers: ['web'] },
                  { dataset: 'orders', workers: ['web'] },
                ],
              },
            }),
          })
        })
        await newPage.route('**/analytics/query', async (route) => {
          if (route.request().method() !== 'POST') return route.fallback()
          submissions++
          await route.fulfill({
            status: 202,
            contentType: 'application/json',
            body: JSON.stringify({ data: { opId: `op-${submissions}` } }),
          })
        })
        await newPage.route('**/analytics/ops/**', async (route) => {
          if (route.request().method() !== 'GET') return route.fallback()
          opsPolls++
          const op =
            opsMode === 'pending'
              ? { status: 'PENDING' }
              : {
                  status: 'DONE',
                  result: {
                    rows: 1,
                    truncated: false,
                    rows_json: JSON.stringify([
                      { blob1: opsMode === 'done-a' ? '/from-a' : '/late' },
                    ]),
                  },
                }
          await route.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify({ data: { op } }),
          })
        })
      },
    })
    try {
      const declared = page.getByTestId('ae-declared')
      const clicksChip = declared.getByRole('button', { name: 'clicks', exact: true })
      const ordersChip = declared.getByRole('button', { name: 'orders', exact: true })
      await ordersChip.waitFor()
      // The untouched example template follows the first declared dataset.
      await expect.poll(() => clicksChip.getAttribute('aria-pressed')).toBe('true')
      // User-edited SQL is preserved verbatim when switching datasets:
      // the literal and filter keep their original meaning.
      const sqlBox = page.locator('textarea[aria-label="SQL query"]')
      const edited = "SELECT 'clicks' as category FROM clicks WHERE blob1 = 'clicks'"
      await sqlBox.fill(edited)
      await ordersChip.click()
      await expect.poll(() => ordersChip.getAttribute('aria-pressed')).toBe('true')
      await expect.poll(() => sqlBox.inputValue()).toBe(edited)

      // Completed run on cellA.
      await page.getByTestId('ae-run').click()
      await page.locator('table').getByText('/from-a', { exact: true }).waitFor()
      await expect.poll(() => page.getByTestId('ae-result-context').innerText()).toContain(cellA)
      expect(await page.getByTestId('ae-results-stale').count()).toBe(0)

      // Switching cells must not leave cellA's rows looking current on cellB.
      await page.getByLabel('Cell', { exact: true }).selectOption(cellB)
      await page.getByTestId('ae-results-stale').waitFor()
      expect(await page.getByTestId('ae-results-stale').innerText()).toContain(cellA)
      expect(await page.locator('table').innerText()).toContain('/from-a')

      // An in-flight run abandoned by a cell switch must not poll or write.
      opsMode = 'pending'
      const pollsBeforeRun = opsPolls
      await page.getByTestId('ae-run').click()
      await page.getByTestId('ae-cancel').waitFor()
      await expect.poll(() => opsPolls, { timeout: 5_000 }).toBeGreaterThan(pollsBeforeRun)
      await page.getByLabel('Cell', { exact: true }).selectOption(cellA)
      await expect.poll(() => page.getByTestId('ae-cancel').count()).toBe(0)
      // Let any poll already in flight at the switch land before taking the
      // baseline, so the count below only proves no *new* poll was sent.
      await page.waitForTimeout(700)
      opsMode = 'done-b'
      const pollsAtSwitch = opsPolls
      await page.waitForTimeout(1_200)
      expect(opsPolls).toBe(pollsAtSwitch)
      expect(await page.getByText('/late', { exact: true }).count()).toBe(0)
      expect(await page.getByTestId('ae-results-stale').count()).toBe(0)
      await page.getByText('Run a query to see results.').waitFor()
    } finally {
      await page.context().close()
      await h.pool.query('update plane_cells set capabilities=$1::jsonb where cell_id=$2', [
        beforeA === null ? null : JSON.stringify(beforeA),
        cellA,
      ])
      await h.pool.query('update plane_cells set capabilities=$1::jsonb where cell_id=$2', [
        beforeB === null ? null : JSON.stringify(beforeB),
        cellB,
      ])
    }
  })

  it('command palette: opens from the top bar, entries navigate, Escape and backdrop close it', async () => {
    const page = await openPage('/workers', { cookies: { 'openflare-cell': cellA } })
    try {
      const search = page.getByRole('button', { name: /Search or run a command/ })
      const palette = page.getByRole('dialog', { name: 'Command palette' })

      await search.click()
      await palette.waitFor()
      await palette.getByRole('link', { name: /KV namespaces/ }).click()
      await page.waitForURL((u) => u.pathname === '/kv')
      await palette.waitFor({ state: 'detached' })

      // worker entries come from the active cell
      await search.click()
      await palette.getByLabel('Search').fill(paletteWorker)
      await palette.getByRole('link', { name: new RegExp(`${team} / ${paletteWorker}`) }).click()
      await page.waitForURL((u) => u.pathname === `/workers/${paletteWorker}`)
      expect(new URL(page.url()).searchParams.get('team')).toBe(team)
      await palette.waitFor({ state: 'detached' })

      // Escape closes
      await search.click()
      await palette.getByLabel('Search').waitFor()
      await expect
        .poll(() => palette.getByLabel('Search').evaluate((el) => el === document.activeElement))
        .toBe(true)
      await page.keyboard.press('Escape')
      await palette.waitFor({ state: 'detached' })

      // clicking the backdrop (outside the dialog) closes
      await search.click()
      await palette.waitFor()
      await page.locator('.dlg-backdrop').click({ position: { x: 8, y: 8 } })
      await palette.waitFor({ state: 'detached' })
      expect(new URL(page.url()).pathname).toBe(`/workers/${paletteWorker}`)
    } finally {
      await page.context().close()
    }
  })

  it('breadcrumb links navigate', async () => {
    const page = await openPage('/kv')
    try {
      const top = page.locator('header.top')
      await top.getByRole('link', { name: 'storage', exact: true }).click()
      await page.waitForURL((u) => u.pathname === '/storage')

      await page.goto(`/workers/${memberWorker}/settings?team=${team}`, {
        waitUntil: 'domcontentloaded',
      })
      await top.getByRole('link', { name: memberWorker, exact: true }).click()
      await page.waitForURL((u) => u.pathname === `/workers/${memberWorker}`)
      expect(new URL(page.url()).searchParams.get('team')).toBe(team)
      await top.getByRole('link', { name: 'workers', exact: true }).click()
      await page.waitForURL((u) => u.pathname === '/workers')
    } finally {
      await page.context().close()
    }
  })

  it('mobile menu opens at a narrow viewport and closes via the scrim', async () => {
    const page = await openPage('/workers', { context: { viewport: { width: 390, height: 800 } } })
    try {
      const toggle = page.getByRole('button', { name: 'Toggle navigation' })
      const nav = page.getByRole('navigation', { name: 'Sections' })
      await toggle.waitFor()
      await expect.poll(() => nav.isVisible()).toBe(false)
      await toggle.click()
      await expect.poll(() => toggle.getAttribute('aria-expanded')).toBe('true')
      await expect.poll(() => nav.isVisible()).toBe(true)
      const scrim = page.locator('.nav-scrim')
      await expect.poll(() => scrim.isVisible()).toBe(true)
      // the drawer covers the left ~272px; click the scrim to its right
      await scrim.click({ position: { x: 360, y: 300 } })
      await expect.poll(() => toggle.getAttribute('aria-expanded')).toBe('false')
      await expect.poll(() => nav.isVisible()).toBe(false)
      await expect.poll(() => scrim.isVisible()).toBe(false)
    } finally {
      await page.context().close()
    }
  })

  it('users page fits a narrow viewport in every locale; table actions stay reachable in their scroll region', async () => {
    for (const locale of ['en', 'zh-CN', 'zh-TW'] as const) {
      const page = await openPage('/users', {
        // The context locale drives the browser language the app detects.
        context: { viewport: { width: 375, height: 800 }, locale },
      })
      try {
        await page.locator('[data-test="users-table"] .tbl-wrap table').waitFor()
        await page.locator('[data-test="open-invites"] .tbl-wrap table').waitFor()
        // The heading proves the requested locale took effect (the static
        // html lang attribute is not rewritten by the app).
        await expect
          .poll(() => page.locator('h2.pnl-t').textContent())
          .toBe(
            locale === 'zh-CN'
              ? '\u7528\u6237'
              : locale === 'zh-TW'
                ? '\u4f7f\u7528\u8005'
                : 'Users'
          )
        // The document itself must not widen past the viewport…
        const widths = await page.evaluate(() => ({
          scroll: document.documentElement.scrollWidth,
          client: document.documentElement.clientWidth,
        }))
        expect(widths.scroll, locale).toBeLessThanOrEqual(widths.client + 1)
        // …instead each table's own wrapper absorbs the overflow.
        for (const section of ['users-table', 'open-invites']) {
          const wrap = page.locator(`[data-test="${section}"] .tbl-wrap`)
          const info = await wrap.evaluate((el) => ({
            overflowX: getComputedStyle(el).overflowX,
            scrollWidth: el.scrollWidth,
            clientWidth: el.clientWidth,
          }))
          expect(info.overflowX, `${locale} ${section}`).toBe('auto')
          expect(info.scrollWidth, `${locale} ${section}`).toBeGreaterThan(info.clientWidth)
          expect(info.clientWidth, `${locale} ${section}`).toBeLessThanOrEqual(375)
        }
        // The row action is reachable by scrolling the region to its end.
        const action = page.locator('[data-test="users-table"] tbody .tbl-acts button').first()
        await action.waitFor()
        await page.locator('[data-test="users-table"] .tbl-wrap').evaluate((el) => {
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

  it('error toast stays until Dismiss is clicked', async () => {
    const page = await openPage('/cells')
    try {
      const row = page.getByRole('row').filter({ hasText: cellA })
      await row.getByRole('button', { name: 'Endpoints' }).click()
      const dlg = page.getByRole('dialog')
      await dlg.locator('textarea').fill('http://not a host/')
      await dlg.getByRole('button', { name: 'Save' }).click()
      const toast = page.locator('.toasts [role="status"]').filter({ hasText: /Invalid endpoints/ })
      await toast.waitFor()
      await dlg.getByRole('button', { name: 'Cancel' }).click()
      await dlg.waitFor({ state: 'detached' })
      await toast.getByRole('button', { name: 'Dismiss' }).click()
      await toast.waitFor({ state: 'detached' })
      // nothing was registered
      const cells = await api(h.consolePort, 'GET', '/api/v1/cells')
      const info = (
        cells.body.data as never as { cells: { cellId: string; endpoints?: string[] | null }[] }
      ).cells.find((c) => c.cellId === cellA)
      expect(info?.endpoints ?? []).toEqual([])
    } finally {
      await page.context().close()
    }
  })

  it('usage page: period switch, Refresh and the worker link', async () => {
    const page = await openPage('/usage', {
      cookies: { 'openflare-cell': cellA, 'openflare-team': team },
    })
    try {
      const row = page
        .getByRole('row')
        .filter({ has: page.getByRole('link', { name: meterWorker, exact: true }) })
      const requests = row.getByRole('cell').nth(1)
      const pressed = (label: string) =>
        page
          .locator('[aria-label="Usage period"]')
          .getByRole('button', { name: label, exact: true })

      // default window is 24 hours
      await expect.poll(() => pressed('24 hours').getAttribute('aria-pressed')).toBe('true')
      await expect.poll(() => requests.textContent()).toBe('23')

      await pressed('1 hour').click()
      await expect.poll(() => pressed('1 hour').getAttribute('aria-pressed')).toBe('true')
      await expect.poll(() => requests.textContent()).toBe('3')

      await pressed('7 days').click()
      await expect.poll(() => requests.textContent()).toBe('423')

      await pressed('1 hour').click()
      await expect.poll(() => requests.textContent()).toBe('3')
      // new traffic shows up only after Refresh
      await meter(cellA, `now() - interval '1 minute'`, [
        { workerId: `${meterTeam}:${meterWorker}`, requests: 1000 },
      ])
      await page.getByRole('button', { name: 'Refresh', exact: true }).first().click()
      await expect.poll(() => requests.textContent()).toBe('1,003')

      await row.getByRole('link', { name: meterWorker, exact: true }).click()
      await page.waitForURL((u) => u.pathname === `/workers/${meterWorker}`)
      expect(new URL(page.url()).searchParams.get('team')).toBe(meterTeam)
    } finally {
      await page.context().close()
    }
  })

  it('team monthly usage: workers breakdown, threshold Cancel/validation, Refresh', async () => {
    const page = await openPage('/usage', {
      cookies: { 'openflare-cell': cellA, 'openflare-team': team },
    })
    try {
      const section = page.getByRole('region', { name: 'Monthly team usage' })
      await section.getByText(`${team} · All cells · UTC`).waitFor()
      const requestsRow = section
        .getByRole('row')
        .filter({ has: page.getByRole('rowheader', { name: 'Requests', exact: true }) })
      await expect.poll(() => requestsRow.getByRole('cell').first().textContent()).toBe('570')

      // expand Workers (n)
      const summary = section.locator('summary', { hasText: /^Workers \(\d+\)$/ })
      expect(await summary.textContent()).toBe('Workers (2)')
      const rowA = section.getByRole('row').filter({ hasText: `${team}:month-a` })
      expect(await rowA.isVisible()).toBe(false)
      await summary.click()
      await rowA.waitFor()
      expect(await rowA.getByRole('cell').allTextContents()).toEqual([
        `${team}:month-a`,
        cellB,
        '500',
        '5',
        '0 B',
        '0',
      ])
      await section
        .getByRole('row')
        .filter({ hasText: `${team}:month-b` })
        .getByRole('cell', { name: '70', exact: true })
        .waitFor()

      // Cancel leaves the thresholds untouched
      const limitOf = async () =>
        (
          (await api(h.consolePort, 'GET', `/api/v1/teams/${team}/usage`)).body.data as never as {
            requests: { limit: string | null }
          }
        ).requests.limit
      const limitBefore = await limitOf()
      const editBtn = section.getByRole('button', { name: 'Edit thresholds' })
      await editBtn.click()
      const input = section.getByLabel('Requests', { exact: true })
      await input.fill('123')
      expect(await input.inputValue()).toBe('123')
      await section.getByRole('button', { name: 'Cancel' }).click()
      await section.getByRole('button', { name: 'Save thresholds' }).waitFor({ state: 'detached' })
      await editBtn.waitFor()
      // validation error: non-numeric input is rejected client-side
      await editBtn.click()
      expect(await input.inputValue()).toBe(limitBefore ?? '')
      await input.fill('12abc')
      await section.getByRole('button', { name: 'Save thresholds' }).click()
      await section
        .getByRole('alert')
        .filter({ hasText: 'Enter a valid whole number for Requests' })
        .waitFor()
      await section.getByRole('button', { name: 'Cancel' }).click()
      await section.getByRole('alert').waitFor({ state: 'detached' })
      expect(await limitOf()).toBe(limitBefore)

      // Refresh picks up newly metered traffic
      await meter(cellA, MONTH_START, [{ workerId: `${team}:month-a`, requests: 1000 }])
      await section.getByRole('button', { name: 'Refresh', exact: true }).click()
      await expect.poll(() => requestsRow.getByRole('cell').first().textContent()).toBe('1,570')
      await expect.poll(() => summary.textContent()).toBe('Workers (3)')
    } finally {
      await page.context().close()
    }
  })

  it('member workspace: Refresh activity, Module select, Usage team dropdown', async () => {
    const login = `shu-${suffix}`
    const created = await ok('POST', '/api/v1/members', { login, teamId: team, role: 'deployer' })
    const credential = (created.body.data as never as { credential: string }).credential
    await ok('PUT', `/api/v1/teams/${meterTeam}/members/${login}`, { role: 'viewer' })
    const workerId = `${team}:${memberWorker}`
    await h.seedLogs(cellA, [
      { workerId, seq: 1, tsMs: Date.now(), message: 'first-activity-' + suffix },
    ])
    const ctx = await signedInContext(browser, h.consolePort, {
      login,
      password: credential,
      viaPage: true,
      baseURL: `http://127.0.0.1:${h.consolePort}`,
    })
    try {
      const page = await ctx.newPage()
      await page.goto('/', { waitUntil: 'domcontentloaded' })
      await page.waitForURL('**/workspace')
      await page.getByLabel('Worker', { exact: true }).selectOption(workerId)
      await page.getByText('first-activity-' + suffix, { exact: true }).waitFor()

      // Refresh activity re-reads logs
      await h.seedLogs(cellA, [
        { workerId, seq: 2, tsMs: Date.now(), message: 'second-activity-' + suffix },
      ])
      expect(await page.getByText('second-activity-' + suffix).count()).toBe(0)
      await page.getByRole('button', { name: 'Refresh activity' }).click()
      await page.getByText('second-activity-' + suffix, { exact: true }).waitFor()

      // Module select switches the file shown in the source editor
      await page.getByRole('button', { name: 'Open source editor' }).click()
      const source = page.getByLabel('Source', { exact: true })
      await expect.poll(() => source.inputValue()).toContain('from "./util.js"')
      const moduleSelect = page.getByRole('combobox', { name: /^Module/ })
      expect(await moduleSelect.inputValue()).toBe('main.js')
      await moduleSelect.selectOption('util.js')
      await expect.poll(() => source.inputValue()).toBe('export const msg = "util-module-text"')
      await moduleSelect.selectOption('main.js')
      await expect.poll(() => source.inputValue()).toContain('from "./util.js"')

      // Usage team dropdown swaps the monthly usage card
      const usage = page.getByRole('region', { name: 'Monthly team usage' })
      const teamSelect = page.getByLabel('Usage team')
      await expect.poll(() => teamSelect.inputValue()).toBe(meterTeam < team ? meterTeam : team)
      const other = (await teamSelect.inputValue()) === team ? meterTeam : team
      await teamSelect.selectOption(other)
      await usage.getByText(`${other} · All cells · UTC`).waitFor()
      await usage.getByRole('rowheader', { name: 'Requests', exact: true }).waitFor()
      if (other === team) {
        await expect
          .poll(() => usage.locator('summary', { hasText: /^Workers/ }).textContent())
          .toMatch(/^Workers \(\d+\)$/)
      }
      // members cannot edit thresholds
      expect(await usage.getByRole('button', { name: 'Edit thresholds' }).count()).toBe(0)
      expect(pathOf(page)).toBe('/workspace')
    } finally {
      await ctx.close()
    }
  }, 40_000)

  it('/kit/api probes render live/partial/missing coverage rows', async () => {
    const page = await openPage('/kit/api', {
      cookies: { 'openflare-cell': cellA, 'openflare-team': team },
    })
    try {
      // the probe rows land once the sweep finishes (real plane behind the console)
      await expect
        .poll(() => page.locator('tbody tr').count(), { timeout: 15_000 })
        .toBeGreaterThan(10)
      const row = (feature: string) => page.locator('tbody tr', { hasText: feature }).first()
      // core management endpoints are live against the real plane
      for (const feature of [
        'Cells',
        'Teams + quotas',
        'Workers',
        'D1 databases',
        'R2 buckets',
        'Queues',
      ]) {
        await expect
          .poll(async () => (await row(feature).locator('.badge').textContent()) ?? '', {
            timeout: 15_000,
          })
          .toBe('LIVE')
      }
      // honest partials are pinned by design, and the user-profile gap is still missing
      await expect
        .poll(() => row('Per-worker CPU / cold starts').locator('.badge').textContent())
        .toBe('PARTIAL')
      await expect
        .poll(() => row('Team/user profile').locator('.badge').textContent())
        .toBe('MISSING')
    } finally {
      await page.context().close()
    }
  })
})
