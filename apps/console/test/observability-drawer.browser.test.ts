// @vitest-environment node
/**
 * Browser e2e for the observability invocation drawer: a request row opens a
 * side panel with the request summary, client and geo details, the agent
 * headers, the script version and the full log timeline; Escape closes it and
 * the selection lives in the URL so a copied link reopens the same drawer.
 * Real plane + real console server + real Chromium.
 */
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { chromium, type Browser, type Page } from 'playwright'
import { api, bootHarness, type Harness, signedInContext } from './harness.js'

const run =
  !!process.env.DATABASE_URL && existsSync(join(process.cwd(), '.output/public/index.html'))

describe.skipIf(!run)('observability invocation drawer browser e2e', { timeout: 30_000 }, () => {
  let h: Harness
  let browser: Browser
  const suffix = Math.random().toString(16).slice(2, 8)
  const cell = `obc-${suffix}`
  const team = `obt-${suffix}`
  const worker = `obw-${suffix}`
  const workerId = `${team}:${worker}`
  const invocationId = `inv-${suffix}-1`

  const ok = async (method: string, path: string, body?: unknown) => {
    const res = await api(h.consolePort, method, path, body)
    if (res.status >= 300)
      throw new Error(`${method} ${path} -> ${res.status} ${JSON.stringify(res.body)}`)
    return res
  }

  beforeAll(async () => {
    h = await bootHarness()
    browser = await chromium.launch()
    await ok('POST', '/api/v1/cells', { cellId: cell })
    await ok('POST', '/api/v1/teams', { teamId: team, name: team })
    await ok('POST', `/api/v1/cells/${cell}/workers`, { teamId: team, name: worker })
    const issued = await ok('POST', `/api/v1/cells/${cell}/token`, {})
    const cellToken = (issued.body as { data: { token: string } }).data.token
    const address = h.planeServer.address()
    if (!address || typeof address === 'string') throw new Error('plane is not listening')
    const planeOrigin = `http://127.0.0.1:${address.port}`
    const records = await fetch(`${planeOrigin}/api/internal/clusters/${cell}/of/logs`, {
      method: 'POST',
      headers: { authorization: `Bearer ${cellToken}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        podId: 'drawer-e2e',
        bootId: 'drawer-boot',
        records: [
          {
            workerId,
            seq: 1,
            tsMs: Date.now() - 50,
            level: 'info',
            kind: 'request',
            message: 'GET /checkout',
            outcome: 'ok',
            status: 200,
            invocationId,
            meta: {
              trigger: 'http',
              method: 'GET',
              url: 'https://shop.example.test/checkout?token=secret&size=2',
              cpuMs: 3,
              wallMs: 12,
              scriptVersion: 'v9',
              clientIp: '203.0.113.9',
              geo: { country: 'DE', city: 'Berlin', asn: 64500 },
              headers: {
                'user-agent': 'browser/1.0',
                referer: 'https://example.test/cart',
                'content-type': 'text/html',
                authorization: 'must-not-appear',
              },
            },
          },
          {
            workerId,
            seq: 2,
            tsMs: Date.now() - 20,
            level: 'error',
            kind: 'exception',
            message: 'checkout failed',
            outcome: 'exception',
            status: 502,
            invocationId,
            meta: {
              requestBody: {
                contentType: 'application/json',
                size: 45,
                truncated: false,
                captured: true,
                masked: {},
                body: JSON.stringify({ user: 'amy', password: 'planted-secret' }),
              },
            },
          },
        ],
      }),
    })
    if (records.status !== 200)
      throw new Error(`log ingest -> ${records.status} ${await records.text()}`)
  }, 60_000)

  afterAll(async () => {
    await browser?.close()
    await h?.close()
  })

  async function openPage(path: string): Promise<Page> {
    const ctx = await signedInContext(browser, h.consolePort, {
      baseURL: `http://127.0.0.1:${h.consolePort}`,
    })
    const page = await ctx.newPage()
    await page.goto(path, { waitUntil: 'domcontentloaded' })
    return page
  }

  function drawer(page: Page) {
    return page.locator('[aria-label="Invocation detail"]')
  }

  // The log list renders once from the URL filters and again when the team
  // scope resolves; a click on the first render's row can land on a row that
  // is being replaced and open nothing. Click again until the drawer opens.
  async function openDrawerFromFirstRow(page: Page) {
    for (let attempt = 1; ; attempt++) {
      await page.locator('tbody tr').first().click()
      try {
        await drawer(page).waitFor({ state: 'visible', timeout: 3_000 })
        return
      } catch (err) {
        if (attempt >= 4) throw err
      }
    }
  }

  it('opens from a request row with the summary, geo, headers, version and timeline', async () => {
    const page = await openPage(`/observability/logs?workers=${encodeURIComponent(workerId)}`)
    await expect
      .poll(async () => page.locator('tbody tr').count(), { timeout: 10_000 })
      .toBeGreaterThan(0)
    await openDrawerFromFirstRow(page)
    // The drawer opens before the invocation detail request settles; read it
    // once the timeline has rendered instead of the Loading placeholder.
    await drawer(page).getByText('checkout failed').waitFor()

    const text = await drawer(page).innerText()
    expect(text).toContain('GET')
    expect(text).toContain('/checkout')
    expect(text).toContain('502')
    expect(text).toContain('12 ms')
    expect(text).toContain('203.0.113.9')
    expect(text).toContain('DE · Berlin')
    expect(text).toContain('AS64500')
    expect(text).toContain('browser/1.0')
    expect(text).toContain('https://example.test/cart')
    expect(text).toContain('v9')
    expect(text).toContain('checkout failed')
    // The captured body arrived with its password unmasked; the plane
    // re-masks it at ingest, so only the redacted marker reaches the drawer.
    // The section title is upper-cased by CSS, so innerText can't match it
    // verbatim; look the section up by its accessible name instead.
    expect(await drawer(page).getByRole('region', { name: 'Request body' }).count()).toBe(1)
    expect(text).toContain('1 value masked (password)')
    expect(text).toContain('[REDACTED]')
    expect(text).not.toContain('planted-secret')
    expect(text).not.toContain('must-not-appear')
    await expect.poll(() => new URL(page.url()).searchParams.get('invocation')).toBe(invocationId)
  })

  it('closes on Escape and reopens from a direct link', async () => {
    const page = await openPage(`/observability/logs?workers=${encodeURIComponent(workerId)}`)
    await page.locator('tbody tr').first().waitFor({ timeout: 10_000 })
    await openDrawerFromFirstRow(page)
    await page.keyboard.press('Escape')
    await drawer(page).waitFor({ state: 'hidden' })
    await expect.poll(() => new URL(page.url()).searchParams.get('invocation')).toBeNull()

    const linked = await openPage(
      `/observability/logs?workers=${encodeURIComponent(workerId)}&invocation=${encodeURIComponent(invocationId)}`
    )
    await drawer(linked).waitFor({ state: 'visible' })
    // Same as above: wait past the Loading placeholder for the detail.
    await drawer(linked).getByText('checkout failed').waitFor()
    expect(await drawer(linked).innerText()).toContain('checkout failed')
  })
})
