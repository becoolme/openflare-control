// @vitest-environment node
/**
 * UI lint crawl: boots the real console, seeds one of each resource, then
 * walks every page reachable from the side nav (plus detail pages linked from
 * tables), opens each create/edit dialog, and runs the generic UI lint
 * (test/ui-lint) on every page and dialog: overflow, horizontal page scroll,
 * clipped text, accidental scrollbars, stacked boxes with no gap, off-theme
 * control colors, and text contrast (axe-core) — in both light and dark.
 *
 * Fails with a report of new findings. Fix the UI, mark the element with
 * `data-lint-ignore="<rule>"`, or add an entry to test/ui-lint/allowlist.ts.
 * Every page, dialog, inline form and popover is also linted
 *  - in zh-CN (switched in place), which adds the `untranslated` rule,
 *  - at a 768px viewport,
 *  - with each field focused once (the `focus-ring` rule).
 * UI_LINT_VARIANTS=base skips those passes for a quicker run; a comma list
 * (zh,narrow,focus,popover) picks some of them.
 *
 * Set UI_LINT_OUT=<dir> to also write report.txt and screenshots there.
 * Add UI_LINT_SHOTS=all to screenshot every page and dialog, not only
 * those with findings, for a visual review.
 * Add UI_LINT_BASELINE=<dir of an earlier UI_LINT_SHOTS=all run> to compare
 * every screenshot with it: diff.txt lists changed and new shots, most
 * changed first, and diff/ holds a highlighted copy of each.
 */
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { chromium, type Browser, type Page } from 'playwright'
import { api, bootHarness, signedInContext, type Harness } from './harness.js'
import { formatViolations, lintPage, violationKey, type Violation } from './ui-lint/index.js'
import { diffShots } from './ui-lint/shot-diff.js'
import { en } from '../app/locales/en.js'

const run =
  Boolean(process.env.DATABASE_URL) && existsSync(join(process.cwd(), '.output/public/index.html'))
const OUT = process.env.UI_LINT_OUT
const ALL_SHOTS = process.env.UI_LINT_SHOTS === 'all'
const BASELINE = process.env.UI_LINT_BASELINE
const VARIANTS = new Set(
  (process.env.UI_LINT_VARIANTS ?? 'zh,narrow,focus,popover').split(',').map((v) => v.trim())
)
const WIDE = { width: 1280, height: 860 }
const NARROW = { width: 768, height: 1024 }

/** Buttons that open a create/edit dialog or inline form. Destructive or
 * fire-and-forget actions (Delete, Deploy, Run…) are deliberately absent. */
// "+ Field" / "+ And" / "+ Or" grow condition builders such as the firewall rule form.
const OPENERS =
  /^\s*(\+\s*(Field|Condition|And|Or)\b|(\+\s*)?(Create|New|Add|Attach|Upload|Import|Bind|Invite|Generate|Connect|Register|Edit|Rename|Configure|Set|Change|Schedule|Query|Copy to|Move|Write|Put|Assign|Paste|Endpoints|Public access|Bulk|Back up|Registry|Scan|Install extension)\b)/i
const MAX_PAGES = 120

