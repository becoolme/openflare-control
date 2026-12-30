// @vitest-environment node
/**
 * Browser e2e for two-factor sign-in: enroll an authenticator app from
 * Settings, sign out, sign in again with a TOTP code, then with a recovery
 * code. Real plane + real console server + real Chromium; the test computes
 * the codes the way an authenticator app would.
 */
import { existsSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { chromium, type Browser, type Page } from 'playwright'
import { PASSWORD, bootHarness, type Harness, signedInContext } from './harness.js'
// @ts-expect-error -- plane has no exported types entrypoint for its src
import { base32Decode, hotp, totpStep } from '../../plane/src/mfa/totp.js'

// The default expect.poll budget is 1 s. The first poll after a navigation
// also waits for hydration, the auth refresh and the MFA status request, which
// a loaded CI runner can take longer than that to finish.
const POLL = { timeout: 10_000 }

const run =
  !!process.env.DATABASE_URL && existsSync(join(process.cwd(), '.output/public/index.html'))

describe.skipIf(!run)('console two-factor sign-in browser e2e', { timeout: 60_000 }, () => {
  let h: Harness
  let browser: Browser
  let origin = ''

  beforeAll(async () => {
    h = await bootHarness()
    origin = `http://127.0.0.1:${h.consolePort}`
    browser = await chromium.launch()
  }, 60_000)

  afterAll(async () => {
    await browser?.close()
    await h?.close()
  })

  /** The current code, as the app shows it. A step is accepted once, so the
   *  stored last step is cleared first (the test does not wait 30 s). */
  async function currentCode(secret: string): Promise<string> {
    await h.pool.query("update plane_mfa_totp set last_step=null where principal_kind='admin'")
    return hotp(base32Decode(secret), totpStep(Date.now())) as string
  }

  async function signInWithPassword(page: Page) {
    await page.goto(origin + '/sign-in', { waitUntil: 'domcontentloaded' })
    await page.getByLabel('Login').fill('admin')
    await page.getByLabel('Password').fill(PASSWORD)
    await page.getByRole('button', { name: 'Sign in', exact: true }).click()
    await expect
      .poll(() => page.getByRole('heading', { name: 'Two-factor authentication' }).count(), POLL)
      .toBe(1)
  }

  async function signOut(page: Page) {
    await page.locator('[data-test="sign-out"]').click()
    await page.waitForURL((url) => url.pathname === '/sign-in')
  }

  it('offers the missing console origin as a line to copy', async () => {
    const local = origin.replace('127.0.0.1', 'localhost')
    const ctx = await browser.newContext({ permissions: ['clipboard-read', 'clipboard-write'] })
    const page = await ctx.newPage()
    try {
      await page.goto(local + '/sign-in', { waitUntil: 'domcontentloaded' })
      await page.getByLabel('Login').fill('admin')
      await page.getByLabel('Password').fill(PASSWORD)
      await page.getByRole('button', { name: 'Sign in', exact: true }).click()
      await page.waitForURL((url) => url.pathname !== '/sign-in')
      await page.goto(local + '/settings', { waitUntil: 'domcontentloaded' })
      const panel = page.locator('[data-test="security-two-factor"]')
      const line = `CONSOLE_PUBLIC_ORIGIN=${local}`
      await expect
        .poll(() => panel.locator('[data-test="passkey-setup-line"]').textContent(), POLL)
        .toBe(line)
      if (process.env.MFA_SHOT) await panel.screenshot({ path: process.env.MFA_SHOT })
      await panel.locator('[data-operator-admin-details] summary').click()
      await panel.locator('[data-test="passkey-setup-copy"]').click()
      await expect.poll(() => page.evaluate(() => navigator.clipboard.readText()), POLL).toBe(line)
    } finally {
      await ctx.close()
    }
  })

  it('enrolls TOTP, then signs in with a TOTP code and with a recovery code', async () => {
    const ctx = await signedInContext(browser, h.consolePort)
    const page = await ctx.newPage()
    try {
      // --- enroll from Settings
      await page.goto(origin + '/settings', { waitUntil: 'domcontentloaded' })
      const panel = page.locator('[data-test="security-two-factor"]')
      await expect
        .poll(() => panel.locator('[data-test="mfa-status"]').textContent(), POLL)
        .toContain('Off')
      // No CONSOLE_PUBLIC_ORIGIN on this plane: passkeys are off, and Settings
      // says why. An IP address cannot hold passkeys, so there is no line to copy.
      await expect
        .poll(() => panel.locator('[data-test="passkey-unavailable"]').textContent(), POLL)
        .toContain('CONSOLE_PUBLIC_ORIGIN')
      expect(await panel.locator('[data-test="passkey-setup-line"]').count()).toBe(0)
      expect(await panel.getByRole('button', { name: 'Add passkey' }).count()).toBe(0)
      await panel.getByRole('button', { name: 'Set up authenticator app' }).click()
      // Setting up asks for the sign-in password again.
      await panel.getByLabel('Current password').fill(PASSWORD + '-wrong')
      await panel.getByRole('button', { name: 'Continue' }).click()
      await expect.poll(() => panel.getByRole('alert').textContent(), POLL).toContain('incorrect')
      await panel.getByLabel('Current password').fill(PASSWORD)
      await panel.getByRole('button', { name: 'Continue' }).click()
      const qr = panel.getByRole('img', { name: 'QR code for your authenticator app' })
      await qr.waitFor()
      expect(await qr.getAttribute('src')).toMatch(/^data:image\/svg\+xml/)
      const secret = (await panel.locator('[data-test="mfa-secret"]').textContent())!.replace(
        /\s+/g,
        ''
      )
      expect(secret).toMatch(/^[A-Z2-7]{32}$/)

      // A wrong code is refused and keeps the setup open.
      const right = await currentCode(secret)
      await panel.getByLabel('Code from the app').fill(right === '000000' ? '111111' : '000000')
      await panel.getByRole('button', { name: 'Turn on' }).click()
      await expect.poll(() => panel.getByRole('alert').textContent(), POLL).toContain('Invalid')
      const cookieBefore = (await ctx.cookies()).find((c) => c.name.endsWith('of_session'))?.value
      await panel.getByLabel('Code from the app').fill(await currentCode(secret))
      await panel.getByRole('button', { name: 'Turn on' }).click()

      const shown = panel.locator('[data-test="mfa-recovery-codes"] li')
      await expect.poll(() => shown.count(), POLL).toBe(10)
      // Confirming swapped the session cookie for a new, verified one.
      const cookieAfter = (await ctx.cookies()).find((c) => c.name.endsWith('of_session'))?.value
      expect(cookieAfter).toMatch(/^ofs_[0-9a-f]{64}$/)
      expect(cookieAfter).not.toBe(cookieBefore)
      const codes = await shown.allTextContents()
      expect(new Set(codes).size).toBe(10)
      // Download hands over exactly the codes on screen.
      const [download] = await Promise.all([
        page.waitForEvent('download'),
        panel.getByRole('button', { name: 'Download' }).click(),
      ])
      expect(download.suggestedFilename()).toBe('openflare-recovery-codes-admin.txt')
      const saved = await readFile((await download.path())!, 'utf8')
      expect(saved.trim().split('\n')).toEqual(codes)
      await panel.getByRole('button', { name: 'I saved them' }).click()
      await expect.poll(() => shown.count(), POLL).toBe(0)
      await expect
        .poll(() => panel.locator('[data-test="mfa-remaining"]').textContent(), POLL)
        .toBe('10')
      // Only hashes are stored.
      const stored = await h.pool.query<{ code_hash: string }>(
        "select code_hash from plane_mfa_recovery_codes where principal_kind='admin'"
      )
      expect(stored.rows).toHaveLength(10)
      for (const row of stored.rows) expect(codes).not.toContain(row.code_hash)

      // --- sign out, sign back in with the authenticator app
      await signOut(page)
      await signInWithPassword(page)
      // The password-only session cannot open console pages yet.
      const blocked = await page.request.get(origin + '/api/v1/cells')
      expect(blocked.status()).toBe(403)
      await page.getByLabel('Authentication code').fill(await currentCode(secret))
      await page.getByRole('button', { name: 'Verify' }).click()
      await page.waitForURL((url) => url.pathname !== '/sign-in')
      expect((await page.request.get(origin + '/api/v1/cells')).status()).toBe(200)

      // --- sign out, sign back in with a recovery code
      await signOut(page)
      await signInWithPassword(page)
      await page.getByRole('button', { name: 'Use a recovery code' }).click()
      await page.getByLabel('Recovery code').fill(codes[0]!)
      await page.getByRole('button', { name: 'Verify' }).click()
      await page.waitForURL((url) => url.pathname !== '/sign-in')

      // That code is spent; Settings counts what is left.
      await page.goto(origin + '/settings', { waitUntil: 'domcontentloaded' })
      await expect
        .poll(() => panel.locator('[data-test="mfa-remaining"]').textContent(), POLL)
        .toBe('9')
      await signOut(page)
      await signInWithPassword(page)
      await page.getByRole('button', { name: 'Use a recovery code' }).click()
      await page.getByLabel('Recovery code').fill(codes[0]!)
      await page.getByRole('button', { name: 'Verify' }).click()
      await expect
        .poll(() => page.getByRole('alert').textContent(), POLL)
        .toBe('That recovery code did not work.')
    } finally {
      await ctx.close()
    }
  })
})
