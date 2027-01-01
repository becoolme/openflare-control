// @vitest-environment node
/**
 * Browser-level click e2e: real plane + real console server + real
 * Chromium. Drives the actual UI the way a user does — opening dialogs,
 * filling fields, clicking buttons — and asserts the results both in the
 * DOM and through the plane API. Nothing is mocked.
 *
 * Requires DATABASE_URL and a built SPA (.output/public — `nuxi generate`).
 * Skipped otherwise so unit-only environments pass.
 */
import { existsSync } from 'node:fs'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { gitCatalogFixture } from './gitCatalogFixture.js'
import { chromium, type Browser, type Page } from 'playwright'
import {
  api,
  bootHarness,
  ingestPodReport,
  PASSWORD,
  seedResourceSample,
  signIn,
  signedInContext,
  type Harness,
} from './harness.js'

const hasBackend = Boolean(process.env.DATABASE_URL)
const hasSpa = existsSync(join(process.cwd(), '.output/public/index.html'))
const maybe = hasBackend && hasSpa ? describe : describe.skip

maybe('console browser e2e (real chromium clicks)', () => {
  let catalog: Awaited<ReturnType<typeof gitCatalogFixture>>
  let harness: Harness
  let browser: Browser
  const suffix = Math.random().toString(16).slice(2, 8)
  const cell = `be2e-${suffix}`
  const team = `be2e-team-${suffix}`
  const workerName = `bw-${suffix}`
  const paletteWorker = `bp-${suffix}`
  const kvTitle = `bk-${suffix}`
  const d1Name = `bd-${suffix}`
  /** In-process TXT records for hostname verification (no real DNS). */
  const txt = new Map<string, string[][]>()

  beforeAll(async () => {
    catalog = await gitCatalogFixture()
    harness = await bootHarness(catalog.config, {
      resolveHostnameTxt: async (name) => txt.get(name) ?? [],
    })
    browser = await chromium.launch()
    // seed cell + team through the real API (same path the hello script uses)
    expect((await api(harness.consolePort, 'POST', '/api/v1/cells', { cellId: cell })).status).toBe(
      201
    )
    // The cell has acked with its inventory: null capabilities fail closed
    // (#911), so templates and versions with resource bindings need bits.
    await harness.pool.query('update plane_cells set capabilities=$2 where cell_id=$1', [
      cell,
      JSON.stringify({ cron: true, assets: true, kv: true, d1: true, r2: true, queue: true }),
    ])
    expect(
      (await api(harness.consolePort, 'POST', '/api/v1/teams', { teamId: team, name: 'BE2E' }))
        .status
    ).toBe(201)
    // register the cell row so the cell selector has something real
    await api(harness.consolePort, 'POST', `/api/v1/cells/${cell}/bootstrap`, {
      label: 'browser e2e',
    }).catch(() => undefined)
  }, 40_000)

  afterAll(async () => {
    await browser?.close()
    await harness?.close()
    await catalog?.close()
  })

  /** poll until the locator's text matches or timeout — vitest-compatible */
  async function waitText(page: Page, selector: string, re: RegExp, timeout = 10_000) {
    const deadline = Date.now() + timeout
    for (;;) {
      const text = await page
        .locator(selector)
        .first()
        .textContent()
        .catch(() => null)
      if (text && re.test(text)) return text
      if (Date.now() > deadline)
        throw new Error(`"${selector}" never matched ${re}; last: ${text?.slice(0, 120)}`)
      await new Promise((r) => setTimeout(r, 250))
    }
  }
  async function visible(page: Page, selector: string, timeout = 8_000) {
    const deadline = Date.now() + timeout
    for (;;) {
      if (
        await page
          .locator(selector)
          .first()
          .isVisible()
          .catch(() => false)
      )
        return
      if (Date.now() > deadline) throw new Error(`"${selector}" never became visible`)
      await new Promise((r) => setTimeout(r, 200))
    }
  }

  async function openPage(path: string): Promise<Page> {
    const origin = `http://127.0.0.1:${harness.consolePort}`
    const ctx = await signedInContext(browser, harness.consolePort)
    // pin the cell + team selection cookies so the active selection is correct
    // from the first render: several one-shot actions key off it at the moment
    // they are invoked — the create-worker submit fails closed without it, and
    // the command palette indexes no workers when opened before it resolves
    await ctx.addCookies([
      { name: 'openflare-cell', value: cell, url: origin },
      { name: 'openflare-team', value: team, url: origin },
    ])
    const page = await ctx.newPage()
    page.on('pageerror', (err) => console.error('[pageerror]', String(err).slice(0, 200)))
    page.on('console', (msg) => {
      if (msg.type() === 'error') console.error('[console-error]', msg.text().slice(0, 200))
    })
    // no `networkidle`: pages that poll never reach network silence. The SPA
    // is client-rendered, so wait for `<main>` (present only once Vue has
    // mounted) and let the tests' explicit waits do the fine-grained
    // synchronization.
    await page.goto(`http://127.0.0.1:${harness.consolePort}${path}`, {
      waitUntil: 'domcontentloaded',
      timeout: 20_000,
    })
    await page.getByRole('main').first().waitFor()
    return page
  }

  it('signs in through the sign-in page, returns to the page asked for and signs out', async () => {
    const origin = `http://127.0.0.1:${harness.consolePort}`
    const ctx = await browser.newContext()
    try {
      const page = await ctx.newPage()
      await page.goto(`${origin}/settings?tab=general`)
      // A signed-out navigation lands on the sign-in page with its target kept.
      await page.waitForURL((u) => u.pathname === '/sign-in')
      expect(new URL(page.url()).searchParams.get('next')).toBe('/settings?tab=general')
      await page.getByLabel('Login').fill('admin')
      await page.getByLabel('Password').fill('not-the-console-password')
      await page.getByRole('button', { name: 'Sign in', exact: true }).click()
      await waitText(page, '[role="alert"]', /Invalid login or password/)
      expect((await ctx.cookies()).some((c) => c.name === 'of_session')).toBe(false)

      await page.getByLabel('Password').fill(PASSWORD)
      await page.getByRole('button', { name: 'Sign in', exact: true }).click()
      await page.waitForURL((u) => u.pathname === '/settings')
      const cookie = (await ctx.cookies()).find((c) => c.name === 'of_session')
      expect(cookie).toMatchObject({ httpOnly: true, sameSite: 'Strict', path: '/' })
      // The page script cannot read the session token.
      expect(await page.evaluate(() => document.cookie)).not.toContain('ofs_')
      await waitText(page, '[data-test="account"]', /admin/)
      await visible(page, '[data-test="security-sessions"] tr[data-session]')

      await page.locator('[data-test="sign-out"]').click()
      await page.waitForURL((u) => u.pathname === '/sign-in')
      expect((await ctx.cookies()).some((c) => c.name === 'of_session')).toBe(false)
      // The signed-out token no longer works anywhere.
      const replay = await fetch(`${origin}/api/v1/auth/session`, {
        headers: { cookie: `of_session=${cookie!.value}` },
      })
      expect(replay.status).toBe(401)
    } finally {
      await ctx.close()
    }
  })

  it('workers page: create dialog creates a real worker end-to-end', async () => {
    const page = await openPage('/workers')
    // the empty state or table must render — not a fixture 404
    await waitText(page, 'h1', /workers/i)

    // click the real Create button
    await page
      .getByRole('button', { name: /create worker/i })
      .first()
      .click()
    await visible(page, '.dlg')

    // fill the form: name + pick the first real template
    await page.locator('.dlg input').first().fill(workerName)
    const selects = page.locator('.dlg select')
    if ((await selects.count()) > 0) {
      const teamSelect = selects.first()
      await teamSelect.selectOption({ index: 1 }).catch(() => undefined)
    }
    await page.locator('.dlg button[type="submit"], .dlg button:has-text("Create")').last().click()

    // the worker must exist server-side — the ultimate truth
    const deadline = Date.now() + 15_000
    let found = false
    while (Date.now() < deadline) {
      const list = await api(harness.consolePort, 'GET', `/api/v1/cells/${cell}/workers`)
      const workers = (list.body.data as never as { workers: { name: string }[] })?.workers ?? []
      if (workers.some((w) => w.name === workerName)) {
        found = true
        break
      }
      await new Promise((r) => setTimeout(r, 400))
    }
    expect(found).toBe(true)
    await page.close()
  }, 60_000)

  it('resumes a KV and D1 template in a fresh browser context after interruption', async () => {
    const name = 'resume-' + suffix
    const first = await openPage('/workers')
    try {
      await first.route('**/template-deployment', (route) =>
        route.fulfill({
          status: 503,
          contentType: 'application/json',
          body: JSON.stringify({ error: { message: 'Deployment interrupted' } }),
        })
      )
      await first.getByRole('button', { name: 'Create Worker', exact: true }).click()
      const dialog = first.getByRole('dialog', { name: 'Create Worker' })
      await dialog.getByPlaceholder('my-worker').fill(name)
      await dialog.getByLabel('Source', { exact: true }).selectOption('kv-d1')
      const reply = first.waitForResponse((r) => r.url().endsWith('/template-deployment'))
      await dialog.getByRole('button', { name: 'Create and deploy' }).click()
      expect((await reply).status()).toBe(503)
    } finally {
      await first.context().close()
    }
    const second = await openPage('/workers')
    try {
      const row = second
        .getByRole('row')
        .filter({ has: second.getByRole('link', { name, exact: true }) })
      const reply = second.waitForResponse((r) => r.url().endsWith('/template-deployment'))
      await row.getByRole('button', { name: 'Resume template' }).click()
      const response = await reply
      expect(response.status(), await response.text()).toBe(201)
      const { data } = await response.json()
      await row.getByText(data.versionId, { exact: true }).waitFor()
      const resources = await harness.pool.query(
        'select row from plane_versions where version_id=$1',
        [data.versionId]
      )
      expect(resources.rows[0].row.bindings.map((b: { type: string }) => b.type).sort()).toEqual([
        'D1',
        'KV',
      ])
      expect(await row.getByRole('button', { name: 'Resume template' }).count()).toBe(0)
    } finally {
      await second.context().close()
    }
  }, 60_000)

  it('disables and restores the managed hostname from Domains after a refresh', async () => {
    const name = 'host-' + suffix
    const host = name + '.workers.example.com'
    const base = '/api/v1/cells/' + cell
    expect(
      (await api(harness.consolePort, 'POST', base + '/workers', { teamId: team, name })).status
    ).toBe(201)
    const page = await openPage('/workers/' + name + '/domains?team=' + team)
    try {
      const row = page.getByRole('row').filter({ hasText: host })
      await row.getByRole('button', { name: 'Disable', exact: true }).click()
      await row.getByText('DISABLED', { exact: true }).waitFor()
      expect(await row.getByRole('link', { name: host, exact: true }).count()).toBe(0)
      expect(await row.locator('a[href^="https://"]').count()).toBe(0)
      const security = await row
        .getByRole('link', { name: 'Security', exact: true })
        .getAttribute('href')
      expect(new URL(security!, page.url()).searchParams.get('host')).toBe(host)
      await page.reload()
      await row.getByRole('button', { name: 'Enable', exact: true }).click()
      await row.getByRole('link', { name: host }).waitFor()
      expect(await row.getByRole('link', { name: host }).getAttribute('href')).toBe(
        'https://' + host
      )
      await page
        .getByRole('status')
        .filter({ hasText: /Revision/ })
        .waitFor()
    } finally {
      await page.context().close()
    }
  }, 60_000)
  it('kv page: create dialog + detail key browser put/get roundtrip', async () => {
    const page = await openPage('/kv')
    await waitText(page, 'h1', /kv/i)
    await page
      .getByRole('button', { name: /create/i })
      .first()
      .click()
    await visible(page, '.dlg')
    await page.locator('.dlg input').first().fill(kvTitle)
    await page.locator('.dlg button[type="submit"], .dlg button:has-text("Create")').last().click()

    const deadline = Date.now() + 15_000
    let ns: { namespaces: { id: string; title: string }[] } | null = null
    while (Date.now() < deadline) {
      const list = await api(harness.consolePort, 'GET', `/api/v1/cells/${cell}/kv/namespaces`)
      ns = list.body.data as never as typeof ns
      if (ns?.namespaces?.some((n) => n.title === kvTitle)) break
      await new Promise((r) => setTimeout(r, 400))
    }
    expect(ns?.namespaces?.some((n) => n.title === kvTitle)).toBe(true)
    await page.close()
  }, 60_000)

  it('d1 page: create dialog creates a real database', async () => {
    const page = await openPage('/d1')
    await waitText(page, 'h1', /d1/i)
    await page
      .getByRole('button', { name: /create/i })
      .first()
      .click()
    await visible(page, '.dlg')
    await page.locator('.dlg input').first().fill(d1Name)
    await page.locator('.dlg button[type="submit"], .dlg button:has-text("Create")').last().click()

    const deadline = Date.now() + 15_000
    let found = false
    while (Date.now() < deadline) {
      const list = await api(harness.consolePort, 'GET', `/api/v1/cells/${cell}/d1/databases`)
      const dbs = (list.body.data as never as { databases: { name: string }[] })?.databases ?? []
      if (dbs.some((d) => d.name === d1Name)) {
        found = true
        break
      }
      await new Promise((r) => setTimeout(r, 400))
    }
    expect(found).toBe(true)
    await page.close()
  }, 60_000)

  it('command palette: ⌘K, type a worker name, enter navigates to it', async () => {
    // seed a worker through the API — the palette must index it live
    expect(
      (
        await api(harness.consolePort, 'POST', `/api/v1/cells/${cell}/workers`, {
          teamId: team,
          name: paletteWorker,
        })
      ).status
    ).toBe(201)
    const page = await openPage('/workers')
    await page.keyboard.press('Meta+k')
    await visible(page, '.dlg input[aria-label="Search"]')
    await page.locator('.dlg input[aria-label="Search"]').fill(paletteWorker)
    // the palette's worker index fetch is async — wait for the matching entry
    // instead of a fixed sleep, or Enter fires before it is the first item
    await page
      .locator('.dlg')
      .getByRole('link', { name: new RegExp(paletteWorker) })
      .first()
      .waitFor()
    await page.keyboard.press('Enter')
    await page.waitForURL(
      (url) =>
        url.pathname === `/workers/${paletteWorker}` && url.searchParams.get('team') === team,
      { timeout: 8_000 }
    )
    // real worker detail must render, not the old fixture 404 — wait for the
    // detail header action so the absence assertions below are not vacuous
    await page.getByRole('button', { name: 'Deploy', exact: true }).waitFor()
    const bodyText = (await page.locator('body').textContent())?.toLowerCase() ?? ''
    expect(bodyText).not.toContain('page not found')
    // word-boundaried: a bare digit substring matches timestamps/ids (flaky)
    expect(bodyText).not.toMatch(/\b404\b/)
    await page.close()
  }, 60_000)

  it('worker detail: deploy dialog deploys new source and version lands server-side', async () => {
    expect(
      (
        await api(harness.consolePort, 'POST', `/api/v1/cells/${cell}/workers`, {
          teamId: team,
          name: `bd-${suffix}`,
        })
      ).status
    ).toBe(201)
    const page = await openPage(`/workers/bd-${suffix}`)
    await waitText(page, 'h1', new RegExp(`bd-${suffix}`))
    await page
      .getByRole('button', { name: /^deploy/i })
      .first()
      .click()
    await visible(page, '.dlg')
    // the dialog pre-fills a working default source — deploy it as-is
    await page.locator('.dlg button[type="submit"], .dlg button:has-text("Deploy")').last().click()
    // version list server-side must gain an active version
    const deadline = Date.now() + 15_000
    let active: string | null = null
    while (Date.now() < deadline) {
      const detail = await api(
        harness.consolePort,
        'GET',
        `/api/v1/cells/${cell}/teams/${team}/workers/bd-${suffix}`
      )
      active =
        (detail.body.data as never as { worker?: { activeVersionId: string | null } })?.worker
          ?.activeVersionId ?? null
      if (active) break
      await new Promise((r) => setTimeout(r, 400))
    }
    expect(active).not.toBeNull()
    await page.close()
  }, 60_000)

  it('chooses stable compatibility flags and stages a date upgrade without changing the active Worker', async () => {
    const name = 'flags-' + suffix,
      root = '/api/v1/cells/' + cell,
      path = root + '/teams/' + team + '/workers/' + name
    await api(harness.consolePort, 'POST', root + '/workers', { teamId: team, name })
    const initial = await api(harness.consolePort, 'POST', path + '/deploy-source', {
      compatibilityDate: '2024-02-29',
      modules: [{ name: 'main.js', type: 'esModule', text: 'export default {}' }],
    })
    expect(initial.status).toBe(201)
    const policy = (await api(harness.consolePort, 'GET', '/api/v1/worker-compatibility')).body.data
    const page = await openPage('/workers/' + name + '?team=' + team)
    try {
      await page.getByRole('button', { name: 'Deploy', exact: true }).click()
      const dialog = page.getByRole('dialog', { name: 'Deploy Worker' })
      await dialog.locator('summary', { hasText: 'Version settings' }).click()
      const date = dialog.getByLabel('Compatibility date', { exact: true })
      await dialog.locator('input[type=date][max]').waitFor()
      expect(await date.getAttribute('max')).toBe(policy.maxDate)
      await date.fill('2100-01-01')
      expect(
        await dialog.getByRole('button', { name: 'Save and deploy', exact: true }).isDisabled()
      ).toBe(true)
      await date.fill(policy.maxDate)
      await dialog.getByLabel('Configuration', { exact: true }).selectOption('compatibilityFlags')
      const filter = dialog.getByLabel('Filter compatibility flags')
      const options = dialog.getByLabel('Available compatibility flags')
      await filter.fill('nodejs_compat')
      await options.selectOption('nodejs_compat')
      await dialog.getByRole('button', { name: 'Add flag', exact: true }).click()
      await filter.fill('no_nodejs_compat')
      expect(await options.locator('option[value="no_nodejs_compat"]').isDisabled()).toBe(true)
      await dialog.getByRole('button', { name: 'Remove nodejs_compat', exact: true }).click()
      expect(await options.locator('option[value="no_nodejs_compat"]').isEnabled()).toBe(true)
      await filter.fill('r2_list_honor_include')
      await options.selectOption('r2_list_honor_include')
      await dialog.getByRole('button', { name: 'Add flag', exact: true }).click()
      const post = page.waitForResponse(
        (r) => r.url().endsWith('/deploy-source') && r.request().method() === 'POST'
      )
      await dialog.getByRole('button', { name: 'Save version', exact: true }).click()
      const response = await post
      expect(response.status()).toBe(201)
      expect((await response.json()).data.version).toMatchObject({
        compatibilityDate: policy.maxDate,
        compatibilityFlags: ['r2_list_honor_include'],
      })
      expect((await api(harness.consolePort, 'GET', path)).body.data.activeCompatibility).toEqual({
        date: '2024-02-29',
        flags: [],
      })
    } finally {
      await page.context().close()
    }
  }, 30000)
  it('previews individual JSON variables and stages or publishes changes from Variables', async () => {
    const prior = (
      await harness.pool.query('select capabilities from plane_cells where cell_id=$1', [cell])
    ).rows[0].capabilities
    await harness.pool.query(
      "update plane_cells set capabilities=coalesce(capabilities,'{}'::jsonb) || $2::jsonb where cell_id=$1",
      [cell, { jsonBindings: true, versionMetadata: true }]
    )
    const name = 'typed-' + suffix
    const root = '/api/v1/cells/' + cell
    const path = root + '/teams/' + team + '/workers/' + name
    await api(harness.consolePort, 'POST', root + '/workers', { teamId: team, name })
    const page = await openPage('/workers/' + name + '/variables?team=' + team)
    try {
      await page.getByRole('button', { name: 'Deploy', exact: true }).click()
      const dialog = page.getByRole('dialog', { name: 'Deploy Worker' })
      await dialog.locator('summary', { hasText: 'Version settings' }).click()
      await dialog.getByLabel('Version metadata binding').fill('META')
      await dialog.getByLabel('Configuration', { exact: true }).selectOption('jsonVars')
      await dialog.getByRole('button', { name: 'Add JSON variable' }).click()
      await dialog.getByLabel('JSON variable name').fill('FEATURES')
      await dialog.getByLabel('JSON value', { exact: true }).fill('{"levels":[1,true]}')
      expect(await dialog.getByLabel('JSON preview').textContent()).toContain('object')
      expect(
        await dialog.getByRole('button', { name: 'Save and deploy', exact: true }).isDisabled()
      ).toBe(true)
      await dialog.getByRole('button', { name: 'Apply variable' }).click()
      const first = page.waitForResponse(
        (r) => r.url().endsWith('/deploy-source') && r.request().method() === 'POST'
      )
      await dialog.getByRole('button', { name: 'Save and deploy', exact: true }).click()
      expect((await first).status()).toBe(201)
      const panel = page.getByRole('region', { name: 'JSON variables', exact: true })
      await panel.getByRole('button', { name: 'Edit FEATURES' }).click()
      const jsonValue = panel.getByLabel('JSON value', { exact: true })
      await jsonValue.fill('{')
      // Invalid JSON is flagged on the field; Apply validates instead of
      // being disabled, and keeps the editor open with the error shown.
      expect(await jsonValue.getAttribute('aria-invalid')).toBe('true')
      await panel.getByRole('button', { name: 'Apply variable' }).click()
      expect(await jsonValue.isVisible()).toBe(true)
      expect(await jsonValue.getAttribute('aria-invalid')).toBe('true')
      await jsonValue.fill('false')
      await panel.getByRole('button', { name: 'Apply variable' }).click()
      const post = () =>
        page.waitForResponse(
          (r) => r.url().endsWith('/json-vars') && r.request().method() === 'POST'
        )
      const stage = post()
      await panel.getByRole('button', { name: 'Save version' }).click()
      expect((await stage).status()).toBe(201)
      await panel.getByText(/Saved version/).waitFor()
      expect((await api(harness.consolePort, 'GET', path)).body.data.jsonVars).toEqual({
        FEATURES: { levels: [1, true] },
      })
      await panel.getByRole('button', { name: 'Remove FEATURES' }).click()
      await panel.getByRole('button', { name: 'Confirm remove FEATURES' }).click()
      const publish = post()
      await panel.getByRole('button', { name: 'Deploy changes' }).click()
      const receipt = await publish
      expect(receipt.status()).toBe(201)
      const revision = (await receipt.json()).data.revision
      await page
        .getByText(new RegExp('Revision ' + revision, 'i'))
        .first()
        .waitFor()
      await page.reload()
      await panel.getByRole('button', { name: 'Add JSON variable' }).waitFor()
      expect(await panel.getByRole('button', { name: 'Edit FEATURES' }).count()).toBe(0)
      expect((await api(harness.consolePort, 'GET', path)).body.data.jsonVars).toBeNull()
      // On the shipped cell generation, leave configuration edits as candidates.
      await harness.pool.query('update plane_cells set capabilities=$2 where cell_id=$1', [
        cell,
        prior,
      ])
      await page.reload()
      await panel.getByRole('button', { name: 'Add JSON variable' }).click()
      await panel.getByLabel('JSON variable name').fill('SCALE')
      await panel.getByLabel('JSON value', { exact: true }).fill('1.5')
      await panel.getByRole('button', { name: 'Apply variable' }).click()
      await panel.getByText(/as a candidate only/).waitFor()
      expect(await panel.getByRole('button', { name: 'Deploy changes' }).isDisabled()).toBe(true)
      expect(await panel.getByRole('button', { name: 'Save version' }).isEnabled()).toBe(true)
      await page.getByRole('link', { name: 'Settings', exact: true }).last().click()
      // The SCALE candidate is unsaved, so leaving the page asks first.
      const guard = page.getByRole('alertdialog', { name: 'Discard unsaved changes?' })
      await guard.getByRole('button', { name: 'Discard', exact: true }).click()
      const active = page.getByRole('region', { name: 'Active compatibility' })
      await active.getByText('META', { exact: true }).waitFor()
      expect(await active.textContent()).toContain('2025-01-01')
    } finally {
      await harness.pool.query('update plane_cells set capabilities=$2 where cell_id=$1', [
        cell,
        prior,
      ])
      await page.context().close()
    }
  }, 45000)
  it('selects a serving service target and follows its dependency back to the caller', async () => {
    const base = '/api/v1/cells/' + cell
    const caller = 'caller-' + suffix
    const target = 'callee-' + suffix
    const idle = 'idle-' + suffix
    for (const name of [caller, target, idle])
      expect(
        (await api(harness.consolePort, 'POST', base + '/workers', { teamId: team, name })).status
      ).toBe(201)
    const deploy = await api(
      harness.consolePort,
      'POST',
      base + '/teams/' + team + '/workers/' + target + '/deploy-source',
      {
        mainModule: 'main.js',
        modules: [
          {
            type: 'esModule',
            name: 'main.js',
            text: 'export default {fetch(){return new Response("service")}}',
          },
        ],
      }
    )
    expect(deploy.status).toBe(201)
    const page = await openPage('/workers/' + caller + '?team=' + team)
    try {
      await page.getByRole('button', { name: 'Deploy', exact: true }).click()
      const editor = page.getByRole('dialog', { name: 'Deploy Worker' })
      await editor.locator('summary', { hasText: 'Version settings' }).click()
      await editor.getByRole('button', { name: 'Choose resource' }).click()
      await editor.getByLabel('Binding type').selectOption('SERVICE')
      const choices = editor.getByRole('combobox', { name: 'Resource', exact: true })
      await choices.selectOption({ label: target })
      const available = await choices.locator('option').allTextContents()
      expect(available).not.toContain(caller)
      expect(available).not.toContain(idle)
      await editor.getByLabel('Binding name', { exact: true }).fill('BACKEND')
      await editor.getByRole('button', { name: 'Add binding' }).click()
      const posted = page.waitForResponse(
        (r) => r.url().endsWith('/deploy-source') && r.request().method() === 'POST'
      )
      await editor.getByRole('button', { name: 'Save and deploy', exact: true }).click()
      expect((await posted).status()).toBe(201)
      const references = page.getByRole('region', { name: 'Worker dependencies' })
      await references.getByRole('cell', { name: 'References', exact: true }).waitFor()
      await references.getByRole('link', { name: target }).click()
      await page.waitForURL('**/workers/' + target + '?team=' + team)
      await references.getByRole('cell', { name: 'Referenced by', exact: true }).waitFor()
      expect(await references.getByRole('link', { name: caller }).getAttribute('href')).toBe(
        '/workers/' + caller + '?team=' + team
      )
      await references.getByRole('cell', { name: 'BACKEND', exact: true }).waitFor()
    } finally {
      await page.context().close()
    }
  }, 30000)
  it('saves a directory and a selected binding to an inactive version', async () => {
    const worker = 'assets-' + suffix
    const port = harness.consolePort
    const base = `/api/v1/cells/${cell}`
    expect(
      (await api(port, 'POST', base + '/workers', { teamId: team, name: worker })).status
    ).toBe(201)
    const title = 'site-' + suffix
    expect((await api(port, 'POST', base + '/kv/namespaces', { teamId: team, title })).status).toBe(
      201
    )
    const page = await openPage('/workers/' + worker + '?team=' + team)
    const dir = await mkdtemp(join(tmpdir(), 'of-public-'))
    try {
      await writeFile(join(dir, 'index.html'), '<h1>asset test</h1>')
      await writeFile(join(dir, 'file.bin'), Buffer.from([0, 128, 255]))
      await page.getByRole('button', { name: 'Deploy', exact: true }).click()
      const dialog = page.getByRole('dialog', { name: 'Deploy Worker' })
      await dialog.locator('summary', { hasText: 'Version settings' }).click()
      await dialog.getByLabel('Change note').fill('Review static checkout')
      await dialog.getByRole('button', { name: 'Choose resource' }).click()
      await dialog
        .getByRole('combobox', { name: 'Resource', exact: true })
        .selectOption({ label: title })
      await dialog.getByRole('textbox', { name: 'Binding name', exact: true }).fill('SITE_KV')
      await dialog.getByRole('button', { name: 'Add binding' }).click()
      await dialog.getByLabel('Binding type').selectOption('RATELIMIT')
      await dialog.getByLabel('Namespace ID').fill('1024')
      await dialog.getByLabel('Limit', { exact: true }).fill('37')
      await dialog.getByLabel('Period', { exact: true }).selectOption('10')
      await dialog.getByRole('textbox', { name: 'Binding name', exact: true }).fill('REQUEST_LIMIT')
      await dialog.getByRole('button', { name: 'Add binding' }).click()
      await dialog.locator('summary', { hasText: 'Cron triggers' }).click()
      await dialog.getByLabel('Schedule ID').fill('heartbeat')
      await dialog.getByLabel('Cron expression').fill('*/5 * * * *')
      await dialog.getByRole('button', { name: 'Add trigger' }).click()
      await dialog.locator('code', { hasText: 'heartbeat' }).waitFor()
      await dialog.locator('summary', { hasText: 'Static assets' }).click()
      await dialog.locator('input[webkitdirectory]').setInputFiles(dir)
      await dialog.getByLabel('Missing path').selectOption('single-page-application')
      await dialog.getByLabel('Worker-first paths').fill('/api/*\n!/api/public/*')
      await dialog.locator('summary', { hasText: 'Preview path rules' }).click()
      await dialog.getByLabel('Request path').fill('/api/public/icon.svg?v=2')
      expect(await dialog.getByLabel('Routing decision').textContent()).toBe(
        'Assets · !/api/public/*'
      )
      await dialog.getByLabel('Request path').fill('/api/users')
      expect(await dialog.getByLabel('Routing decision').textContent()).toBe('Worker · /api/*')
      await dialog.getByLabel('Asset base path').fill('/site/')
      await dialog.getByLabel('Request path').fill('/index.html')
      expect(await dialog.getByLabel('Routing decision').textContent()).toBe('Worker')
      await dialog.getByLabel('Request path').fill('/site/index.html')
      expect(await dialog.getByLabel('Routing decision').textContent()).toBe('Check asset manifest')
      const deployed = page.waitForResponse(
        (r) => r.url().endsWith('/deploy-source') && r.request().method() === 'POST',
        { timeout: 12000 }
      )
      await dialog.getByRole('button', { name: 'Save version' }).click()
      const response = await deployed
      expect(response.status(), await response.text()).toBe(201)
      const details = await api(port, 'GET', base + '/teams/' + team + '/workers/' + worker)
      const data = details.body.data as unknown as {
        worker: { activeVersionId: string | null }
        versions: {
          assetsRouting: string
          changeNote: string
          createdById: string
          assetsRunWorkerFirst: string[]
          crons: { scheduleId: string; expression: string }[]
          bindings: { name: string; type: string; resourceId: string }[]
        }[]
      }
      expect(data.worker.activeVersionId).toBeNull()
      expect(data.versions[0]?.assetsRouting).toBe('ASSETS_FIRST')
      expect(data.versions[0]).toMatchObject({
        changeNote: 'Review static checkout',
        assetsBasePath: '/site/',
        createdById: 'plane-api',
      })
      expect(data.versions[0]?.assetsRunWorkerFirst).toEqual(['/api/*', '!/api/public/*'])
      expect(data.versions[0]?.crons).toEqual([
        { scheduleId: 'heartbeat', expression: '*/5 * * * *' },
      ])
      expect(data.versions[0]?.bindings).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ name: 'SITE_KV', type: 'KV' }),
          expect.objectContaining({
            name: 'REQUEST_LIMIT',
            type: 'RATELIMIT',
            resourceId: '1024:37:10',
          }),
          expect.objectContaining({
            name: 'ASSETS',
            type: 'ASSETS',
            resourceId: expect.stringMatching(/^[0-9a-f]{64}$/),
          }),
        ])
      )
      const path = base + '/teams/' + team + '/workers/' + worker
      const first = data.versions[0]!.bindings.find((b) => b.type === 'ASSETS')!
      const original = (await api(port, 'GET', path + '/assets/manifests/' + first.resourceId)).body
        .data
      expect(original.files.map((f: { path: string }) => f.path)).toContain('/index.html')
      const withTwo = await api(port, 'POST', path + '/deploy-source', {
        modules: [{ name: 'main.js', type: 'esModule', text: 'export default {}' }],
        bindings: [first, { ...first, name: 'SECOND' }],
      })
      expect(withTwo.status).toBe(201)
      await page.reload({ waitUntil: 'domcontentloaded' })
      await page.getByRole('button', { name: 'Deploy', exact: true }).click()
      await dialog.locator('summary', { hasText: 'Static assets' }).click()
      await dialog.getByLabel('Asset binding', { exact: true }).selectOption('SECOND')
      const fallback = dialog.getByLabel('Missing path')
      await fallback.waitFor()
      expect(await fallback.inputValue()).toBe('single-page-application')
      await fallback.selectOption('404-page')
      const edited = page.waitForResponse(
        (r) => r.url().endsWith('/deploy-source') && r.request().method() === 'POST'
      )
      await dialog.getByRole('button', { name: 'Save version' }).click()
      const saved = await edited
      expect(saved.status()).toBe(201)
      const version = (await saved.json()).data.version
      expect(version.bindings).toHaveLength(2)
      expect(version.bindings.find((b: { name: string }) => b.name === 'ASSETS').resourceId).toBe(
        first.resourceId
      )
      const second = version.bindings.find((b: { name: string }) => b.name === 'SECOND')
      expect(second.resourceId).not.toBe(first.resourceId)
      const updated = (await api(port, 'GET', path + '/assets/manifests/' + second.resourceId)).body
        .data
      expect(updated).toEqual({ ...original, notFoundHandling: '404-page' })
    } finally {
      await page.context().close()
      await rm(dir, { recursive: true, force: true })
    }
  }, 30_000)

  it('previews and applies a DO migration, then opens its class from the catalog', async () => {
    const worker = 'do-ui-' + suffix
    const base = `/api/v1/cells/${cell}`
    expect(
      (await api(harness.consolePort, 'POST', base + '/workers', { teamId: team, name: worker }))
        .status
    ).toBe(201)
    const page = await openPage('/workers/' + worker + '/settings?team=' + team)
    try {
      await page.locator('summary', { hasText: 'Durable Object migrations' }).click()
      const target = page.getByLabel('Target class')
      const refresh = page.getByRole('button', { name: 'Refresh history' })
      // Compare rendered colors with the console tokens. A class-name assertion
      // alone cannot catch a missing stylesheet or a native browser background.
      for (const [control, token] of [
        [target, '--s1'],
        [refresh, '--s2'],
      ] as const) {
        expect(
          await control.evaluate((el, name) => {
            const sample = document.createElement('span')
            sample.style.backgroundColor = 'var(' + name + ')'
            el.parentElement!.appendChild(sample)
            const matches =
              getComputedStyle(el).backgroundColor === getComputedStyle(sample).backgroundColor
            sample.remove()
            return matches
          }, token)
        ).toBe(true)
      }
      await target.fill('CheckoutCart')
      await page.getByRole('button', { name: 'Preview migration' }).click()
      await page.getByText('New storage key', { exact: false }).waitFor()
      const catalog = () =>
        api(harness.consolePort, 'GET', base + '/durable-object-classes?teamId=' + team)
      expect((await catalog()).body.data.classes).not.toContainEqual(
        expect.objectContaining({ workerId: team + ':' + worker, className: 'CheckoutCart' })
      )
      await page.getByRole('button', { name: 'Apply migration' }).click()
      await page.getByText(/Create SQLite class CheckoutCart · rev/).waitFor()
      expect((await catalog()).body.data.classes).toContainEqual(
        expect.objectContaining({
          workerId: team + ':' + worker,
          className: 'CheckoutCart',
          enableSql: true,
        })
      )
      await page.goto(new URL('/durable-objects', page.url()).href)
      await page.getByRole('link', { name: 'CheckoutCart', exact: true }).click()
      await page.getByRole('heading', { name: 'CheckoutCart' }).waitFor()
      expect(new URL(page.url()).searchParams.get('workerId')).toBe(team + ':' + worker)
    } finally {
      await page.context().close()
    }
  }, 30_000)

  it('creates and edits a hyphenated workflow on the selected team’s worker', async () => {
    const worker = 'wf-ui-' + suffix
    const second = team + '-wf'
    const base = '/api/v1/cells/' + cell
    expect(
      (
        await api(harness.consolePort, 'POST', '/api/v1/teams', {
          teamId: second,
          name: 'Workflow owners',
        })
      ).status
    ).toBe(201)
    expect(
      (await api(harness.consolePort, 'POST', base + '/workers', { teamId: team, name: worker }))
        .status
    ).toBe(201)
    // A worker created before managed hostnames were enabled can have the
    // same display name in another team without claiming its managed route.
    await harness.pool.query(
      'insert into plane_workers (id,team_id,cluster_id,name) values ($1,$2,$3,$4)',
      [second + ':' + worker, second, cell, worker]
    )
    await harness.pool.query(
      "update plane_cells set capabilities=coalesce(capabilities,'{}'::jsonb) || $2::jsonb where cell_id=$1",
      [cell, JSON.stringify({ workflows: true })]
    )
    const page = await openPage('/workflows')
    try {
      await page.getByRole('button', { name: 'Create workflow' }).click()
      const dialog = page.getByRole('dialog')
      await dialog.getByLabel('Worker', { exact: true }).selectOption(second + ':' + worker)
      await dialog.getByLabel('Workflow name').fill('order-pipeline')
      expect(await dialog.getByLabel('Binding name').inputValue()).toBe('order_pipeline')
      await dialog.getByLabel('Class name').fill('OrderFlow')
      await dialog.locator('summary').click()
      await dialog.getByLabel('Successful run retention').fill('2 days')
      await dialog.getByLabel('Concurrency limit').fill('17')
      await dialog.getByRole('button', { name: 'Create', exact: true }).click()
      const row = page.getByRole('row').filter({ hasText: 'order-pipeline' })
      await row.getByRole('button', { name: 'More' }).click()
      await page.getByText('Edit settings', { exact: true }).click()
      expect(await dialog.getByLabel('Worker', { exact: true }).inputValue()).toBe(
        second + ':' + worker
      )
      await dialog.getByLabel('Binding name').fill('ORDERS')
      await dialog.getByRole('button', { name: 'Save', exact: true }).click()
      await dialog.waitFor({ state: 'hidden' })
      const wf = await api(
        harness.consolePort,
        'GET',
        base + '/teams/' + second + '/workers/' + worker + '/workflows'
      )
      expect(wf.body.data.workflows).toEqual([
        expect.objectContaining({
          name: 'order-pipeline',
          binding: 'ORDERS',
          concurrency_limit: 17,
          success_retention_ms: '172800000',
        }),
      ])
      expect(
        (
          await api(
            harness.consolePort,
            'GET',
            base + '/teams/' + team + '/workers/' + worker + '/workflows'
          )
        ).body.data.workflows
      ).toEqual([])
    } finally {
      await page.context().close()
    }
  }, 30_000)

  it('shows measured queue history, zero values and missing intervals', async () => {
    const name = 'history-' + suffix
    const created = await api(harness.consolePort, 'POST', `/api/v1/cells/${cell}/queues`, {
      teamId: team,
      name,
    })
    expect(created.status).toBe(201)
    const id = (created.body.data as unknown as { queue: { queue_id: string } }).queue.queue_id
    const now = Date.now()
    seedResourceSample(cell, 'queue', id, now, { backlog: 321, visible: 0 })
    const page = await openPage('/queues/' + name + '?id=' + id)
    try {
      const section = page.getByRole('region', { name: 'Resource history' })
      await section.locator('.rh-head').getByText('321', { exact: true }).waitFor()
      await section.getByLabel('History period').selectOption('1h')
      await section.getByLabel('History metric').selectOption('visible')
      await section.locator('.rh-head').getByText('0', { exact: true }).waitFor()
      await section.getByText('Samples', { exact: true }).click()
      expect(
        await section.getByRole('cell', { name: 'No sample', exact: true }).count()
      ).toBeGreaterThan(0)
      await section.getByRole('cell', { name: '0', exact: true }).waitFor()
    } finally {
      await page.context().close()
    }
  })

  it('opens just the selected Worker traffic interval in logs and restores it on refresh', async () => {
    const worker = 'traffic-' + suffix
    const workerId = team + ':' + worker
    const hour = 3_600_000
    const start = Math.floor(Date.now() / hour) * hour - hour
    const end = start + hour - 1
    await api(harness.consolePort, 'POST', '/api/v1/cells/' + cell + '/workers', {
      teamId: team,
      name: worker,
    })
    // The usage series starts at the team's created_at, so the fixture team
    // must predate the backdated meter window below.
    await harness.pool.query('update plane_teams set created_at=$2 where team_id=$1', [
      team,
      new Date(start - 3_600_000),
    ])
    await harness.pool.query(
      `insert into plane_meter_batches (cell_id,pod_id,boot_id,seq,window_start,window_end,payload)
       values ($1,'meter','traffic',1,$2,$3,$4)`,
      [
        cell,
        new Date(start),
        new Date(end),
        { entries: [{ workerId, requests: 5, errors: 2, subrequests: { kv: 3 } }] },
      ]
    )
    await harness.seedLogs(cell, [
      { workerId, seq: 1, tsMs: start, message: 'interval start' },
      { workerId, seq: 2, tsMs: end, message: 'interval end' },
      { workerId, seq: 3, tsMs: end + 1, message: 'next interval' },
      { workerId: team + ':' + workerName, seq: 4, tsMs: start, message: 'other worker' },
    ])
    const page = await openPage('/workers/' + worker + '?team=' + team)
    try {
      // Binding subrequest counts fold into the same traffic interval row.
      await page.getByRole('cell', { name: 'kv 3', exact: true }).waitFor()
      await page.getByRole('link', { name: 'View logs' }).click()
      const endRow = page.getByRole('cell', { name: 'interval end', exact: true })
      await endRow.waitFor()
      expect(new URL(page.url()).searchParams.get('until')).toBe(String(end))
      await page.reload()
      await endRow.waitFor()
      expect(await page.getByRole('cell', { name: 'interval start', exact: true }).count()).toBe(1)
      expect(await page.getByRole('cell', { name: /next interval|other worker/ }).count()).toBe(0)
      await page.getByRole('searchbox', { name: 'Search messages' }).fill('interval end')
      await page.getByRole('button', { name: 'Apply', exact: true }).click()
      await page
        .getByRole('cell', { name: 'interval start', exact: true })
        .waitFor({ state: 'detached' })
      // Apply clears the list before refetching, so wait for the filtered row to return.
      await endRow.waitFor()
      expect(await endRow.count()).toBe(1)
      expect(new URL(page.url()).searchParams.get('since')).toBe(String(start))
      expect(new URL(page.url()).searchParams.get('until')).toBe(String(end))
    } finally {
      await page.context().close()
    }
  }, 30_000)

  it('validates execution limits, restores defaults and publishes the selected values', async () => {
    const name = 'limits-' + suffix
    await harness.pool.query(
      "update plane_cells set capabilities=coalesce(capabilities,'{}'::jsonb) || $2::jsonb where cell_id=$1",
      [cell, { quotas: true }]
    )
    const root = '/api/v1/cells/' + cell
    expect(
      (await api(harness.consolePort, 'POST', root + '/workers', { teamId: team, name })).status
    ).toBe(201)
    const page = await openPage('/workers/' + name + '?team=' + team)
    try {
      await page.getByRole('button', { name: 'Deploy', exact: true }).click()
      const dialog = page.getByRole('dialog', { name: 'Deploy Worker' })
      await dialog.locator('summary', { hasText: 'Version settings' }).click()
      await dialog.getByRole('combobox', { name: /^Configuration/ }).selectOption('quotas')
      const cpu = dialog.getByLabel('CPU (ms)', { exact: true })
      await cpu.fill('0')
      expect(
        await dialog.getByRole('button', { name: 'Save and deploy', exact: true }).isDisabled()
      ).toBe(true)
      await dialog.getByRole('button', { name: 'Use platform defaults' }).click()
      expect(await cpu.inputValue()).toBe('50')
      await cpu.fill('75')
      const posted = page.waitForResponse(
        (r) => r.url().endsWith('/deploy-source') && r.request().method() === 'POST'
      )
      await dialog.getByRole('button', { name: 'Save and deploy', exact: true }).click()
      const result = await posted
      expect(result.status(), await result.text()).toBe(201)
      await page
        .locator('a[href*="/workers/' + name + '/settings"]')
        .first()
        .click()
      const row = page.getByRole('row').filter({ hasText: 'CPU (ms)' })
      await row.getByRole('cell', { name: '75', exact: true }).waitFor()
      expect(await row.textContent()).toContain('Version override')
    } finally {
      await page.close()
    }
  }, 60_000)

  it('shows wall latency bounds, recorded zeros and report gaps in the Worker overview', async () => {
    const name = 'lat-' + suffix
    await api(harness.consolePort, 'POST', '/api/v1/cells/' + cell + '/workers', {
      teamId: team,
      name,
    })
    const hour = 3600000
    const start = Math.floor(Date.now() / hour) * hour - 2 * hour
    const sample = (count: number, sumSeconds: number) => ({
      pods: [
        {
          podId: 'pod',
          tenants: [],
          wakes: { ok: 0, failed: 0 },
          wakeSeconds: { count: 0, sumSeconds: 0, buckets: [] },
          launches: { ready: 0, failed: 0 },
          workers: [
            {
              workerId: team + ':' + name,
              requests: count,
              errorRequests: 0,
              serverErrors: 0,
              exceptions: 0,
              requestBytes: 0,
              responseBytes: 0,
              inflight: 0,
              requestDuration: {
                count,
                sumSeconds,
                buckets: [{ le: 0.025, count: Math.floor(count * 0.8) }],
              },
            },
          ],
        },
      ],
    })
    // Latency reads are clamped to the owning team's creation time, so a
    // recycled worker id never shows a previous team's samples. The suite's
    // team was created moments ago; date it before the backfilled samples.
    await harness.pool.query('update plane_teams set created_at=$2 where team_id=$1', [
      team,
      new Date(start - hour),
    ])
    ingestPodReport(cell, start + 100, sample(10, 0.35).pods)
    ingestPodReport(cell, start + hour + 100, sample(0, 0).pods)
    const page = await openPage('/workers/' + name + '?team=' + team)
    try {
      await page.getByLabel('Worker metric').selectOption('latency')
      const table = page.getByRole('table', { name: /Request wall time/ })
      const row = table.getByRole('row').filter({ hasText: '≤ 25 ms' })
      await row.getByRole('cell', { name: '> 25 ms', exact: true }).waitFor()
      await row.getByRole('cell', { name: '35 ms', exact: true }).waitFor()
      expect(
        await table.getByRole('cell', { name: 'No sample', exact: true }).count()
      ).toBeGreaterThan(0)
      await table.getByRole('cell', { name: '0', exact: true }).waitFor()
      await row.getByRole('link', { name: 'View logs' }).click()
      await page.waitForURL('**/logs?**')
      expect(new URL(page.url()).searchParams.get('since')).toBe(String(start))
      expect(new URL(page.url()).searchParams.get('team')).toBe(team)
    } finally {
      await page.context().close()
    }
  })
  it('shows team usage across cells and updates advisory thresholds from the Usage page', async () => {
    const id = 'quota-' + suffix
    const base = '/api/v1/teams/' + id
    await api(harness.consolePort, 'POST', '/api/v1/teams', { teamId: id, name: id })
    const dt = new Date()
    await harness.pool.query(
      `insert into plane_meter_batches(cell_id,pod_id,boot_id,seq,window_start,window_end,payload)
      values($1,'billing','sample',1,$2,$2,$3)`,
      [
        cell,
        dt,
        {
          entries: [
            {
              workerId: id + ':http',
              requests: 85,
              errors: 2,
              responseBytes: 200,
              cronInvocations: 0,
              subrequests: { kv: 42 },
            },
          ],
        },
      ]
    )
    const page = await openPage('/usage')
    try {
      await page.getByLabel('Team', { exact: true }).selectOption(id)
      const section = page.getByRole('region', { name: 'Monthly team usage' })
      await section.getByRole('cell', { name: '85', exact: true }).waitFor()
      await section.getByRole('button', { name: 'Edit thresholds' }).click()
      await section.getByLabel('Requests', { exact: true }).fill('100')
      await section.getByRole('button', { name: 'Save thresholds' }).click()
      await section.getByText('Near limit', { exact: true }).waitFor()
      const res = await api(harness.consolePort, 'GET', base + '/usage')
      expect(res.body.data).toMatchObject({
        requests: { used: '85', limit: '100', status: 'near' },
      })
      await section.getByText('Subrequests by kind', { exact: true }).click()
      await section.getByRole('cell', { name: '42', exact: true }).waitFor()
      await section.getByLabel('Usage month').fill('2025-01')
      // The cpuMs row has no samples in the current month either, so waiting
      // for a 'No samples' cell can resolve against the pre-switch render.
      // The unambiguous post-switch signal is the badge detaching.
      await section.getByText('Near limit', { exact: true }).waitFor({ state: 'detached' })
      await section.getByRole('cell', { name: 'No samples' }).first().waitFor()
      expect(await section.getByText('Near limit', { exact: true }).count()).toBe(0)
    } finally {
      await page.context().close()
    }
  })
  it('enforces team roles for a personal browser login and attributes publication', async () => {
    const login = 'user-' + suffix
    const other = 'other-' + suffix
    const worker = 'access-' + suffix
    const cellPath = '/api/v1/cells/' + cell
    const host = 'http://127.0.0.1:' + harness.consolePort
    const base = (teamId: string) => cellPath + '/teams/' + teamId + '/workers/' + worker
    expect(
      (await api(harness.consolePort, 'POST', '/api/v1/teams', { teamId: other, name: other }))
        .status
    ).toBe(201)
    for (const teamId of [team, other]) {
      // Seed workers without managed hostnames so both teams can use the same name.
      await harness.pool.query(
        `insert into plane_workers(id,name,team_id,cluster_id) values ($1,$2,$3,$4)`,
        [teamId + ':' + worker, worker, teamId, cell]
      )
      await harness.seedLogs(cell, [
        {
          workerId: teamId + ':' + worker,
          seq: 1,
          tsMs: Date.now(),
          message: 'activity for ' + teamId,
        },
      ])
    }
    const admin = await openPage('/settings?tab=team')
    let ctx: import('playwright').BrowserContext | undefined
    try {
      await admin.getByLabel('Member login').fill(login)
      await admin.getByLabel('Membership team').selectOption(team)
      await admin.getByRole('button', { name: 'Create member' }).click()
      const password = await admin.getByLabel(/Login credential for/).inputValue()
      const grant = '/api/v1/teams/' + team + '/members/' + login
      const account = '/api/v1/members/' + login
      // A member console session (cookie), next to the member's own Bearer credential.
      const session = { cookie: await signIn(harness.consolePort, login, password) }
      const call = (
        path: string,
        auth: Record<string, string> = { authorization: 'Bearer ' + password },
        method = 'GET',
        body?: unknown
      ) =>
        fetch(host + path, {
          headers: { ...auth, 'content-type': 'application/json' },
          method,
          body: body ? JSON.stringify(body) : undefined,
          redirect: 'manual',
        })
      // The member signs in through the real sign-in page and lands on the workspace.
      ctx = await signedInContext(browser, harness.consolePort, { login, password, viaPage: true })
      const page = await ctx.newPage()
      await page.goto(host)
      await page.waitForURL('**/workspace')
      const usage = page.getByRole('region', { name: 'Monthly team usage' })
      await usage.getByRole('rowheader', { name: 'Requests' }).waitFor()
      expect(await usage.getByRole('button', { name: 'Edit thresholds' }).count()).toBe(0)

      await page.getByLabel('Worker', { exact: true }).selectOption(team + ':' + worker)
      await page.getByText('activity for ' + team, { exact: true }).waitFor()
      expect(await page.getByText('activity for ' + other, { exact: true }).count()).toBe(0)
      expect(await page.getByRole('button', { name: 'Open source editor' }).count()).toBe(0)
      const requestBody = {
        baseVersionId: null,
        modules: [{ name: 'main.js', text: 'export default {}' }],
      }
      expect(
        (await call(base(team) + '/deploy-source', undefined, 'POST', requestBody)).status
      ).toBe(403)
      expect((await call(base(other) + '/metrics')).status).toBe(403)
      expect((await call(cellPath + '/logs?workerId=' + other + ':' + worker)).status).toBe(403)
      expect(
        (
          await call(
            cellPath + '/logs?workerId=' + team + ':' + worker + '&workerId=' + other + ':' + worker
          )
        ).status
      ).toBe(403)
      expect((await call('/api/v1/members')).status).toBe(403)
      expect((await call('/api/update/status', session)).status).toBe(403)
      expect((await call('/api/internal/git-deploy/jobs', session)).status).toBe(404)
      // A member session cannot open admin pages: they redirect to the workspace.
      const adminPage = await call('/settings', session)
      expect(adminPage.status).toBe(302)
      expect(adminPage.headers.get('location')).toBe('/workspace')
      expect((await api(harness.consolePort, 'PUT', grant, { role: 'deployer' })).status).toBe(200)
      // No CSRF header: a cookie-authenticated mutation is refused.
      expect((await call(base(team) + '/deploy-source', session, 'POST', requestBody)).status).toBe(
        403
      )
      expect(
        (
          await call(base(team) + '/deploy-source', undefined, 'POST', {
            ...requestBody,
            bindings: [],
          })
        ).status
      ).toBe(403)
      await page.getByRole('button', { name: 'Refresh Workers' }).click()
      await page.getByRole('button', { name: 'Open source editor' }).click()
      await page
        .getByLabel('Source', { exact: true })
        .fill('export default {fetch(){ return new Response("team") }}')
      expect((await api(harness.consolePort, 'PUT', grant, { role: 'viewer' })).status).toBe(200)
      await page.getByRole('button', { name: 'Publish source' }).click()
      await page.getByRole('button', { name: 'Confirm publish' }).click()
      await page.getByText('Membership does not grant this operation').waitFor()
      expect((await api(harness.consolePort, 'PUT', grant, { role: 'deployer' })).status).toBe(200)
      await page.getByRole('button', { name: 'Publish source' }).click()
      await page.getByRole('button', { name: 'Confirm publish' }).click()
      const status = await page.getByText(/Published revision/).textContent()
      const rev = Number(status?.match(/\d+/)?.[0])
      const state = await (await call(base(team) + '/deployment-state?revision=' + rev)).json()
      expect(state.data.publication.publishedById).toBe('member:' + login)
      expect(
        (
          await harness.pool.query(
            'select row from plane_versions where version_id=$1 and worker_id=$2',
            [state.data.activeVersionId, team + ':' + worker]
          )
        ).rows[0].row.createdById
      ).toBe('member:' + login)
      await page.getByRole('button', { name: 'Open source editor' }).click()
      expect(await page.getByLabel('Source', { exact: true }).inputValue()).toContain(
        'new Response("team")'
      )
      expect(
        (
          await api(harness.consolePort, 'PUT', '/api/v1/teams/' + other + '/members/' + login, {
            role: 'viewer',
          })
        ).status
      ).toBe(200)
      expect((await call(base(other) + '/metrics')).status).toBe(200)
      expect(
        (await call(base(other) + '/deploy-source', undefined, 'POST', requestBody)).status
      ).toBe(403)
      // Pause a validated request before its deployment transaction checks the grant.
      const fence = await harness.pool.connect()
      let queued
      try {
        const {
          rows: [backend],
        } = await fence.query('select pg_backend_pid() as pid')
        await fence.query('begin')
        await fence.query('select pg_advisory_xact_lock(hashtext($1))', [
          'plane-env:' + team + ':' + worker,
        ])
        queued = call(base(team) + '/deploy-source', undefined, 'POST', {
          ...requestBody,
          baseVersionId: state.data.activeVersionId,
        })
        const deadline = Date.now() + 5000
        for (;;) {
          const blocked = await harness.pool.query(
            'select 1 from pg_stat_activity where $1=any(pg_blocking_pids(pid))',
            [backend.pid]
          )
          if (blocked.rowCount) break
          if (Date.now() > deadline) throw new Error('Deploy did not reach the transaction fence')
          await new Promise((resolve) => setTimeout(resolve, 15))
        }
        expect((await api(harness.consolePort, 'DELETE', grant)).status).toBe(200)
      } finally {
        await fence.query('rollback')
        fence.release()
      }
      expect((await queued).status).toBe(403)
      const current = await api(harness.consolePort, 'GET', base(team) + '/deployment-state')
      expect(current.body.data.activeVersionId).toBe(state.data.activeVersionId)
      expect((await call(base(team) + '/metrics')).status).toBe(403)
      const rotation = await api(harness.consolePort, 'POST', account + '/rotate')
      const replacement = (rotation.body.data as { credential: string }).credential
      expect((await call('/api/v1/identity')).status).toBe(401)
      // Rotating the credential also ends the member's console sessions.
      expect((await call('/api/v1/identity', session)).status).toBe(401)
      const replacementAuth = { authorization: 'Bearer ' + replacement }
      expect((await call('/api/v1/identity', replacementAuth)).status).toBe(200)
      expect((await api(harness.consolePort, 'DELETE', account)).status).toBe(200)
      expect((await call(base(other) + '/metrics', replacementAuth)).status).toBe(401)
    } finally {
      await ctx?.close()
      await admin.context().close()
    }
  }, 40_000)

  it('issues, scopes and revokes a Worker API token through the console', async () => {
    const worker = 'credentials-' + suffix
    const cellPath = '/api/v1/cells/' + cell
    const base = cellPath + '/teams/' + team + '/workers/' + worker
    expect(
      (
        await api(harness.consolePort, 'POST', cellPath + '/workers', {
          teamId: team,
          name: worker,
        })
      ).status
    ).toBe(201)
    const page = await openPage('/workers/' + worker + '/settings?team=' + team)
    try {
      // Opening the panel loads the token list; the form's fieldset stays
      // disabled until that request settles, so wait before interacting.
      const listed = page.waitForResponse(
        (r) => r.url().endsWith(base + '/api-tokens') && r.request().method() === 'GET'
      )
      await page.locator('summary', { hasText: 'Worker API tokens' }).click()
      await listed
      await page.locator('details.tokens fieldset:not([disabled])').waitFor()
      await page.getByLabel('Token label').fill('CI release')
      await page.getByLabel('Deploy code').check()
      await page.getByRole('button', { name: 'Create token' }).click()
      const field = page.getByLabel('New token · shown once')
      const token = await field.inputValue()
      expect(token.startsWith('ofw_')).toBe(true)
      const request = (path: string, body?: unknown) =>
        fetch('http://127.0.0.1:' + harness.consolePort + path, {
          method: body === undefined ? 'GET' : 'POST',
          headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
          body: body === undefined ? undefined : JSON.stringify(body),
        })
      const records = await api(harness.consolePort, 'GET', base + '/api-tokens')
      const id = (records.body.data.tokens as { id: string }[])[0]!.id
      expect(JSON.stringify(records.body).includes(token)).toBe(false)
      await page.getByRole('button', { name: 'Done', exact: true }).click()
      await field.waitFor({ state: 'detached' })
      expect((await request(base + '/deployment-state')).status).toBe(200)
      const logs = cellPath + '/logs?workerId=' + encodeURIComponent(team + ':' + worker)
      await harness.seedLogs(cell, [
        { workerId: team + ':' + worker, seq: 1, tsMs: Date.now(), message: 'release ready' },
        {
          workerId: team + ':' + workerName,
          seq: 1,
          tsMs: Date.now(),
          message: 'another worker',
        },
      ])
      const logged = await request(logs)
      expect(logged.status).toBe(200)
      expect((await logged.json()).data.logs).toEqual([
        expect.objectContaining({ message: 'release ready' }),
      ])
      expect((await request(logs + '&workerId=other')).status).toBe(403)
      expect((await request(cellPath + '/logs')).status).toBe(403)
      expect((await request(base + '/metrics')).status).toBe(403)
      expect((await request(base + '/api-tokens')).status).toBe(403)
      expect((await request('/api/v1/cells')).status).toBe(403)
      expect((await request('/api/internal/clusters/' + cell + '/of/desired')).status).toBe(401)
      const payload = {
        baseVersionId: null,
        modules: [
          {
            name: 'main.js',
            type: 'esModule',
            text: 'export default {fetch(){return new Response("ok")}}',
          },
        ],
      }
      expect((await request(base + '/deploy-source', { ...payload, bindings: [] })).status).toBe(
        403
      )
      expect(
        (
          await request(
            cellPath + '/teams/' + team + '/workers/' + workerName + '/deploy-source',
            payload
          )
        ).status
      ).toBe(403)
      const response = await request(base + '/deploy-source', payload)
      expect(response.status).toBe(201)
      const deploy = await response.json()
      const state = await (
        await request(base + '/deployment-state?revision=' + deploy.data.revision)
      ).json()
      expect(state.data.activeVersionId).toBe(deploy.data.version.versionId)
      expect(state.data.publication.publishedById).toBe('token:' + id)
      const replay = await request(base + '/deploy-source', payload)
      expect(replay.status).toBe(409)
      const detail = await api(harness.consolePort, 'GET', base)
      expect(detail.body.data.versions).toContainEqual(
        expect.objectContaining({ createdById: 'token:' + id })
      )
      const readOnly = await api(harness.consolePort, 'POST', base + '/api-tokens', {
        label: 'Monitoring',
        scopes: ['metrics:read', 'logs:read'],
        expiresAt: new Date(Date.now() + 86400000).toISOString(),
      })
      const monitor = readOnly.body.data as { token: string; record: { id: string } }
      const monitorRequest = (path: string, method = 'GET') =>
        fetch('http://127.0.0.1:' + harness.consolePort + path, {
          headers: { authorization: 'Bearer ' + monitor.token },
          method,
        })
      expect((await monitorRequest(base + '/metrics')).status).toBe(200)
      expect((await monitorRequest(base + '/usage/series')).status).toBe(200)
      expect((await monitorRequest(base + '/deploy-source', 'POST')).status).toBe(403)
      await harness.pool.query(
        "update plane_worker_tokens set expires_at=now()-interval '1 second' where id=$1",
        [monitor.record.id]
      )
      expect((await monitorRequest(base + '/metrics')).status).toBe(401)
      await page.getByRole('button', { name: 'Revoke', exact: true }).click()
      await page.getByRole('button', { name: 'Confirm revoke' }).click()
      await page.getByRole('cell', { name: 'Revoked', exact: true }).waitFor()
      expect((await request(logs)).status).toBe(401)
    } finally {
      await page.context().close()
    }
  }, 30_000)

  it('creates a Flagship app and only rotates the selected shared secret', async () => {
    const worker = 'resources-' + suffix
    const base = `/api/v1/cells/${cell}`
    await api(harness.consolePort, 'POST', base + '/workers', { teamId: team, name: worker })
    await harness.pool.query(
      "update plane_cells set capabilities=coalesce(capabilities,'{}'::jsonb) || $2::jsonb where cell_id=$1",
      [cell, JSON.stringify({ flagship: true, secretsStore: true })]
    )
    const page = await openPage('/binding-resources')
    try {
      const flagship = page.locator('section.binding-section[data-product="Flagship"]')
      await flagship.getByRole('button', { name: 'Add', exact: true }).click()
      const form = page.getByRole('dialog')
      await form.getByLabel('Name', { exact: true }).fill('checkout')
      await form.getByRole('button', { name: 'Save' }).click()
      await page.getByRole('row').filter({ hasText: 'checkout' }).waitFor()
      const secretsStore = page.locator('section.binding-section[data-product="Secrets Store"]')
      await secretsStore.getByRole('button', { name: 'Add', exact: true }).click()
      await form.getByLabel('Store', { exact: true }).fill('shared')
      await form.getByLabel('Name', { exact: true }).fill('TOKEN')
      await form.getByLabel('Value', { exact: true }).fill('test-value-1')
      await form.getByRole('button', { name: 'Save' }).click()
      const row = page.getByRole('row').filter({ hasText: 'shared / TOKEN' })
      await row.waitFor()
      const workerPath = base + '/teams/' + team + '/workers/' + worker
      const initial = await api(harness.consolePort, 'POST', workerPath + '/deploy-source', {
        modules: [
          {
            name: 'main.js',
            type: 'esModule',
            text: 'export default { fetch() { return new Response("ok") } }',
          },
        ],
        bindings: [
          {
            type: 'SECRETS_STORE',
            name: 'TOKEN',
            resourceId: 'shared:TOKEN',
            storeId: 'shared',
            secretName: 'TOKEN',
            permissionRead: true,
            permissionWrite: false,
          },
        ],
        activate: false,
        publish: false,
      })
      expect(initial.status).toBe(201)
      await row.getByRole('button', { name: 'Rotate' }).click()
      const references = form.getByRole('region', { name: 'Worker references' })
      await references.getByRole('button', { name: worker, exact: true }).waitFor()
      expect(await references.textContent()).toContain('Saved versions only')
      expect(await form.getByLabel('Name', { exact: true }).isEditable()).toBe(false)
      expect(await form.getByLabel('Value', { exact: true }).inputValue()).toBe('')
      await form.getByLabel('Value', { exact: true }).fill('test-value-2')
      await form.getByRole('button', { name: 'Save' }).click()
      await form.waitFor({ state: 'hidden' })
      await row.getByRole('button', { name: 'Delete', exact: true }).click()
      const confirmation = page.getByRole('alertdialog')
      await confirmation.getByRole('button', { name: worker, exact: true }).waitFor()
      expect(
        await confirmation.getByRole('button', { name: 'Delete', exact: true }).isDisabled()
      ).toBe(true)
      await confirmation.getByRole('button', { name: worker, exact: true }).click()
      await page.waitForURL(
        (url) =>
          url.pathname.endsWith('/' + worker + '/deployments') &&
          url.searchParams.get('team') === team
      )
      const secrets = await api(
        harness.consolePort,
        'GET',
        base + '/teams/' + team + '/secrets-store'
      )
      expect(JSON.stringify(secrets.body)).not.toContain('test-value')
      expect(secrets.body.data).toMatchObject({
        secrets: [{ store_id: 'shared', secret_name: 'TOKEN' }],
      })
    } finally {
      await page.context().close()
    }
  }, 30_000)

  it('worker settings: add an env var and it persists server-side', async () => {
    expect(
      (
        await api(harness.consolePort, 'POST', `/api/v1/cells/${cell}/workers`, {
          teamId: team,
          name: `bs-${suffix}`,
        })
      ).status
    ).toBe(201)
    const page = await openPage(`/workers/bs-${suffix}/variables?team=${team}`)
    await waitText(page, 'body', /runtime variables/i)
    // fill the new-var inputs: key then value, then click the add/save button
    const inputs = page.locator('input[placeholder*="KEY" i], input[placeholder*="name" i]')
    await inputs.first().fill('BROWSER_VAR')
    const valueInput = page.locator('input[placeholder*="value" i]').first()
    await valueInput.fill('click-tested')
    await page
      .getByRole('button', { name: /add|save/i })
      .first()
      .click()
    const deadline = Date.now() + 12_000
    let found = false
    while (Date.now() < deadline) {
      const detail = await api(
        harness.consolePort,
        'GET',
        `/api/v1/cells/${cell}/teams/${team}/workers/bs-${suffix}`
      )
      const vars =
        (detail.body.data as never as { vars?: { key: string; value: string }[] })?.vars ?? []
      if (vars.some((v) => v.key === 'BROWSER_VAR' && v.value === 'click-tested')) {
        found = true
        break
      }
      await new Promise((r) => setTimeout(r, 400))
    }
    expect(found).toBe(true)
    await page.close()
  }, 60_000)

  /* This is deliberately the first git-deploy browser test in this scratch
   * database: before it registers one, no installation exists and the worker
   * card must link into the settings flow instead of dead-ending. */
  it('settings: manages a GitHub installation and uses it for worker binding', async () => {
    const worker = `binst-${suffix}`
    const installationId = String(100_000_000 + Math.floor(Math.random() * 800_000_000))
    const repo = `browser-flow-${suffix}`
    expect(
      (
        await api(harness.consolePort, 'POST', `/api/v1/cells/${cell}/workers`, {
          teamId: team,
          name: worker,
        })
      ).status
    ).toBe(201)

    const page = await openPage(`/workers/${worker}/settings`)
    await waitText(page, 'body', /github deployments/i)
    const emptyGitSection = page.locator('section.card', { hasText: 'GitHub deployments' }).first()
    await waitText(page, 'section.card', /No installations/i)
    const addInstallationLink = emptyGitSection.getByRole('link', { name: /add installation/i })
    // The empty state can render once before the first git refresh starts and
    // then give way to the loading skeleton, so a bare count() here can catch
    // the skeleton. waitFor() retries until the link is back and, being a
    // strict locator, still fails if more than one link matches.
    await addInstallationLink.waitFor({ state: 'visible' })
    await addInstallationLink.click()
    await waitText(page, 'body', /github installations/i)
    expect(page.url()).toContain('/settings')
    expect(page.url()).toContain('#github')

    const card = page.locator('#github')
    const cardTop = await card.evaluate((element) => element.getBoundingClientRect().top)
    expect(cardTop).toBeGreaterThanOrEqual(0)
    expect(cardTop).toBeLessThan(720)
    await waitText(page, '#github', /No installations/i)
    await card.locator('[data-test="git-installations-advanced"] summary').click()
    await card.getByRole('button', { name: /^add installation$/i }).click()
    await visible(page, '.dlg')
    const dialog = page.locator('.dlg').first()
    await dialog.getByLabel(/installation id/i).fill(installationId)
    await dialog.getByLabel(/app id/i).fill('123456')
    await dialog.getByLabel(/account login/i).fill('openflare-browser-e2e')
    await dialog.getByLabel(/account type/i).selectOption('Organization')
    await dialog
      .getByLabel(/private key secret reference/i)
      .fill('-----BEGIN PRIVATE KEY-----not-a-reference')
    await dialog
      .getByLabel(/webhook secret reference/i)
      .fill('file:/run/secrets/github_webhook_secret')
    await dialog.getByRole('button', { name: /^register$/i }).click()
    await waitText(page, '.dlg [role="alert"]', /invalid private key secret reference/i)

    const readInstallation = async () => {
      const response = await api(harness.consolePort, 'GET', '/api/v1/git-deploy/installations')
      const rows =
        (
          response.body.data as never as {
            installations?: (Record<string, unknown> & { installationId: string })[]
          }
        )?.installations ?? []
      return rows.find((row) => row.installationId === installationId)
    }
    expect(await readInstallation()).toBeUndefined()

    await dialog
      .getByLabel(/private key secret reference/i)
      .fill('file:/run/secrets/github_app_private_key')
    await dialog.getByRole('button', { name: /^register$/i }).click()
    let deadline = Date.now() + 12_000
    let current: Awaited<ReturnType<typeof readInstallation>>
    while (Date.now() < deadline) {
      current = await readInstallation()
      if (current?.status === 'ACTIVE') break
      await new Promise((r) => setTimeout(r, 300))
    }
    expect(current).toMatchObject({
      installationId,
      appId: '123456',
      accountLogin: 'openflare-browser-e2e',
      accountType: 'Organization',
      status: 'ACTIVE',
      privateKeySecretRef: 'file:/run/secrets/github_app_private_key',
      webhookSecretRef: 'file:/run/secrets/github_webhook_secret',
      bindings: 0,
    })
    await waitText(page, '#github', new RegExp(installationId))

    const installationRow = card.locator('tr', { hasText: installationId }).first()
    await installationRow.getByRole('button', { name: /^suspend$/i }).click()
    const suspendDialog = page.getByRole('alertdialog')
    await suspendDialog.getByRole('button', { name: 'Suspend installation' }).click()
    deadline = Date.now() + 12_000
    while (Date.now() < deadline) {
      current = await readInstallation()
      if (current?.status === 'SUSPENDED') break
      await new Promise((r) => setTimeout(r, 300))
    }
    expect(current?.status).toBe('SUSPENDED')
    await waitText(page, '#github', /SUSPENDED/)

    await installationRow.getByRole('button', { name: /^activate$/i }).click()
    deadline = Date.now() + 12_000
    while (Date.now() < deadline) {
      current = await readInstallation()
      if (current?.status === 'ACTIVE') break
      await new Promise((r) => setTimeout(r, 300))
    }
    expect(current?.status).toBe('ACTIVE')

    await installationRow.getByRole('button', { name: /^edit$/i }).click()
    await visible(page, '.dlg')
    expect(await dialog.getByLabel(/installation id/i).isDisabled()).toBe(true)
    expect(await dialog.getByLabel(/private key secret reference/i).inputValue()).toBe(
      'file:/run/secrets/github_app_private_key'
    )
    expect(
      await dialog
        .getByLabel(/status/i)
        .locator('option')
        .allTextContents()
    ).toEqual(['ACTIVE', 'SUSPENDED'])
    await dialog.getByLabel(/account login/i).fill('openflare-browser-updated')
    await dialog.getByLabel(/account type/i).selectOption('User')
    await dialog
      .getByLabel(/webhook secret reference/i)
      .fill('file:/run/secrets/github_webhook_secret')
    await dialog.getByRole('button', { name: /^save$/i }).click()
    deadline = Date.now() + 12_000
    while (Date.now() < deadline) {
      current = await readInstallation()
      if (
        current?.accountLogin === 'openflare-browser-updated' &&
        current.accountType === 'User' &&
        current.webhookSecretRef === 'file:/run/secrets/github_webhook_secret'
      ) {
        break
      }
      await new Promise((r) => setTimeout(r, 300))
    }
    expect(current).toMatchObject({
      accountLogin: 'openflare-browser-updated',
      accountType: 'User',
      status: 'ACTIVE',
      privateKeySecretRef: 'file:/run/secrets/github_app_private_key',
      webhookSecretRef: 'file:/run/secrets/github_webhook_secret',
    })

    // The registered row now flows back into worker repository selection.
    await page.goto(`http://127.0.0.1:${harness.consolePort}/workers/${worker}/settings`, {
      waitUntil: 'domcontentloaded',
    })
    await waitText(page, 'body', /github deployments/i)
    const gitSection = page.locator('section.card', { hasText: 'GitHub deployments' }).first()
    await gitSection.getByRole('button', { name: 'Connect repository' }).click()
    await gitSection.locator('select').selectOption(installationId)
    await gitSection.getByPlaceholder('owner/repo').fill(`OpenFlare-Test/${repo}`)
    await gitSection.getByLabel(/branch/i).fill('main')
    await gitSection.getByRole('button', { name: /^connect$/i }).click()

    const scoped = `/api/v1/cells/${cell}/teams/${team}/workers/${worker}/git-deploy`
    deadline = Date.now() + 12_000
    let boundInstallation = ''
    while (Date.now() < deadline) {
      const bindingResponse = await api(harness.consolePort, 'GET', `${scoped}/binding`)
      const binding = (
        bindingResponse.body.data as never as { binding?: { installationId?: string } }
      )?.binding
      if (binding?.installationId === installationId) {
        boundInstallation = binding.installationId
        break
      }
      await new Promise((r) => setTimeout(r, 300))
    }
    expect(boundInstallation).toBe(installationId)
    current = await readInstallation()
    expect(current?.bindings).toBe(1)
    await page.close()
  }, 90_000)

  it('worker settings: connects, updates, shows and disconnects a GitHub binding', async () => {
    const worker = `bgit-${suffix}`
    const installationId = String(100_000_000 + Math.floor(Math.random() * 800_000_000))
    const repo = `browser-${suffix}`
    expect(
      (
        await api(harness.consolePort, 'POST', `/api/v1/cells/${cell}/workers`, {
          teamId: team,
          name: worker,
        })
      ).status
    ).toBe(201)
    expect(
      (
        await api(
          harness.consolePort,
          'PUT',
          `/api/v1/git-deploy/installations/${installationId}`,
          {
            appId: '123456',
            accountLogin: 'openflare-browser-e2e',
            accountType: 'Organization',
            privateKeySecretRef: 'file:/run/secrets/github_app_private_key',
            webhookSecretRef: 'file:/run/secrets/github_webhook_secret',
          }
        )
      ).status
    ).toBe(201)
    const scoped = `/api/v1/cells/${cell}/teams/${team}/workers/${worker}/git-deploy`
    const conflictWorker = `bgc-${suffix}`
    expect(
      (
        await api(harness.consolePort, 'POST', `/api/v1/cells/${cell}/workers`, {
          teamId: team,
          name: conflictWorker,
        })
      ).status
    ).toBe(201)
    expect(
      (
        await api(
          harness.consolePort,
          'PUT',
          `/api/v1/cells/${cell}/teams/${team}/workers/${conflictWorker}/git-deploy/binding`,
          {
            installationId,
            repository: `OpenFlare-Test/taken-${suffix}`,
            branch: 'main',
            rootDirectory: '.',
          }
        )
      ).status
    ).toBe(201)

    const page = await openPage(`/workers/${worker}/settings`)
    await waitText(page, 'body', /github deployments/i)
    const gitSection = page.locator('section.card', { hasText: 'GitHub deployments' }).first()
    await gitSection.getByRole('button', { name: 'Connect repository' }).click()
    await gitSection.getByPlaceholder('owner/repo').fill(`OpenFlare-Test/taken-${suffix}`)
    await gitSection.getByLabel(/branch/i).fill('main')
    await gitSection.getByRole('button', { name: /^connect$/i }).click()
    await waitText(page, '[role="alert"]', /repository branch is already bound to a worker/i)

    await gitSection.getByPlaceholder('owner/repo').fill(`OpenFlare-Test/${repo}`)
    await gitSection.getByLabel(/branch/i).fill('main')
    await gitSection.getByLabel(/root directory/i).fill('apps/worker')
    await gitSection.getByLabel(/install command/i).fill('pnpm install --frozen-lockfile')
    await gitSection.getByLabel(/build command/i).fill('pnpm build')
    await gitSection.getByRole('button', { name: /^connect$/i }).click()

    const readBinding = async () => {
      const response = await api(harness.consolePort, 'GET', `${scoped}/binding`)
      return {
        status: response.status,
        binding: (
          response.body.data as never as {
            binding?: {
              bindingId: string
              workerId: string
              rootDirectory: string
              buildCommand: string | null
              status: string
            }
          }
        )?.binding,
      }
    }
    let current: Awaited<ReturnType<typeof readBinding>>['binding']
    let deadline = Date.now() + 12_000
    while (Date.now() < deadline) {
      const result = await readBinding()
      if (result.status === 200 && result.binding?.status === 'ACTIVE') {
        current = result.binding
        break
      }
      await new Promise((r) => setTimeout(r, 300))
    }
    expect(current?.workerId).toBe(`${team}:${worker}`)
    await waitText(page, 'body', /apps\/worker/)

    await gitSection.getByRole('button', { name: /^edit$/i }).click()
    await gitSection.getByLabel(/root directory/i).fill('.')
    await gitSection.getByLabel(/build command/i).fill('pnpm build:worker')
    await gitSection.getByRole('button', { name: /^update$/i }).click()
    deadline = Date.now() + 12_000
    while (Date.now() < deadline) {
      const result = await readBinding()
      if (
        result.status === 200 &&
        result.binding?.rootDirectory === '.' &&
        result.binding.buildCommand === 'pnpm build:worker'
      ) {
        current = result.binding
        break
      }
      await new Promise((r) => setTimeout(r, 300))
    }
    expect(current).toMatchObject({ rootDirectory: '.', buildCommand: 'pnpm build:worker' })

    const deploymentId = `gd${Math.random().toString(16).slice(2).padEnd(24, '0').slice(0, 24)}`
    const commitSha = 'b'.repeat(40)
    await harness.pool.query(
      `insert into plane_git_deployments
         (deployment_id, binding_id, delivery_id, installation_id, team_id, cell_id,
          worker_id, worker_name, repo_owner, repo_name, branch, ref, commit_sha,
          root_directory, build_command, status, error_code, error_message,
          created_at, claimed_at, finished_at, updated_at)
       values
         ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,'FAILED','BUILD_FAILED',
          'pnpm build exited 1', now() - interval '3 minutes', now() - interval '2 minutes',
          now() - interval '1 minute', now() - interval '1 minute')`,
      [
        deploymentId,
        current!.bindingId,
        `delivery-${deploymentId}`,
        installationId,
        team,
        cell,
        `${team}:${worker}`,
        worker,
        'OpenFlare-Test',
        repo,
        'main',
        'refs/heads/main',
        commitSha,
        '.',
        'pnpm build:worker',
      ]
    )

    await page.goto(`http://127.0.0.1:${harness.consolePort}/workers/${worker}`, {
      waitUntil: 'domcontentloaded',
    })
    await waitText(page, 'body', /FAILED/)
    await waitText(page, 'body', /bbbbbbb/)
    await waitText(page, 'body', /BUILD_FAILED: pnpm build exited 1/)
    const overviewText = (await page.locator('body').textContent()) ?? ''
    expect(overviewText).toContain('Created')
    expect(overviewText).toContain('Started')
    expect(overviewText).toContain('Finished')

    await page.goto(`http://127.0.0.1:${harness.consolePort}/workers/${worker}/settings`, {
      waitUntil: 'domcontentloaded',
    })
    await waitText(page, 'body', /BUILD_FAILED: pnpm build exited 1/)
    await gitSection.getByRole('button', { name: /^pause$/i }).click()
    // The first click only arms the inline confirmation.
    await gitSection.locator('[data-test="git-disconnect-confirm"]').click()
    await expect.poll(readBinding, { timeout: 12000, interval: 300 }).toMatchObject({
      status: 200,
      binding: { status: 'DISABLED' },
    })
    await waitText(page, 'body', /DISABLED/)
    await gitSection.locator('[data-test="git-unbind"]').click()
    await gitSection.locator('[data-test="git-unbind-confirm"]').click()
    await waitText(page, 'body', /Connect repository/i)
    expect((await readBinding()).status).toBe(404)
    await page.close()
  }, 60_000)

  it('worker settings: redeploys and cancels GitHub deployments through clicks', async () => {
    const worker = `bop-${suffix}`
    const installationId = String(100_000_000 + Math.floor(Math.random() * 800_000_000))
    const repo = `browser-op-${suffix}`
    expect(
      (
        await api(harness.consolePort, 'POST', `/api/v1/cells/${cell}/workers`, {
          teamId: team,
          name: worker,
        })
      ).status
    ).toBe(201)
    expect(
      (
        await api(
          harness.consolePort,
          'PUT',
          `/api/v1/git-deploy/installations/${installationId}`,
          {
            appId: '123456',
            accountLogin: 'openflare-browser-e2e',
            accountType: 'Organization',
            privateKeySecretRef: 'file:/run/secrets/github_app_private_key',
            webhookSecretRef: 'file:/run/secrets/github_webhook_secret',
          }
        )
      ).status
    ).toBe(201)
    const scoped = `/api/v1/cells/${cell}/teams/${team}/workers/${worker}/git-deploy`
    const connect = await api(harness.consolePort, 'PUT', `${scoped}/binding`, {
      installationId,
      repository: `OpenFlare-Test/${repo}`,
      branch: 'main',
      rootDirectory: '.',
    })
    expect(connect.status).toBe(201)
    const bindingId = (connect.body.data as never as { binding: { bindingId: string } }).binding
      .bindingId

    const insertJob = async (
      status: string,
      commitSha: string,
      executing: boolean
    ): Promise<string> => {
      const deploymentId = `gd${Math.random().toString(16).slice(2).padEnd(24, '0').slice(0, 24)}`
      await harness.pool.query(
        `insert into plane_git_deployments
           (deployment_id, binding_id, delivery_id, installation_id, team_id, cell_id,
            worker_id, worker_name, repo_owner, repo_name, branch, ref, commit_sha,
            root_directory, status, finished_at, runner_id, claimed_at, heartbeat_at,
            lease_expires_at, attempt_count, created_at, updated_at)
         values
           ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,'.',$14,
            case when $14 in ('SUCCEEDED','FAILED','SUPERSEDED','CANCELED') then now() end,
            case when $15 then 'runner-e2e' end,
            case when $15 then now() end,
            case when $15 then now() end,
            case when $15 then now() + interval '10 minutes' end,
            case when $15 then 1 else 0 end,
            now(), now())`,
        [
          deploymentId,
          bindingId,
          `delivery-${deploymentId}`,
          installationId,
          team,
          cell,
          `${team}:${worker}`,
          worker,
          'OpenFlare-Test',
          repo,
          'main',
          'refs/heads/main',
          commitSha,
          status,
          executing,
        ]
      )
      return deploymentId
    }

    const readJobs = async () => {
      const response = await api(harness.consolePort, 'GET', `${scoped}/jobs?limit=10`)
      return (response.body.data as never as { jobs: Record<string, unknown>[] })?.jobs ?? []
    }

    // no commit is known yet: the Redeploy button must not appear at all —
    // wait for the binding itself to render so the assertion is not vacuous
    const page = await openPage(`/workers/${worker}/settings`)
    await waitText(page, 'body', /github deployments/i)
    const gitSection = page.locator('section.card', { hasText: 'GitHub deployments' }).first()
    await waitText(page, 'section.card', new RegExp(`OpenFlare-Test/${repo}`))
    expect(await gitSection.getByRole('button', { name: /^redeploy$/i }).count()).toBe(0)

    // seed a terminal deployment — the binding now has a deployable commit
    const failedId = await insertJob('FAILED', 'e'.repeat(40), false)
    await harness.pool.query(
      "insert into plane_git_stage_logs(deployment_id,attempt,stage,stdout,stderr,truncated) values ($1,1,'build',$2,'stage fixture: build failed',false)",
      [failedId, 'first diagnostic ' + 'x'.repeat(6000) + ' last diagnostic']
    )

    await page.goto(`http://127.0.0.1:${harness.consolePort}/workers/${worker}/settings`, {
      waitUntil: 'domcontentloaded',
    })
    await waitText(page, 'body', /github deployments/i)
    const redeploy = gitSection.getByRole('button', { name: /^redeploy$/i })
    await redeploy.waitFor({ state: 'visible', timeout: 10_000 })
    await gitSection.locator('summary', { hasText: 'Stage logs' }).first().click()
    await gitSection.getByLabel('Attempt and stage').first().selectOption('1/build')
    await gitSection.getByText('stage fixture: build failed', { exact: true }).waitFor()
    expect(
      await gitSection.locator('pre').filter({ hasText: 'first diagnostic' }).textContent()
    ).toContain('last diagnostic')
    await gitSection.getByPlaceholder('Commit SHA or prefix').fill('eeeeeeee')
    await gitSection.getByRole('button', { name: 'Find builds' }).click()
    await gitSection
      .locator('summary')
      .filter({ hasText: /eeeeeeee · FAILED/ })
      .waitFor()
    await gitSection.getByPlaceholder('Commit SHA or prefix').fill('abc12345')
    await gitSection.getByRole('button', { name: 'Find builds' }).click()
    await gitSection.getByText('No matching builds').waitFor()
    await gitSection.getByRole('button', { name: 'Reset history' }).click()
    await redeploy.click()

    // the click queues a real operator redeployment on the plane
    let deadline = Date.now() + 12_000
    let queuedId = ''
    while (Date.now() < deadline) {
      const jobs = await readJobs()
      const queued = jobs.find((job) => job.status === 'QUEUED' && job.commitSha === 'e'.repeat(40))
      if (queued) {
        queuedId = String(queued.deploymentId)
        break
      }
      await new Promise((r) => setTimeout(r, 300))
    }
    expect(queuedId).toBeTruthy()
    await waitText(page, 'body', /QUEUED/)
    await gitSection.locator('summary', { hasText: 'Build events' }).first().click()
    await waitText(page, 'body', /operator redeployment queued/i)

    // cancel the queued job — immediate and terminal
    const cancelQueued = gitSection.getByRole('button', { name: /^cancel$/i })
    await cancelQueued.waitFor({ state: 'visible', timeout: 10_000 })
    await cancelQueued.click()
    deadline = Date.now() + 12_000
    let terminal = ''
    while (Date.now() < deadline) {
      const jobs = await readJobs()
      const job = jobs.find((row) => row.deploymentId === queuedId)
      if (job?.status === 'CANCELED') {
        terminal = 'CANCELED'
        break
      }
      await new Promise((r) => setTimeout(r, 300))
    }
    expect(terminal).toBe('CANCELED')
    await waitText(page, 'body', /CANCELED/)
    await expect.poll(() => gitSection.getByRole('button', { name: /^cancel$/i }).count()).toBe(0)

    // an executing job is only marked: the status stays honest and the
    // cancel-requested state is visible instead of the button
    const executingId = await insertJob('CLONING', 'f'.repeat(40), true)
    await page.goto(`http://127.0.0.1:${harness.consolePort}/workers/${worker}/settings`, {
      waitUntil: 'domcontentloaded',
    })
    await waitText(page, 'body', /CLONING/)
    const cancelExecuting = gitSection.getByRole('button', { name: /^cancel$/i })
    await cancelExecuting.waitFor({ state: 'visible', timeout: 10_000 })
    await cancelExecuting.click()
    await waitText(page, 'body', /cancel requested/i)
    const executingText = (await gitSection.textContent()) ?? ''
    expect(executingText).toContain('CLONING')
    expect(await gitSection.getByRole('button', { name: /^cancel$/i }).count()).toBe(0)
    deadline = Date.now() + 8_000
    let marked = false
    while (Date.now() < deadline) {
      const jobs = await readJobs()
      const executingJob = jobs.find((row) => row.commitSha === 'f'.repeat(40))
      if (executingJob?.status === 'CLONING' && executingJob.cancelRequestedAt) {
        marked = true
        break
      }
      await new Promise((r) => setTimeout(r, 300))
    }
    expect(marked).toBe(true)

    // the overview renders the same honest state
    await page.goto(`http://127.0.0.1:${harness.consolePort}/workers/${worker}`, {
      waitUntil: 'domcontentloaded',
    })
    await waitText(page, 'body', /cancel requested/i)

    // a typed rejection surfaces inline: the settings card renders the
    // binding as ACTIVE (Redeploy visible) while the plane already knows it
    // as DISABLED — the stale click draws the plane's 409 into the card
    // footer and the post-action refresh drops the rejected action.
    //
    // The staleness ordering must not be left to wall-clock racing. While
    // the newest job is non-terminal the card polls every 1.5s, and even
    // with a terminal job the page reads the binding several times while it
    // loads (the shell and the settings page each commit the worker detail,
    // and every commit re-triggers the git read). Any read landing after an
    // out-of-band disable re-renders the card without the Redeploy button
    // and detaches it mid-click (observed on main in run 47209329461 and
    // twice more on PR lanes, always as a 30s locator.click timeout with
    // "element was detached from the DOM").
    //
    // So the ordering itself is controlled instead. The cancellation is
    // completed the way the runner would finish it, so no poll is ever
    // scheduled. The binding is disabled before the page ever loads, and
    // the binding reads are answered with the status rewritten to ACTIVE
    // until the redeploy POST passes -- the exact bytes the plane would
    // have returned had every read happened before the disable, the same
    // technique the installations-failure test uses for its 500s. The click
    // can no longer race anything, and once the POST is on the wire the
    // post-action refresh sees the true DISABLED state.
    await harness.pool.query(
      "update plane_git_deployments set status='CANCELED', finished_at=now(), updated_at=now() where deployment_id=$1",
      [executingId]
    )
    expect(
      (
        await api(harness.consolePort, 'PUT', `${scoped}/binding`, {
          installationId,
          repository: `OpenFlare-Test/${repo}`,
          branch: 'main',
          rootDirectory: '.',
          status: 'DISABLED',
        })
      ).status
    ).toBeLessThan(300)
    let redeployPosted = false
    await page.route('**/git-deploy/**', async (route) => {
      const request = route.request()
      if (request.method() === 'POST' && request.url().endsWith('/git-deploy/redeploy')) {
        // the post-action refresh only starts once the POST settles, so any
        // binding read after this point must see the true state
        redeployPosted = true
        return route.continue()
      }
      if (
        !redeployPosted &&
        request.method() === 'GET' &&
        request.url().includes('/git-deploy/binding')
      ) {
        const response = await route.fetch()
        try {
          const json = (await response.json()) as {
            data?: { binding?: Record<string, unknown> }
          }
          if (json.data?.binding) {
            json.data.binding = { ...json.data.binding, status: 'ACTIVE' }
            return route.fulfill({ response, json })
          }
        } catch {
          /* a non-JSON or error response passes through unmodified */
        }
        return route.fulfill({ response })
      }
      return route.continue()
    })
    await page.goto(`http://127.0.0.1:${harness.consolePort}/workers/${worker}/settings`, {
      waitUntil: 'domcontentloaded',
    })
    const staleRedeploy = gitSection.getByRole('button', { name: /^redeploy$/i })
    await staleRedeploy.waitFor({ state: 'visible', timeout: 10_000 })
    await staleRedeploy.click()
    await waitText(page, '[role="alert"]', /Git repository binding is disabled/i)
    await waitText(page, 'section.card', /DISABLED/)
    expect(await gitSection.getByRole('button', { name: /^redeploy$/i }).count()).toBe(0)
    await page.close()
  }, 90_000)

  it('workers list: right-click opens context menu and delete removes the worker', async () => {
    expect(
      (
        await api(harness.consolePort, 'POST', `/api/v1/cells/${cell}/workers`, {
          teamId: team,
          name: `bx-${suffix}`,
        })
      ).status
    ).toBe(201)
    const page = await openPage('/workers')
    // the row must render real data
    const row = page.locator('tr', { hasText: `bx-${suffix}` }).first()
    await row.waitFor({ state: 'visible', timeout: 10_000 })
    await row.click({ button: 'right' })
    // context menu appears with real actions
    await visible(page, '.row-menu, [role="menu"]')
    await page
      .getByText(/delete worker/i)
      .first()
      .click()
    // confirm dialog: type the exact worker name first
    await visible(page, '.dlg')
    await page.locator('.dlg input').last().fill(`bx-${suffix}`)
    await page.locator('.dlg button:has-text("Delete")').last().click()
    const deadline = Date.now() + 12_000
    let gone = false
    while (Date.now() < deadline) {
      const list = await api(harness.consolePort, 'GET', `/api/v1/cells/${cell}/workers`)
      const workers = (list.body.data as never as { workers: { name: string }[] })?.workers ?? []
      if (!workers.some((w) => w.name === `bx-${suffix}`)) {
        gone = true
        break
      }
      await new Promise((r) => setTimeout(r, 400))
    }
    expect(gone).toBe(true)
    await page.close()
  }, 60_000)

  it('workers list: search filters rows live', async () => {
    expect(
      (
        await api(harness.consolePort, 'POST', `/api/v1/cells/${cell}/workers`, {
          teamId: team,
          name: `bf-${suffix}`,
        })
      ).status
    ).toBe(201)
    const page = await openPage('/workers')
    await page
      .locator('tr', { hasText: `bf-${suffix}` })
      .first()
      .waitFor({ state: 'visible', timeout: 10_000 })
    const search = page
      .locator('input[type="search"], input[placeholder*="ilter" i], input[placeholder*="earch" i]')
      .first()
    await search.fill('no-such-worker-xyz')
    await new Promise((r) => setTimeout(r, 600))
    const visibleRows = await page.locator('tbody tr').allTextContents()
    expect(visibleRows.join(' ')).not.toContain(`bf-${suffix}`)
    await search.fill(`bf-${suffix}`)
    await new Promise((r) => setTimeout(r, 600))
    const filtered = await page.locator('tbody tr').allTextContents()
    expect(filtered.join(' ')).toContain(`bf-${suffix}`)
    await page.close()
  }, 60_000)

  it('kv detail: write-key submits a real op and reports the honest PENDING state', async () => {
    // create the namespace through the API, then drive the detail page
    const created = await api(harness.consolePort, 'POST', `/api/v1/cells/${cell}/kv/namespaces`, {
      teamId: team,
      title: `kd-${suffix}`,
    })
    expect(created.status).toBe(201)
    const nsId = (created.body.data as never as { namespace: { namespaceId: string } }).namespace
      .namespaceId
    const page = await openPage(`/kv/${encodeURIComponent(nsId)}`)
    await waitText(page, 'body', new RegExp(`kd-${suffix}`))
    // open the write dialog and submit a key
    await page
      .getByRole('button', { name: /^add key$/i })
      .first()
      .click()
    await visible(page, '.dlg')
    await page.getByPlaceholder('key name', { exact: true }).fill('   ')
    await page.getByPlaceholder('value', { exact: true }).fill('written-by-chromium')
    await page.locator('.dlg button[type="submit"]').last().click()
    // no cell is connected in this harness — the page must say so honestly,
    // and the op must exist server-side in the plane
    const deadline = Date.now() + 10_000
    let submittedPut = false
    while (Date.now() < deadline) {
      const ops = await api(
        harness.consolePort,
        'GET',
        `/api/v1/cells/${cell}/kv/namespaces/${encodeURIComponent(nsId)}/ops`
      )
      const opList = (ops.body.data as never as { ops?: { kind: string }[] })?.ops ?? []
      if (opList.some((o) => o.kind === 'KV_PUT')) {
        submittedPut = true
        break
      }
      await new Promise((r) => setTimeout(r, 250))
    }
    expect(submittedPut).toBe(true)
    await waitText(page, '.toast', /write submitted — still running on the cell/i, 20_000)
    await page.close()
  }, 60_000)

  it('deployments tab: activate button flips the active version server-side', async () => {
    // seed worker + two real versions through the API
    const wname = `bv-${suffix}`
    expect(
      (
        await api(harness.consolePort, 'POST', `/api/v1/cells/${cell}/workers`, {
          teamId: team,
          name: wname,
        })
      ).status
    ).toBe(201)
    const src = (v: string) => ({
      modules: [
        {
          name: 'main.js',
          type: 'esModule',
          text: `export default { fetch() { return new Response("${v}") } }\n`,
        },
      ],
    })
    for (const v of ['one', 'two']) {
      const d = await api(
        harness.consolePort,
        'POST',
        `/api/v1/cells/${cell}/teams/${team}/workers/${wname}/deploy-source`,
        src(v)
      )
      expect(d.status).toBe(201)
    }
    const detail = await api(
      harness.consolePort,
      'GET',
      `/api/v1/cells/${cell}/teams/${team}/workers/${wname}`
    )
    const versions =
      (detail.body.data as never as { versions: { versionId: string }[] })?.versions ?? []
    expect(versions.length).toBe(2)
    const first = versions[versions.length - 1]!.versionId // oldest
    // open the deployments tab and activate the older version
    const page = await openPage(`/workers/${wname}/deployments`)
    // activation goes through the Review dialog: the operator sees the diff
    // against the active version, then activates from there
    const row = page.locator('tr', { hasText: first }).first()
    const review = row.getByRole('button', { name: 'Review', exact: true })
    await review.waitFor()
    await review.click()
    const diff = page.getByRole('dialog', { name: 'Compare versions' })
    await diff.locator('th[data-field-key="bundleSha256"]').waitFor()
    await diff.getByRole('button', { name: 'Close' }).click()
    await diff.waitFor({ state: 'detached' })
    await review.click()
    await diff.getByRole('button', { name: 'Activate this version' }).click()
    await diff.waitFor({ state: 'detached' })
    const activation = page.getByRole('alertdialog')
    await expect
      .poll(() => activation.textContent())
      .toContain(`Activating version ${first} replaces currently-serving version`)
    await activation.getByRole('button', { name: 'Activate', exact: true }).click()
    await activation.waitFor({ state: 'detached' })
    // server-side truth: the active version pointer moved
    const deadline = Date.now() + 12_000
    let activeNow = ''
    while (Date.now() < deadline) {
      const d2 = await api(
        harness.consolePort,
        'GET',
        `/api/v1/cells/${cell}/teams/${team}/workers/${wname}`
      )
      activeNow =
        (d2.body.data as never as { worker?: { activeVersionId: string } })?.worker
          ?.activeVersionId ?? ''
      if (activeNow === first) break
      await new Promise((r) => setTimeout(r, 400))
    }
    expect(activeNow).toBe(first)
    await page.close()
  }, 60_000)

  it('worker settings: hostnames render the canonical URL, kind/status and inline errors', async () => {
    // seed through the API: w1 owns a verified custom name, w2 is the page
    // under test. creation auto-attaches each worker's MANAGED hostname
    // (harness domain).
    const w1 = `bha-${suffix}`
    const w2 = `bhb-${suffix}`
    const takenHost = `taken-${suffix}.example.com`
    const freeHost = `free-${suffix}.example.com`
    for (const w of [w1, w2]) {
      expect(
        (
          await api(harness.consolePort, 'POST', `/api/v1/cells/${cell}/workers`, {
            teamId: team,
            name: w,
          })
        ).status
      ).toBe(201)
    }
    const w1Hostnames = `/api/v1/cells/${cell}/teams/${team}/workers/${w1}/hostnames`
    const claimed = await api(harness.consolePort, 'POST', w1Hostnames, { hostname: takenHost })
    expect(claimed.status).toBe(201)
    // only verified occupancy refuses another worker; a pending claim would
    // hand w2 its own TXT challenge instead of the inline conflict
    const challenge = (
      claimed.body.data as never as { verification: { name: string; value: string } }
    ).verification
    txt.set(challenge.name, [[challenge.value]])
    expect(
      (await api(harness.consolePort, 'POST', `${w1Hostnames}/${takenHost}/verify`)).status
    ).toBe(200)

    const page = await openPage(`/workers/${w2}/domains?team=${team}`)
    // canonical managed row: https link, copy button, MANAGED + VERIFIED badges
    await waitText(page, 'body', new RegExp(`${w2}\\.workers\\.example\\.com`))
    expect(
      await page.locator(`a[href="https://${w2}.workers.example.com"]`).count()
    ).toBeGreaterThan(0)
    expect(await page.locator(`[aria-label="Copy ${w2}.workers.example.com URL"]`).count()).toBe(1)
    const settingsText = (await page.locator('body').textContent()) ?? ''
    expect(settingsText).toContain('MANAGED')
    expect(settingsText).toContain('VERIFIED')

    const hostInput = page.locator('input[placeholder="api.example.com"]')

    // client-side validation lands inline in the section, not only in a toast
    await hostInput.fill('not a hostname')
    await hostInput.press('Enter')
    await waitText(page, '[role="alert"]', /valid hostname/i)

    // a hostname claimed by another worker shows the conflict inline
    await hostInput.fill(takenHost)
    await hostInput.press('Enter')
    await waitText(page, '[role="alert"]', /hostname already claimed/i)
    // server-side truth: nothing was attached
    let detail = await api(
      harness.consolePort,
      'GET',
      `/api/v1/cells/${cell}/teams/${team}/workers/${w2}`
    )
    expect(
      ((detail.body.data as never as { hostnames?: { hostname: string }[] })?.hostnames ?? []).some(
        (h) => h.hostname === takenHost
      )
    ).toBe(false)

    // a free hostname attaches and renders as a CUSTOM row
    await hostInput.fill(freeHost)
    await hostInput.press('Enter')
    await waitText(page, 'body', new RegExp(freeHost.replace(/\./g, '\\.')))
    detail = await api(
      harness.consolePort,
      'GET',
      `/api/v1/cells/${cell}/teams/${team}/workers/${w2}`
    )
    const attached =
      (detail.body.data as never as { hostnames?: { hostname: string; kind: string }[] })
        ?.hostnames ?? []
    expect(attached.some((h) => h.hostname === freeHost && h.kind === 'CUSTOM')).toBe(true)

    // remove — the row and the server-side claim both disappear
    await page
      .locator('tr', { hasText: freeHost })
      .first()
      .getByRole('button', { name: /remove/i })
      .click()
    await page.getByRole('button', { name: `Confirm remove ${freeHost}` }).click()
    const deadline = Date.now() + 10_000
    let gone = false
    while (Date.now() < deadline) {
      detail = await api(
        harness.consolePort,
        'GET',
        `/api/v1/cells/${cell}/teams/${team}/workers/${w2}`
      )
      const left =
        (detail.body.data as never as { hostnames?: { hostname: string }[] })?.hostnames ?? []
      if (!left.some((h) => h.hostname === freeHost)) {
        gone = true
        break
      }
      await new Promise((r) => setTimeout(r, 300))
    }
    expect(gone).toBe(true)
    await page.close()
  }, 60_000)
  it('imports a paginated repository and branch, queues the selected commit once and rolls back conflicts', async () => {
    const installationId = '771133'
    const installation = {
      accountLogin: 'octo',
      appId: '123456',
      accountType: 'Organization',
      status: 'ACTIVE',
      privateKeySecretRef: 'file:/run/secrets/github_app_private_key',
      webhookSecretRef: 'file:/run/secrets/github_webhook_secret',
    }
    const installPath = '/api/v1/git-deploy/installations/' + installationId
    const available = await api(
      harness.consolePort,
      'GET',
      '/api/v1/git-deploy/available-installations'
    )
    expect(available.body.data?.installations, JSON.stringify(available.body)).toContainEqual(
      expect.objectContaining({ installationId, appId: '123456' })
    )
    const settings = await openPage('/settings#github')
    settings.setDefaultTimeout(7500)
    try {
      // manual registration sits under the installations card's Advanced disclosure
      await settings.locator('[data-test="git-installations-advanced"] summary').click()
      await settings.getByRole('button', { name: 'Add installation', exact: true }).click()
      const add = settings.getByRole('dialog', { name: 'Add installation' })
      await add.getByRole('button', { name: 'Find installations' }).click()
      await add.getByLabel('GitHub account').selectOption(installationId)
      expect(await add.getByLabel('Installation ID').inputValue()).toBe(installationId)
      await add.getByRole('button', { name: 'Register', exact: true }).click()
      await add.waitFor({ state: 'detached' })
    } finally {
      await settings.context().close()
    }
    expect((await fetch(catalog.config.gitCatalogUrl)).status).toBe(401)
    expect(
      (await api(harness.consolePort, 'GET', installPath + '/catalog?repositoryId=99')).status
    ).toBe(422)
    const page = await openPage('/workers')
    page.setDefaultTimeout(7500)
    const worker = 'import-' + suffix
    try {
      await page
        .getByRole('button', { name: /create worker/i })
        .first()
        .click()
      const form = page.getByRole('dialog', { name: 'Create Worker' })
      await form.getByPlaceholder('my-worker').fill(worker)
      await form.getByLabel('Source', { exact: true }).selectOption('git')
      await form.getByLabel('GitHub installation').selectOption(installationId)
      const repoSearch = form.getByRole('combobox', { name: 'Authorized repository' })
      await repoSearch.click()
      await form.getByRole('option', { name: 'octo/other' }).waitFor()
      await repoSearch.fill('import')
      await form.getByRole('option', { name: 'octo/import-me' }).click()
      await form
        .getByLabel('Repository branch')
        .getByRole('option', { name: 'trunk' })
        .waitFor({ state: 'attached' })
      await form.getByRole('button', { name: 'Load branches' }).click()
      await form.getByLabel('Repository branch').selectOption('release/v2')
      await form.getByLabel('Root directory').fill('services/worker')
      await form.getByLabel('Build command').fill('npm run build')
      const buildSecret = 'fixture-secret-for-build-only'
      await form.getByRole('button', { name: 'Add build variable' }).click()
      await form.getByLabel('Build variable name').fill('PACKAGE_KEY')
      await form.getByLabel('Build secret', { exact: true }).check()
      await form.getByLabel('Build variable value').fill(buildSecret)
      const endpoint = '/api/v1/cells/' + cell + '/workers'
      const submitted = page.waitForRequest(
        (r) => r.method() === 'POST' && new URL(r.url()).pathname === endpoint
      )
      await form.getByRole('button', { name: 'Create and queue build' }).click()
      const payload = (await submitted).postDataJSON()
      await page.waitForURL('**/workers/' + worker + '/settings?**')
      const summary = page
        .locator('section.card')
        .filter({ has: page.getByText('GitHub deployments', { exact: true }) })
      await summary.getByRole('link', { name: 'octo/import-me' }).waitFor()
      const scope =
        endpoint.replace('/workers', '') +
        '/teams/' +
        payload.teamId +
        '/workers/' +
        worker +
        '/git-deploy'
      expect(await page.evaluate(() => JSON.stringify(sessionStorage))).not.toContain(buildSecret)
      const section = page
        .locator('details')
        .filter({ has: page.locator('summary', { hasText: 'Git build variables and secrets' }) })
      await section.locator('summary').click()
      await section.getByPlaceholder('Stored secret').waitFor()
      expect(await section.getByLabel('Build variable value').first().inputValue()).toBe('')
      await section.getByRole('button', { name: 'Add build variable' }).click()
      await section.getByLabel('Build variable name').nth(1).fill('BUILD_MODE')
      await section.getByLabel('Build variable value').nth(1).fill('staging')
      await section.getByRole('button', { name: 'Save build settings' }).click()
      await section.getByText('Saved for new builds').waitFor()
      const configured = await api(harness.consolePort, 'GET', scope + '/build-environment')
      expect(configured.body.data.variables).toEqual([
        { name: 'BUILD_MODE', secret: false, value: 'staging' },
        { name: 'PACKAGE_KEY', secret: true },
      ])
      expect(JSON.stringify(configured.body)).not.toContain(buildSecret)
      const changedSecret = {
        ...payload,
        git: {
          ...payload.git,
          buildEnvironment: [{ name: 'PACKAGE_KEY', secret: true, value: 'changed' }],
        },
      }
      expect((await api(harness.consolePort, 'POST', endpoint, changedSecret)).status).toBe(409)
      const jobs = (await api(harness.consolePort, 'GET', scope + '/jobs')).body.data.jobs
      expect(jobs).toEqual([
        expect.objectContaining({
          commitSha: catalog.sha,
          status: 'QUEUED',
          branch: 'release/v2',
          rootDirectory: 'services/worker',
          buildCommand: 'npm run build',
        }),
      ])
      const resumed = await api(harness.consolePort, 'POST', endpoint, payload)
      expect(resumed.status).toBe(200)
      expect(resumed.body.data.gitDeploymentId).toBe(jobs[0].deploymentId)
      expect(
        (
          await api(harness.consolePort, 'POST', endpoint, {
            ...payload,
            git: { ...payload.git, commitSha: 'a'.repeat(40) },
          })
        ).status
      ).toBe(409)
      const conflict = 'collision-' + suffix
      expect(
        (await api(harness.consolePort, 'POST', endpoint, { ...payload, name: conflict })).status
      ).toBe(409)
      expect(
        (await harness.pool.query('select id from plane_workers where name=$1', [conflict])).rows
      ).toEqual([])
      await summary.getByRole('button', { name: 'Edit', exact: true }).click()
      await summary.getByRole('button', { name: 'Browse repositories' }).click()
      await summary.getByRole('combobox', { name: 'Authorized repository' }).click()
      await summary.getByRole('option', { name: 'octo/other' }).waitFor()
      await api(harness.consolePort, 'PUT', installPath, { ...installation, status: 'SUSPENDED' })
      expect((await api(harness.consolePort, 'GET', installPath + '/catalog')).status).toBe(409)
    } finally {
      await page.context().close()
    }
  }, 30_000)
})
