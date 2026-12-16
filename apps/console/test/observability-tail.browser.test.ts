// @vitest-environment node
/**
 * Browser e2e for live-tail stream failure and recovery: Chromium closes the
 * native EventSource for terminal HTTP errors while a transient interruption
 * retries and reopens, and the page must describe each state honestly. Real
 * plane + real console server + real Chromium.
 */
import { existsSync } from 'node:fs'
import { createServer, type ServerResponse } from 'node:http'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { chromium, type Browser } from 'playwright'
import { bootHarness, signedInContext, type Harness } from './harness.js'

const run =
  !!process.env.DATABASE_URL && existsSync(join(process.cwd(), '.output/public/index.html'))

describe.skipIf(!run)('live tail stream browser e2e', { timeout: 45_000 }, () => {
  let h: Harness
  let browser: Browser

  beforeAll(async () => {
    h = await bootHarness()
    browser = await chromium.launch()
  }, 60_000)

  afterAll(async () => {
    await browser?.close()
    await h?.close()
  })

  async function openTailPage() {
    const ctx = await signedInContext(browser, h.consolePort, {
      baseURL: `http://127.0.0.1:${h.consolePort}`,
    })
    await ctx.addInitScript(() => {
      const Native = window.EventSource
      const instances: EventSource[] = []
      Object.defineProperty(window, '__tailEventSources', {
        configurable: true,
        value: instances,
      })
      const Wrapped = function (url: string | URL, init?: EventSourceInit) {
        const source = new Native(url, init)
        instances.push(source)
        return source
      } as unknown as typeof EventSource
      Object.setPrototypeOf(Wrapped, Native)
      Wrapped.prototype = Native.prototype
      window.EventSource = Wrapped
    })
    const page = await ctx.newPage()
    const sourceStates = () =>
      page.evaluate(() => {
        const sources = (window as unknown as { __tailEventSources?: EventSource[] })
          .__tailEventSources
        return (sources ?? []).map((source) => source.readyState)
      })
    return { ctx, page, sourceStates }
  }

  it.each([403, 503])(
    'shows a persistent stopped state for terminal HTTP %d responses',
    async (status) => {
      const { ctx, page, sourceStates } = await openTailPage()
      let requests = 0
      await page.route('**/api/v1/observability/tail**', async (route) => {
        requests += 1
        await route.fulfill({
          status,
          contentType: 'application/json',
          body: JSON.stringify({ error: { message: `terminal ${status}` } }),
        })
      })

      await page.goto('/observability/tail', { waitUntil: 'domcontentloaded' })
      await page.getByTestId('tail-error').waitFor()
      await expect.poll(sourceStates).toEqual([2])
      expect(requests).toBe(1)
      expect(await page.getByTestId('tail-connection-badge').textContent()).toBe('stopped')
      expect(await page.getByTestId('tail-error').textContent()).toBe(
        'Live tail stopped. Select Reconnect to start a new stream.'
      )
      expect(await page.getByTestId('tail-empty').textContent()).toBe(
        'Live tail is stopped. Select Reconnect to start a new stream.'
      )
      expect(await page.getByText('Waiting for matching log records…').count()).toBe(0)
      expect(await page.getByTestId('tail-connection-status').textContent()).toBe(
        'Live tail stopped. Select Reconnect to start a new stream.'
      )

      await page.waitForTimeout(1_200)
      expect(requests).toBe(1)
      expect(await sourceStates()).toEqual([2])

      await page.getByRole('button', { name: 'Reconnect' }).click()
      await expect.poll(async () => (await sourceStates()).length).toBe(2)
      await expect.poll(sourceStates).toEqual([2, 2])
      expect(requests).toBe(2)
      expect(await page.getByTestId('tail-connection-badge').textContent()).toBe('stopped')
      expect(await page.getByTestId('tail-error').textContent()).toBe(
        'Live tail stopped. Select Reconnect to start a new stream.'
      )

      await page.waitForTimeout(500)
      expect(requests).toBe(2)
      expect(await sourceStates()).toEqual([2, 2])
      await ctx.close()
    }
  )

  it('recovers a transient interruption on the same source and clears the error on open', async () => {
    const { ctx, page, sourceStates } = await openTailPage()
    let releaseRetry!: () => void
    const retryGate = new Promise<void>((resolve) => {
      releaseRetry = resolve
    })
    const sseHeaders = {
      'access-control-allow-origin': '*',
      'cache-control': 'no-store',
      'content-type': 'text/event-stream; charset=utf-8',
    }
    let firstResponse: ServerResponse | undefined
    let sseRequests = 0
    const sseServer = createServer((_req, res) => {
      sseRequests += 1
      if (sseRequests === 1) {
        firstResponse = res
        res.writeHead(200, sseHeaders)
        res.write('retry: 100\n\n: connected\n\n')
        return
      }
      void retryGate.then(() => {
        res.writeHead(200, sseHeaders)
        res.write(': connected\n\n')
      })
    })
    await new Promise<void>((resolve) => sseServer.listen(0, '127.0.0.1', resolve))
    const address = sseServer.address()
    if (!address || typeof address === 'string') throw new Error('SSE test server is not listening')

    try {
      let requests = 0
      await page.route('**/api/v1/observability/tail**', async (route) => {
        requests += 1
        await route.continue({ url: `http://127.0.0.1:${address.port}/tail` })
      })

      await page.goto('/observability/tail', { waitUntil: 'domcontentloaded' })
      await expect.poll(sourceStates).toEqual([1])
      expect(await page.getByTestId('tail-connection-badge').textContent()).toBe('connected')

      firstResponse!.end()
      await page.getByTestId('tail-error').waitFor()
      await expect.poll(async () => requests).toBe(2)
      await expect.poll(sourceStates).toEqual([0])
      expect(await page.getByTestId('tail-connection-badge').textContent()).toBe('retrying')
      expect(await page.getByTestId('tail-error').textContent()).toBe(
        'Connection interrupted; the browser will retry automatically.'
      )
      expect(await page.getByTestId('tail-empty').textContent()).toBe(
        'Connection interrupted; waiting for the browser to reconnect…'
      )

      releaseRetry()
      await page.getByTestId('tail-error').waitFor({ state: 'detached' })
      await expect.poll(sourceStates).toEqual([1])
      expect(requests).toBe(2)
      expect(await page.getByTestId('tail-connection-badge').textContent()).toBe('connected')
      expect(await page.getByTestId('tail-empty').textContent()).toBe(
        'Waiting for matching log records…'
      )
    } finally {
      await ctx.close()
      await new Promise<void>((resolve) => sseServer.close(() => resolve()))
    }
  })
})