describe.skipIf(!run)('ui lint crawl', () => {
  let h: Harness
  let browser: Browser
  // Each boot gets its own database, so names can stay the same run to run
  // (screenshots of two runs then only differ where the UI did).
  const sfx = 'a1b2c3'
  const cellId = `ul-${sfx}`
  const team = `ult-${sfx}`
  const base = `/api/v1/cells/${cellId}`
  const found = new Map<string, Violation & { seen: number }>()
  const errors: string[] = []

  beforeAll(async () => {
    h = await bootHarness()
    browser = await chromium.launch()
    await api(h.consolePort, 'POST', '/api/v1/cells', { cellId })
    await api(h.consolePort, 'POST', '/api/v1/teams', { teamId: team, name: 'UI lint' })
    await h.pool.query(
      `update plane_cells set capabilities=coalesce(capabilities,'{}'::jsonb)||$1::jsonb where cell_id=$2`,
      [
        JSON.stringify({
          d1: true,
          browser: true,
          containers: true,
          standaloneContainers: true,
          r2: true,
          workflows: true,
          storagePurge: true,
        }),
        cellId,
      ]
    )
    const teamBase = `${base}/teams/${team}`
    await api(h.consolePort, 'POST', base + '/kv/namespaces', { teamId: team, title: 'lint-kv' })
    // Long names: tables, titles and breadcrumbs must wrap or truncate them.
    await api(h.consolePort, 'POST', base + '/kv/namespaces', {
      teamId: team,
      title: 'lint-kv-session-cache-for-the-checkout-service-in-eu-west-production',
    })
    await api(h.consolePort, 'POST', `${base}/workers`, {
      teamId: team,
      name: 'lint-checkout-service-webhook-forwarder-eu-west-prod',
    })
    await api(h.consolePort, 'POST', base + '/d1/databases', { teamId: team, name: 'lint-d1' })
    await api(h.consolePort, 'POST', `${base}/workers`, { teamId: team, name: 'lint-w' })
    await api(h.consolePort, 'POST', `${teamBase}/workers/lint-w/deploy-source`, {
      modules: [
        {
          name: 'main.js',
          type: 'esModule',
          text: 'export default{fetch(){return new Response("ok")}}',
        },
      ],
    })
    await api(h.consolePort, 'POST', `${base}/r2/buckets`, { teamId: team, bucketName: 'lint-b' })
    await api(h.consolePort, 'POST', `${base}/queues`, { teamId: team, name: 'lint-q' })
    await api(h.consolePort, 'POST', `${base}/hyperdrive`, {
      teamId: team,
      name: 'lint-h',
      origin: 'postgres://db.example.com:5432/shop',
    })
    // Alerts: one custom rule plus firing/resolved alerts, so the alerts page
    // and the firing-alert banner (on every page) render with real content.
    const rule = await api(h.consolePort, 'POST', '/api/v1/metrics/alert-rules', {
      name: 'Lint memory high',
      teamId: team,
      bucket: 'container',
      metric: 'memory_bytes',
      denominatorMetric: 'memory_max_bytes',
      groupBy: ['container_id', 'instance'],
      comparison: 'gt',
      threshold: 0.9,
      forMs: 600_000,
    })
    const ruleId = (rule.body as unknown as { data: { rule: { ruleId: string } } }).data.rule.ruleId
    await h.pool.query(
      `insert into plane_metric_alerts (rule, subject, team_id, state, started_at, detail) values
         ($1, 'container_id=lint-web-${sfx},instance=cell-a/i-0123456789abcdef', $2, 'firing', now() - interval '1 hour', $3::jsonb),
         ('disk_full', 'host:${cellId}/node-a:/var/lib/openflare', null, 'resolved', now() - interval '1 day', '{"ratio":0.93,"threshold":0.9}')
       on conflict do nothing`,
      [
        `user:${ruleId}`,
        team,
        JSON.stringify({
          ruleName: 'Lint memory high',
          denominatorMetric: 'memory_max_bytes',
          value: 0.97,
          threshold: 0.9,
        }),
      ]
    )
    if (OUT) mkdirSync(OUT, { recursive: true })
  }, 120_000)

  afterAll(async () => {
    await browser?.close()
    await h?.close?.()
  })

  const url = (path: string) => `http://127.0.0.1:${h.consolePort}${path}`

  async function openPage(path: string) {
    const ctx = await signedInContext(browser, h.consolePort, {
      viewport: WIDE,
      colorScheme: 'light',
    })
    // No updater runs in the test plane, which disables "Install extension";
    // answer for it so the install dialog is opened and linted too.
    await ctx.route('**/api/update/extensions', (route) =>
      route.request().method() === 'GET'
        ? route.fulfill({
            status: 200,
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ data: { extensions: [], job: null } }),
          })
        : route.continue()
    )
    const page = await ctx.newPage()
    await page.goto(url(path), { waitUntil: 'domcontentloaded' })
    await page.getByRole('main').first().waitFor()
    await settle(page)
    return page
  }

  /** Wait for data to load and transitions to finish. */
  async function settle(page: Page) {
    await page.waitForLoadState('networkidle', { timeout: 5000 }).catch(() => undefined)
    await page.waitForTimeout(400)
  }

  /** Lint in the light theme, then flip the same page to dark and lint again. */
  async function lintThemes(page: Page, opts: Parameters<typeof lintPage>[1]) {
    const setTheme = (t: string) =>
      page.evaluate((t) => {
        document.documentElement.dataset.theme = t
      }, t)
    const light = await lintPage(page, opts)
    await setTheme('dark')
    const dark = await lintPage(page, {
      ...opts,
      where: `${opts.where} [dark]`,
      config: { ...opts.config, focus: false },
    })
    await setTheme('light')
    return [...light, ...dark]
  }

  /** Switch the UI language in place (the console follows the storage event
   * a language change in another tab fires), so open dialogs stay open. */
  // The console's English catalog, for telling an untranslated string from one
  // translated before the language switch. Placeholders split it into pieces.
  const knownEnglish = Object.values(en)
    .join('\n')
    .replace(/\{[^}]+\}/g, '\n')
    .toLowerCase()

  /** File name for a shot. Generated ids in the URL are dropped so the same
   * page has the same name run to run (for the baseline diff). */
  const shotFile = (shot: string) =>
    shot.replace(/([?&]id=)[0-9a-f]{12,}/g, '$1').replace(/\W+/g, '_')

  async function setLocale(page: Page, locale: string) {
    await page.evaluate(
      ([locale, known]) => {
        ;(window as unknown as Record<string, unknown>).__uiLintEnglish = known
        localStorage.setItem('openflare-locale', locale)
        window.dispatchEvent(
          new StorageEvent('storage', { key: 'openflare-locale', newValue: locale })
        )
      },
      [locale, knownEnglish] as const
    )
    await page.waitForTimeout(300)
  }

  /** Lint what is on screen now (a page, dialog or open form) in every pass:
   * both themes, field focus, zh-CN and the narrow viewport. */
  async function lintState(
    page: Page,
    where: string,
    opts: { root?: string; contrast?: boolean } = {}
  ) {
    const focus = VARIANTS.has('focus')
    await record(page, await lintThemes(page, { where, ...opts, config: { focus } }), where)
    if (VARIANTS.has('zh')) {
      await setLocale(page, 'zh-CN')
      const zw = `${where} [zh-CN]`
      await record(
        page,
        await lintPage(page, {
          where: zw,
          root: opts.root,
          contrast: false,
          config: { locale: 'zh-CN' },
        }),
        zw
      )
      await setLocale(page, 'en')
    }
    if (VARIANTS.has('narrow')) {
      await page.setViewportSize(NARROW)
      await page.waitForTimeout(300)
      const nw = `${where} [768px]`
      await record(page, await lintPage(page, { where: nw, root: opts.root, contrast: false }), nw)
      await page.setViewportSize(WIDE)
      await page.waitForTimeout(200)
    }
  }

  /** Open each menu, listbox or disclosure button in main once and lint what it shows. */
  async function lintPopovers(page: Page, path: string) {
    if (!VARIANTS.has('popover')) return
    const triggers = page.locator(
      'main button[aria-haspopup]:not([aria-haspopup="false"]), main [role="combobox"][aria-expanded="false"]'
    )
    const tried = new Set<string>()
    for (let i = 0; i < Math.min(await triggers.count(), 12); i++) {
      const t = triggers.nth(i)
      if (!(await t.isVisible().catch(() => false)) || (await t.isDisabled().catch(() => true)))
        continue
      const name = (
        (await t.getAttribute('aria-label').catch(() => '')) ||
        (await t.innerText().catch(() => '')) ||
        `#${i}`
      )
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 40)
      if (tried.has(name)) continue
      tried.add(name)
      await t.click({ timeout: 3000 }).catch(() => undefined)
      await page.waitForTimeout(250)
      if (new URL(page.url()).pathname !== path.split('?')[0]) {
        await page.goto(url(path), { waitUntil: 'domcontentloaded' })
        await settle(page)
        continue
      }
      const pop = page
        .locator('[role="menu"]:visible, [role="listbox"]:visible, .popover:visible')
        .last()
      const root = (await pop.isVisible().catch(() => false)) ? '[data-lint-root]' : undefined
      if (root) await pop.evaluate((el) => el.setAttribute('data-lint-root', ''))
      await lintState(page, `${path} menu "${name}"`, { root, contrast: !!root })
      if (root)
        await pop.evaluate((el) => el.removeAttribute('data-lint-root')).catch(() => undefined)
      await page.keyboard.press('Escape')
      await page.waitForTimeout(150)
    }
  }

  async function record(page: Page, vs: Violation[], shot: string) {
    let fresh = false
    for (const v of vs) {
      const k = violationKey(v)
      const prev = found.get(k)
      if (prev) prev.seen++
      else {
        found.set(k, { ...v, seen: 1 })
        fresh = true
      }
    }
    if ((fresh || ALL_SHOTS) && OUT)
      await page.screenshot({
        path: join(OUT, `${shotFile(shot)}.png`),
        fullPage: ALL_SHOTS,
        animations: 'disabled',
        caret: 'hide',
      })
  }

  /** Internal links worth visiting from this page: nav, settings menu, and
   * the first couple of links per table/list (detail pages). */
  async function discover(page: Page): Promise<string[]> {
    const settings = page.locator('nav [aria-haspopup="menu"]').first()
    if (await settings.isVisible().catch(() => false)) {
      await settings.click().catch(() => undefined)
      await page.waitForTimeout(150)
    }
    const hrefs = await page.evaluate(() => {
      const keep = (a: Element) => a.getAttribute('href') || ''
      const nav = [
        ...document.querySelectorAll('nav a[href^="/"], [role="menu"] a[href^="/"]'),
      ].map(keep)
      const main = document.querySelector('main')
      const tables = main ? [...main.querySelectorAll('table, ul, ol, .list')] : []
      const rows = tables.flatMap((t) =>
        [...t.querySelectorAll('a[href^="/"]')].slice(0, 2).map(keep)
      )
      const other = main ? [...main.querySelectorAll(':scope a[href^="/"]')].map(keep) : []
      return [...nav, ...rows, ...other]
    })
    await page.keyboard.press('Escape')
    return hrefs.filter((href) => !/^\/(api|_nuxt|logout)\b/.test(href) && !/\.\w{2,4}$/.test(href))
  }

  let paletteDone = false
  async function lintRoute(path: string): Promise<string[]> {
    const page = await openPage(path)
    try {
      await lintState(page, path)
      // Collapsed panels (e.g. Settings > Step-up) hide whole forms: open them all and lint again.
      const closed = page.locator('main details:not([open])')
      if (await closed.count()) {
        await closed.evaluateAll((ds) => ds.forEach((d) => ((d as HTMLDetailsElement).open = true)))
        await settle(page)
        await lintState(page, `${path} with panels open`, { contrast: false })
      }
      const buttons = page.locator('main button, main a.btn')
      const tried = new Set<string>()
      for (let i = 0; i < (await buttons.count()); i++) {
        const b = buttons.nth(i)
        if (!(await b.isVisible().catch(() => false)) || (await b.isDisabled().catch(() => true)))
          continue
        const name = ((await b.innerText().catch(() => '')) || '').replace(/\s+/g, ' ').trim()
        if (!OPENERS.test(name) || tried.has(name)) continue
        tried.add(name)
        await b.click({ timeout: 3000 }).catch(() => undefined)
        const dlg = page.locator('[role="dialog"]:visible, [role="alertdialog"]:visible').last()
        if (await dlg.isVisible({ timeout: 1500 }).catch(() => false)) {
          await page.waitForTimeout(350)
          await dlg.evaluate((el) => el.setAttribute('data-lint-root', ''))
          await lintState(page, `${path} dialog "${name}"`, { root: '[data-lint-root]' })
          await page.keyboard.press('Escape')
          await page.waitForTimeout(250)
          if (await dlg.isVisible().catch(() => false)) {
            await page.goto(url(path), { waitUntil: 'domcontentloaded' })
            await settle(page)
          }
        } else if (new URL(page.url()).pathname !== path.split('?')[0]) {
          await page.goto(url(path), { waitUntil: 'domcontentloaded' })
          await settle(page)
        } else {
          // Inline form expanded in place.
          await settle(page)
          await lintState(page, `${path} after "${name}"`, { contrast: false })
          // The expansion can add or hide buttons before index i (e.g. "+ Condition"
          // replaces "+ New rule"); rescan from the start, `tried` skips repeats.
          i = -1
        }
      }
      // The command palette (top bar search) is the same on every page: lint it once.
      if (!paletteDone) {
        paletteDone = true
        await page.locator('button.search').first().click({ timeout: 3000 })
        const pal = page.locator('[role="dialog"]:visible').last()
        await pal.waitFor({ timeout: 3000 })
        await page.waitForTimeout(250)
        await pal.evaluate((el) => el.setAttribute('data-lint-root', ''))
        await lintState(page, `${path} command palette`, { root: '[data-lint-root]' })
        await page.keyboard.press('Escape')
      }
      await lintPopovers(page, path)
      return await discover(page)
    } finally {
      await page.context().close()
    }
  }

  /** The signed-out sign-in page, with the passkey sign-in button and then
   * with an error under it. The autofill offer is turned off so the button
   * stays up whether or not this plane has a passkey relying party. */
  async function lintSignIn() {
    const ctx = await browser.newContext({ viewport: WIDE, colorScheme: 'light' })
    await ctx.addInitScript(() => {
      const pkc = (window as unknown as { PublicKeyCredential?: Record<string, unknown> })
        .PublicKeyCredential
      if (pkc) pkc.isConditionalMediationAvailable = async () => false
    })
    await ctx.route('**/api/v1/auth/passkey/options', (route) =>
      route.fulfill({
        status: 429,
        headers: { 'content-type': 'application/json', 'retry-after': '30' },
        body: JSON.stringify({ data: null, error: { code: 'OF_RATE_LIMITED' } }),
      })
    )
    const page = await ctx.newPage()
    try {
      await page.goto(url('/sign-in'), { waitUntil: 'domcontentloaded' })
      const button = page.locator('[data-test="passkey-sign-in"]')
      await button.waitFor()
      await settle(page)
      await lintState(page, '/sign-in')
      await button.click()
      await page.getByRole('alert').waitFor()
      await lintState(page, '/sign-in passkey error')
    } finally {
      await ctx.close()
    }
  }

  it('finds no UI lint violations on any page or dialog', async () => {
    const queue = ['/workers']
    const visited = new Set<string>()
    try {
      await lintSignIn()
      visited.add('/sign-in')
    } catch (e) {
      errors.push(`/sign-in: ${String(e).split('\n')[0].slice(0, 160)}`)
    }
    while (queue.length && visited.size < MAX_PAGES) {
      const path = queue.shift()!
      const key = path.split('#')[0]
      if (visited.has(key)) continue
      visited.add(key)
      try {
        for (const next of await lintRoute(key)) if (!visited.has(next)) queue.push(next)
      } catch (e) {
        errors.push(`${key}: ${String(e).split('\n')[0].slice(0, 160)}`)
      }
    }
    const list = [...found.values()]
    const report =
      `UI lint: ${visited.size} pages, ${list.length} distinct findings\n` +
      formatViolations(
        list.map((v) => (v.seen > 1 ? { ...v, where: `${v.where} (+${v.seen - 1} more)` } : v))
      ) +
      (errors.length ? `\n\n[crawl errors]\n  ${errors.join('\n  ')}` : '')
    if (OUT) writeFileSync(join(OUT, 'report.txt'), report)
    console.log(report)
    if (OUT && BASELINE) console.log(await diffShots(browser, BASELINE, OUT))
    expect(visited.size).toBeGreaterThan(15)
    expect(list, report).toEqual([])
  }, 1_800_000)
})
