// @vitest-environment node
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { chromium, type Browser, type BrowserContext, type Page } from 'playwright'
import { api, bootHarness, type Harness, signedInContext } from './harness.js'

const run =
  Boolean(process.env.DATABASE_URL) && existsSync(join(process.cwd(), '.output/public/index.html'))
const T = { timeout: 15_000 }

describe.skipIf(!run)('resource list filter browser e2e', () => {
  let h: Harness
  let browser: Browser
  const contexts: BrowserContext[] = []
  const sfx = Math.random().toString(16).slice(2, 8)
  const cellId = `lf-${sfx}`
  const team = `lf-team-${sfx}`
  const base = `/api/v1/cells/${cellId}`

  const names = {
    kv: { target: `flt-kv-target-${sfx}`, other: `flt-kv-other-${sfx}` },
    d1: { target: `flt-d1-target-${sfx}`, other: `flt-d1-other-${sfx}` },
    queues: { target: `flt-q-target-${sfx}`, other: `flt-q-other-${sfx}` },
    r2: { target: `flt-r2-target-${sfx}`, other: `flt-r2-other-${sfx}` },
    hyperdrive: { target: `flt-h-target-${sfx}`, other: `flt-h-other-${sfx}` },
  }
  const cases = [
    {
      kind: 'KV',
      list: '/kv',
      ...names.kv,
      detail: (url: URL) => url.pathname.startsWith('/kv/'),
    },
    {
      kind: 'D1',
      list: '/d1',
      ...names.d1,
      detail: (url: URL) => url.pathname === `/d1/${names.d1.target}`,
    },
    {
      kind: 'queues',
      list: '/queues',
      ...names.queues,
      detail: (url: URL) => url.pathname === `/queues/${names.queues.target}`,
    },
    {
      kind: 'R2',
      list: '/r2',
      ...names.r2,
      detail: (url: URL) => url.pathname === `/r2/${names.r2.target}/objects`,
    },
    {
      kind: 'Hyperdrive',
      list: '/hyperdrive',
      ...names.hyperdrive,
      detail: (url: URL) => url.pathname === `/hyperdrive/${names.hyperdrive.target}`,
    },
  ]

  beforeAll(async () => {
    h = await bootHarness()
    browser = await chromium.launch()
    const seed = async (path: string, body: unknown) => {
      const r = await api(h.consolePort, 'POST', path, body)
      expect(r.status, `${path}: ${r.body?.error?.message}`).toBeLessThan(300)
    }
    await seed('/api/v1/cells', { cellId })
    await seed('/api/v1/teams', { teamId: team, name: 'List filters' })
    await h.pool.query(
      "update plane_cells set capabilities=coalesce(capabilities,'{}'::jsonb)||$1::jsonb where cell_id=$2",
      [JSON.stringify({ d1: true, r2: true }), cellId]
    )
    for (const item of Object.values(names.kv)) {
      await seed(`${base}/kv/namespaces`, { teamId: team, title: item })
    }
    for (const item of Object.values(names.d1)) {
      await seed(`${base}/d1/databases`, { teamId: team, name: item })
    }
    for (const item of Object.values(names.queues)) {
      await seed(`${base}/queues`, { teamId: team, name: item })
    }
    for (const item of Object.values(names.r2)) {
      await seed(`${base}/r2/buckets`, { teamId: team, bucketName: item })
    }
    for (const item of Object.values(names.hyperdrive)) {
      await seed(`${base}/hyperdrive`, {
        teamId: team,
        name: item,
        origin: 'postgres://db.example.com:5432/shop',
      })
    }
  }, 60_000)

  afterAll(async () => {
    for (const c of contexts) await c.close().catch(() => undefined)
    await browser?.close()
    await h?.close()
  })

  async function openPage(path: string): Promise<Page> {
    const ctx = await signedInContext(browser, h.consolePort, {
      baseURL: `http://127.0.0.1:${h.consolePort}`,
    })
    contexts.push(ctx)
    await ctx.addCookies([
      { name: 'openflare-cell', value: cellId, url: `http://127.0.0.1:${h.consolePort}` },
      { name: 'openflare-team', value: team, url: `http://127.0.0.1:${h.consolePort}` },
    ])
    const page = await ctx.newPage()
    page.on('pageerror', (err) => console.error('[pageerror]', String(err).slice(0, 200)))
    await page.goto(path, { waitUntil: 'domcontentloaded', timeout: 20_000 })
    await page.getByRole('main').first().waitFor()
    return page
  }

  for (const item of cases) {
    it(`${item.kind} restores, navigates forward, and clears its saved filter`, async () => {
      const page = await openPage(item.list)
      const input = page.locator('input[type="search"]').first()
      // The list table is the page's first table; later panels (R2 S3 tokens)
      // render their own tables and must not count as resource rows.
      const list = page.locator('table').first()
      const rows = list.locator('tbody tr')
      const targetRows = list.locator('tbody tr', { hasText: item.target })
      const otherRows = list.locator('tbody tr', { hasText: item.other })
      await input.waitFor()
      await expect.poll(() => targetRows.count(), T).toBe(1)
      await expect.poll(() => otherRows.count(), T).toBe(1)
      await expect.poll(() => rows.count(), T).toBe(2)

      const historyBefore = await page.evaluate(() => history.length)
      await input.click()
      await input.pressSequentially('target', { delay: 20 })
      expect(await input.inputValue()).toBe('target')
      expect(await page.evaluate(() => history.length)).toBe(historyBefore)
      await expect.poll(() => rows.count(), T).toBe(1)
      expect(await targetRows.count()).toBe(1)
      expect(await otherRows.count()).toBe(0)

      await page.getByRole('link', { name: item.target, exact: true }).first().click()
      await page.waitForURL(item.detail, T)
      expect(await page.evaluate(() => history.length)).toBe(historyBefore + 1)

      await page.goBack()
      await page.waitForURL((url) => url.pathname === item.list, T)
      await expect.poll(() => input.inputValue(), T).toBe('target')
      await expect.poll(() => rows.count(), T).toBe(1)
      expect(await targetRows.count()).toBe(1)
      expect(await otherRows.count()).toBe(0)

      await page.goForward()
      await page.waitForURL(item.detail, T)
      await page.goBack()
      await page.waitForURL((url) => url.pathname === item.list, T)
      await expect.poll(() => input.inputValue(), T).toBe('target')

      const historyBeforeClear = await page.evaluate(() => history.length)
      await input.click()
      await input.press('End')
      for (let i = 0; i < 'target'.length; i++) await input.press('Backspace')
      expect(await input.inputValue()).toBe('')
      expect(await page.evaluate(() => history.length)).toBe(historyBeforeClear)
      await expect.poll(() => rows.count(), T).toBe(2)
      expect(await targetRows.count()).toBe(1)
      expect(await otherRows.count()).toBe(1)

      await page.getByRole('link', { name: item.target, exact: true }).first().click()
      await page.waitForURL(item.detail, T)
      await page.goBack()
      await page.waitForURL((url) => url.pathname === item.list, T)
      await expect.poll(() => input.inputValue(), T).toBe('')
      await expect.poll(() => rows.count(), T).toBe(2)
      expect(await targetRows.count()).toBe(1)
      expect(await otherRows.count()).toBe(1)
      await page.context().close()
    }, 60_000)
  }
})
