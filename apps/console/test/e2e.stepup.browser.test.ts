// @vitest-environment node
/**
 * Browser e2e for step-up (2FA phase 5): with a passkey registered and the
 * policy asking on every request, deleting a worker opens the shared
 * "Confirm it's you" dialog; the passkey confirms it and the delete is
 * retried with the single-use token. Creating an API key then opens the same
 * dialog, and cancelling it leaves the key uncreated with a visible error.
 * Real plane + real console server + real Chromium, with a CDP WebAuthn
 * virtual authenticator standing in for the device.
 */
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { chromium, type Browser, type BrowserContext, type Page } from 'playwright'
import { PASSWORD, api, bootHarness, type Harness } from './harness.js'

const run =
  !!process.env.DATABASE_URL && existsSync(join(process.cwd(), '.output/public/index.html'))

describe.skipIf(!run)('console step-up browser e2e', { timeout: 120_000 }, () => {
  let h: Harness
  let browser: Browser
  let origin = ''
  const suffix = Math.random().toString(16).slice(2, 7)
  const cell = `su-${suffix}`
  const team = `sut-${suffix}`
  const worker = 'doomed'
  const workerApi = `/api/v1/cells/${cell}/teams/${team}/workers/${worker}`

  async function ok(method: string, path: string, body?: unknown) {
    const r = await api(h.consolePort, method, path, body)
    expect(r.status, `${method} ${path}: ${r.body?.error?.message}`).toBeLessThan(300)
  }

  beforeAll(async () => {
    h = await bootHarness(undefined, { consolePublicOrigin: true })
    origin = h.consoleOrigin!
    browser = await chromium.launch()
    // Set up before any factor exists: no step-up applies yet.
    await ok('POST', '/api/v1/cells', { cellId: cell })
    await ok('POST', '/api/v1/teams', { teamId: team, name: 'Step-up E2E' })
    await ok('POST', `/api/v1/cells/${cell}/workers`, { teamId: team, name: worker })
  }, 60_000)

  afterAll(async () => {
    await browser?.close()
    await h?.close()
  })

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
    return {
      credentials: async () =>
        (await cdp.send('WebAuthn.getCredentials', { authenticatorId })).credentials,
    }
  }

  const auditCount = async (action: string) =>
    Number(
      (
        await h.pool.query('select count(*)::int as n from plane_audit_events where action=$1', [
          action,
        ])
      ).rows[0].n
    )

  it('confirms a protected delete with a passkey, then reports a cancelled confirmation', async () => {
    const ctx = await browser.newContext()
    await ctx.addCookies([
      { name: 'openflare-cell', value: cell, url: origin },
      { name: 'openflare-team', value: team, url: origin },
    ])
    const page = await ctx.newPage()
    page.on('pageerror', (err) => console.error('[pageerror]', String(err).slice(0, 200)))
    const authenticator = await addAuthenticator(ctx, page)
    try {
      // --- sign in and register a passkey from Settings
      await page.goto(origin + '/sign-in', { waitUntil: 'domcontentloaded' })
      await page.getByLabel('Login').fill('admin')
      await page.getByLabel('Password').fill(PASSWORD)
      await page.getByRole('button', { name: 'Sign in', exact: true }).click()
      await page.waitForURL((url) => url.pathname !== '/sign-in')
      await page.goto(origin + '/settings', { waitUntil: 'domcontentloaded' })
      const panel = page.locator('[data-test="security-two-factor"]')
      await panel.getByRole('button', { name: 'Add passkey' }).click()
      await panel.getByLabel('Passkey name').fill('Ops laptop')
      await panel.getByLabel('Current password').fill(PASSWORD)
      await panel.getByRole('button', { name: 'Continue' }).click()
      await expect.poll(() => panel.locator('[data-test="mfa-recovery-codes"] li').count()).toBe(10)
      await panel.getByRole('button', { name: 'I saved them' }).click()
      expect(await authenticator.credentials()).toHaveLength(1)

      // The admin can see the policy on the Platform tab; ask on every
      // request for two actions.
      await page.getByRole('link', { name: 'Platform', exact: true }).click()
      await expect.poll(() => page.locator('[data-test="security-step-up"]').count()).toBe(1)
      await h.pool.query(
        `insert into plane_step_up_policy (id, actions)
         values (1, '{"workers.delete":"always","api_keys.create":"always"}')
         on conflict (id) do update set actions = excluded.actions`
      )

      // --- delete the worker: the dialog asks, the passkey confirms
      const succeeded = await auditCount('auth.step_up.succeeded')
      await page.goto(origin + `/workers/${worker}?team=${team}`, {
        waitUntil: 'domcontentloaded',
      })
      // direct delete action in the worker header; no overflow menu
      await page.getByRole('button', { name: 'Delete Worker', exact: true }).click()
      const confirmDelete = page.getByRole('alertdialog', { name: `Delete ${worker}?` })
      await confirmDelete.getByLabel(`Confirm ${worker}`).fill(worker)
      await confirmDelete.getByRole('button', { name: 'Delete Worker' }).click()
      const stepUp = page.locator('[data-test="step-up-dialog"]')
      await stepUp.waitFor()
      expect(await stepUp.locator('[data-test="step-up-action"]').textContent()).toBe(
        'Delete a worker'
      )
      // Passkey first, with the code-based factors as fallbacks.
      expect(
        await stepUp.locator('[data-test="step-up-method-passkey"]').getAttribute('aria-pressed')
      ).toBe('true')
      expect(await stepUp.locator('[data-test="step-up-method-recovery"]').count()).toBe(1)
      await stepUp.getByRole('button', { name: 'Use passkey' }).click()
      await page.waitForURL((u) => u.pathname === '/workers')
      await expect.poll(() => stepUp.count()).toBe(0)
      await expect.poll(async () => (await page.request.get(origin + workerApi)).status()).toBe(404)
      await expect.poll(() => auditCount('auth.step_up.succeeded')).toBe(succeeded + 1)
      // The token covered this one request and was spent by it.
      expect((await h.pool.query('select 1 from plane_step_up_tokens')).rowCount).toBe(0)

      // --- create an API key: the dialog asks again; cancel it
      await page.goto(origin + '/api-keys', { waitUntil: 'domcontentloaded' })
      await page.getByRole('button', { name: 'Create API key' }).click()
      await page.getByLabel('Label').fill('ci-deploy')
      await page.getByText('Full access').click()
      await page.getByRole('button', { name: 'Create key' }).click()
      await stepUp.waitFor()
      expect(await stepUp.locator('[data-test="step-up-action"]').textContent()).toBe(
        'Create an API key'
      )
      await stepUp.locator('[data-test="step-up-cancel"]').click()
      await expect.poll(() => stepUp.count()).toBe(0)
      await expect
        .poll(() =>
          page.getByRole('alert').filter({ hasText: 'Not confirmed' }).first().textContent()
        )
        .toBe('Not confirmed: Create an API key was cancelled.')
      const keys = await h.pool.query('select count(*)::int as n from plane_api_keys')
      expect(keys.rows[0].n).toBe(0)
      expect(await auditCount('auth.step_up.succeeded')).toBe(succeeded + 1)
    } finally {
      await ctx.close()
    }
  })
})
