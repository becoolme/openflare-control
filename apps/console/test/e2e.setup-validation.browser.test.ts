// @vitest-environment node
/** Browser proof for the signed-out first-run setup form: the same generated
 *  assets and real plane as the other console e2e, no mocked DOM. */
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { chromium, type Browser } from 'playwright'
import { SETUP_TOKEN, bootHarness, type Harness } from './harness.js'

const run =
  !!process.env.DATABASE_URL && existsSync(join(process.cwd(), '.output/public/index.html'))

describe.skipIf(!run)('console browser e2e: setup field validation', () => {
  let browser: Browser
  let h: Harness

  beforeAll(async () => {
    h = await bootHarness(undefined, { firstRunSetup: true })
    browser = await chromium.launch()
  }, 60_000)

  afterAll(async () => {
    await browser?.close()
    await h?.close()
  }, 60_000)

  it('marks a password mismatch on both controls and focuses the first one', async () => {
    const ctx = await browser.newContext()
    try {
      const page = await ctx.newPage()
      page.on('pageerror', (err) => console.error('[pageerror]', String(err).slice(0, 200)))
      await page.goto(`http://127.0.0.1:${h.consolePort}/setup`, {
        waitUntil: 'domcontentloaded',
        timeout: 20_000,
      })
      await page.locator('[data-test="setup-token"]').waitFor({ timeout: 20_000 })
      await page.locator('input[name="token"]').fill(SETUP_TOKEN)
      await page.locator('[data-test="setup-token"] button[type="submit"]').click()

      await page.locator('[data-test="setup-owner"]').waitFor({ timeout: 20_000 })
      await page.locator('input[name="email"]').fill('owner@example.com')
      await page.locator('input[name="password"]').fill('Xq9$mzL!vT4^wry')
      await page.locator('input[name="confirm"]').fill('Xq9$mzL!vT4^wrx')
      await page.locator('[data-test="setup-owner"] button[type="submit"]').click()

      await page.waitForFunction(() => document.activeElement?.id === 'setup-password')
      for (const id of ['setup-password', 'setup-confirm']) {
        const input = page.locator(`#${id}`)
        await expect.poll(() => input.getAttribute('aria-invalid')).toBe('true')
        // the error comes first; a field hint, when there is one, stays described too
        expect((await input.getAttribute('aria-describedby'))?.split(' ')[0]).toBe(`${id}-error`)
        await expect
          .poll(() => page.locator(`#${id}-error`).innerText())
          .toBe('The passwords do not match.')
      }
    } finally {
      await ctx.close()
    }
  }, 60_000)
})
