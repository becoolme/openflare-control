// @vitest-environment node
/**
 * Browser e2e for the GitHub deploy surfaces that e2e.browser.test.ts does not
 * click: editing cancel, re-enabling a disabled binding, the source-change
 * warning, repository browsing, build settings reload/remove, older builds,
 * event/stage refresh, history reset and the installation dialog (cancel,
 * paginated discovery, status edits). Real plane + console + Chromium; only
 * GitHub's REST responses behind the real catalog server are substituted.
 */
import { generateKeyPairSync } from 'node:crypto'
import { existsSync } from 'node:fs'
import type { Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { chromium, type Browser, type Locator, type Page } from 'playwright'
import { GitHubAppClient } from '../../git-runner/lib/githubApp.mjs'
import { createCatalogServer } from '../../git-runner/lib/catalogServer.mjs'
import { adminCookie, api, bootHarness, type Harness, signedInContext } from './harness.js'

const run = !!process.env.DATABASE_URL && existsSync('.output/public/index.html')

const APP_ID = '123456'
const MAIN_INSTALL = '771133'
const PAGE1_EXTRA = '771200'
const PAGE2_INSTALL = '771300'

/** Same shape as gitCatalogFixture, but the App's installation list is
 *  paginated so the dialog's "More installations" button has a next page. */
async function catalogFixture() {
  const gitRunnerToken = 'git-browser-fixture-runner-token-catalog-only'
  const repo = { id: 97, owner: { login: 'octo' }, name: 'import-me', default_branch: 'trunk' }
  const { privateKey } = generateKeyPairSync('rsa', {
    modulusLength: 2048,
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    publicKeyEncoding: { type: 'spki', format: 'pem' },
  })
  const install = (id: number, login: string) => ({
    id,
    app_id: Number(APP_ID),
    account: { type: 'Organization', login },
    suspended_at: null,
  })
  const next = { headers: { link: '<https://api.github.com/unused>; rel="next"' } }
  const github = new GitHubAppClient({
    privateKey,
    appId: APP_ID,
    fetchImpl: async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input))
      const auth = new Headers(init?.headers).get('authorization')
      const second = url.searchParams.get('page') === '2'
      if (url.pathname === '/app/installations' && auth?.startsWith('Bearer eyJ')) {
        return second
          ? Response.json([install(Number(PAGE2_INSTALL), 'octo-two')])
          : Response.json(
              [install(Number(MAIN_INSTALL), 'octo'), install(Number(PAGE1_EXTRA), 'octo-one')],
              next
            )
      }
      if (
        url.pathname === `/app/installations/${MAIN_INSTALL}/access_tokens` &&
        init?.method === 'POST'
      ) {
        const body = JSON.parse(String(init.body))
        if (body.permissions?.metadata === 'read')
          return Response.json({ token: 'fixture-list-only' })
        if (body.permissions?.contents === 'read' && JSON.stringify(body.repository_ids) === '[97]')
          return Response.json({ token: 'fixture-only-repo-97' })
      }
      if (url.pathname.endsWith('/access_tokens')) return new Response(null, { status: 403 })
      if (url.pathname === '/installation/repositories' && auth === 'Bearer fixture-list-only') {
        return second
          ? Response.json({ repositories: [repo] })
          : Response.json({ repositories: [{ ...repo, id: 54, name: 'other' }] }, next)
      }
      if (auth === 'Bearer fixture-only-repo-97') {
        if (url.pathname === '/installation/repositories')
          return Response.json({ repositories: [repo] })
        if (url.pathname === '/repos/octo/import-me/branches') {
          return second
            ? Response.json([{ name: 'release/v2', commit: { sha: 'c'.repeat(40) } }])
            : Response.json([{ name: 'trunk', commit: { sha: 'd'.repeat(40) } }], next)
        }
      }
      return new Response(null, { status: 403 })
    },
  })
  const server: Server = createCatalogServer(github, gitRunnerToken)
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  return {
    config: {
      gitRunnerToken,
      gitCatalogUrl: 'http://127.0.0.1:' + (server.address() as AddressInfo).port + '/catalog',
    },
    close: () =>
      new Promise<void>((resolve, reject) => server.close((e) => (e ? reject(e) : resolve()))),
  }
}

