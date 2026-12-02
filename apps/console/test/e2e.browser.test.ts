// @vitest-environment node
/**
 * Browser-level click e2e: real plane + real console server + real
 * Chromium. Drives the actual UI the way a user does — opening dialogs,
 * filling fields, clicking buttons — and asserts the results both in the
 * DOM and through the plane API. Nothing is mocked.
 *
 * Requires DATABASE_URL and a built SPA (.output/public — `nuxi generate`).
 * Skipped otherwise so unit-only environments pass.
 */
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { chromium, type Browser, type Page } from 'playwright'
import { api, bootHarness, PASSWORD, type Harness } from './harness.js'

const hasBackend = Boolean(process.env.DATABASE_URL)
const hasSpa = existsSync(join(process.cwd(), '.output/public/index.html'))
const maybe = hasBackend && hasSpa ? describe : describe.skip

maybe('console browser e2e (real chromium clicks)', () => {
  let harness: Harness
  let browser: Browser
  const suffix = Math.random().toString(16).slice(2, 8)
  const cell = `be2e-${suffix}`
  const team = `be2e-team-${suffix}`
  const workerName = `bw-${suffix}`
  const paletteWorker = `bp-${suffix}`
  const kvTitle = `bk-${suffix}`
  const d1Name = `bd-${suffix}`

  beforeAll(async () => {
    harness = await bootHarness()
    browser = await chromium.launch()
    // seed cell + team through the real API (same path the hello script uses)
    expect((await api(harness.consolePort, 'POST', '/api/v1/cells', { cellId: cell })).status).toBe(
      201
    )
    expect(
      (await api(harness.consolePort, 'POST', '/api/v1/teams', { teamId: team, name: 'BE2E' }))
        .status
    ).toBe(201)
    // register the cell row so the cell selector has something real
    await api(harness.consolePort, 'POST', `/api/v1/cells/${cell}/bootstrap`, {
      label: 'browser e2e',
    }).catch(() => undefined)
  }, 40_000)

  afterAll(async () => {
    await browser?.close()
    await harness?.close()
  })

  /** poll until the locator's text matches or timeout — vitest-compatible */
  async function waitText(page: Page, selector: string, re: RegExp, timeout = 10_000) {
    const deadline = Date.now() + timeout
    for (;;) {
      const text = await page
        .locator(selector)
        .first()
        .textContent()
        .catch(() => null)
      if (text && re.test(text)) return text
      if (Date.now() > deadline)
        throw new Error(`"${selector}" never matched ${re}; last: ${text?.slice(0, 120)}`)
      await new Promise((r) => setTimeout(r, 250))
    }
  }
  async function visible(page: Page, selector: string, timeout = 8_000) {
    const deadline = Date.now() + timeout
    for (;;) {
      if (
        await page
          .locator(selector)
          .first()
          .isVisible()
          .catch(() => false)
      )
        return
      if (Date.now() > deadline) throw new Error(`"${selector}" never became visible`)
      await new Promise((r) => setTimeout(r, 200))
    }
  }

  async function openPage(path: string): Promise<Page> {
    const ctx = await browser.newContext({
      httpCredentials: { username: 'admin', password: PASSWORD },
    })
    const page = await ctx.newPage()
    page.on('pageerror', (err) => console.error('[pageerror]', String(err).slice(0, 200)))
    page.on('console', (msg) => {
      if (msg.type() === 'error') console.error('[console-error]', msg.text().slice(0, 200))
    })
    await page.goto(`http://127.0.0.1:${harness.consolePort}${path}`, {
      waitUntil: 'networkidle',
      timeout: 20_000,
    })
    return page
  }

  it('workers page: create dialog creates a real worker end-to-end', async () => {
    const page = await openPage('/workers')
    // the empty state or table must render — not a fixture 404
    await waitText(page, 'h1', /workers/i)

    // click the real Create button
    await page
      .getByRole('button', { name: /create worker/i })
      .first()
      .click()
    await visible(page, '.dlg')

    // fill the form: name + pick the first real template
    await page.locator('.dlg input').first().fill(workerName)
    const selects = page.locator('.dlg select')
    if ((await selects.count()) > 0) {
      const teamSelect = selects.first()
      await teamSelect.selectOption({ index: 1 }).catch(() => undefined)
    }
    await page.locator('.dlg button[type="submit"], .dlg button:has-text("Create")').last().click()

    // the worker must exist server-side — the ultimate truth
    const deadline = Date.now() + 15_000
    let found = false
    while (Date.now() < deadline) {
      const list = await api(harness.consolePort, 'GET', `/api/v1/cells/${cell}/workers`)
      const workers = (list.body.data as never as { workers: { name: string }[] })?.workers ?? []
      if (workers.some((w) => w.name === workerName)) {
        found = true
        break
      }
      await new Promise((r) => setTimeout(r, 400))
    }
    expect(found).toBe(true)
    await page.close()
  }, 60_000)

  it('kv page: create dialog + detail key browser put/get roundtrip', async () => {
    const page = await openPage('/kv')
    await waitText(page, 'h1', /kv/i)
    await page
      .getByRole('button', { name: /create/i })
      .first()
      .click()
    await visible(page, '.dlg')
    await page.locator('.dlg input').first().fill(kvTitle)
    await page.locator('.dlg button[type="submit"], .dlg button:has-text("Create")').last().click()

    const deadline = Date.now() + 15_000
    let ns: { namespaces: { id: string; title: string }[] } | null = null
    while (Date.now() < deadline) {
      const list = await api(harness.consolePort, 'GET', `/api/v1/cells/${cell}/kv/namespaces`)
      ns = list.body.data as never as typeof ns
      if (ns?.namespaces?.some((n) => n.title === kvTitle)) break
      await new Promise((r) => setTimeout(r, 400))
    }
    expect(ns?.namespaces?.some((n) => n.title === kvTitle)).toBe(true)
    await page.close()
  }, 60_000)

  it('d1 page: create dialog creates a real database', async () => {
    const page = await openPage('/d1')
    await waitText(page, 'h1', /d1/i)
    await page
      .getByRole('button', { name: /create/i })
      .first()
      .click()
    await visible(page, '.dlg')
    await page.locator('.dlg input').first().fill(d1Name)
    await page.locator('.dlg button[type="submit"], .dlg button:has-text("Create")').last().click()

    const deadline = Date.now() + 15_000
    let found = false
    while (Date.now() < deadline) {
      const list = await api(harness.consolePort, 'GET', `/api/v1/cells/${cell}/d1/databases`)
      const dbs = (list.body.data as never as { databases: { name: string }[] })?.databases ?? []
      if (dbs.some((d) => d.name === d1Name)) {
        found = true
        break
      }
      await new Promise((r) => setTimeout(r, 400))
    }
    expect(found).toBe(true)
    await page.close()
  }, 60_000)

  it('command palette: ⌘K, type a worker name, enter navigates to it', async () => {
    // seed a worker through the API — the palette must index it live
    expect(
      (
        await api(harness.consolePort, 'POST', `/api/v1/cells/${cell}/workers`, {
          teamId: team,
          name: paletteWorker,
        })
      ).status
    ).toBe(201)
    const page = await openPage('/workers')
    await page.keyboard.press('Meta+k')
    await visible(page, '.dlg input[aria-label="Search"]')
    await page.locator('.dlg input[aria-label="Search"]').fill(paletteWorker)
    await new Promise((r) => setTimeout(r, 800))
    await page.keyboard.press('Enter')
    await page.waitForURL(`**/workers/${paletteWorker}`, { timeout: 8_000 })
    // real worker detail must render, not the old fixture 404
    await new Promise((r) => setTimeout(r, 2_000))
    const bodyText = (await page.locator('body').textContent())?.toLowerCase() ?? ''
    expect(bodyText).not.toContain('page not found')
    // word-boundaried: a bare digit substring matches timestamps/ids (flaky)
    expect(bodyText).not.toMatch(/\b404\b/)
    await page.close()
  }, 60_000)

  it('worker detail: deploy dialog deploys new source and version lands server-side', async () => {
    expect(
      (
        await api(harness.consolePort, 'POST', `/api/v1/cells/${cell}/workers`, {
          teamId: team,
          name: `bd-${suffix}`,
        })
      ).status
    ).toBe(201)
    const page = await openPage(`/workers/bd-${suffix}`)
    await waitText(page, 'h1', new RegExp(`bd-${suffix}`))
    await page
      .getByRole('button', { name: /^deploy/i })
      .first()
      .click()
    await visible(page, '.dlg')
    // the dialog pre-fills a working default source — deploy it as-is
    await page.locator('.dlg button[type="submit"], .dlg button:has-text("Deploy")').last().click()
    // version list server-side must gain an active version
    const deadline = Date.now() + 15_000
    let active: string | null = null
    while (Date.now() < deadline) {
      const detail = await api(
        harness.consolePort,
        'GET',
        `/api/v1/cells/${cell}/teams/${team}/workers/bd-${suffix}`
      )
      active =
        (detail.body.data as never as { worker?: { activeVersionId: string | null } })?.worker
          ?.activeVersionId ?? null
      if (active) break
      await new Promise((r) => setTimeout(r, 400))
    }
    expect(active).not.toBeNull()
    await page.close()
  }, 60_000)

  it('worker settings: add an env var and it persists server-side', async () => {
    expect(
      (
        await api(harness.consolePort, 'POST', `/api/v1/cells/${cell}/workers`, {
          teamId: team,
          name: `bs-${suffix}`,
        })
      ).status
    ).toBe(201)
    const page = await openPage(`/workers/bs-${suffix}/variables`)
    await waitText(page, 'body', /environment variables/i)
    // fill the new-var inputs: key then value, then click the add/save button
    const inputs = page.locator('input[placeholder*="KEY" i], input[placeholder*="name" i]')
    await inputs.first().fill('BROWSER_VAR')
    const valueInput = page.locator('input[placeholder*="value" i]').first()
    await valueInput.fill('click-tested')
    await page
      .getByRole('button', { name: /add|save/i })
      .first()
      .click()
    const deadline = Date.now() + 12_000
    let found = false
    while (Date.now() < deadline) {
      const detail = await api(
        harness.consolePort,
        'GET',
        `/api/v1/cells/${cell}/teams/${team}/workers/bs-${suffix}`
      )
      const vars =
        (detail.body.data as never as { vars?: { key: string; value: string }[] })?.vars ?? []
      if (vars.some((v) => v.key === 'BROWSER_VAR' && v.value === 'click-tested')) {
        found = true
        break
      }
      await new Promise((r) => setTimeout(r, 400))
    }
    expect(found).toBe(true)
    await page.close()
  }, 60_000)

  /* This is deliberately the first git-deploy browser test in this scratch
   * database: before it registers one, no installation exists and the worker
   * card must link into the settings flow instead of dead-ending. */
  it('settings: manages a GitHub installation and uses it for worker binding', async () => {
    const worker = `binst-${suffix}`
    const installationId = String(100_000_000 + Math.floor(Math.random() * 800_000_000))
    const repo = `browser-flow-${suffix}`
    expect(
      (
        await api(harness.consolePort, 'POST', `/api/v1/cells/${cell}/workers`, {
          teamId: team,
          name: worker,
        })
      ).status
    ).toBe(201)

    const page = await openPage(`/workers/${worker}/settings`)
    await waitText(page, 'body', /github deployments/i)
    const emptyGitSection = page.locator('section.card', { hasText: 'GitHub deployments' }).first()
    await waitText(page, 'section.card', /No installations/i)
    const addInstallationLink = emptyGitSection.getByRole('link', { name: /add installation/i })
    expect(await addInstallationLink.count()).toBe(1)
    await addInstallationLink.click()
    await waitText(page, 'body', /github installations/i)
    expect(page.url()).toContain('/settings')
    expect(page.url()).toContain('#github')

    const card = page.locator('#github')
    const cardTop = await card.evaluate((element) => element.getBoundingClientRect().top)
    expect(cardTop).toBeGreaterThanOrEqual(0)
    expect(cardTop).toBeLessThan(720)
    await waitText(page, '#github', /No installations/i)
    await card.getByRole('button', { name: /^add installation$/i }).click()
    await visible(page, '.dlg')
    const dialog = page.locator('.dlg').first()
    await dialog.getByLabel(/installation id/i).fill(installationId)
    await dialog.getByLabel(/app id/i).fill('123456')
    await dialog.getByLabel(/account login/i).fill('openflare-browser-e2e')
    await dialog.getByLabel(/account type/i).selectOption('Organization')
    await dialog
      .getByLabel(/private key secret reference/i)
      .fill('-----BEGIN PRIVATE KEY-----not-a-reference')
    await dialog
      .getByLabel(/webhook secret reference/i)
      .fill('file:/run/secrets/github_webhook_secret')
    await dialog.getByRole('button', { name: /^register$/i }).click()
    await waitText(page, '.dlg [role="alert"]', /invalid private key secret reference/i)

    const readInstallation = async () => {
      const response = await api(harness.consolePort, 'GET', '/api/v1/git-deploy/installations')
      const rows =
        (
          response.body.data as never as {
            installations?: (Record<string, unknown> & { installationId: string })[]
          }
        )?.installations ?? []
      return rows.find((row) => row.installationId === installationId)
    }
    expect(await readInstallation()).toBeUndefined()

    await dialog
      .getByLabel(/private key secret reference/i)
      .fill('file:/run/secrets/github_app_private_key')
    await dialog.getByRole('button', { name: /^register$/i }).click()
    let deadline = Date.now() + 12_000
    let current: Awaited<ReturnType<typeof readInstallation>>
    while (Date.now() < deadline) {
      current = await readInstallation()
      if (current?.status === 'ACTIVE') break
      await new Promise((r) => setTimeout(r, 300))
    }
    expect(current).toMatchObject({
      installationId,
      appId: '123456',
      accountLogin: 'openflare-browser-e2e',
      accountType: 'Organization',
      status: 'ACTIVE',
      privateKeySecretRef: 'file:/run/secrets/github_app_private_key',
      webhookSecretRef: 'file:/run/secrets/github_webhook_secret',
      bindings: 0,
    })
    await waitText(page, '#github', new RegExp(installationId))

    const installationRow = card.locator('tr', { hasText: installationId }).first()
    await installationRow.getByRole('button', { name: /^suspend$/i }).click()
    deadline = Date.now() + 12_000
    while (Date.now() < deadline) {
      current = await readInstallation()
      if (current?.status === 'SUSPENDED') break
      await new Promise((r) => setTimeout(r, 300))
    }
    expect(current?.status).toBe('SUSPENDED')
    await waitText(page, '#github', /SUSPENDED/)

    await installationRow.getByRole('button', { name: /^activate$/i }).click()
    deadline = Date.now() + 12_000
    while (Date.now() < deadline) {
      current = await readInstallation()
      if (current?.status === 'ACTIVE') break
      await new Promise((r) => setTimeout(r, 300))
    }
    expect(current?.status).toBe('ACTIVE')

    await installationRow.getByRole('button', { name: /^edit$/i }).click()
    await visible(page, '.dlg')
    expect(await dialog.getByLabel(/installation id/i).isDisabled()).toBe(true)
    expect(await dialog.getByLabel(/private key secret reference/i).inputValue()).toBe(
      'file:/run/secrets/github_app_private_key'
    )
    expect(
      await dialog
        .getByLabel(/status/i)
        .locator('option')
        .allTextContents()
    ).toEqual(['ACTIVE', 'SUSPENDED', 'REMOVED'])
    await dialog.getByLabel(/account login/i).fill('openflare-browser-updated')
    await dialog.getByLabel(/account type/i).selectOption('User')
    await dialog
      .getByLabel(/webhook secret reference/i)
      .fill('file:/run/secrets/github_webhook_secret')
    await dialog.getByRole('button', { name: /^save$/i }).click()
    deadline = Date.now() + 12_000
    while (Date.now() < deadline) {
      current = await readInstallation()
      if (
        current?.accountLogin === 'openflare-browser-updated' &&
        current.accountType === 'User' &&
        current.webhookSecretRef === 'file:/run/secrets/github_webhook_secret'
      ) {
        break
      }
      await new Promise((r) => setTimeout(r, 300))
    }
    expect(current).toMatchObject({
      accountLogin: 'openflare-browser-updated',
      accountType: 'User',
      status: 'ACTIVE',
      privateKeySecretRef: 'file:/run/secrets/github_app_private_key',
      webhookSecretRef: 'file:/run/secrets/github_webhook_secret',
    })

    // The registered row now flows back into worker repository selection.
    await page.goto(`http://127.0.0.1:${harness.consolePort}/workers/${worker}/settings`, {
      waitUntil: 'networkidle',
    })
    await waitText(page, 'body', /github deployments/i)
    const gitSection = page.locator('section.card', { hasText: 'GitHub deployments' }).first()
    await gitSection.locator('select').selectOption(installationId)
    await gitSection.getByPlaceholder('owner/repo').fill(`OpenFlare-Test/${repo}`)
    await gitSection.getByLabel(/branch/i).fill('main')
    await gitSection.getByRole('button', { name: /^connect$/i }).click()

    const scoped = `/api/v1/cells/${cell}/teams/${team}/workers/${worker}/git-deploy`
    deadline = Date.now() + 12_000
    let boundInstallation = ''
    while (Date.now() < deadline) {
      const bindingResponse = await api(harness.consolePort, 'GET', `${scoped}/binding`)
      const binding = (
        bindingResponse.body.data as never as { binding?: { installationId?: string } }
      )?.binding
      if (binding?.installationId === installationId) {
        boundInstallation = binding.installationId
        break
      }
      await new Promise((r) => setTimeout(r, 300))
    }
    expect(boundInstallation).toBe(installationId)
    current = await readInstallation()
    expect(current?.bindings).toBe(1)
    await page.close()
  }, 90_000)

  it('worker settings: connects, updates, shows and disconnects a GitHub binding', async () => {
    const worker = `bgit-${suffix}`
    const installationId = String(100_000_000 + Math.floor(Math.random() * 800_000_000))
    const repo = `browser-${suffix}`
    expect(
      (
        await api(harness.consolePort, 'POST', `/api/v1/cells/${cell}/workers`, {
          teamId: team,
          name: worker,
        })
      ).status
    ).toBe(201)
    expect(
      (
        await api(
          harness.consolePort,
          'PUT',
          `/api/v1/git-deploy/installations/${installationId}`,
          {
            appId: '123456',
            accountLogin: 'openflare-browser-e2e',
            accountType: 'Organization',
            privateKeySecretRef: 'file:/run/secrets/github_app_private_key',
            webhookSecretRef: 'file:/run/secrets/github_webhook_secret',
          }
        )
      ).status
    ).toBe(201)
    const scoped = `/api/v1/cells/${cell}/teams/${team}/workers/${worker}/git-deploy`
    const conflictWorker = `bgc-${suffix}`
    expect(
      (
        await api(harness.consolePort, 'POST', `/api/v1/cells/${cell}/workers`, {
          teamId: team,
          name: conflictWorker,
        })
      ).status
    ).toBe(201)
    expect(
      (
        await api(
          harness.consolePort,
          'PUT',
          `/api/v1/cells/${cell}/teams/${team}/workers/${conflictWorker}/git-deploy/binding`,
          {
            installationId,
            repository: `OpenFlare-Test/taken-${suffix}`,
            branch: 'main',
            rootDirectory: '.',
          }
        )
      ).status
    ).toBe(201)

    const page = await openPage(`/workers/${worker}/settings`)
    await waitText(page, 'body', /github deployments/i)
    const gitSection = page.locator('section.card', { hasText: 'GitHub deployments' }).first()
    await gitSection.getByPlaceholder('owner/repo').fill(`OpenFlare-Test/taken-${suffix}`)
    await gitSection.getByLabel(/branch/i).fill('main')
    await gitSection.getByRole('button', { name: /^connect$/i }).click()
    await waitText(page, '[role="alert"]', /repository branch is already bound to a worker/i)

    await gitSection.getByPlaceholder('owner/repo').fill(`OpenFlare-Test/${repo}`)
    await gitSection.getByLabel(/branch/i).fill('main')
    await gitSection.getByLabel(/root directory/i).fill('apps/worker')
    await gitSection.getByLabel(/install command/i).fill('pnpm install --frozen-lockfile')
    await gitSection.getByLabel(/build command/i).fill('pnpm build')
    await gitSection.getByRole('button', { name: /^connect$/i }).click()

    const readBinding = async () => {
      const response = await api(harness.consolePort, 'GET', `${scoped}/binding`)
      return {
        status: response.status,
        binding: (
          response.body.data as never as {
            binding?: {
              bindingId: string
              workerId: string
              rootDirectory: string
              buildCommand: string | null
              status: string
            }
          }
        )?.binding,
      }
    }
    let current: Awaited<ReturnType<typeof readBinding>>['binding']
    let deadline = Date.now() + 12_000
    while (Date.now() < deadline) {
      const result = await readBinding()
      if (result.status === 200 && result.binding?.status === 'ACTIVE') {
        current = result.binding
        break
      }
      await new Promise((r) => setTimeout(r, 300))
    }
    expect(current?.workerId).toBe(`${team}:${worker}`)
    await waitText(page, 'body', /apps\/worker/)

    await gitSection.getByRole('button', { name: /^edit$/i }).click()
    await gitSection.getByLabel(/root directory/i).fill('.')
    await gitSection.getByLabel(/build command/i).fill('pnpm build:worker')
    await gitSection.getByRole('button', { name: /^update$/i }).click()
    deadline = Date.now() + 12_000
    while (Date.now() < deadline) {
      const result = await readBinding()
      if (
        result.status === 200 &&
        result.binding?.rootDirectory === '.' &&
        result.binding.buildCommand === 'pnpm build:worker'
      ) {
        current = result.binding
        break
      }
      await new Promise((r) => setTimeout(r, 300))
    }
    expect(current).toMatchObject({ rootDirectory: '.', buildCommand: 'pnpm build:worker' })

    const deploymentId = `gd${Math.random().toString(16).slice(2).padEnd(24, '0').slice(0, 24)}`
    const commitSha = 'b'.repeat(40)
    await harness.pool.query(
      `insert into plane_git_deployments
         (deployment_id, binding_id, delivery_id, installation_id, team_id, cell_id,
          worker_id, worker_name, repo_owner, repo_name, branch, ref, commit_sha,
          root_directory, build_command, status, error_code, error_message,
          created_at, claimed_at, finished_at, updated_at)
       values
         ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,'FAILED','BUILD_FAILED',
          'pnpm build exited 1', now() - interval '3 minutes', now() - interval '2 minutes',
          now() - interval '1 minute', now() - interval '1 minute')`,
      [
        deploymentId,
        current!.bindingId,
        `delivery-${deploymentId}`,
        installationId,
        team,
        cell,
        `${team}:${worker}`,
        worker,
        'OpenFlare-Test',
        repo,
        'main',
        'refs/heads/main',
        commitSha,
        '.',
        'pnpm build:worker',
      ]
    )

    await page.goto(`http://127.0.0.1:${harness.consolePort}/workers/${worker}`, {
      waitUntil: 'networkidle',
    })
    await waitText(page, 'body', /FAILED/)
    await waitText(page, 'body', /bbbbbbb/)
    await waitText(page, 'body', /BUILD_FAILED: pnpm build exited 1/)
    const overviewText = (await page.locator('body').textContent()) ?? ''
    expect(overviewText).toContain('Created')
    expect(overviewText).toContain('Started')
    expect(overviewText).toContain('Finished')

    await page.goto(`http://127.0.0.1:${harness.consolePort}/workers/${worker}/settings`, {
      waitUntil: 'networkidle',
    })
    await waitText(page, 'body', /BUILD_FAILED: pnpm build exited 1/)
    await gitSection.getByRole('button', { name: /^disconnect$/i }).click()
    deadline = Date.now() + 12_000
    let disconnected = ''
    while (Date.now() < deadline) {
      const result = await readBinding()
      if (result.status === 200 && result.binding?.status === 'DISABLED') {
        disconnected = result.binding.status
        break
      }
      await new Promise((r) => setTimeout(r, 300))
    }
    expect(disconnected).toBe('DISABLED')
    await waitText(page, 'body', /DISABLED/)
    await page.close()
  }, 60_000)

  it('worker settings: redeploys and cancels GitHub deployments through clicks', async () => {
    const worker = `bop-${suffix}`
    const installationId = String(100_000_000 + Math.floor(Math.random() * 800_000_000))
    const repo = `browser-op-${suffix}`
    expect(
      (
        await api(harness.consolePort, 'POST', `/api/v1/cells/${cell}/workers`, {
          teamId: team,
          name: worker,
        })
      ).status
    ).toBe(201)
    expect(
      (
        await api(
          harness.consolePort,
          'PUT',
          `/api/v1/git-deploy/installations/${installationId}`,
          {
            appId: '123456',
            accountLogin: 'openflare-browser-e2e',
            accountType: 'Organization',
            privateKeySecretRef: 'file:/run/secrets/github_app_private_key',
            webhookSecretRef: 'file:/run/secrets/github_webhook_secret',
          }
        )
      ).status
    ).toBe(201)
    const scoped = `/api/v1/cells/${cell}/teams/${team}/workers/${worker}/git-deploy`
    const connect = await api(harness.consolePort, 'PUT', `${scoped}/binding`, {
      installationId,
      repository: `OpenFlare-Test/${repo}`,
      branch: 'main',
      rootDirectory: '.',
    })
    expect(connect.status).toBe(201)
    const bindingId = (connect.body.data as never as { binding: { bindingId: string } }).binding
      .bindingId

    const insertJob = async (
      status: string,
      commitSha: string,
      executing: boolean
    ): Promise<string> => {
      const deploymentId = `gd${Math.random().toString(16).slice(2).padEnd(24, '0').slice(0, 24)}`
      await harness.pool.query(
        `insert into plane_git_deployments
           (deployment_id, binding_id, delivery_id, installation_id, team_id, cell_id,
            worker_id, worker_name, repo_owner, repo_name, branch, ref, commit_sha,
            root_directory, status, finished_at, runner_id, claimed_at, heartbeat_at,
            lease_expires_at, attempt_count, created_at, updated_at)
         values
           ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,'.',$14,
            case when $14 in ('SUCCEEDED','FAILED','SUPERSEDED','CANCELED') then now() end,
            case when $15 then 'runner-e2e' end,
            case when $15 then now() end,
            case when $15 then now() end,
            case when $15 then now() + interval '10 minutes' end,
            case when $15 then 1 else 0 end,
            now(), now())`,
        [
          deploymentId,
          bindingId,
          `delivery-${deploymentId}`,
          installationId,
          team,
          cell,
          `${team}:${worker}`,
          worker,
          'OpenFlare-Test',
          repo,
          'main',
          'refs/heads/main',
          commitSha,
          status,
          executing,
        ]
      )
      return deploymentId
    }

    const readJobs = async () => {
      const response = await api(harness.consolePort, 'GET', `${scoped}/jobs?limit=10`)
      return (response.body.data as never as { jobs: Record<string, unknown>[] })?.jobs ?? []
    }

    // no commit is known yet: the Redeploy button must not appear at all —
    // wait for the binding itself to render so the assertion is not vacuous
    const page = await openPage(`/workers/${worker}/settings`)
    await waitText(page, 'body', /github deployments/i)
    const gitSection = page.locator('section.card', { hasText: 'GitHub deployments' }).first()
    await waitText(page, 'section.card', new RegExp(`OpenFlare-Test/${repo}`))
    expect(await gitSection.getByRole('button', { name: /^redeploy$/i }).count()).toBe(0)

    // seed a terminal deployment — the binding now has a deployable commit
    await insertJob('FAILED', 'e'.repeat(40), false)
    await page.goto(`http://127.0.0.1:${harness.consolePort}/workers/${worker}/settings`, {
      waitUntil: 'networkidle',
    })
    await waitText(page, 'body', /github deployments/i)
    const redeploy = gitSection.getByRole('button', { name: /^redeploy$/i })
    await redeploy.waitFor({ state: 'visible', timeout: 10_000 })
    await redeploy.click()

    // the click queues a real operator redeployment on the plane
    let deadline = Date.now() + 12_000
    let queuedId = ''
    while (Date.now() < deadline) {
      const jobs = await readJobs()
      const queued = jobs.find((job) => job.status === 'QUEUED' && job.commitSha === 'e'.repeat(40))
      if (queued) {
        queuedId = String(queued.deploymentId)
        break
      }
      await new Promise((r) => setTimeout(r, 300))
    }
    expect(queuedId).toBeTruthy()
    await waitText(page, 'body', /QUEUED/)

    // cancel the queued job — immediate and terminal
    const cancelQueued = gitSection.getByRole('button', { name: /^cancel$/i })
    await cancelQueued.waitFor({ state: 'visible', timeout: 10_000 })
    await cancelQueued.click()
    deadline = Date.now() + 12_000
    let terminal = ''
    while (Date.now() < deadline) {
      const jobs = await readJobs()
      const job = jobs.find((row) => row.deploymentId === queuedId)
      if (job?.status === 'CANCELED') {
        terminal = 'CANCELED'
        break
      }
      await new Promise((r) => setTimeout(r, 300))
    }
    expect(terminal).toBe('CANCELED')
    await waitText(page, 'body', /CANCELED/)
    await new Promise((r) => setTimeout(r, 800))
    expect(await gitSection.getByRole('button', { name: /^cancel$/i }).count()).toBe(0)

    // an executing job is only marked: the status stays honest and the
    // cancel-requested state is visible instead of the button
    await insertJob('CLONING', 'f'.repeat(40), true)
    await page.goto(`http://127.0.0.1:${harness.consolePort}/workers/${worker}/settings`, {
      waitUntil: 'networkidle',
    })
    await waitText(page, 'body', /CLONING/)
    const cancelExecuting = gitSection.getByRole('button', { name: /^cancel$/i })
    await cancelExecuting.waitFor({ state: 'visible', timeout: 10_000 })
    await cancelExecuting.click()
    await waitText(page, 'body', /cancel requested/i)
    const executingText = (await gitSection.textContent()) ?? ''
    expect(executingText).toContain('CLONING')
    expect(await gitSection.getByRole('button', { name: /^cancel$/i }).count()).toBe(0)
    deadline = Date.now() + 8_000
    let marked = false
    while (Date.now() < deadline) {
      const jobs = await readJobs()
      const executingJob = jobs.find((row) => row.commitSha === 'f'.repeat(40))
      if (executingJob?.status === 'CLONING' && executingJob.cancelRequestedAt) {
        marked = true
        break
      }
      await new Promise((r) => setTimeout(r, 300))
    }
    expect(marked).toBe(true)

    // the overview renders the same honest state
    await page.goto(`http://127.0.0.1:${harness.consolePort}/workers/${worker}`, {
      waitUntil: 'networkidle',
    })
    await waitText(page, 'body', /cancel requested/i)

    // a typed rejection surfaces inline: load the settings page while the
    // binding is ACTIVE (Redeploy visible), then disable the binding behind
    // the page's back — the stale click draws the plane's 409 into the card
    // footer and the post-action refresh drops the rejected action
    await page.goto(`http://127.0.0.1:${harness.consolePort}/workers/${worker}/settings`, {
      waitUntil: 'networkidle',
    })
    const staleRedeploy = gitSection.getByRole('button', { name: /^redeploy$/i })
    await staleRedeploy.waitFor({ state: 'visible', timeout: 10_000 })
    await api(harness.consolePort, 'PUT', `${scoped}/binding`, {
      installationId,
      repository: `OpenFlare-Test/${repo}`,
      branch: 'main',
      rootDirectory: '.',
      status: 'DISABLED',
    })
    await staleRedeploy.click()
    await waitText(page, '[role="alert"]', /Git repository binding is disabled/i)
    await waitText(page, 'section.card', /DISABLED/)
    expect(await gitSection.getByRole('button', { name: /^redeploy$/i }).count()).toBe(0)
    await page.close()
  }, 90_000)

  it('workers list: right-click opens context menu and delete removes the worker', async () => {
    expect(
      (
        await api(harness.consolePort, 'POST', `/api/v1/cells/${cell}/workers`, {
          teamId: team,
          name: `bx-${suffix}`,
        })
      ).status
    ).toBe(201)
    const page = await openPage('/workers')
    // the row must render real data
    const row = page.locator('tr', { hasText: `bx-${suffix}` }).first()
    await row.waitFor({ state: 'visible', timeout: 10_000 })
    await row.click({ button: 'right' })
    // context menu appears with real actions
    await visible(page, '.row-menu, [role="menu"]')
    await page
      .getByText(/delete worker/i)
      .first()
      .click()
    // confirm dialog
    await visible(page, '.dlg')
    await page.locator('.dlg button:has-text("Delete")').last().click()
    const deadline = Date.now() + 12_000
    let gone = false
    while (Date.now() < deadline) {
      const list = await api(harness.consolePort, 'GET', `/api/v1/cells/${cell}/workers`)
      const workers = (list.body.data as never as { workers: { name: string }[] })?.workers ?? []
      if (!workers.some((w) => w.name === `bx-${suffix}`)) {
        gone = true
        break
      }
      await new Promise((r) => setTimeout(r, 400))
    }
    expect(gone).toBe(true)
    await page.close()
  }, 60_000)

  it('workers list: search filters rows live', async () => {
    expect(
      (
        await api(harness.consolePort, 'POST', `/api/v1/cells/${cell}/workers`, {
          teamId: team,
          name: `bf-${suffix}`,
        })
      ).status
    ).toBe(201)
    const page = await openPage('/workers')
    await page
      .locator('tr', { hasText: `bf-${suffix}` })
      .first()
      .waitFor({ state: 'visible', timeout: 10_000 })
    const search = page
      .locator('input[type="search"], input[placeholder*="ilter" i], input[placeholder*="earch" i]')
      .first()
    await search.fill('no-such-worker-xyz')
    await new Promise((r) => setTimeout(r, 600))
    const visibleRows = await page.locator('tbody tr').allTextContents()
    expect(visibleRows.join(' ')).not.toContain(`bf-${suffix}`)
    await search.fill(`bf-${suffix}`)
    await new Promise((r) => setTimeout(r, 600))
    const filtered = await page.locator('tbody tr').allTextContents()
    expect(filtered.join(' ')).toContain(`bf-${suffix}`)
    await page.close()
  }, 60_000)

  it('kv detail: write-key submits a real op and reports the honest PENDING state', async () => {
    // create the namespace through the API, then drive the detail page
    const created = await api(harness.consolePort, 'POST', `/api/v1/cells/${cell}/kv/namespaces`, {
      teamId: team,
      title: `kd-${suffix}`,
    })
    expect(created.status).toBe(201)
    const nsId = (created.body.data as never as { namespace: { namespace_id: string } }).namespace
      .namespace_id
    const page = await openPage(`/kv/${encodeURIComponent(nsId)}`)
    await waitText(page, 'body', new RegExp(`kd-${suffix}`))
    // open the write dialog and submit a key
    await page
      .getByRole('button', { name: /write|add|new key/i })
      .first()
      .click()
    await visible(page, '.dlg')
    await page.locator('.dlg input').first().fill('browser-key')
    await page.locator('.dlg textarea, .dlg input').nth(1).fill('written-by-chromium')
    await page.locator('.dlg button[type="submit"]').last().click()
    // no cell is connected in this harness — the page must say so honestly,
    // and the op must exist server-side in the plane
    const deadline = Date.now() + 10_000
    let submittedPut = false
    while (Date.now() < deadline) {
      const ops = await api(
        harness.consolePort,
        'GET',
        `/api/v1/cells/${cell}/kv/namespaces/${encodeURIComponent(nsId)}/ops`
      )
      const opList = (ops.body.data as never as { ops?: { kind: string }[] })?.ops ?? []
      if (opList.some((o) => o.kind === 'KV_PUT')) {
        submittedPut = true
        break
      }
      await new Promise((r) => setTimeout(r, 250))
    }
    expect(submittedPut).toBe(true)
    await waitText(page, '.toast.err', /write PENDING: op did not complete \(no cell\?\)/i, 20_000)
    await page.close()
  }, 60_000)

  it('deployments tab: activate button flips the active version server-side', async () => {
    // seed worker + two real versions through the API
    const wname = `bv-${suffix}`
    expect(
      (
        await api(harness.consolePort, 'POST', `/api/v1/cells/${cell}/workers`, {
          teamId: team,
          name: wname,
        })
      ).status
    ).toBe(201)
    const src = (v: string) => ({
      modules: [
        {
          name: 'main.js',
          type: 'esModule',
          text: `export default { fetch() { return new Response("${v}") } }\n`,
        },
      ],
    })
    for (const v of ['one', 'two']) {
      const d = await api(
        harness.consolePort,
        'POST',
        `/api/v1/cells/${cell}/teams/${team}/workers/${wname}/deploy-source`,
        src(v)
      )
      expect(d.status).toBe(201)
    }
    const detail = await api(
      harness.consolePort,
      'GET',
      `/api/v1/cells/${cell}/teams/${team}/workers/${wname}`
    )
    const versions =
      (detail.body.data as never as { versions: { versionId: string }[] })?.versions ?? []
    expect(versions.length).toBe(2)
    const first = versions[versions.length - 1]!.versionId // oldest
    // open the deployments tab and activate the older version
    const page = await openPage(`/workers/${wname}/deployments`)
    await waitText(page, 'body', /activate/i)
    const row = page.locator('tr', { hasText: first }).first()
    await row.getByRole('button', { name: /activate/i }).click()
    // server-side truth: the active version pointer moved
    const deadline = Date.now() + 12_000
    let activeNow = ''
    while (Date.now() < deadline) {
      const d2 = await api(
        harness.consolePort,
        'GET',
        `/api/v1/cells/${cell}/teams/${team}/workers/${wname}`
      )
      activeNow =
        (d2.body.data as never as { worker?: { activeVersionId: string } })?.worker
          ?.activeVersionId ?? ''
      if (activeNow === first) break
      await new Promise((r) => setTimeout(r, 400))
    }
    expect(activeNow).toBe(first)
    await page.close()
  }, 60_000)

  it('worker settings: hostnames render the canonical URL, kind/status and inline errors', async () => {
    // seed through the API: w1 owns a custom name, w2 is the page under test.
    // creation auto-attaches each worker's MANAGED hostname (harness domain).
    const w1 = `bha-${suffix}`
    const w2 = `bhb-${suffix}`
    const takenHost = `taken-${suffix}.example.com`
    const freeHost = `free-${suffix}.example.com`
    for (const w of [w1, w2]) {
      expect(
        (
          await api(harness.consolePort, 'POST', `/api/v1/cells/${cell}/workers`, {
            teamId: team,
            name: w,
          })
        ).status
      ).toBe(201)
    }
    expect(
      (
        await api(
          harness.consolePort,
          'POST',
          `/api/v1/cells/${cell}/teams/${team}/workers/${w1}/hostnames`,
          { hostname: takenHost }
        )
      ).status
    ).toBe(201)

    const page = await openPage(`/workers/${w2}/domains`)
    // canonical managed row: https link, copy button, MANAGED + VERIFIED badges
    await waitText(page, 'body', new RegExp(`${w2}\\.workers\\.example\\.com`))
    expect(
      await page.locator(`a[href="https://${w2}.workers.example.com"]`).count()
    ).toBeGreaterThan(0)
    expect(await page.locator(`[aria-label="Copy ${w2}.workers.example.com URL"]`).count()).toBe(1)
    const settingsText = (await page.locator('body').textContent()) ?? ''
    expect(settingsText).toContain('MANAGED')
    expect(settingsText).toContain('VERIFIED')

    const hostInput = page.locator('input[placeholder="api.example.com"]')

    // client-side validation lands inline in the section, not only in a toast
    await hostInput.fill('not a hostname')
    await hostInput.press('Enter')
    await waitText(page, '[role="alert"]', /valid hostname/i)

    // a hostname claimed by another worker shows the conflict inline
    await hostInput.fill(takenHost)
    await hostInput.press('Enter')
    await waitText(page, '[role="alert"]', /hostname already claimed/i)
    // server-side truth: nothing was attached
    let detail = await api(
      harness.consolePort,
      'GET',
      `/api/v1/cells/${cell}/teams/${team}/workers/${w2}`
    )
    expect(
      ((detail.body.data as never as { hostnames?: { hostname: string }[] })?.hostnames ?? []).some(
        (h) => h.hostname === takenHost
      )
    ).toBe(false)

    // a free hostname attaches and renders as a CUSTOM row
    await hostInput.fill(freeHost)
    await hostInput.press('Enter')
    await waitText(page, 'body', new RegExp(freeHost.replace(/\./g, '\\.')))
    detail = await api(
      harness.consolePort,
      'GET',
      `/api/v1/cells/${cell}/teams/${team}/workers/${w2}`
    )
    const attached =
      (detail.body.data as never as { hostnames?: { hostname: string; kind: string }[] })
        ?.hostnames ?? []
    expect(attached.some((h) => h.hostname === freeHost && h.kind === 'CUSTOM')).toBe(true)

    // remove — the row and the server-side claim both disappear
    await page
      .locator('tr', { hasText: freeHost })
      .first()
      .getByRole('button', { name: /remove/i })
      .click()
    const deadline = Date.now() + 10_000
    let gone = false
    while (Date.now() < deadline) {
      detail = await api(
        harness.consolePort,
        'GET',
        `/api/v1/cells/${cell}/teams/${team}/workers/${w2}`
      )
      const left =
        (detail.body.data as never as { hostnames?: { hostname: string }[] })?.hostnames ?? []
      if (!left.some((h) => h.hostname === freeHost)) {
        gone = true
        break
      }
      await new Promise((r) => setTimeout(r, 300))
    }
    expect(gone).toBe(true)
    await page.close()
  }, 60_000)
})
