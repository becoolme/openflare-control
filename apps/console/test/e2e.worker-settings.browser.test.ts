// @vitest-environment node
/**
 * Browser e2e for the worker detail sub-pages (Domains, Variables, Logs) and
 * the settings components inside the deploy dialog (version settings, cron
 * triggers, runtime binding fields, static assets) plus Worker API tokens.
 * Real plane + real console server + real Chromium; assertions hit the DOM
 * and the plane API / database.
 */
import { existsSync } from 'node:fs'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { chromium, type Browser, type Locator, type Page } from 'playwright'
import { api, bootHarness, type Harness, signedInContext } from './harness.js'
import { formatEnvFile } from '../app/utils/envFile'

const run = !!process.env.DATABASE_URL && existsSync('.output/public/index.html')

describe.skipIf(!run)('worker sub-pages and settings components (real chromium)', () => {
  let h: Harness
  let browser: Browser
  const suffix = Math.random().toString(16).slice(2, 8)
  const cell = `ws-${suffix}`
  const team = `ws-team-${suffix}`
  const root = `/api/v1/cells/${cell}`
  const teamBase = `${root}/teams/${team}`
  const wpath = (name: string) => `${teamBase}/workers/${name}`

  async function ok(method: string, path: string, body?: unknown) {
    const res = await api(h.consolePort, method, path, body)
    expect(res.status, `${method} ${path}: ${JSON.stringify(res.body).slice(0, 300)}`).toBeLessThan(
      300
    )
    return res.body.data as never as Record<string, unknown>
  }
  async function createWorker(name: string, deploy = false) {
    await ok('POST', `${root}/workers`, { teamId: team, name })
    if (deploy)
      await ok('POST', wpath(name) + '/deploy-source', {
        modules: [
          {
            name: 'main.js',
            type: 'esModule',
            text: 'export default{fetch(){return new Response("ok")}}',
          },
        ],
      })
  }
  const detail = async (name: string) => await ok('GET', wpath(name))

  beforeAll(async () => {
    h = await bootHarness()
    browser = await chromium.launch()
    expect((await api(h.consolePort, 'POST', '/api/v1/cells', { cellId: cell })).status).toBe(201)
    // The cell has acked with its inventory: null capabilities fail closed
    // (#911), so the bindings and crons these settings save need reported bits.
    await h.pool.query('update plane_cells set capabilities=$2 where cell_id=$1', [
      cell,
      JSON.stringify({
        cron: true,
        assets: true,
        kv: true,
        d1: true,
        r2: true,
        queue: true,
        flagship: true,
        secretsStore: true,
        serviceEntrypoint: true,
        serviceProps: true,
        analyticsEngine: true,
        email: true,
      }),
    ])
    expect(
      (await api(h.consolePort, 'POST', '/api/v1/teams', { teamId: team, name: 'WS' })).status
    ).toBe(201)
  }, 60_000)

  afterAll(async () => {
    await browser?.close()
    await h?.close()
  })

  async function openPage(path: string): Promise<Page> {
    const origin = `http://127.0.0.1:${h.consolePort}`
    const ctx = await signedInContext(browser, h.consolePort, {
      baseURL: origin,
    })
    await ctx.grantPermissions(['clipboard-read', 'clipboard-write'], { origin })
    const page = await ctx.newPage()
    page.on('pageerror', (err) => console.error('[pageerror]', String(err).slice(0, 200)))
    // `networkidle` is a flaky synchronization point here: pages that poll
    // (log tailing, update checks) never reach network silence, and under CI
    // load slow overlapping requests do the same. The console is a
    // client-rendered SPA, so `domcontentloaded` plus waiting for `<main>`
    // (which only exists once Vue has mounted) is the correct baseline; the
    // tests then synchronize on real content through playwright's
    // actionability retries and explicit locator waits.
    await page.goto(path, { waitUntil: 'domcontentloaded', timeout: 20_000 })
    await page.getByRole('main').first().waitFor()
    return page
  }
  const clipboard = (page: Page) => page.evaluate(() => navigator.clipboard.readText())
  async function clearClipboard(page: Page) {
    await page.evaluate(() => navigator.clipboard.writeText(''))
  }

  async function openDeploy(page: Page): Promise<Locator> {
    await page.getByRole('button', { name: 'Deploy', exact: true }).click()
    const dialog = page.getByRole('dialog', { name: 'Deploy worker' })
    await dialog.locator('summary', { hasText: 'Version settings' }).waitFor()
    return dialog
  }
  async function saveInactive(page: Page, dialog: Locator) {
    await dialog.getByLabel('Activate on save').uncheck()
    const posted = page.waitForResponse(
      (r) => r.url().endsWith('/deploy-source') && r.request().method() === 'POST',
      { timeout: 15_000 }
    )
    await dialog.getByRole('button', { name: 'Save version', exact: true }).click()
    const response = await posted
    expect(response.status(), await response.text()).toBe(201)
    await dialog.waitFor({ state: 'hidden' })
    return (await response.json()).data.version as Record<string, unknown>
  }

  /* ------------------------------------------------------------------ */
  it('domains: copy URLs, attach via button, DNS copy, verify, refresh challenge, re-enable default', async () => {
    const name = `dom-${suffix}`
    await createWorker(name, true)
    const managed = `${name}.workers.example.com`
    const custom = `app-${suffix}.example.org`
    const page = await openPage(`/workers/${name}/domains?team=${team}`)
    try {
      // header Copy URL
      await page.getByRole('button', { name: 'Copy URL', exact: true }).click()
      await expect.poll(() => clipboard(page)).toBe(`https://${managed}`)
      // per-row Copy URL
      await clearClipboard(page)
      await page.getByRole('button', { name: `Copy ${managed} URL`, exact: true }).click()
      await expect.poll(() => clipboard(page)).toBe(`https://${managed}`)

      // attach a custom hostname by clicking the Attach button
      await page.getByPlaceholder('api.example.com').fill(custom)
      await page.getByRole('button', { name: 'Attach', exact: true }).click()
      await page.getByText(`Connect ${custom}`).waitFor()
      await expect.poll(() => page.getByPlaceholder('api.example.com').inputValue()).toBe('')
      const tokenRow = async () =>
        (
          await h.pool.query(
            `select h.verification_token, h.verified_at from plane_hostnames h
               join plane_workers w on w.id=h.worker_id where w.name=$1 and h.hostname=$2`,
            [name, custom]
          )
        ).rows[0]
      const token1 = (await tokenRow()).verification_token as string
      expect(token1).toBeTruthy()
      await page.getByText('Awaiting DNS', { exact: true }).waitFor()

      // DNS record copy buttons (TXT name, TXT value, CNAME name, CNAME target)
      const box = page.locator('.dns-box')
      const dnsCopy = (value: string) =>
        box
          .locator('.dns-cell')
          .filter({ has: page.locator('code').getByText(value, { exact: true }) })
          .getByRole('button')
      for (const value of [`_openflare.${custom}`, token1, custom, managed]) {
        await dnsCopy(value).click()
        await expect.poll(() => clipboard(page)).toBe(value)
        await expect.poll(() => dnsCopy(value).textContent()).toBe('Copied')
      }

      // Verify DNS: no TXT record exists for this name, so the plane refuses
      // and the inline error explains why.
      const verify = page.waitForResponse((r) => r.url().includes('/verify'), { timeout: 20_000 })
      await box.getByRole('button', { name: 'Verify DNS' }).click()
      expect((await verify).status()).toBe(409)
      await expect
        .poll(() => page.getByRole('alert').textContent(), { timeout: 10_000 })
        .toMatch(/TXT record/)
      expect((await tokenRow()).verified_at).toBeNull()

      // Refresh challenge on an expired challenge issues a new token
      await h.pool.query(
        `update plane_hostnames set verification_expires_at=now()-interval '1 minute' where hostname=$1`,
        [custom]
      )
      await page.reload({ waitUntil: 'domcontentloaded' })
      await page.getByText('Challenge expired', { exact: true }).waitFor()
      await page.getByRole('button', { name: 'Refresh challenge' }).click()
      await page.getByText('Awaiting DNS', { exact: true }).waitFor()
      const token2 = (await tokenRow()).verification_token as string
      expect(token2).toBeTruthy()
      expect(token2).not.toBe(token1)
      await page.locator('.dns-box code', { hasText: token2 }).waitFor()

      // Verify ownership: a pending custom hostname without a challenge
      await h.pool.query(
        `update plane_hostnames set verification_token=null, verification_expires_at=null where hostname=$1`,
        [custom]
      )
      await page.reload({ waitUntil: 'domcontentloaded' })
      // wait for the reloaded hostnames data to render before asserting the
      // absence of the challenge box — otherwise the count is vacuous
      await page.getByRole('button', { name: 'Verify ownership' }).waitFor()
      expect(await page.locator('.dns-box').count()).toBe(0)
      await page.getByRole('button', { name: 'Verify ownership' }).click()
      await page.getByText(`Connect ${custom}`).waitFor()
      expect((await tokenRow()).verification_token).toBeTruthy()

      // Remove the default (managed) hostname, then Enable it from the
      // "Not attached" row.
      await ok('DELETE', wpath(name) + '/hostnames/' + managed)
      await page.reload({ waitUntil: 'domcontentloaded' })
      const notAttached = page.getByRole('row').filter({ hasText: 'Not attached' })
      await notAttached.waitFor()
      expect(await notAttached.textContent()).toContain(managed)
      await notAttached.getByRole('button', { name: 'Enable' }).click()
      await notAttached.waitFor({ state: 'detached' })
      await page.getByRole('button', { name: `Copy ${managed} URL`, exact: true }).waitFor()
      const hostnames = (await detail(name)).hostnames as { hostname: string; kind: string }[]
      expect(hostnames).toEqual(
        expect.arrayContaining([expect.objectContaining({ hostname: managed, kind: 'MANAGED' })])
      )
    } finally {
      await page.context().close()
    }
  }, 60_000)

  /* ------------------------------------------------------------------ */
  it('variables: add/remove/replace secret, paste .env, copy as .env, edit/remove var', async () => {
    const name = `var-${suffix}`
    await createWorker(name)
    const page = await openPage(`/workers/${name}/variables?team=${team}`)
    try {
      await page.getByText('No secrets yet.').waitFor()
      // Add secret
      const secrets = page.locator('section', { hasText: 'write-only' })
      await secrets.getByPlaceholder('KEY').fill('API_SECRET')
      await secrets.getByPlaceholder('secret value').fill('s3cr3t-value')
      await secrets.getByRole('button', { name: 'Add secret' }).click()
      await secrets.getByRole('cell', { name: 'API_SECRET', exact: true }).waitFor()
      await expect.poll(async () => (await detail(name)).secretKeys).toEqual(['API_SECRET'])

      // Paste .env into secrets
      await secrets.getByRole('button', { name: 'Paste .env' }).click()
      let dialog = page.getByRole('dialog', { name: 'Paste .env' })
      await dialog.getByText('Paste .env into secrets').waitFor()
      await dialog.locator('textarea').fill('BULK_ONE=1\nBULK_TWO=2')
      await dialog.getByText('2 valid entries detected').waitFor()
      await dialog.getByRole('button', { name: 'Save entries' }).click()
      await dialog.waitFor({ state: 'hidden' })
      await expect
        .poll(async () => (await detail(name)).secretKeys)
        .toEqual(['API_SECRET', 'BULK_ONE', 'BULK_TWO'])

      // Remove secret (two-step: Remove arms, Confirm remove deletes)
      await secrets
        .getByRole('row')
        .filter({ hasText: 'API_SECRET' })
        .getByRole('button', { name: 'Remove' })
        .click()
      await secrets
        .getByRole('row')
        .filter({ hasText: 'API_SECRET' })
        .getByRole('button', { name: 'Confirm remove' })
        .click()
      await secrets.getByRole('cell', { name: 'API_SECRET', exact: true }).waitFor({
        state: 'detached',
      })
      await expect
        .poll(async () => (await detail(name)).secretKeys)
        .toEqual(['BULK_ONE', 'BULK_TWO'])

      // Paste .env into vars
      const vars = page.locator('section', { hasText: 'Runtime variables' })
      await vars.getByRole('button', { name: 'Paste .env' }).click()
      dialog = page.getByRole('dialog', { name: 'Paste .env' })
      await dialog.getByText('Paste .env into vars').waitFor()
      // invalid line blocks saving
      await dialog.locator('textarea').fill('not valid')
      await dialog.getByRole('alert').waitFor()
      expect(await dialog.getByRole('button', { name: 'Save entries' }).isDisabled()).toBe(true)
      await dialog
        .locator('textarea')
        .fill('# comment\nGREETING=hello world\nQUOTED="a \\"b\\""\nREGION=eu')
      await dialog.getByText('3 valid entries detected').waitFor()
      await dialog.getByRole('button', { name: 'Save entries' }).click()
      await dialog.waitFor({ state: 'hidden' })
      await vars.getByRole('cell', { name: 'REGION', exact: true }).waitFor()
      const varList = async () =>
        ((await detail(name)).vars as { key: string; value: string }[]).map((v) => ({
          key: v.key,
          value: v.value,
        }))
      await expect.poll(varList).toEqual(
        expect.arrayContaining([
          { key: 'GREETING', value: 'hello world' },
          { key: 'QUOTED', value: 'a "b"' },
          { key: 'REGION', value: 'eu' },
        ])
      )

      // Copy as .env — clipboard holds exactly the formatted vars
      await vars.getByRole('button', { name: 'Copy as .env' }).click()
      const expected = formatEnvFile((await detail(name)).vars)
      await expect.poll(() => clipboard(page)).toBe(expected)
      expect(expected).toContain('GREETING=')

      // Remove var (two-step confirmation)
      await vars
        .getByRole('row')
        .filter({ hasText: 'GREETING' })
        .getByRole('button', { name: 'Remove' })
        .click()
      await vars
        .getByRole('row')
        .filter({ hasText: 'GREETING' })
        .getByRole('button', { name: 'Confirm remove' })
        .click()
      await vars.getByRole('cell', { name: 'GREETING', exact: true }).waitFor({ state: 'detached' })
      await expect
        .poll(async () => (await varList()).map((v) => v.key).sort())
        .toEqual(['QUOTED', 'REGION'])

      // Edit var in place: Esc cancels, Enter/Save writes the same key
      const regionRow = vars.getByRole('row').filter({ hasText: 'REGION' })
      await regionRow.getByRole('button', { name: 'Edit' }).click()
      const regionInput = regionRow.getByLabel('New value for REGION')
      expect(await regionInput.inputValue()).toBe('eu')
      await regionInput.fill('discarded')
      await regionInput.press('Escape')
      await regionRow.getByRole('cell', { name: 'eu', exact: true }).waitFor()
      await regionRow.getByRole('button', { name: 'Edit' }).click()
      await regionRow.getByLabel('New value for REGION').fill('us-east')
      await regionRow.getByRole('button', { name: 'Save' }).click()
      await regionRow.getByRole('cell', { name: 'us-east', exact: true }).waitFor()
      await expect.poll(varList).toEqual(
        expect.arrayContaining([
          { key: 'QUOTED', value: 'a "b"' },
          { key: 'REGION', value: 'us-east' },
        ])
      )
      expect((await varList()).length).toBe(2)

      // Composing Enter must not save, and a slow add must not clear a newer
      // draft typed while its request is in flight. One route handler counts
      // REGION writes and holds the first FIRST write until released.
      let regionPuts = 0
      let firstPutHeld = false
      let releaseFirstPut: (() => void) | null = null
      await page.route('**/vars/**', async (route) => {
        const request = route.request()
        const url = request.url()
        if (request.method() === 'PUT' && url.endsWith('/vars/REGION')) regionPuts++
        if (request.method() === 'PUT' && url.endsWith('/vars/FIRST') && !firstPutHeld) {
          firstPutHeld = true
          await new Promise<void>((resolve) => {
            releaseFirstPut = resolve
          })
        }
        await route.continue()
      })
      await regionRow.getByRole('button', { name: 'Edit' }).click()
      const composingInput = regionRow.getByLabel('New value for REGION')
      await composingInput.fill('partial-composing')
      await composingInput.evaluate((el) => {
        el.dispatchEvent(
          new KeyboardEvent('keydown', {
            key: 'Enter',
            bubbles: true,
            cancelable: true,
            isComposing: true,
          })
        )
      })
      // Give any erroneous save a chance to reach the counter, then check
      // the editor is still open on the partial value and nothing persisted.
      await page.waitForTimeout(300)
      expect(regionPuts).toBe(0)
      expect(await composingInput.inputValue()).toBe('partial-composing')
      await expect
        .poll(async () => (await varList()).find((v) => v.key === 'REGION')?.value)
        .toBe('us-east')

      // Ordinary Enter still saves and closes the editor.
      await composingInput.fill('eu-west')
      await composingInput.press('Enter')
      await regionRow.getByRole('cell', { name: 'eu-west', exact: true }).waitFor()
      await expect.poll(() => regionPuts).toBe(1)
      await expect
        .poll(async () => (await varList()).find((v) => v.key === 'REGION')?.value)
        .toBe('eu-west')

      // Delayed FIRST add: type the next draft while the PUT is held, then
      // release it. FIRST persists; the visible SECOND draft survives; and
      // submitting that preserved draft clears the fields and persists it.
      try {
        const keyInput = vars.getByLabel('Variable name')
        const valueInput = vars.getByLabel('Variable value')
        await keyInput.fill('FIRST')
        await valueInput.fill('val')
        await vars.getByRole('button', { name: 'Add var' }).click()
        await expect.poll(() => firstPutHeld).toBe(true)
        await keyInput.fill('SECOND')
        await valueInput.fill('draft')
        releaseFirstPut!()
        releaseFirstPut = null
        await vars.getByRole('cell', { name: 'FIRST', exact: true }).waitFor()
        await expect
          .poll(async () => (await varList()).find((v) => v.key === 'FIRST')?.value)
          .toBe('val')
        expect(await keyInput.inputValue()).toBe('SECOND')
        expect(await valueInput.inputValue()).toBe('draft')
        expect((await varList()).map((v) => v.key)).not.toContain('SECOND')

        await vars.getByRole('button', { name: 'Add var' }).click()
        await vars.getByRole('cell', { name: 'SECOND', exact: true }).waitFor()
        await expect
          .poll(async () => (await varList()).find((v) => v.key === 'SECOND')?.value)
          .toBe('draft')
        expect(await keyInput.inputValue()).toBe('')
        expect(await valueInput.inputValue()).toBe('')
      } finally {
        releaseFirstPut?.()
        releaseFirstPut = null
      }

      // Replace secret: empty value is refused, a new value keeps the key set
      const bulkRow = secrets.getByRole('row').filter({ hasText: 'BULK_ONE' })
      let secretPuts = 0
      await page.route('**/secrets/**', async (route) => {
        if (route.request().method() === 'PUT' && route.request().url().endsWith('/BULK_ONE'))
          secretPuts++
        await route.continue()
      })
      await bulkRow.getByRole('button', { name: 'Replace' }).click()
      await bulkRow.getByRole('button', { name: 'Save' }).click()
      await page.getByText('Secret value is empty.').waitFor()
      const secretInput = bulkRow.getByLabel('New value for secret BULK_ONE')
      await secretInput.fill('partial-secret')
      await secretInput.evaluate((el) => {
        el.dispatchEvent(
          new KeyboardEvent('keydown', {
            key: 'Enter',
            bubbles: true,
            cancelable: true,
            isComposing: true,
          })
        )
      })
      await page.waitForTimeout(300)
      expect(secretPuts).toBe(0)
      expect(await secretInput.inputValue()).toBe('partial-secret')
      await secretInput.fill('rotated')
      await secretInput.press('Enter')
      await expect.poll(() => secretPuts).toBe(1)
      await bulkRow.getByRole('button', { name: 'Replace' }).waitFor()
      await expect
        .poll(async () => (await detail(name)).secretKeys)
        .toEqual(['BULK_ONE', 'BULK_TWO'])
    } finally {
      await page.context().close()
    }
  }, 60_000)

  /* ------------------------------------------------------------------ */
  it('logs: worker-locked explorer with level/kind/where filters, Load older, Refresh, invocations', async () => {
    const name = `log-${suffix}`
    await createWorker(name)
    const workerId = (await detail(name)).worker.workerId as string
    // Inside the explorer's default one-hour window.
    const base = Date.now() - 1_800_000
    let seq = 0
    const insert = async (
      n: number,
      level: string,
      kind: string,
      message: (i: number) => string,
      outcome: string | null = null,
      invocationId: string | null = null
    ) => {
      for (let i = 0; i < n; i++) {
        seq++
        await h.seedLogs(cell, [
          {
            workerId,
            seq,
            tsMs: base + seq * 10,
            level,
            kind,
            message: message(i),
            outcome,
            invocationId,
          },
        ])
      }
    }
    await insert(200, 'info', 'log', (i) => `filler ${i}`)
    await insert(3, 'error', 'exception', (i) => `boom ${i}`)
    await insert(2, 'warn', 'log', (i) => `careful ${i}`)
    await insert(2, 'info', 'outcome', (i) => `cpu ${i}`, 'exceededCpu')
    await insert(1, 'info', 'outcome', () => 'request ok', 'ok', `inv-${suffix}`)
    // total 208 for this worker; another worker's row must stay out
    await h.seedLogs(cell, [
      { workerId: `${team}:other-${suffix}`, seq: 1, tsMs: base + 5, message: 'other worker' },
    ])

    const page = await openPage(`/workers/${name}/logs?team=${team}`)
    const count = page.locator('section.card .sec-t + span.mono.dim')
    const messages = async () =>
      (
        await page
          .locator(
            'table.tbl tbody tr td:nth-child(4) .log-open-msg, table.tbl tbody tr td:nth-child(4) > div:first-child'
          )
          .allTextContents()
      ).map((s) => s.trim())
    const levels = async () =>
      (await page.locator('table.tbl tbody tr td:nth-child(2)').allTextContents()).map((s) =>
        s.trim()
      )
    const apply = async () => {
      await page.getByRole('button', { name: 'Apply', exact: true }).click()
    }
    try {
      await expect.poll(() => count.textContent()).toBe('200')
      // the worker filter is fixed by the tab
      expect(await page.getByLabel('Workers', { exact: true }).count()).toBe(0)
      expect(await page.getByLabel('Apps', { exact: true }).count()).toBe(0)

      // level
      await page.getByRole('combobox', { name: 'Level' }).selectOption('error')
      await apply()
      await expect.poll(() => new URL(page.url()).searchParams.get('level')).toBe('error')
      await expect.poll(() => count.textContent()).toBe('3')
      expect(await levels()).toEqual(['error', 'error', 'error'])
      expect((await messages()).every((m) => m.startsWith('boom'))).toBe(true)

      // kind
      await page.getByRole('combobox', { name: 'Level' }).selectOption('')
      await page.getByRole('combobox', { name: 'Kind' }).selectOption('outcome')
      await apply()
      await expect
        .poll(async () => (await messages()).sort())
        .toEqual(['cpu 0', 'cpu 1', 'request ok'])
      expect(new URL(page.url()).searchParams.get('kind')).toBe('outcome')

      // outcome (as an advanced where clause, combined with kind)
      await page.locator('details.logs-advanced summary').click()
      await page.getByLabel('Where clause').fill('outcome = exceededCpu')
      await apply()
      await expect.poll(async () => (await messages()).sort()).toEqual(['cpu 0', 'cpu 1'])
      expect(new URL(page.url()).searchParams.get('where')).toBe('outcome = exceededCpu')

      // kind=exception
      await page.getByLabel('Where clause').fill('')
      await page.getByRole('combobox', { name: 'Kind' }).selectOption('exception')
      await apply()
      await expect
        .poll(async () => (await messages()).sort())
        .toEqual(['boom 0', 'boom 1', 'boom 2'])

      // clear filters
      await page.getByRole('combobox', { name: 'Kind' }).selectOption('')
      await apply()
      await expect.poll(() => count.textContent()).toBe('200')
      expect(page.url()).not.toContain('kind=')
      expect((await messages())[0]).toBe('request ok')

      // Load older appends the rest of this worker's rows, and nothing else
      await page.getByRole('button', { name: 'Load older' }).click()
      await expect.poll(() => count.textContent()).toBe('208')
      expect(await messages()).not.toContain('other worker')

      // Refresh picks up a new row
      seq++
      await h.seedLogs(cell, [
        { workerId, seq, tsMs: Date.now(), level: 'warn', kind: 'log', message: 'fresh row' },
      ])
      expect(await messages()).not.toContain('fresh row')
      await page.getByRole('button', { name: 'Refresh', exact: true }).click()
      await expect.poll(async () => (await messages())[0]).toBe('fresh row')

      // Invocations view and drawer
      await page.getByRole('button', { name: 'Invocations', exact: true }).click()
      await expect.poll(() => new URL(page.url()).searchParams.get('view')).toBe('invocations')
      const invocation = page.locator('table.tbl tbody tr', { hasText: name })
      await expect.poll(() => invocation.count()).toBe(1)
      await invocation.click()
      await page.locator('[aria-label="Invocation detail"]').waitFor({ state: 'visible' })
      await expect
        .poll(() => new URL(page.url()).searchParams.get('invocation'))
        .toBe(`inv-${suffix}`)
      expect(new URL(page.url()).searchParams.get('team')).toBe(team)
    } finally {
      await page.context().close()
    }

    // an older deep link's outcome= filter becomes the equivalent where clause
    const legacy = await openPage(`/workers/${name}/logs?team=${team}&outcome=exceededCpu`)
    try {
      await expect
        .poll(() => new URL(legacy.url()).searchParams.get('where'))
        .toBe('outcome = exceededCpu')
      expect(new URL(legacy.url()).searchParams.get('outcome')).toBeNull()
      await expect
        .poll(async () =>
          (
            await legacy
              .locator(
                'table.tbl tbody tr td:nth-child(4) .log-open-msg, table.tbl tbody tr td:nth-child(4) > div:first-child'
              )
              .allTextContents()
          )
            .map((s) => s.trim())
            .sort()
        )
        .toEqual(['cpu 0', 'cpu 1'])
    } finally {
      await legacy.context().close()
    }
  }, 60_000)

  /* ------------------------------------------------------------------ */
  it('version settings: tag, policy retry, raw JSON + discard, add DO/R2/D1/QUEUE/SECRETS_STORE/FLAGSHIP bindings, remove a binding', async () => {
    const name = `vs-${suffix}`
    await createWorker(name)
    const doWorker = `do-host-${suffix}`
    await createWorker(doWorker)
    await ok('POST', wpath(doWorker) + '/durable-object-classes', {
      className: 'Counter',
      enableSql: true,
    })
    // a DO binding must target an active worker
    await ok('POST', wpath(doWorker) + '/deploy-source', {
      modules: [
        {
          name: 'main.js',
          type: 'esModule',
          text: 'export class Counter{} export default{fetch(){return new Response("ok")}}',
        },
      ],
    })
    const doWorkerId = (await detail(doWorker)).worker.workerId as string
    await ok('POST', root + '/r2/buckets', { teamId: team, bucketName: `bkt-${suffix}` })
    await ok('POST', root + '/d1/databases', { teamId: team, name: `db-${suffix}` })
    await ok('POST', root + '/queues', { teamId: team, name: `q-${suffix}` })
    const prior = (
      await h.pool.query('select capabilities from plane_cells where cell_id=$1', [cell])
    ).rows[0].capabilities
    await h.pool.query(
      "update plane_cells set capabilities=coalesce(capabilities,'{}'::jsonb) || $2::jsonb where cell_id=$1",
      [cell, JSON.stringify({ flagship: true, secretsStore: true })]
    )
    await ok('PUT', teamBase + '/secrets-store/shared/API_KEY', { value: 'store-value' })
    await ok('PUT', teamBase + '/flagship/apps/checkout', {
      config: {
        flags: {
          newCheckout: {
            type: 'boolean',
            enabled: true,
            variants: { on: true, off: false },
            defaultVariant: 'off',
          },
        },
      },
    })
    await h.pool.query('update plane_cells set capabilities=$2 where cell_id=$1', [cell, prior])

    const page = await openPage(`/workers/${name}?team=${team}`)
    try {
      // the policy endpoint fails (ofetch retries GETs once, so keep failing
      // until the test flips the switch) so the Retry control is reachable
      let failPolicy = true
      await page.route('**/api/v1/worker-compatibility', async (route) => {
        if (failPolicy) {
          await route.fulfill({
            status: 500,
            contentType: 'application/json',
            body: JSON.stringify({ error: { message: 'policy down' } }),
          })
        } else await route.continue()
      })
      const dialog = await openDeploy(page)
      await dialog.locator('summary', { hasText: 'Version settings' }).click()
      await dialog.getByLabel('Version tag').fill('release-42')

      const configSelect = dialog.getByLabel('Configuration', { exact: true })
      await configSelect.selectOption('compatibilityFlags')
      const flagsBox = dialog.getByRole('group', { name: 'Compatibility flags' })
      await flagsBox.getByText('Could not load flags.').waitFor()
      expect(await dialog.getByLabel('Filter compatibility flags').count()).toBe(0)
      failPolicy = false
      await flagsBox.getByRole('button', { name: 'Retry' }).click()
      await dialog.getByLabel('Filter compatibility flags').waitFor()
      expect(await flagsBox.getByText('Could not load flags.').count()).toBe(0)

      // raw JSON edit: invalid → Discard restores the stored value
      await configSelect.selectOption('cache')
      const raw = dialog.getByLabel('Response cache', { exact: true })
      expect(JSON.parse(await raw.inputValue())).toBeNull()
      await raw.fill('{ "enabled": ')
      const invalid = dialog.getByRole('alert').filter({ hasText: 'Invalid JSON' })
      await invalid.waitFor()
      expect(await configSelect.isDisabled()).toBe(true)
      expect(await dialog.getByRole('button', { name: 'Deploy', exact: true }).isDisabled()).toBe(
        true
      )
      await invalid.getByRole('button', { name: 'Discard invalid edit' }).click()
      await invalid.waitFor({ state: 'detached' })
      expect(await raw.inputValue()).toBe('null')
      expect(await configSelect.isEnabled()).toBe(true)

      // valid raw JSON edit flows into the structured cron editor
      await configSelect.selectOption('crons')
      await dialog
        .getByLabel('Cron triggers', { exact: true })
        .fill('[{"scheduleId":"raw","expression":"0 0 * * *"}]')
      await dialog.locator('summary', { hasText: 'Cron triggers · 1' }).waitFor()

      // add one binding per catalog type
      await dialog.getByRole('button', { name: 'Choose resource' }).click()
      const resource = dialog.getByRole('combobox', { name: 'Resource', exact: true })
      const bindingName = dialog.getByRole('textbox', { name: 'Binding name', exact: true })
      const rows = dialog.locator('.binding-row')
      async function add(type: string, label: string, binding: string) {
        await dialog.getByLabel('Binding type').selectOption(type)
        await resource.locator('option', { hasText: label }).waitFor({ state: 'attached' })
        await resource.selectOption({ label })
        await bindingName.fill(binding)
        await dialog.getByRole('button', { name: 'Add binding' }).click()
        await rows
          .filter({ has: page.locator('code', { hasText: new RegExp(`^${binding}$`) }) })
          .waitFor()
      }
      await add('DO', `${doWorkerId} / Counter`, 'COUNTER')
      await add('R2', `bkt-${suffix}`, 'BUCKET')
      await add('R2', `bkt-${suffix}`, 'TMP_BUCKET')
      await add('D1', `db-${suffix}`, 'DB')
      await add('QUEUE', `q-${suffix}`, 'JOBS')
      await add('SECRETS_STORE', 'shared/API_KEY', 'API_KEY')
      await add('FLAGSHIP', 'checkout', 'FLAGS')

      // a duplicate name is rejected inline
      await dialog.getByLabel('Binding type').selectOption('FLAGSHIP')
      await resource.locator('option', { hasText: 'checkout' }).waitFor({ state: 'attached' })
      await resource.selectOption({ label: 'checkout' })
      await bindingName.fill('FLAGS')
      await dialog.getByRole('button', { name: 'Add binding' }).click()
      await dialog.getByRole('alert').filter({ hasText: 'Binding name already exists' }).waitFor()

      // delete a binding
      const tmp = rows.filter({ has: page.locator('code', { hasText: /^TMP_BUCKET$/ }) })
      await tmp.getByRole('button', { name: 'Remove' }).click()
      await tmp.waitFor({ state: 'detached' })

      const version = await saveInactive(page, dialog)
      expect(version.tag).toBe('release-42')
      expect(version.crons).toEqual([{ scheduleId: 'raw', expression: '0 0 * * *' }])
      const bindings = version.bindings as { name: string; type: string; resourceId: string }[]
      expect(bindings.map((b) => b.name).sort()).toEqual(
        ['API_KEY', 'BUCKET', 'COUNTER', 'DB', 'FLAGS', 'JOBS'].sort()
      )
      expect(bindings).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            name: 'COUNTER',
            type: 'DO',
            resourceId: `${doWorkerId}:Counter`,
          }),
          expect.objectContaining({ name: 'BUCKET', type: 'R2', resourceId: `bkt-${suffix}` }),
          expect.objectContaining({ name: 'DB', type: 'D1' }),
          expect.objectContaining({ name: 'JOBS', type: 'QUEUE' }),
          expect.objectContaining({
            name: 'API_KEY',
            type: 'SECRETS_STORE',
            storeId: 'shared',
            secretName: 'API_KEY',
          }),
          expect.objectContaining({ name: 'FLAGS', type: 'FLAGSHIP', resourceId: 'checkout' }),
        ])
      )
    } finally {
      await page.context().close()
    }
  }, 60_000)

  /* ------------------------------------------------------------------ */
  it('cron triggers: Preview UTC, validation, Edit/Update, Remove', async () => {
    const name = `cron-${suffix}`
    await createWorker(name)
    const page = await openPage(`/workers/${name}?team=${team}`)
    try {
      const dialog = await openDeploy(page)
      await dialog.locator('summary', { hasText: 'Version settings' }).click()
      await dialog.locator('summary', { hasText: 'Cron triggers' }).click()
      const id = dialog.getByLabel('Schedule ID')
      const expr = dialog.getByLabel('Cron expression')
      const previewBtn = dialog.getByRole('button', { name: 'Preview UTC' })
      const addBtn = dialog.getByRole('button', { name: 'Add trigger' })
      const alert = dialog.locator('fieldset.cron-triggers [role=alert]')
      expect(await previewBtn.isDisabled()).toBe(true)

      // Preview UTC
      await expr.fill('0 12 * * *')
      const previewed = page.waitForResponse((r) => r.url().includes('/api/v1/cron/preview'))
      await previewBtn.click()
      const times = (await (await previewed).json()).data.times as string[]
      expect(times.length).toBeGreaterThan(0)
      const timesP = dialog.locator('fieldset.cron-triggers p', { hasText: times[0]! })
      await timesP.waitFor()
      expect(times.every((t) => /T12:00:00/.test(t))).toBe(true)
      // editing the expression clears the preview
      await expr.fill('0 13 * * *')
      await timesP.waitFor({ state: 'detached' })

      // invalid schedule ID
      await id.fill('bad id!')
      await addBtn.click()
      expect(await alert.textContent()).toBe(
        'Invalid schedule ID — use letters, digits, . _ : - only, up to 128 characters.'
      )
      // invalid expression is rejected by the preview on save
      await id.fill('broken')
      await expr.fill('not a cron')
      await addBtn.click()
      await alert.waitFor()
      expect((await alert.textContent())!.length).toBeGreaterThan(0)
      expect(await dialog.locator('.cron-row code', { hasText: 'broken' }).count()).toBe(0)

      // add two triggers
      await id.fill('daily')
      await expr.fill('0 12 * * *')
      await addBtn.click()
      await dialog.locator('.cron-row', { hasText: 'daily' }).waitFor()
      await id.fill('hourly')
      await expr.fill('0 * * * *')
      await addBtn.click()
      await dialog.locator('summary', { hasText: 'Cron triggers · 2' }).waitFor()
      // duplicate id
      await id.fill('daily')
      await expr.fill('5 * * * *')
      await addBtn.click()
      await alert.filter({ hasText: 'Schedule ID already exists' }).waitFor()

      // Edit → Update
      const daily = dialog.locator('.cron-row', {
        has: page.locator('code', { hasText: /^daily$/ }),
      })
      await daily.getByRole('button', { name: 'Edit' }).click()
      expect(await id.inputValue()).toBe('daily')
      expect(await expr.inputValue()).toBe('0 12 * * *')
      await dialog.getByRole('button', { name: 'Cancel edit' }).waitFor()
      await expr.fill('30 6 * * *')
      await dialog.getByRole('button', { name: 'Update trigger' }).click()
      await daily.locator('code', { hasText: '30 6 * * *' }).waitFor()
      expect(await id.inputValue()).toBe('')
      await addBtn.waitFor()

      // Remove
      const hourly = dialog.locator('.cron-row', {
        has: page.locator('code', { hasText: /^hourly$/ }),
      })
      await hourly.getByRole('button', { name: 'Remove' }).click()
      await hourly.waitFor({ state: 'detached' })
      await dialog.locator('summary', { hasText: 'Cron triggers · 1' }).waitFor()

      const version = await saveInactive(page, dialog)
      expect(version.crons).toEqual([{ scheduleId: 'daily', expression: '30 6 * * *' }])
    } finally {
      await page.context().close()
    }
  }, 60_000)

  /* ------------------------------------------------------------------ */
  it('runtime binding fields: dataset, service entrypoint + props, email delivery modes', async () => {
    const name = `rt-${suffix}`
    const target = `rt-target-${suffix}`
    await createWorker(name)
    await createWorker(target, true)
    const targetId = (await detail(target)).worker.workerId as string
    const page = await openPage(`/workers/${name}?team=${team}`)
    try {
      const dialog = await openDeploy(page)
      await dialog.locator('summary', { hasText: 'Version settings' }).click()
      await dialog.getByRole('button', { name: 'Choose resource' }).click()
      const type = dialog.getByLabel('Binding type')
      const bindingName = dialog.getByRole('textbox', { name: 'Binding name', exact: true })
      const addBtn = dialog.getByRole('button', { name: 'Add binding' })
      const err = dialog.locator('.binding-row .rb-error[role=alert]')
      const row = (n: string) =>
        dialog.locator('.binding-row', {
          has: page.locator('code', { hasText: new RegExp(`^${n}$`) }),
        })

      // Dataset
      await type.selectOption('ANALYTICS_ENGINE')
      await dialog.getByLabel('Dataset').fill('bad-name!')
      await bindingName.fill('METRICS')
      await addBtn.click()
      await err.filter({ hasText: 'Enter a dataset name' }).waitFor()
      await dialog.getByLabel('Dataset').fill('events_ds')
      await addBtn.click()
      await row('METRICS').waitFor()

      // Service: entrypoint + props
      await type.selectOption('SERVICE')
      const resource = dialog.getByRole('combobox', { name: 'Resource', exact: true })
      await resource.locator('option', { hasText: target }).waitFor({ state: 'attached' })
      await resource.selectOption({ label: target })
      await dialog.getByRole('textbox', { name: 'Entrypoint', exact: true }).fill('AdminApi')
      await dialog.getByLabel('Service props').fill('[1, 2]')
      await bindingName.fill('BACKEND')
      await addBtn.click()
      await err.filter({ hasText: 'Service props must be a JSON object' }).waitFor()
      await dialog.getByLabel('Service props').fill('{"tier":"gold"}')
      await addBtn.click()
      await row('BACKEND').waitFor()

      // Email: fixed destination
      await type.selectOption('SEND_EMAIL')
      await dialog.getByLabel('Destinations').selectOption('fixed')
      await bindingName.fill('MAILER')
      await addBtn.click()
      await err.filter({ hasText: 'Enter a destination address' }).waitFor()
      await dialog.getByLabel('Destination address').fill('ops@example.com')
      await dialog.getByLabel('Allowed senders').fill('noreply@example.com')
      await addBtn.click()
      await row('MAILER').waitFor()
      // Email: allowlist
      await type.selectOption('SEND_EMAIL')
      await dialog.getByLabel('Destinations').selectOption('list')
      await bindingName.fill('MAIL_LIST')
      await addBtn.click()
      await err.filter({ hasText: 'Enter at least one allowed destination' }).waitFor()
      await dialog.getByLabel('Allowed destinations').fill('a@example.com, b@example.com')
      await addBtn.click()
      await row('MAIL_LIST').waitFor()

      const version = await saveInactive(page, dialog)
      const bindings = version.bindings as Record<string, unknown>[]
      expect(bindings).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            name: 'METRICS',
            type: 'ANALYTICS_ENGINE',
            resourceId: 'events_ds',
          }),
          expect.objectContaining({
            name: 'BACKEND',
            type: 'SERVICE',
            resourceId: targetId,
            entrypoint: 'AdminApi',
          }),
          expect.objectContaining({
            name: 'MAILER',
            type: 'SEND_EMAIL',
            destinationAddress: 'ops@example.com',
            allowedSenderAddresses: ['noreply@example.com'],
          }),
          expect.objectContaining({
            name: 'MAIL_LIST',
            type: 'SEND_EMAIL',
            allowedDestinationAddresses: ['a@example.com', 'b@example.com'],
          }),
        ])
      )
      const backend = bindings.find((b) => b.name === 'BACKEND')!
      expect(JSON.parse(String(backend.props))).toEqual({ tier: 'gold' })
    } finally {
      await page.context().close()
    }
  }, 60_000)

  /* ------------------------------------------------------------------ */
  it('static assets: Clear, binding name, HTML handling, routing mode, method preview, manifest Retry', async () => {
    const name = `ast-${suffix}`
    await createWorker(name)
    const dir = await mkdtemp(join(tmpdir(), 'of-ws-assets-'))
    await writeFile(join(dir, 'index.html'), '<h1>hi</h1>')
    await writeFile(join(dir, 'app.js'), 'console.log(1)')
    const page = await openPage(`/workers/${name}?team=${team}`)
    try {
      let dialog = await openDeploy(page)
      await dialog.locator('summary', { hasText: 'Static assets' }).click()
      const input = dialog.locator('input[webkitdirectory]')

      // Clear
      await input.setInputFiles(dir)
      const filesSummary = dialog.locator('summary', { hasText: '2 files' })
      await filesSummary.waitFor()
      await dialog.getByRole('button', { name: 'Clear selection' }).click()
      await filesSummary.waitFor({ state: 'detached' })
      expect(await dialog.getByRole('button', { name: 'Clear selection' }).count()).toBe(0)
      expect(await dialog.getByLabel('HTML paths').count()).toBe(0)

      // select again and configure
      await input.setInputFiles(dir)
      await filesSummary.waitFor()
      await dialog.getByLabel('Binding name', { exact: true }).last().fill('STATIC')
      await dialog.getByLabel('HTML paths').selectOption('drop-trailing-slash')
      const routing = dialog.getByRole('combobox', { name: /^Routing/ })
      expect(await routing.inputValue()).toBe('ASSETS_FIRST')
      await dialog.locator('summary', { hasText: 'Preview path rules' }).click()
      await dialog.getByLabel('Request path').fill('/index.html')
      const decision = dialog.getByLabel('Routing decision')
      expect(await decision.textContent()).toBe('Check asset manifest')
      await dialog.getByLabel('Method').selectOption('POST')
      expect(await decision.textContent()).toBe('Worker')
      await dialog.getByLabel('Method').selectOption('HEAD')
      expect(await decision.textContent()).toBe('Check asset manifest')
      await routing.selectOption('WORKER_FIRST')
      expect(await decision.textContent()).toBe('Worker')
      expect(await dialog.getByLabel('Worker-first paths').count()).toBe(0)
      await dialog.getByLabel('Asset base path').waitFor()

      // deploy (activate) so the next dialog loads the asset binding
      const posted = page.waitForResponse(
        (r) => r.url().endsWith('/deploy-source') && r.request().method() === 'POST',
        { timeout: 15_000 }
      )
      await dialog.getByRole('button', { name: 'Deploy', exact: true }).click()
      const response = await posted
      expect(response.status(), await response.text()).toBe(201)
      await dialog.waitFor({ state: 'hidden' })
      const version = (await response.json()).data.version
      expect(version.assetsRouting).toBe('WORKER_FIRST')
      const asset = (version.bindings as { name: string; type: string; resourceId: string }[]).find(
        (b) => b.type === 'ASSETS'
      )!
      expect(asset.name).toBe('STATIC')
      const manifest = await ok('GET', wpath(name) + '/assets/manifests/' + asset.resourceId)
      expect(manifest.htmlHandling).toBe('drop-trailing-slash')
      expect(manifest.files.map((f: { path: string }) => f.path).sort()).toEqual([
        '/app.js',
        '/index.html',
      ])

      // manifest fetch fails once → Retry loads it
      await page.reload({ waitUntil: 'domcontentloaded' })
      let failManifest = true
      await page.route('**/assets/manifests/**', async (route) => {
        if (route.request().method() === 'GET' && failManifest) {
          await route.fulfill({
            status: 503,
            contentType: 'application/json',
            body: JSON.stringify({ error: { message: 'manifest store offline' } }),
          })
        } else await route.continue()
      })
      dialog = await openDeploy(page)
      await dialog.locator('summary', { hasText: 'Static assets' }).click()
      const failure = dialog.getByRole('alert').filter({ hasText: 'manifest store offline' })
      await failure.waitFor()
      failManifest = false
      await failure.getByRole('button', { name: 'Retry' }).click()
      await failure.waitFor({ state: 'detached' })
      await dialog.locator('summary', { hasText: '2 files' }).waitFor()
      expect(await dialog.getByLabel('HTML paths').inputValue()).toBe('drop-trailing-slash')
      expect(await dialog.getByRole('combobox', { name: /^Routing/ }).inputValue()).toBe(
        'WORKER_FIRST'
      )
    } finally {
      await page.context().close()
      await rm(dir, { recursive: true, force: true })
    }
  }, 60_000)

  /* ------------------------------------------------------------------ */
  it('worker API tokens: expiry dropdown, Copy token, Cancel revoke', async () => {
    const name = `tok-${suffix}`
    await createWorker(name)
    await ok('POST', wpath(name) + '/api-tokens', {
      label: 'older-token',
      scopes: ['logs:read'],
      expiresAt: new Date(Date.now() + 7 * 86_400_000).toISOString(),
    })
    const page = await openPage(`/workers/${name}/settings?team=${team}`)
    try {
      await page.locator('summary', { hasText: 'Worker API tokens' }).click()
      const box = page.locator('details.tokens')
      await box.getByRole('row').filter({ hasText: 'older-token' }).waitFor()
      await box.getByLabel('Token label').fill('ci-deployer')
      await box.getByLabel('Expires in').selectOption({ label: '90 days' })
      const created = page.waitForResponse(
        (r) => r.url().endsWith('/api-tokens') && r.request().method() === 'POST'
      )
      const before = Date.now()
      await box.getByRole('button', { name: 'Create token' }).click()
      expect((await created).status()).toBe(201)
      const secret = box.getByLabel('New token · shown once')
      await secret.waitFor()
      const token = await secret.inputValue()
      expect(token).toMatch(/^ofw_[0-9a-f]{64}$/)

      const list = async () =>
        (await ok('GET', wpath(name) + '/api-tokens')).tokens as {
          id: string
          label: string
          expiresAt: string
          revokedAt: string | null
        }[]
      const record = (await list()).find((entry) => entry.label === 'ci-deployer')
      expect(record).toBeTruthy()
      const days = (Date.parse(record!.expiresAt) - before) / 86_400_000
      expect(days).toBeGreaterThan(89.9)
      expect(days).toBeLessThan(90.1)

      // Revoking another token must not erase this token's shown-once copy.
      const olderRow = box.getByRole('row').filter({ hasText: 'older-token' })
      await olderRow.getByRole('button', { name: 'Revoke', exact: true }).click()
      await olderRow.getByRole('button', { name: 'Confirm revoke' }).click()
      await olderRow.getByText('Revoked').waitFor()
      expect(await secret.inputValue()).toBe(token)

      // Copy token
      await box.getByRole('button', { name: 'Copy token' }).click()
      await expect.poll(() => clipboard(page)).toBe(token)
      await box.getByRole('button', { name: 'Done' }).click()
      await secret.waitFor({ state: 'detached' })

      // Revoke → Cancel leaves the token active
      const tokenRow = box.getByRole('row').filter({ hasText: 'ci-deployer' })
      await tokenRow.getByRole('button', { name: 'Revoke', exact: true }).click()
      await tokenRow.getByRole('button', { name: 'Confirm revoke' }).waitFor()
      await tokenRow.getByRole('button', { name: 'Cancel' }).click()
      await tokenRow.getByRole('button', { name: 'Revoke', exact: true }).waitFor()
      expect(await tokenRow.getByRole('button', { name: 'Confirm revoke' }).count()).toBe(0)
      expect((await list()).find((entry) => entry.label === 'ci-deployer')!.revokedAt).toBeNull()
    } finally {
      await page.context().close()
    }
  }, 60_000)
})
