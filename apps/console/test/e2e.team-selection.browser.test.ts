// @vitest-environment node
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { chromium, type Browser, type Page } from 'playwright'
import { api, bootHarness, signedInContext, type Harness } from './harness.js'

const run =
  !!process.env.DATABASE_URL && existsSync(join(process.cwd(), '.output/public/index.html'))

describe.skipIf(!run)('workers team selection browser e2e', () => {
  let h: Harness
  let browser: Browser
  const suffix = Math.random().toString(16).slice(2, 7)
  const cell = `ts-${suffix}`
  const metricsCell = `tm-${suffix}`
  const teamA = `ta-${suffix}`
  const teamB = `tb-${suffix}`
  const firstWorker = `hello-${suffix}`
  const workerA = `shared-a-${suffix}`
  const workerB = `shared-b-${suffix}`

  async function ok<T = Record<string, unknown>>(method: string, path: string, body?: unknown) {
    const r = await api(h.consolePort, method, path, body)
    expect(r.status, `${method} ${path}: ${r.body?.error?.message}`).toBeLessThan(300)
    return r.body?.data as unknown as T
  }

  beforeAll(async () => {
    h = await bootHarness()
    browser = await chromium.launch()
    await ok('POST', '/api/v1/cells', { cellId: cell })
    await ok('POST', '/api/v1/cells', { cellId: metricsCell })
  }, 60_000)

  afterAll(async () => {
    await browser?.close()
    await h?.close()
  }, 60_000)

  async function openPage(path: string, team?: string, cellId = cell): Promise<Page> {
    const origin = `http://127.0.0.1:${h.consolePort}`
    const ctx = await signedInContext(browser, h.consolePort, { baseURL: origin })
    const cookies = [{ name: 'openflare-cell', value: cellId, url: origin }]
    if (team) cookies.push({ name: 'openflare-team', value: team, url: origin })
    await ctx.addCookies(cookies)
    const page = await ctx.newPage()
    page.on('pageerror', (err) => console.error('[pageerror]', String(err).slice(0, 200)))
    await page.goto(path, { waitUntil: 'domcontentloaded', timeout: 20_000 })
    await page.getByRole('main').first().waitFor()
    return page
  }

  const metricValue = (page: Page, label: string) =>
    page.locator('.card.met').filter({ hasText: label }).first().locator('.val')

  it('zero-team first run offers team creation and then creates a worker without an empty team hint', async () => {
    const page = await openPage('/workers')
    await page.locator('[data-test="create-first-team"]').waitFor()
    await page.locator('[data-test="workers-no-team"]').waitFor()
    expect(await page.getByRole('button', { name: 'Create worker', exact: true }).count()).toBe(0)

    await page.locator('[data-test="create-first-team"]').click()
    const teamDialog = page.getByRole('dialog', { name: 'Create team' })
    await teamDialog.getByRole('button', { name: 'Create team', exact: true }).click()
    await teamDialog.getByText('Enter a team name.').waitFor()
    await teamDialog.getByText('Invalid team ID.').waitFor()
    await teamDialog.getByLabel('Team name').fill('First Team')
    await teamDialog.getByLabel('Team ID').fill(teamA)
    await teamDialog.getByRole('button', { name: 'Create team', exact: true }).click()
    await teamDialog.waitFor({ state: 'detached', timeout: 20_000 })
    await expect.poll(() => page.getByLabel('Team').inputValue()).toBe(teamA)

    await page.getByRole('button', { name: 'Create worker', exact: true }).click()
    const workerDialog = page.getByRole('dialog', { name: 'Create worker' })
    await expect.poll(() => workerDialog.textContent()).toContain('team First Team')
    expect(await workerDialog.textContent()).not.toContain('in team  on cell')
    await workerDialog.getByPlaceholder('my-worker').fill(firstWorker)
    await workerDialog.getByRole('button', { name: 'Create and deploy' }).click()
    await workerDialog.waitFor({ state: 'detached', timeout: 20_000 })
    await page.getByRole('link', { name: firstWorker, exact: true }).waitFor()
    const detail = await api(
      h.consolePort,
      'GET',
      `/api/v1/cells/${cell}/teams/${teamA}/workers/${firstWorker}`
    )
    expect(detail.status).toBe(200)
    await page.context().close()
  }, 60_000)

  it('switching the header team scopes the workers list and aggregate metrics', async () => {
    await ok('POST', '/api/v1/teams', { teamId: teamB, name: 'Second Team' })
    const emptyPage = await openPage('/workers', teamA, metricsCell)
    await expect
      .poll(() => emptyPage.locator('tbody').textContent())
      .toContain('Team First Team has no workers')
    await emptyPage.context().close()

    await ok('POST', `/api/v1/cells/${metricsCell}/workers`, { teamId: teamA, name: workerA })
    for (let i = 0; i < 20; i++) {
      await ok('POST', `/api/v1/cells/${metricsCell}/workers`, {
        teamId: teamA,
        name: `fill-${suffix}-${i}`,
      })
    }
    await ok('POST', `/api/v1/cells/${metricsCell}/workers`, { teamId: teamB, name: workerB })
    const tsMs = Date.now()
    await h.pool.query(
      `insert into plane_logs (cell_id, worker_id, seq, ts_ms, kind, message, outcome, status)
       values
        ($1,$2,1,$4,'request','','ok',200),
        ($1,$3,1,$4,'request','','ok',200),
        ($1,$3,2,$4,'request','','ok',200)`,
      [metricsCell, `${teamA}:${workerA}`, `${teamB}:${workerB}`, tsMs]
    )

    const page = await openPage('/workers', teamA, metricsCell)
    await page.getByRole('link', { name: `fill-${suffix}-0`, exact: true }).waitFor()
    expect(await page.getByRole('link', { name: workerB, exact: true }).count()).toBe(0)
    await expect.poll(() => metricValue(page, 'Requests').textContent()).toBe('1')
    await page.getByRole('button', { name: 'Next', exact: true }).click()
    await page.getByRole('link', { name: workerA, exact: true }).waitFor()

    await page.getByLabel('Team').selectOption(teamB)
    await page.getByRole('link', { name: workerB, exact: true }).waitFor()
    expect(await page.getByRole('link', { name: workerA, exact: true }).count()).toBe(0)
    await expect.poll(() => metricValue(page, 'Requests').textContent()).toBe('2')
    await page.context().close()
  }, 60_000)
})
