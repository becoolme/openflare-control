// @vitest-environment node
/**
 * Browser e2e for passkeys as a second factor: register a passkey from
 * Settings, sign out, sign in again with the passkey, rename it, then remove
 * it with a passkey proof; then sign in with a passkey alone, no login or
 * password (passwordless, discoverable credential), from the button and from
 * the login field's autofill. Real plane + real console server + real Chromium,
 * with a CDP WebAuthn virtual authenticator (CTAP2, platform, resident keys,
 * user verification) standing in for the device. The plane's relying party
 * is `http://localhost:<console port>` (CONSOLE_PUBLIC_ORIGIN).
 */
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { chromium, type Browser, type BrowserContext, type Page } from 'playwright'
import { PASSWORD, bootHarness, type Harness } from './harness.js'

// WebAuthn ceremonies and page reloads are slow on a loaded runner: give
// each poll more than the default second.
const poll = <T>(read: () => T | Promise<T>) => expect.poll(read, { timeout: 10_000 })

const run =
  !!process.env.DATABASE_URL && existsSync(join(process.cwd(), '.output/public/index.html'))

describe.skipIf(!run)('console passkey sign-in browser e2e', { timeout: 90_000 }, () => {
  let h: Harness
  let browser: Browser
  let origin = ''

  beforeAll(async () => {
    h = await bootHarness(undefined, { consolePublicOrigin: true })
    origin = h.consoleOrigin!
    browser = await chromium.launch()
  }, 60_000)

  afterAll(async () => {
    await browser?.close()
    await h?.close()
  })

  /** A context whose sign-in page offers no passkey autofill. The virtual
   *  authenticator answers a conditional request on its own (a real browser
   *  waits for the user to pick the passkey), so a page that still offered
   *  autofill would sign in with the passkey before the password was typed. */
  async function newContext() {
    const ctx = await browser.newContext()
    await ctx.addInitScript(() => {
      if (window.PublicKeyCredential) {
        PublicKeyCredential.isConditionalMediationAvailable = async () => false
      }
    })
    return ctx
  }

  /** A virtual platform authenticator that verifies the user and answers
   *  without a prompt. It lives as long as the page. */
  async function addAuthenticator(ctx: BrowserContext, page: Page) {
    const cdp = await ctx.newCDPSession(page)
    await cdp.send('WebAuthn.enable')
    const { authenticatorId } = await cdp.send('WebAuthn.addVirtualAuthenticator', {
      options: {
        protocol: 'ctap2',
        transport: 'internal',
        hasResidentKey: true,
        hasUserVerification: true,
        isUserVerified: true,
        automaticPresenceSimulation: true,
      },
    })
    const credentials = async () =>
      (await cdp.send('WebAuthn.getCredentials', { authenticatorId })).credentials
    return {
      credentials,
      add: async (credential: Awaited<ReturnType<typeof credentials>>[number]) =>
        cdp.send('WebAuthn.addCredential', { authenticatorId, credential }),
    }
  }

  async function signInWithPassword(page: Page) {
    await page.goto(origin + '/sign-in', { waitUntil: 'domcontentloaded' })
    await page.getByLabel('Login').fill('admin')
    await page.getByLabel('Password').fill(PASSWORD)
    await page.getByRole('button', { name: 'Sign in', exact: true }).click()
  }

  async function signOut(page: Page) {
    await page.locator('[data-test="sign-out"]').click()
    await page.waitForURL((url) => url.pathname === '/sign-in')
  }

  const sessionCookie = async (ctx: BrowserContext) =>
    (await ctx.cookies()).find((c) => c.name.endsWith('of_session'))?.value

  it('registers a passkey, signs out, signs in with it, renames and removes it', async () => {
    const ctx = await newContext()
    const page = await ctx.newPage()
    const authenticator = await addAuthenticator(ctx, page)
    try {
      // --- password only: no second factor yet
      await signInWithPassword(page)
      await page.waitForURL((url) => url.pathname !== '/sign-in')

      // --- register from Settings
      await page.goto(origin + '/settings', { waitUntil: 'domcontentloaded' })
      const panel = page.locator('[data-test="security-two-factor"]')
      await poll(() => panel.locator('[data-test="mfa-status"]').textContent()).toContain('Off')
      expect(await panel.locator('[data-test="passkey-unavailable"]').count()).toBe(0)
      await panel.getByRole('button', { name: 'Add passkey' }).click()
      await panel.getByLabel('Passkey name').fill('Ops laptop')
      // Registering asks for the sign-in password again.
      await panel.getByLabel('Current password').fill(PASSWORD + '-wrong')
      await panel.getByRole('button', { name: 'Continue' }).click()
      await poll(() => panel.getByRole('alert').textContent()).toContain('incorrect')
      expect(await authenticator.credentials()).toHaveLength(0)
      const cookieBefore = await sessionCookie(ctx)
      await panel.getByLabel('Current password').fill(PASSWORD)
      await panel.getByRole('button', { name: 'Continue' }).click()

      // The first factor issues the recovery codes, once.
      const shown = panel.locator('[data-test="mfa-recovery-codes"] li')
      await poll(() => shown.count()).toBe(10)
      await poll(() => panel.locator('[data-test="passkey-name"]').allTextContents()).toEqual([
        'Ops laptop',
      ])
      // Registering swapped the session cookie for a new, verified one.
      const cookieAfter = await sessionCookie(ctx)
      expect(cookieAfter).toMatch(/^ofs_[0-9a-f]{64}$/)
      expect(cookieAfter).not.toBe(cookieBefore)
      const held = await authenticator.credentials()
      expect(held).toHaveLength(1)
      expect(held[0]!.isResidentCredential).toBe(true)
      expect(held[0]!.rpId).toBe('localhost')
      await panel.getByRole('button', { name: 'I saved them' }).click()
      await poll(() => shown.count()).toBe(0)
      // The plane stores the public key, never anything secret; the audit
      // trail names the passkey and nothing more.
      const stored = await h.pool.query(
        "select nickname, sign_count::int as sign_count from plane_mfa_passkeys where principal_kind='admin'"
      )
      expect(stored.rows).toEqual([{ nickname: 'Ops laptop', sign_count: expect.any(Number) }])
      const auditDetails = async (action: string) => {
        const { rows } = await h.pool.query(
          'select details from plane_audit_events where action=$1 order by id desc limit 1',
          [action]
        )
        return JSON.stringify(rows[0]?.details ?? null)
      }
      await poll(() => auditDetails('auth.mfa.enrolled')).toContain('Ops laptop')
      expect(await auditDetails('auth.mfa.enrolled')).not.toMatch(/publicKey|public_key/)

      // --- sign out, sign back in with the passkey (offered first)
      await signOut(page)
      await signInWithPassword(page)
      await poll(() =>
        page.getByRole('heading', { name: 'Two-factor authentication' }).count()
      ).toBe(1)
      const blocked = await page.request.get(origin + '/api/v1/cells')
      expect(blocked.status()).toBe(403)
      // The authenticator app and recovery codes stay available as fallbacks.
      expect(await page.locator('[data-test="switch-method-recovery"]').count()).toBe(1)
      expect(await page.locator('[data-test="switch-method-totp"]').count()).toBe(0)
      await page.getByRole('button', { name: 'Use passkey' }).click()
      await page.waitForURL((url) => url.pathname !== '/sign-in')
      expect((await page.request.get(origin + '/api/v1/cells')).status()).toBe(200)
      const used = await h.pool.query(
        "select last_used_at from plane_mfa_passkeys where principal_kind='admin'"
      )
      expect(used.rows[0]?.last_used_at).not.toBeNull()
      await poll(() => auditDetails('auth.second_factor.succeeded')).toContain('Ops laptop')

      // --- rename, then remove with a passkey proof
      await page.goto(origin + '/settings', { waitUntil: 'domcontentloaded' })
      await poll(() => panel.locator('[data-test="passkey-name"]').allTextContents()).toEqual([
        'Ops laptop',
      ])
      await panel.getByRole('button', { name: 'Rename' }).click()
      await panel.getByLabel('New name').fill('Alice laptop')
      await panel.getByRole('button', { name: 'Save' }).click()
      await poll(() => panel.locator('[data-test="passkey-name"]').allTextContents()).toEqual([
        'Alice laptop',
      ])
      await panel.locator('[data-test="passkey-remove"]').click()
      await panel.getByRole('button', { name: 'Remove "Alice laptop"' }).click()
      await poll(() => panel.getByRole('status').textContent()).toContain(
        'Two-factor authentication is off'
      )
      // The status message can render before the refreshed list does.
      await poll(() => panel.locator('[data-test="passkey-item"]').count()).toBe(0)
      await poll(() => panel.locator('[data-test="mfa-status"]').textContent()).toContain('Off')

      // --- password alone signs in again
      await signOut(page)
      await signInWithPassword(page)
      await page.waitForURL((url) => url.pathname !== '/sign-in')
    } finally {
      await ctx.close()
    }
  })

  it('explains why passkeys are unavailable away from CONSOLE_PUBLIC_ORIGIN', async () => {
    // Same console, opened on 127.0.0.1: the browser would refuse the
    // relying party, so Settings says where passkeys work instead.
    const other = origin.replace('//localhost:', '//127.0.0.1:')
    const ctx = await newContext()
    const page = await ctx.newPage()
    try {
      const res = await ctx.request.post(other + '/api/v1/auth/sign-in', {
        headers: { 'x-openflare-console-request': '1' },
        data: { login: 'admin', password: PASSWORD },
      })
      expect(res.status()).toBe(201)
      await page.goto(other + '/settings', { waitUntil: 'domcontentloaded' })
      const panel = page.locator('[data-test="security-two-factor"]')
      await poll(() => panel.locator('[data-test="passkey-unavailable"]').textContent()).toContain(
        `Passkeys work on ${origin}`
      )
      expect(await panel.getByRole('button', { name: 'Add passkey' }).count()).toBe(0)
    } finally {
      await ctx.close()
    }
  })

  // Last: it leaves a passkey enrolled for the admin.
  it('signs in with a passkey alone, without a login or password', async () => {
    const ctx = await newContext()
    const page = await ctx.newPage()
    const authenticator = await addAuthenticator(ctx, page)
    try {
      await signInWithPassword(page)
      await page.waitForURL((url) => url.pathname !== '/sign-in')
      await page.goto(origin + '/settings', { waitUntil: 'domcontentloaded' })
      const panel = page.locator('[data-test="security-two-factor"]')
      await poll(() => panel.locator('[data-test="mfa-status"]').textContent()).toContain('Off')
      await panel.getByRole('button', { name: 'Add passkey' }).click()
      await panel.getByLabel('Passkey name').fill('Desk key')
      await panel.getByLabel('Current password').fill(PASSWORD)
      await panel.getByRole('button', { name: 'Continue' }).click()
      await poll(() => panel.locator('[data-test="mfa-recovery-codes"] li').count()).toBe(10)
      await panel.getByRole('button', { name: 'I saved them' }).click()
      expect((await authenticator.credentials())[0]!.isResidentCredential).toBe(true)
      await signOut(page)

      const button = page.locator('[data-test="passkey-sign-in"]')
      await poll(() => button.count()).toBe(1)
      await button.click()
      await page.waitForURL((url) => url.pathname !== '/sign-in')
      // A fully verified session: no second step, factor-gated routes open.
      expect((await page.request.get(origin + '/api/v1/cells')).status()).toBe(200)
      // The pending sign-in cookie is gone once the sign-in finished.
      expect((await ctx.cookies()).some((c) => c.name.endsWith('of_passkey_signin'))).toBe(false)
      const { rows } = await h.pool.query(
        "select details from plane_audit_events where action='auth.sign_in' order by id desc limit 1"
      )
      expect(rows[0]?.details).toMatchObject({ method: 'passkey', aal: 2, nickname: 'Desk key' })

      // --- autofill: a browser that offers passkeys in the login field
      // signs in as soon as the passkey is picked, with no click on the
      // page. The same passkey, moved to a context that keeps autofill.
      const [held] = await authenticator.credentials()
      const auto = await browser.newContext()
      try {
        const autoPage = await auto.newPage()
        await (await addAuthenticator(auto, autoPage)).add(held!)
        await autoPage.goto(origin + '/sign-in', { waitUntil: 'domcontentloaded' })
        await autoPage.waitForURL((url) => url.pathname !== '/sign-in')
        expect((await autoPage.request.get(origin + '/api/v1/cells')).status()).toBe(200)
        const signIns = await h.pool.query(
          "select count(*)::int as n from plane_audit_events where action='auth.sign_in' and details->>'method'='passkey'"
        )
        expect(signIns.rows[0]?.n).toBe(2)
      } finally {
        await auto.close()
      }
    } finally {
      await ctx.close()
    }
  })
})