describe.skipIf(!run)('git deploy browser e2e (gap coverage)', () => {
  let h: Harness
  let browser: Browser
  let catalog: Awaited<ReturnType<typeof catalogFixture>>
  const suffix = Math.random().toString(16).slice(2, 8)
  const cell = `gt-${suffix}`
  const team = `gt-team-${suffix}`
  const installation = {
    appId: APP_ID,
    accountLogin: 'octo',
    accountType: 'Organization',
    privateKeySecretRef: 'file:/run/secrets/github_app_private_key',
    webhookSecretRef: 'file:/run/secrets/github_webhook_secret',
  }

  beforeAll(async () => {
    catalog = await catalogFixture()
    h = await bootHarness(catalog.config)
    browser = await chromium.launch()
    expect((await api(h.consolePort, 'POST', '/api/v1/cells', { cellId: cell })).status).toBe(201)
    expect(
      (await api(h.consolePort, 'POST', '/api/v1/teams', { teamId: team, name: 'GT' })).status
    ).toBe(201)
    expect(
      (
        await api(
          h.consolePort,
          'PUT',
          `/api/v1/git-deploy/installations/${MAIN_INSTALL}`,
          installation
        )
      ).status
    ).toBe(201)
  }, 60_000)

  afterAll(async () => {
    await browser?.close()
    await h?.close()
    await catalog?.close()
  })

  async function openPage(path: string): Promise<Page> {
    const ctx = await signedInContext(browser, h.consolePort, {
      baseURL: `http://127.0.0.1:${h.consolePort}`,
    })
    const page = await ctx.newPage()
    page.setDefaultTimeout(10_000)
    page.on('pageerror', (err) => console.error('[pageerror]', String(err).slice(0, 200)))
    // no `networkidle`: pages that poll never reach network silence. The SPA
    // is client-rendered, so wait for `<main>` (present only once Vue has
    // mounted) and let the tests' explicit waits do the fine-grained
    // synchronization.
    await page.goto(path, { waitUntil: 'domcontentloaded', timeout: 20_000 })
    await page.getByRole('main').first().waitFor()
    return page
  }

  const scopeOf = (worker: string) =>
    `/api/v1/cells/${cell}/teams/${team}/workers/${worker}/git-deploy`

  async function createWorker(name: string) {
    expect(
      (await api(h.consolePort, 'POST', `/api/v1/cells/${cell}/workers`, { teamId: team, name }))
        .status
    ).toBe(201)
  }

  async function bind(worker: string, repository: string, extra: Record<string, unknown> = {}) {
    const res = await api(h.consolePort, 'PUT', `${scopeOf(worker)}/binding`, {
      installationId: MAIN_INSTALL,
      repository,
      branch: 'main',
      rootDirectory: '.',
      ...extra,
    })
    expect(res.status, JSON.stringify(res.body)).toBeLessThan(300)
    return (res.body.data as never as { binding: { bindingId: string } }).binding.bindingId
  }

  async function readBinding(worker: string) {
    const res = await api(h.consolePort, 'GET', `${scopeOf(worker)}/binding`)
    return (res.body.data as never as { binding: Record<string, unknown> }).binding
  }

  async function buildEnv(worker: string) {
    const res = await api(h.consolePort, 'GET', `${scopeOf(worker)}/build-environment`)
    return res.body.data as never as {
      revision: string
      variables: { name: string; value?: string; secret: boolean }[]
    }
  }

  /** PUT build-environment needs If-Match, which the shared api helper cannot send. */
  async function putBuildEnv(worker: string, variables: unknown[]) {
    const { revision } = await buildEnv(worker)
    const res = await fetch(
      `http://127.0.0.1:${h.consolePort}${scopeOf(worker)}/build-environment`,
      {
        method: 'PUT',
        headers: {
          cookie: await adminCookie(h.consolePort),
          'x-openflare-console-request': '1',
          'content-type': 'application/json',
          'if-match': '"' + revision + '"',
        },
        body: JSON.stringify(variables),
      }
    )
    expect(res.status, await res.clone().text()).toBe(200)
  }

  async function readInstallations() {
    const res = await api(h.consolePort, 'GET', '/api/v1/git-deploy/installations')
    return (
      (res.body.data as never as { installations: Record<string, unknown>[] })?.installations ?? []
    )
  }

  const gitCard = (page: Page) =>
    page
      .locator('section.card')
      .filter({ has: page.getByText('GitHub deployments', { exact: true }) })

  /** Manual registration lives under the installations card's Advanced
   *  disclosure; expand it (once) and open the Add installation dialog. */
  const openManualRegistration = async (scope: Locator) => {
    const advanced = scope.locator('[data-test="git-installations-advanced"]')
    if ((await advanced.getAttribute('open')) === null) await advanced.locator('summary').click()
    await scope.getByRole('button', { name: 'Add installation', exact: true }).click()
  }

  let jobSeq = 0
  async function insertJob(
    worker: string,
    bindingId: string,
    repo: string,
    commitSha: string,
    status: string,
    minutesAgo: number
  ) {
    const deploymentId = `gd${(++jobSeq).toString(16).padStart(6, '0')}${suffix}`.padEnd(26, '0')
    await h.pool.query(
      `insert into plane_git_deployments
         (deployment_id, binding_id, delivery_id, installation_id, team_id, cell_id,
          worker_id, worker_name, repo_owner, repo_name, branch, ref, commit_sha,
          root_directory, status, finished_at, created_at, updated_at)
       values ($1,$2,$3,$4,$5,$6,$7,$8,'octo',$9,'main','refs/heads/main',$10,'.',$11,
          now() - make_interval(mins => $12), now() - make_interval(mins => $12),
          now() - make_interval(mins => $12))`,
      [
        deploymentId,
        bindingId,
        `delivery-${deploymentId}`,
        MAIN_INSTALL,
        team,
        cell,
        `${team}:${worker}`,
        worker,
        repo,
        commitSha,
        status,
        minutesAgo,
      ]
    )
    return deploymentId
  }

  it('cancels an edit, warns on source change, edits build variables and picks a repository from the catalog', async () => {
    const worker = `gedit-${suffix}`
    await createWorker(worker)
    await bind(worker, 'octo/other')
    await putBuildEnv(worker, [
      { name: 'ALPHA', secret: false, value: 'one' },
      { name: 'BETA', secret: false, value: 'two' },
    ])
    const page = await openPage(`/workers/${worker}/settings?team=${team}`)
    try {
      const card = gitCard(page)
      const form = card.getByRole('form', { name: 'Repository binding' })
      await card.getByRole('link', { name: 'octo/other' }).waitFor()

      // --- Cancel while editing: draft discarded, nothing written
      await card.getByRole('button', { name: 'Edit', exact: true }).click()
      await form.getByPlaceholder('owner/repo').fill('octo/never-saved')
      await card.getByRole('button', { name: 'Cancel', exact: true }).click()
      await form.waitFor({ state: 'detached' })
      await card.getByRole('link', { name: 'octo/other' }).waitFor()
      expect(await card.getByText('octo/never-saved').count()).toBe(0)
      expect((await readBinding(worker)).repository).toBe('octo/other')
      // re-entering edit starts from the stored binding, not the discarded draft
      await card.getByRole('button', { name: 'Edit', exact: true }).click()
      expect(await form.getByPlaceholder('owner/repo').inputValue()).toBe('octo/other')
      await card.getByRole('button', { name: 'Cancel', exact: true }).click()
      await form.waitFor({ state: 'detached' })

      // --- Build settings: remove a variable and save; Reload discards drafts
      const settings = page
        .locator('details')
        .filter({ has: page.locator('summary', { hasText: 'Git build variables and secrets' }) })
      await settings.locator('summary').click()
      const names = settings.getByLabel('Build variable name')
      await expect.poll(() => names.count()).toBe(2)
      expect(await names.nth(0).inputValue()).toBe('ALPHA')
      await settings.locator('.build-var').nth(0).getByRole('button', { name: 'Remove' }).click()
      // the row holds a typed value, so removal needs the confirming click
      await settings
        .locator('.build-var')
        .nth(0)
        .getByRole('button', { name: 'Confirm remove' })
        .click()
      await expect.poll(() => names.count()).toBe(1)
      expect(await names.nth(0).inputValue()).toBe('BETA')
      await settings.getByRole('button', { name: 'Save build settings' }).click()
      await settings.getByText('Saved for new builds').waitFor()
      expect((await buildEnv(worker)).variables).toEqual([
        { name: 'BETA', secret: false, value: 'two' },
      ])

      // server-side change + an unsaved local row: cancelling Reload keeps the
      // draft; confirming it discards the draft and shows server truth
      await putBuildEnv(worker, [{ name: 'BETA', secret: false, value: 'three' }])
      await settings.getByRole('button', { name: 'Add build variable' }).click()
      await expect.poll(() => names.count()).toBe(2)
      await settings.getByRole('button', { name: 'Reload', exact: true }).click()
      let discard = page.getByRole('alertdialog')
      await expect
        .poll(() => discard.textContent())
        .toContain('Reload build variables and discard the unsaved changes?')
      await discard.getByRole('button', { name: 'Cancel' }).click()
      await discard.waitFor({ state: 'detached' })
      expect(await names.count()).toBe(2)
      await settings.getByRole('button', { name: 'Reload', exact: true }).click()
      discard = page.getByRole('alertdialog')
      await discard.getByRole('button', { name: 'Reload', exact: true }).click()
      await discard.waitFor({ state: 'detached' })
      await expect.poll(() => names.count()).toBe(1)
      await expect
        .poll(() => settings.getByLabel('Build variable value').first().inputValue())
        .toBe('three')
      expect(await settings.getByText('Saved for new builds').count()).toBe(0)

      // --- Source-change warning only while the source differs
      const warning = card.getByText(
        'Changing the Git source clears its build variables and secrets for future builds.'
      )
      await card.getByRole('button', { name: 'Edit', exact: true }).click()
      await form.waitFor()
      expect(await warning.count()).toBe(0)
      await form.getByLabel('Branch').fill('develop')
      await warning.waitFor()
      await form.getByLabel('Branch').fill('main')
      await warning.waitFor({ state: 'detached' })

      // --- Browse repositories and actually pick one (paged repo + default branch)
      await form.getByRole('button', { name: 'Browse repositories' }).click()
      // Every catalog page loads on its own: the second-page repository is
      // searchable without a separate "load repositories" step.
      const repoSearch = form.getByRole('combobox', { name: 'Authorized repository' })
      await repoSearch.click()
      await form.getByRole('option', { name: 'octo/other' }).waitFor()
      await repoSearch.fill('import')
      await form.getByRole('option', { name: 'octo/import-me' }).click()
      expect(await repoSearch.inputValue()).toBe('octo/import-me')
      // the default branch is auto-selected once its page loads
      await expect.poll(() => form.getByLabel('Repository branch').inputValue()).toBe('trunk')
      await expect
        .poll(() => form.getByPlaceholder('owner/repo').inputValue())
        .toBe('octo/import-me')
      expect(await form.getByLabel('Branch', { exact: true }).inputValue()).toBe('trunk')
      // the picked source differs from the binding, so the warning is shown
      await warning.waitFor()
      await form.getByRole('button', { name: 'Close repository list' }).click()
      await form.getByRole('button', { name: 'Update', exact: true }).click()
      await form.waitFor({ state: 'detached' })
      await expect
        .poll(async () => {
          const b = await readBinding(worker)
          return `${b.repository}@${b.branch}`
        })
        .toBe('octo/import-me@trunk')
      await card.getByRole('link', { name: 'octo/import-me' }).waitFor()
      // the source change cleared the stored build variables, as warned
      expect((await buildEnv(worker)).variables).toEqual([])
      expect((await readBinding(worker)).hasBuildEnvironment).toBeUndefined()
    } finally {
      await page.context().close()
    }
  }, 90_000)

  it('pages older builds, refreshes events and stage logs, and resets a commit search', async () => {
    const worker = `ghist-${suffix}`
    const repo = `hist-${suffix}`
    await createWorker(worker)
    const bindingId = await bind(worker, `octo/${repo}`)
    // 27 builds: the page shows the latest plus 24 history rows (25 fetched)
    const shas: string[] = []
    let latestId = ''
    for (let i = 0; i < 27; i++) {
      const sha = (i + 1).toString(16).padStart(2, '0').repeat(20)
      shas.push(sha)
      const id = await insertJob(worker, bindingId, repo, sha, i === 0 ? 'FAILED' : 'SUCCEEDED', i)
      if (i === 0) latestId = id
    }
    const page = await openPage(`/workers/${worker}/settings?team=${team}`)
    try {
      const card = gitCard(page)
      const historyRows = card.locator('details > summary.mono')
      await expect.poll(() => historyRows.count()).toBe(24)
      expect(await historyRows.last().textContent()).toContain(shas[24]!.slice(0, 8))

      // --- Older builds: appends the two remaining jobs and exhausts the cursor
      const older = card.getByRole('button', { name: 'Older builds' })
      await older.click()
      await expect.poll(() => historyRows.count()).toBe(26)
      expect(await historyRows.last().textContent()).toContain(shas[26]!.slice(0, 8))
      await older.waitFor({ state: 'detached' })

      // --- Find builds, then Reset history restores the default list
      const commit = card.getByPlaceholder('Commit SHA or prefix')
      await commit.fill(shas[5]!.slice(0, 10))
      await card.getByRole('button', { name: 'Find builds' }).click()
      await expect.poll(() => historyRows.count()).toBe(1)
      expect(await historyRows.first().textContent()).toContain(shas[5]!.slice(0, 8))
      const reset = card.getByRole('button', { name: 'Reset history' })
      await reset.click()
      await reset.waitFor({ state: 'detached' })
      await expect.poll(() => historyRows.count()).toBe(24)
      expect(await commit.inputValue()).toBe('')
      expect(await card.getByText('No matching builds').count()).toBe(0)
      await older.waitFor()

      // --- Refresh events: an event written after opening appears on refresh
      const events = card
        .locator('details')
        .filter({ has: page.locator('summary', { hasText: 'Build events' }) })
        .first()
      await events.locator('summary').click()
      await events.getByText('No events recorded').waitFor()
      await h.pool.query(
        `insert into plane_git_deployment_events(deployment_id,state,step,message)
           values ($1,'FAILED','build','fixture event after refresh')`,
        [latestId]
      )
      await events.getByRole('button', { name: 'Refresh events' }).click()
      await events.getByText(/fixture event after refresh/).waitFor()
      expect(await events.getByText('No events recorded').count()).toBe(0)

      // --- Refresh stages: a stage captured after opening shows up on refresh
      const stages = card
        .locator('details')
        .filter({ has: page.locator('summary', { hasText: 'Stage logs' }) })
        .first()
      await stages.locator('summary').click()
      await stages.getByText('No retained stage logs').waitFor()
      await h.pool.query(
        "insert into plane_git_stage_logs(deployment_id,attempt,stage,stdout,stderr,truncated) values ($1,1,'build','refreshed stdout','',false)",
        [latestId]
      )
      await stages.getByRole('button', { name: 'Refresh stages' }).click()
      const select = stages.getByLabel('Attempt and stage')
      await select.getByRole('option', { name: /Attempt 1 · build/ }).waitFor({ state: 'attached' })
      await select.selectOption('1/build')
      await stages.getByText('refreshed stdout').waitFor()
    } finally {
      await page.context().close()
    }
  }, 90_000)

  it('re-enables a DISABLED binding with Connect', async () => {
    const worker = `gdis-${suffix}`
    await createWorker(worker)
    await bind(worker, `octo/dis-${suffix}`, { status: 'DISABLED' })
    expect((await readBinding(worker)).status).toBe('DISABLED')
    const page = await openPage(`/workers/${worker}/settings?team=${team}`)
    try {
      const card = gitCard(page)
      await card.getByText('DISABLED', { exact: true }).waitFor()
      expect(await card.getByRole('button', { name: 'Pause' }).count()).toBe(0)
      const unbind = card.locator('[data-test="git-unbind"]')
      await unbind.waitFor()
      await card.getByRole('button', { name: 'Connect', exact: true }).click()
      await expect.poll(async () => (await readBinding(worker)).status).toBe('ACTIVE')
      await card.getByRole('button', { name: 'Pause', exact: true }).waitFor()
      await unbind.waitFor({ state: 'detached' })
      await card.getByText('ACTIVE', { exact: true }).waitFor()
      expect(await card.getByRole('button', { name: 'Connect', exact: true }).count()).toBe(0)
    } finally {
      await page.context().close()
    }
  }, 60_000)

  it('installation dialog: cancel, paginated discovery, register and status edits', async () => {
    const page = await openPage('/settings#github')
    try {
      const card = page.locator('#github')
      await card.getByText(MAIN_INSTALL).first().waitFor()
      const add = page.getByRole('dialog', { name: 'Add installation' })

      // --- More installations: page 2 adds a choice; Cancel writes nothing
      await openManualRegistration(card)
      await add.getByRole('button', { name: 'Find installations' }).click()
      const account = add.getByLabel('GitHub account')
      await account
        .getByRole('option', { name: new RegExp(PAGE1_EXTRA) })
        .waitFor({ state: 'attached' })
      // registered installations are not offered again
      expect(await account.getByRole('option', { name: new RegExp(MAIN_INSTALL) }).count()).toBe(0)
      expect(await account.getByRole('option', { name: new RegExp(PAGE2_INSTALL) }).count()).toBe(0)
      const more = add.getByRole('button', { name: 'More installations' })
      await more.click()
      await account
        .getByRole('option', { name: new RegExp(PAGE2_INSTALL) })
        .waitFor({ state: 'attached' })
      await more.waitFor({ state: 'detached' })
      await account.selectOption(PAGE2_INSTALL)
      expect(await add.getByLabel('Installation ID').inputValue()).toBe(PAGE2_INSTALL)
      expect(await add.getByLabel('Account login').inputValue()).toBe('octo-two')
      await add.getByRole('button', { name: 'Cancel', exact: true }).click()
      await add.waitFor({ state: 'detached' })
      expect((await readInstallations()).map((i) => i.installationId)).not.toContain(PAGE2_INSTALL)

      // a reopened dialog starts clean, then registers the page-2 installation
      await openManualRegistration(card)
      expect(await add.getByLabel('Installation ID').inputValue()).toBe('')
      await add.getByRole('button', { name: 'Find installations' }).click()
      await add.getByRole('button', { name: 'More installations' }).click()
      await account
        .getByRole('option', { name: new RegExp(PAGE2_INSTALL) })
        .waitFor({ state: 'attached' })
      await account.selectOption(PAGE2_INSTALL)
      await add.getByRole('button', { name: 'Register', exact: true }).click()
      await add.waitFor({ state: 'detached' })
      await expect
        .poll(async () =>
          (await readInstallations()).find((i) => i.installationId === PAGE2_INSTALL)
        )
        .toMatchObject({ accountLogin: 'octo-two', appId: APP_ID, status: 'ACTIVE' })

      // --- Edit: change Status to SUSPENDED and save
      const row = card.locator('tr', { hasText: PAGE2_INSTALL })
      const edit = page.getByRole('dialog', { name: 'Edit installation' })
      const statusOf = async () =>
        (await readInstallations()).find((i) => i.installationId === PAGE2_INSTALL)?.status
      await row.getByRole('button', { name: 'Edit', exact: true }).click()
      expect(await edit.getByLabel('Status').inputValue()).toBe('ACTIVE')
      await edit.getByLabel('Status').selectOption('SUSPENDED')
      await edit.getByRole('button', { name: 'Save', exact: true }).click()
      await edit.waitFor({ state: 'detached' })
      await expect.poll(statusOf).toBe('SUSPENDED')
      await row.getByText('SUSPENDED', { exact: true }).waitFor()
      await row.getByRole('button', { name: 'Activate' }).waitFor()

      // Cancel on the Edit dialog discards the status change
      await row.getByRole('button', { name: 'Edit', exact: true }).click()
      await edit.getByLabel('Status').selectOption('ACTIVE')
      await edit.getByRole('button', { name: 'Cancel', exact: true }).click()
      await edit.waitFor({ state: 'detached' })
      expect(await statusOf()).toBe('SUSPENDED')
      expect(await row.getByText('SUSPENDED', { exact: true }).count()).toBe(1)

      // and back to ACTIVE through the Edit dialog
      await row.getByRole('button', { name: 'Edit', exact: true }).click()
      expect(await edit.getByLabel('Status').inputValue()).toBe('SUSPENDED')
      await edit.getByLabel('Status').selectOption('ACTIVE')
      await edit.getByRole('button', { name: 'Save', exact: true }).click()
      await edit.waitFor({ state: 'detached' })
      await expect.poll(statusOf).toBe('ACTIVE')
      await row.getByRole('button', { name: 'Suspend' }).waitFor()

      // Direct suspension is a two-step action that names the affected binding count.
      await row.getByRole('button', { name: 'Suspend' }).click()
      const suspendDialog = page.getByRole('alertdialog')
      await expect
        .poll(() => suspendDialog.textContent())
        .toContain('Suspend installation for octo-two?')
      expect(await suspendDialog.textContent()).toContain('0 bound projects are affected.')
      expect(await statusOf()).toBe('ACTIVE')
      await suspendDialog.getByRole('button', { name: 'Cancel', exact: true }).click()
      await suspendDialog.waitFor({ state: 'detached' })
      expect(await statusOf()).toBe('ACTIVE')

      await row.getByRole('button', { name: 'Suspend' }).click()
      await suspendDialog.getByRole('button', { name: 'Suspend installation' }).click()
      await expect.poll(statusOf).toBe('SUSPENDED')
      // Activation stays a one-click recovery.
      await row.getByRole('button', { name: 'Activate' }).click()
      await expect.poll(statusOf).toBe('ACTIVE')
    } finally {
      await page.context().close()
    }
  }, 90_000)

  it('links an unbound worker to installation management when none is active', async () => {
    const worker = `gman-${suffix}`
    await createWorker(worker)
    const all = await readInstallations()
    const suspend = async (status: string) => {
      for (const row of all)
        expect(
          (
            await api(
              h.consolePort,
              'PUT',
              `/api/v1/git-deploy/installations/${row.installationId}`,
              {
                appId: row.appId,
                accountLogin: row.accountLogin,
                accountType: row.accountType,
                privateKeySecretRef: row.privateKeySecretRef,
                webhookSecretRef: row.webhookSecretRef,
                status,
              }
            )
          ).status
        ).toBeLessThan(300)
    }
    await suspend('SUSPENDED')
    const page = await openPage(`/workers/${worker}/settings?team=${team}`)
    try {
      const card = gitCard(page)
      await card.getByText('No active installations').waitFor()
      expect(await card.getByRole('form', { name: 'Repository binding' }).count()).toBe(0)
      await card.getByRole('link', { name: 'Manage installations' }).click()
      await page.waitForURL(/\/settings#github$/)
      await page.locator('#github').getByText('GitHub installations').waitFor()
      await page.locator('#github').getByText('SUSPENDED', { exact: true }).first().waitFor()
    } finally {
      await page.context().close()
      await suspend('ACTIVE')
    }
  }, 60_000)
})
