// @vitest-environment node
/**
 * Browser e2e for account controls: a member edits their own profile and
 * password, an admin limits and revokes member API keys, and an admin resets a
 * member's second factors. Real plane + real console server + real Chromium.
 * `ACCOUNT_SHOTS=<dir>` also saves a screenshot of each surface.
 */
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { chromium, type Browser, type Page } from 'playwright'
import { api, bootHarness, signedInContext, signIn, type Harness } from './harness.js'

const run =
  !!process.env.DATABASE_URL && existsSync(join(process.cwd(), '.output/public/index.html'))

describe.skipIf(!run)('console account security browser e2e', { timeout: 90_000 }, () => {
  let h: Harness
  let browser: Browser
  let origin = ''
  let credential = ''
  const suffix = Math.random().toString(16).slice(2, 7)
  const team = `as-${suffix}`
  const login = `sam-${suffix}`
  const password = 'orbit-lantern-quartz-82'

  const shot = async (page: Page, name: string) => {
    if (process.env.ACCOUNT_SHOTS)
      await page.screenshot({ path: join(process.env.ACCOUNT_SHOTS, `${name}.png`) })
  }

  beforeAll(async () => {
    h = await bootHarness()
    origin = `http://127.0.0.1:${h.consolePort}`
    browser = await chromium.launch()
    expect(
      (await api(h.consolePort, 'POST', '/api/v1/teams', { teamId: team, name: 'Accounts' })).status
    ).toBeLessThan(300)
    const created = await api(h.consolePort, 'POST', '/api/v1/members', {
      login,
      teamId: team,
      role: 'deployer',
    })
    expect(created.status).toBeLessThan(300)
    credential = (created.body.data as unknown as { credential: string }).credential
  }, 60_000)

  afterAll(async () => {
    await browser?.close()
    await h?.close()
  })

  it('lets a member set a password and edit their profile', async () => {
    const ctx = await signedInContext(browser, h.consolePort, { login, password: credential })
    const page = await ctx.newPage()
    try {
      await page.goto(`${origin}/workspace`, { waitUntil: 'domcontentloaded' })
      const card = page.locator('[data-test="security-profile"]')
      await card.getByText('Set a password').waitFor()
      const form = card.locator('[data-test="password-form"]')
      await form.locator('[name="current-password"]').fill('not the credential')
      await form.locator('[name="new-password"]').fill(password)
      await form.locator('[name="confirm-password"]').fill(password)
      await form.locator('[data-test="password-save"]').click()
      // A wrong proof is an inline error, never a sign-out.
      await form.getByRole('alert').waitFor()
      expect(new URL(page.url()).pathname).toBe('/workspace')
      await card.scrollIntoViewIfNeeded()
      await shot(page, 'profile-error')
      await form.locator('[name="current-password"]').fill(credential)
      await form.locator('[data-test="password-save"]').click()
      await card.getByText('Change password').waitFor()

      await card.locator('[name="profile-display-name"]').fill('Sam Rivera')
      await card.locator('[name="profile-email"]').fill(`${login}@example.com`)
      await card.locator('[name="profile-current-password"]').fill(password)
      await shot(page, 'profile')
      await card.locator('[data-test="profile-save"]').click()
      await expect
        .poll(
          async () =>
            (
              await h.pool.query('select email, display_name from plane_users where login=$1', [
                login,
              ])
            ).rows[0]
        )
        .toEqual({ email: `${login}@example.com`, display_name: 'Sam Rivera' })
      expect(await signIn(h.consolePort, login, password)).toContain('of_session=')
    } finally {
      await ctx.close()
    }
  })

  it('lets an admin limit and revoke member API keys', async () => {
    const memberCtx = await signedInContext(browser, h.consolePort, { login, password })
    const minted = await memberCtx.request.post(`${origin}/api/v1/auth/member-api-keys`, {
      headers: { 'x-openflare-console-request': '1' },
      data: {
        label: 'nightly',
        expiresAt: new Date(Date.now() + 30 * 86_400_000).toISOString(),
        password,
      },
    })
    expect(minted.status(), await minted.text()).toBeLessThan(300)
    await memberCtx.close()

    const ctx = await signedInContext(browser, h.consolePort)
    const page = await ctx.newPage()
    try {
      await page.goto(`${origin}/settings?tab=platform`, { waitUntil: 'domcontentloaded' })
      const card = page.locator('[data-test="member-key-policy"]')
      await card.locator('summary').click()
      const row = card.locator('[data-member-key]')
      await row.getByText('nightly').waitFor()
      await card.locator('[name="member-keys-max-expiry"]').fill('14')
      await card.scrollIntoViewIfNeeded()
      await shot(page, 'member-keys')
      await card.locator('[data-test="member-keys-save"]').click()
      await expect
        .poll(
          async () =>
            (await h.pool.query('select max_expiry_days from plane_member_api_key_policy')).rows[0]
              ?.max_expiry_days
        )
        .toBe(14)
      await row.locator('[data-test="revoke-key"]').click()
      await row.locator('[data-test="confirm-revoke-key"]').click()
      await row.getByText('revoked', { exact: true }).waitFor()
    } finally {
      await ctx.close()
    }
  })

  it("lets an admin reset a member's second factors", async () => {
    await h.pool.query(
      `insert into plane_mfa_totp (principal_kind, login, secret_sealed, confirmed_at)
       values ('member', $1, 'sealed', now())`,
      [login]
    )
    const ctx = await signedInContext(browser, h.consolePort)
    const page = await ctx.newPage()
    try {
      await page.goto(`${origin}/users`, { waitUntil: 'domcontentloaded' })
      await page.getByRole('row').filter({ hasText: login }).getByRole('button').last().click()
      await shot(page, 'users-menu')
      await page.getByRole('menuitem', { name: 'Reset two-factor' }).click()
      await page.locator('[data-test="mfa-reset-confirm"]').waitFor()
      await shot(page, 'mfa-reset')
      await page.locator('[data-test="confirm-mfa-reset"]').click()
      await expect
        .poll(
          async () =>
            (await h.pool.query('select 1 from plane_mfa_totp where login=$1', [login])).rowCount
        )
        .toBe(0)
      await expect.poll(() => page.locator('[data-test="mfa-reset-confirm"]').count()).toBe(0)
    } finally {
      await ctx.close()
    }
  })
})
