// @vitest-environment node
/**
 * Browser e2e for the admin surfaces: API keys, CLI login approval, cells,
 * backups, alert rules, platform update (against a fake updater sidecar) and
 * the TeamMembers card. Real plane + real console server + real Chromium.
 *
 * The harness has no backup-runner and no backup directory, so this file
 * plays the runner itself by flipping plane_backup_jobs rows the same way
 * the internal /api/internal/backup/jobs/:id/complete route does. The
 * updater sidecar is a tiny in-process fake wired through
 * OPENFLARE_UPDATER_URL / OPENFLARE_UPDATER_TOKEN (bootHarness forwards
 * process.env to the console child process).
 */
import { createHash, randomBytes } from 'node:crypto'
import { existsSync } from 'node:fs'
import { createServer, type IncomingMessage, type Server } from 'node:http'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { chromium, type Browser, type Page } from 'playwright'
import { api, bootHarness, type Harness, ingestPodReport, signedInContext } from './harness.js'

const run =
  !!process.env.DATABASE_URL && existsSync(join(process.cwd(), '.output/public/index.html'))

const UPDATER_TOKEN = 'fake-updater-token-0123456789abcdef'

interface FakeJob {
  id: string
  targetVersion: string
  status: 'QUEUED' | 'RUNNING' | 'SUCCEEDED' | 'FAILED' | 'INTERRUPTED'
  step: string
  createdAt: string
  startedAt: string | null
  finishedAt: string | null
  error: string | null
  log: string[]
  polls: number
  kind?: 'update' | 'edge-mode'
  edgeModeTarget?: 'proxied' | 'dns-only' | null
}

/** Minimal stand-in for apps/updater/server.mjs speaking the same {data} envelope. */
function startFakeUpdater() {
  const state = {
    currentVersion: 'v1.0.0',
    latestVersion: null as string | null,
    checkedAt: null as string | null,
    checks: 0,
    channel: 'stable' as 'stable' | 'rc',
    channelBodies: [] as unknown[],
    updateBodies: [] as unknown[],
    edgeBodies: [] as unknown[],
    edgeMode: 'proxied' as 'proxied' | 'dns-only',
    unauthorized: 0,
    job: null as FakeJob | null,
    releaseNotes: {
      state: 'ok',
      currentVersion: 'v1.0.0',
      targetVersion: 'v1.1.0',
      versions: [
        {
          version: 'v1.1.0',
          title: 'target release',
          entries: [
            'Target release headline feature',
            'Target release reliability fix',
            'Target release security hardening',
            'Target release runtime improvement',
            'Target release console polish',
            'Target release installer fix',
            'Target release migration note',
            'Target release operations note',
          ],
        },
        {
          version: 'v1.0.1',
          title: 'intermediate release',
          entries: ['Intermediate release fix'],
        },
      ],
      error: null,
    },
  }
  const summary = (j: FakeJob | null) => {
    if (!j) return null
    const { log: _log, polls: _polls, ...rest } = j
    return rest
  }
  const serialize = (j: FakeJob) => {
    const { polls: _polls, ...rest } = j
    return rest
  }
  const readBody = (req: IncomingMessage) =>
    new Promise<string>((resolve) => {
      let buf = ''
      req.on('data', (d) => (buf += String(d)))
      req.on('end', () => resolve(buf))
    })
  const server: Server = createServer(async (req, res) => {
    const send = (status: number, body: unknown) =>
      res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body))
    if (req.headers.authorization !== `Bearer ${UPDATER_TOKEN}`) {
      state.unauthorized++
      return send(401, { error: { code: 'UNAUTHORIZED', message: 'unauthorized' } })
    }
    const url = new URL(req.url ?? '/', 'http://u')
    if (req.method === 'GET' && url.pathname === '/v1/status') {
      return send(200, {
        data: {
          enabled: true,
          mode: 'git-checkout-compose',
          registry: 'ghcr.io/openflare',
          currentVersion: state.currentVersion,
          currentVersionSource: 'env',
          currentVersionValid: true,
          latestVersion: state.latestVersion,
          updateAvailable: !!state.latestVersion && state.latestVersion !== state.currentVersion,
          releaseNotes:
            state.latestVersion && state.latestVersion !== state.currentVersion
              ? state.releaseNotes
              : null,
          incompleteVersion: null,
          checkedAt: state.checkedAt,
          support: { supported: true, reason: null },
          edgeUpstreamHoldMs: 60000,
          edgeMode: { mode: state.edgeMode, baseDomain: 'edge.example.com', available: true },
          updateChannel: {
            channel: state.channel,
            configured: state.channel,
            source: 'env',
            available: true,
            error: null,
          },
          job: summary(state.job),
        },
      })
    }
    if (req.method === 'POST' && url.pathname === '/v1/check') {
      state.checks++
      state.latestVersion = 'v1.1.0'
      state.checkedAt = new Date().toISOString()
      return send(200, {
        data: {
          currentVersion: state.currentVersion,
          latestVersion: state.latestVersion,
          updateAvailable: state.latestVersion !== state.currentVersion,
          releaseNotes: state.releaseNotes,
          incompleteVersion: null,
          checkedAt: state.checkedAt,
        },
      })
    }
    if (req.method === 'POST' && url.pathname === '/v1/update-channel') {
      const body = JSON.parse((await readBody(req)) || '{}')
      state.channelBodies.push(body)
      if (body.confirmChannel !== body.channel || !['stable', 'rc'].includes(body.channel)) {
        return send(400, { error: { code: 'CHANNEL_INVALID', message: 'invalid channel' } })
      }
      state.channel = body.channel
      return send(200, {
        data: {
          updateChannel: {
            channel: state.channel,
            configured: state.channel,
            source: 'env',
            available: true,
            error: null,
          },
        },
      })
    }
    if (req.method === 'POST' && url.pathname === '/v1/update') {
      const body = JSON.parse((await readBody(req)) || '{}')
      state.updateBodies.push(body)
      if (body.confirmTarget !== body.targetVersion) {
        return send(400, { error: { code: 'CONFIRMATION_REQUIRED', message: 'confirm' } })
      }
      state.job = {
        id: 'job-' + randomBytes(4).toString('hex'),
        targetVersion: body.targetVersion,
        status: 'QUEUED',
        step: 'queued',
        createdAt: new Date().toISOString(),
        startedAt: null,
        finishedAt: null,
        error: null,
        log: ['queued'],
        polls: 0,
      }
      return send(202, { data: { job: serialize(state.job) } })
    }
    if (req.method === 'POST' && url.pathname === '/v1/edge-mode') {
      const body = JSON.parse((await readBody(req)) || '{}')
      state.edgeBodies.push(body)
      if (body.mode !== 'proxied' && body.mode !== 'dns-only') {
        return send(400, {
          error: { code: 'MODE_INVALID', message: 'mode must be proxied or dns-only' },
        })
      }
      if (body.confirmMode !== body.mode) {
        return send(400, {
          error: { code: 'CONFIRMATION_REQUIRED', message: 'confirmMode must exactly match mode' },
        })
      }
      state.job = {
        id: 'job-' + randomBytes(4).toString('hex'),
        targetVersion: state.currentVersion,
        status: 'QUEUED',
        step: 'queued',
        createdAt: new Date().toISOString(),
        startedAt: null,
        finishedAt: null,
        error: null,
        log: ['queued'],
        polls: 0,
        kind: 'edge-mode',
        edgeModeTarget: body.mode,
      }
      return send(202, { data: { job: serialize(state.job) } })
    }
    const m = /^\/v1\/jobs\/([a-z0-9-]+)$/.exec(url.pathname)
    if (req.method === 'GET' && m) {
      const j = state.job
      if (!j || j.id !== m[1]) return send(404, { error: { code: 'JOB_NOT_FOUND', message: 'nf' } })
      j.polls++
      // queued -> running -> succeeded, one transition per poll
      if (j.polls === 1) {
        j.status = 'RUNNING'
        j.step = j.kind === 'edge-mode' ? 'dns-flip' : 'runtime'
        j.startedAt = new Date().toISOString()
        j.log.push(j.kind === 'edge-mode' ? 'flipping dns proxy state' : 'updating worker runtime')
      } else if (j.polls >= 5) {
        j.status = 'SUCCEEDED'
        j.step = 'done'
        j.finishedAt = new Date().toISOString()
        if (j.kind === 'edge-mode') {
          j.log.push('edge mode is now ' + j.edgeModeTarget)
          state.edgeMode = j.edgeModeTarget ?? state.edgeMode
        } else {
          j.log.push('verified release ' + j.targetVersion)
          state.currentVersion = j.targetVersion
        }
      }
      return send(200, { data: { job: serialize(j) } })
    }
    send(404, { error: { code: 'NOT_FOUND', message: 'nf' } })
  })
  return { server, state }
}

describe.skipIf(!run)('admin surfaces browser e2e', () => {
  let h: Harness
  let browser: Browser
  let updater: ReturnType<typeof startFakeUpdater>
  const suffix = Math.random().toString(16).slice(2, 8)
  const cell = `adm-${suffix}`
  const team = `adm-team-${suffix}`

  beforeAll(async () => {
    updater = startFakeUpdater()
    await new Promise<void>((r) => updater.server.listen(0, '127.0.0.1', r))
    const updaterPort = (updater.server.address() as { port: number }).port
    // bootHarness spreads process.env into the console child's env.
    process.env.OPENFLARE_UPDATER_URL = `http://127.0.0.1:${updaterPort}`
    process.env.OPENFLARE_UPDATER_TOKEN = UPDATER_TOKEN
    h = await bootHarness()
    browser = await chromium.launch()
    expect((await api(h.consolePort, 'POST', '/api/v1/cells', { cellId: cell })).status).toBe(201)
    expect(
      (await api(h.consolePort, 'POST', '/api/v1/teams', { teamId: team, name: 'Admin E2E' }))
        .status
    ).toBe(201)
  }, 60_000)

  afterAll(async () => {
    await browser?.close()
    await h?.close()
    updater?.server.close()
    delete process.env.OPENFLARE_UPDATER_URL
    delete process.env.OPENFLARE_UPDATER_TOKEN
  })

  async function openPage(
    path: string,
    opts: { clipboard?: boolean; beforeOpen?: (page: Page) => Promise<void> } = {}
  ): Promise<Page> {
    const ctx = await signedInContext(browser, h.consolePort, {
      baseURL: `http://127.0.0.1:${h.consolePort}`,
    })
    if (opts.clipboard) {
      await ctx.grantPermissions(['clipboard-read', 'clipboard-write'], {
        origin: `http://127.0.0.1:${h.consolePort}`,
      })
    }
    const page = await ctx.newPage()
    if (opts.beforeOpen) await opts.beforeOpen(page)
    page.on('pageerror', (err) => console.error('[pageerror]', String(err).slice(0, 200)))
    // no `networkidle`: the settings page polls the updater job, so network
    // silence never comes. The SPA is client-rendered, so wait for `<main>`
    // (present only once Vue has mounted) and let the tests' explicit waits
    // do the fine-grained synchronization.
    await page.goto(path, { waitUntil: 'domcontentloaded', timeout: 20_000 })
    await page.getByRole('main').first().waitFor()
    // A fresh context has no localStorage, so once an upgrade job has
    // succeeded the settings page deterministically re-offers the one-time
    // "Update complete" celebration as soon as its status fetch lands;
    // dismiss it so its backdrop doesn't swallow later clicks. (A one-shot
    // isVisible check would race the fetch — the dialog renders a beat after
    // the page shell.)
    // (edge-mode jobs never raise the celebration — it is platform-upgrade only —
    // so a succeeded edge-mode job must not leave this helper waiting forever.)
    if (
      path.startsWith('/settings') &&
      updater.state.job?.status === 'SUCCEEDED' &&
      updater.state.job?.kind !== 'edge-mode'
    ) {
      const celebration = page.getByRole('alertdialog', { name: 'Update complete' })
      await celebration.waitFor({ state: 'visible' })
      await celebration.getByRole('button', { name: 'Later' }).click()
      await celebration.waitFor({ state: 'hidden' })
    }
    return page
  }

  const interceptTeams = (page: Page, shouldFail: () => boolean) =>
    page.route('**/api/v1/teams', async (route) => {
      if (!shouldFail()) return route.fallback()
      await route.fulfill({
        status: 503,
        contentType: 'application/json',
        body: JSON.stringify({ error: { message: 'teams unavailable' } }),
      })
    })

  const listKeys = async () =>
    (
      (await api(h.consolePort, 'GET', '/api/v1/api-keys')).body.data as never as {
        keys: {
          id: string
          label: string
          scopes: string[]
          expiresAt: string | null
          revokedAt: string | null
        }[]
      }
    ).keys

  const planePort = () => (h.planeServer.address() as { port: number }).port

  /** Plays the backup-runner: completes the oldest pending job as `done`. */
  async function completePendingBackup(kind?: string): Promise<string | null> {
    const { rows } = await h.pool.query(
      `update plane_backup_jobs set status='done', started_at=now(), finished_at=now(),
         artifact_file='openflare-backup-' || id || '.tar.gz', artifact_bytes=2097152,
         artifact_sha256=$1, uploads='[]'::jsonb
        where id = (select id from plane_backup_jobs where status='pending'
                    ${kind ? 'and kind=$2' : ''} order by requested_at limit 1)
        returning id`,
      kind ? ['a'.repeat(64), kind] : ['a'.repeat(64)]
    )
    return rows[0]?.id ?? null
  }

  // ---------------------------------------------------------------- api keys
  it('api keys: full access, per-resource grants with expiry, copy/done, revoke', async () => {
    const page = await openPage('/api-keys', { clipboard: true })
    await expect.poll(() => page.getByText('No API keys yet.').isVisible()).toBe(true)

    // open the create options, then close them again with Cancel
    const toggle = page.getByRole('button', { name: 'Create API key' })
    await toggle.click()
    await expect
      .poll(() => page.getByRole('heading', { name: 'New API key' }).isVisible())
      .toBe(true)
    await page.getByRole('button', { name: 'Cancel' }).click()
    await expect.poll(() => page.getByRole('heading', { name: 'New API key' }).count()).toBe(0)
    await page.getByRole('button', { name: 'Create API key' }).click()

    // empty grant set is refused client-side
    await page.getByLabel('Label').fill(`none-${suffix}`)
    await page.getByRole('button', { name: 'Create key' }).click()
    await expect.poll(() => page.getByText('Select at least one permission').isVisible()).toBe(true)
    await page.waitForFunction(() => document.activeElement?.id === 'api-key-permission-first')
    expect(await page.locator('#api-key-permission-first').getAttribute('aria-invalid')).toBe(
      'true'
    )
    expect(await page.locator('#api-key-permission-first').getAttribute('aria-describedby')).toBe(
      'api-key-scopes-error'
    )

    // ---- full access
    await page.getByLabel('Label').fill(`full-${suffix}`)
    await page.getByRole('checkbox').check()
    // the per-resource table disappears under full access
    await expect.poll(() => page.locator('td.mono', { hasText: 'hyperdrive' }).count()).toBe(0)
    await page.getByRole('button', { name: 'Create key' }).click()
    await expect
      .poll(() => page.getByText('Copy this key now — it will never be shown again').isVisible())
      .toBe(true)
    const fullToken = (await page.locator('section code.mono').first().textContent())!.trim()
    expect(fullToken.length).toBeGreaterThan(20)
    await page.getByRole('button', { name: 'Copy', exact: true }).click()
    await expect.poll(() => page.getByRole('button', { name: 'copied' }).isVisible()).toBe(true)
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(fullToken)
    await page.getByRole('button', { name: 'Done', exact: true }).click()
    await expect
      .poll(() => page.getByText('Copy this key now — it will never be shown again').count())
      .toBe(0)

    let keys = await listKeys()
    const full = keys.find((k) => k.label === `full-${suffix}`)!
    expect(full.scopes).toEqual(['*'])
    expect(full.expiresAt).toBeNull()
    // the token is a working bearer credential on the plane
    const probe = await fetch(`http://127.0.0.1:${planePort()}/api/v1/cells`, {
      headers: { authorization: `Bearer ${fullToken}` },
    })
    expect(probe.status).toBe(200)

    // ---- per-resource grants + expiry (form was reset after the create)
    await expect.poll(() => page.getByRole('checkbox').isChecked()).toBe(false)
    await page.getByLabel('Label').fill(`scoped-${suffix}`)
    await page.getByLabel('Expires at (optional)').fill('2030-01-02T03:04')
    const row = (r: string) =>
      page.locator('tr', { has: page.locator('td.mono', { hasText: new RegExp(`^${r}$`) }) })
    await row('workers').locator('select').selectOption('both')
    await row('kv').locator('select').selectOption('read')
    await row('backups').locator('select').selectOption('write')
    await row('log-exports').locator('select').selectOption('write')
    await row('observability').locator('select').selectOption('read')
    await row('vectorize').locator('select').selectOption('write')
    await row('system').locator('select').selectOption('read')
    await page.getByRole('button', { name: 'Create key' }).click()
    await expect
      .poll(() => page.getByText('Copy this key now — it will never be shown again').isVisible())
      .toBe(true)
    await page.getByRole('button', { name: 'Done', exact: true }).click()

    keys = await listKeys()
    const scoped = keys.find((k) => k.label === `scoped-${suffix}`)!
    expect(scoped.scopes.sort()).toEqual([
      'backups:write',
      'kv:read',
      'log-exports:write',
      'observability:read',
      'system:read',
      'vectorize:write',
      'workers:read',
      'workers:write',
    ])
    expect(new Date(scoped.expiresAt!).getTime()).toBe(new Date('2030-01-02T03:04').getTime())
    const scopedRow = page.locator('tbody tr', { hasText: `scoped-${suffix}` })
    await expect.poll(() => scopedRow.textContent()).toContain('kv:read')

    // ---- revoke the scoped key (confirmation dialog first)
    await scopedRow.getByRole('button', { name: 'revoke' }).click()
    const revokeDialog = page.getByRole('alertdialog')
    await expect.poll(() => revokeDialog.textContent()).toContain(`scoped-${suffix}`)
    await revokeDialog.getByRole('button', { name: 'Revoke key' }).click()
    await expect.poll(() => scopedRow.textContent()).toMatch(/revoked/)
    await expect.poll(() => scopedRow.getByRole('button', { name: 'revoke' }).count()).toBe(0)
    keys = await listKeys()
    expect(keys.find((k) => k.label === `scoped-${suffix}`)!.revokedAt).not.toBeNull()
    expect(keys.find((k) => k.label === `full-${suffix}`)!.revokedAt).toBeNull()
    await page.context().close()
  }, 60_000)

  // ---------------------------------------------------------------- cli auth
  it('cli-auth: Approve redirects to the loopback callback with a code; Deny sends access_denied', async () => {
    const hits: URL[] = []
    const cb = createServer((req, res) => {
      hits.push(new URL(req.url ?? '/', 'http://127.0.0.1'))
      res.writeHead(200, { 'content-type': 'text/plain' }).end('cli callback ok')
    })
    await new Promise<void>((r) => cb.listen(0, '127.0.0.1', r))
    const port = (cb.address() as { port: number }).port
    try {
      const verifier = randomBytes(48).toString('base64url')
      const challenge = createHash('sha256').update(verifier).digest('base64url')
      const state = randomBytes(16).toString('base64url')
      const qs = (s: string) =>
        new URLSearchParams({ challenge, port: String(port), state: s, label: `cli-${suffix}` })

      // malformed request is refused by the page itself
      const bad = await openPage('/cli-auth?challenge=short&port=80&state=x')
      await expect
        .poll(() => bad.getByText('This link is not a valid CLI login request.').isVisible())
        .toBe(true)
      expect(await bad.getByRole('button', { name: 'Approve' }).count()).toBe(0)
      await bad.context().close()

      // ---- approve
      const page = await openPage(`/cli-auth?${qs(state)}`)
      await expect.poll(() => page.getByText(`127.0.0.1:${port}`).isVisible()).toBe(true)
      await expect
        .poll(() => page.locator('code', { hasText: `cli-${suffix}` }).isVisible())
        .toBe(true)
      await Promise.all([
        page.waitForURL(`http://127.0.0.1:${port}/callback?**`, { timeout: 15_000 }),
        page.getByRole('button', { name: 'Approve' }).click(),
      ])
      expect(await page.textContent('body')).toContain('cli callback ok')
      const approved = hits.find((u) => u.searchParams.get('code'))!
      expect(approved.pathname).toBe('/callback')
      expect(approved.searchParams.get('state')).toBe(state)
      const code = approved.searchParams.get('code')!
      // the CLI half: exchange code + verifier for a key
      const ex = await fetch(`http://127.0.0.1:${planePort()}/api/v1/cli-auth/exchange`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ code, verifier }),
      })
      expect(ex.status).toBe(200)
      const keys = await listKeys()
      const cliKey = keys.find((k) => k.label === `cli-${suffix}`)
      expect(cliKey).toBeTruthy()
      expect(cliKey!.expiresAt).not.toBeNull()
      await page.context().close()

      // ---- deny
      const denyState = randomBytes(16).toString('base64url')
      const page2 = await openPage(`/cli-auth?${qs(denyState)}`)
      const before = hits.length
      await Promise.all([
        page2.waitForURL(`http://127.0.0.1:${port}/callback?**`, { timeout: 15_000 }),
        page2.getByRole('button', { name: 'Deny' }).click(),
      ])
      expect(hits.length).toBe(before + 1)
      const denied = hits[hits.length - 1]!
      expect(denied.searchParams.get('error')).toBe('access_denied')
      expect(denied.searchParams.get('state')).toBe(denyState)
      expect(denied.searchParams.get('code')).toBeNull()
      // denying mints nothing
      expect((await listKeys()).filter((k) => k.label === `cli-${suffix}`)).toHaveLength(1)
      await page2.context().close()
    } finally {
      cb.close()
    }
  }, 60_000)

  it('cli-auth: approves the registered request, not the values in the link', async () => {
    const hits: URL[] = []
    const cb = createServer((req, res) => {
      hits.push(new URL(req.url ?? '/', 'http://127.0.0.1'))
      res.writeHead(200, { 'content-type': 'text/plain' }).end('cli callback ok')
    })
    await new Promise<void>((r) => cb.listen(0, '127.0.0.1', r))
    const port = (cb.address() as { port: number }).port
    try {
      const verifier = randomBytes(48).toString('base64url')
      const challenge = createHash('sha256').update(verifier).digest('base64url')
      const state = randomBytes(16).toString('base64url')
      const label = `cli-registered-${suffix}`
      // The CLI registers its pending request before it opens the browser.
      const reg = await fetch(`http://127.0.0.1:${h.consolePort}/api/v1/cli-auth/requests`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ challenge, port, label }),
      })
      expect(reg.status).toBe(200)
      const id = ((await reg.json()) as { data: { id: string } }).data.id

      // The link also carries different values. The page must show the
      // registered port and label, and approve the registered row.
      const page = await openPage(
        `/cli-auth?id=${id}&state=${state}&port=1&label=not-the-registered-label`
      )
      await expect.poll(() => page.getByText(`127.0.0.1:${port}`).isVisible()).toBe(true)
      await expect.poll(() => page.locator('code', { hasText: label }).isVisible()).toBe(true)
      expect(await page.getByText('not-the-registered-label').count()).toBe(0)
      await Promise.all([
        page.waitForURL(`http://127.0.0.1:${port}/callback?**`, { timeout: 15_000 }),
        page.getByRole('button', { name: 'Approve' }).click(),
      ])
      const approved = hits.find((u) => u.searchParams.get('code'))!
      expect(approved.searchParams.get('state')).toBe(state)
      const ex = await fetch(`http://127.0.0.1:${planePort()}/api/v1/cli-auth/exchange`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ code: approved.searchParams.get('code'), verifier }),
      })
      expect(ex.status).toBe(200)
      expect((await listKeys()).find((k) => k.label === label)).toBeTruthy()
      await page.context().close()

      // An id the plane never registered cannot be approved, and the page
      // offers no approval controls for it.
      const bad = await openPage(`/cli-auth?id=${'B'.repeat(22)}&state=${state}`)
      await expect.poll(() => bad.getByText('This login request is unknown').isVisible()).toBe(true)
      expect(await bad.getByRole('button', { name: 'Approve' }).count()).toBe(0)
      await bad.context().close()

      // Denying a registered request sends the CLI its access_denied answer
      // to the registered port and mints nothing.
      const denyLabel = `cli-denied-${suffix}`
      const denyVerifier = randomBytes(48).toString('base64url')
      const denyRegistration = await fetch(
        `http://127.0.0.1:${h.consolePort}/api/v1/cli-auth/requests`,
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            challenge: createHash('sha256').update(denyVerifier).digest('base64url'),
            port,
            label: denyLabel,
          }),
        }
      )
      expect(denyRegistration.status).toBe(200)
      const denyId = ((await denyRegistration.json()) as { data: { id: string } }).data.id
      const denyPage = await openPage(`/cli-auth?id=${denyId}&state=${state}`)
      const before = hits.length
      await Promise.all([
        denyPage.waitForURL(`http://127.0.0.1:${port}/callback?**`, { timeout: 15_000 }),
        denyPage.getByRole('button', { name: 'Deny' }).click(),
      ])
      expect(hits.length).toBe(before + 1)
      const denied = hits[hits.length - 1]!
      expect(denied.searchParams.get('error')).toBe('access_denied')
      expect(denied.searchParams.get('state')).toBe(state)
      expect(denied.searchParams.get('code')).toBeNull()
      expect((await listKeys()).filter((k) => k.label === denyLabel)).toHaveLength(0)
      await denyPage.context().close()
    } finally {
      cb.close()
    }
  }, 60_000)

  // ---------------------------------------------------------------- cells
  it('cells: endpoints save / cancel / clear, drain and activate with confirmation', async () => {
    ingestPodReport(cell, Date.now(), [])
    const page = await openPage('/cells')
    const row = page.locator('tbody tr', { hasText: cell })
    await expect.poll(() => row.textContent()).toContain('not registered')
    await expect.poll(() => row.textContent()).toContain('healthy')
    expect(await row.textContent()).toContain('last report')
    const dialog = page.getByRole('dialog')
    const endpointsRow = async () =>
      (await h.pool.query('select endpoints from plane_cell_endpoints where cell_id=$1', [cell]))
        .rows[0]?.endpoints ?? null

    // save two endpoints
    await row.getByRole('button', { name: 'Endpoints' }).click()
    await expect.poll(() => dialog.textContent()).toContain(`Edge endpoints — ${cell}`)
    await dialog.locator('textarea').fill('10.8.0.12:8080\n\n 10.8.0.13:8080 ')
    await dialog.getByRole('button', { name: 'Save' }).click()
    await expect.poll(() => dialog.count()).toBe(0)
    await expect.poll(() => row.textContent()).toContain('10.8.0.13:8080')
    expect(await row.textContent()).toContain('10.8.0.12:8080')
    expect(await endpointsRow()).toEqual(['10.8.0.12:8080', '10.8.0.13:8080'])

    // invalid input is rejected in the dialog before a mutation request
    await row.getByRole('button', { name: 'Endpoints' }).click()
    await dialog.locator('textarea').fill('http://bad/path')
    await dialog.getByRole('button', { name: 'Save' }).click()
    await expect.poll(() => dialog.textContent()).toContain('Line 1 is not a valid endpoint')
    expect(await endpointsRow()).toEqual(['10.8.0.12:8080', '10.8.0.13:8080'])

    // cancel discards the edit
    await dialog.locator('textarea').fill('10.9.9.9:1')
    await dialog.getByRole('button', { name: 'Cancel' }).click()
    await expect.poll(() => dialog.count()).toBe(0)
    expect(await row.textContent()).not.toContain('10.9.9.9')
    expect(await endpointsRow()).toEqual(['10.8.0.12:8080', '10.8.0.13:8080'])

    // reopening shows the saved value, clearing all lines deletes the registration
    await row.getByRole('button', { name: 'Endpoints' }).click()
    expect(await dialog.locator('textarea').inputValue()).toBe('10.8.0.12:8080\n10.8.0.13:8080')
    await dialog.locator('textarea').fill('')
    await dialog.getByRole('button', { name: 'Save' }).click()
    // clearing a wired cell asks for an explicit confirmation first
    await expect.poll(() => dialog.textContent()).toContain('Clear all endpoints')
    expect(await endpointsRow()).toEqual(['10.8.0.12:8080', '10.8.0.13:8080'])
    await dialog.getByRole('button', { name: 'Confirm clear endpoints' }).click()
    await expect.poll(() => dialog.count()).toBe(0)
    await expect.poll(() => row.textContent()).toContain('not registered')
    expect(await endpointsRow()).toBeNull()

    // ---- drain (with a cancelled attempt first)
    const confirm = page.getByRole('alertdialog')
    const cellStatus = async () =>
      (await h.pool.query('select status from plane_cells where cell_id=$1', [cell])).rows[0]
        ?.status
    expect(await row.locator('td').nth(1).locator('.st').textContent()).toContain('active')
    await row.getByRole('button', { name: 'Drain' }).click()
    await expect.poll(() => confirm.textContent()).toContain(`Drain ${cell}?`)
    await confirm.getByRole('button', { name: 'Cancel' }).click()
    await expect.poll(() => confirm.count()).toBe(0)
    expect(await cellStatus()).toBe('ACTIVE')

    await row.getByRole('button', { name: 'Drain' }).click()
    await expect.poll(() => confirm.textContent()).toContain('refuses')
    await confirm.getByRole('button', { name: 'Drain' }).click()
    await expect.poll(() => confirm.count()).toBe(0)
    await expect
      .poll(() => row.locator('td').nth(1).locator('.st').textContent())
      .toContain('draining')
    expect(await cellStatus()).toBe('DRAINING')

    // ---- activate
    await row.getByRole('button', { name: 'Activate' }).click()
    await expect.poll(() => confirm.textContent()).toContain(`Activate ${cell}?`)
    await confirm.getByRole('button', { name: 'Activate' }).click()
    await expect.poll(() => confirm.count()).toBe(0)
    await expect
      .poll(() => row.locator('td').nth(1).locator('.st').textContent())
      .toContain('active')
    expect(await cellStatus()).toBe('ACTIVE')
    await expect.poll(() => row.getByRole('button', { name: 'Drain' }).isVisible()).toBe(true)
    await page.context().close()
  }, 60_000)

  it('cells: mark as lost requires the typed name and records the declaration', async () => {
    const lostCell = `lost-${randomBytes(3).toString('hex')}`
    await h.pool.query(
      `insert into plane_cells (cell_id, cluster_id, last_poll_at)
       values ($1,$1,now() - interval '2 minutes')`,
      [lostCell]
    )
    const page = await openPage('/cells')
    const row = page.locator('tbody tr', { hasText: lostCell })
    await expect.poll(() => row.count()).toBe(1)
    await row.getByRole('button', { name: 'Mark as lost' }).click()

    const dialog = page.getByRole('alertdialog')
    await expect.poll(() => dialog.textContent()).toContain(`Declare cell ${lostCell} lost?`)
    const confirm = dialog.getByRole('button', { name: 'Declare lost' })
    expect(await confirm.isDisabled()).toBe(true)
    await dialog.locator('textarea').fill('browser e2e host loss')
    expect(await confirm.isDisabled()).toBe(true)
    await dialog.locator('[data-confirm-name]').fill(`not-${lostCell}`)
    expect(await confirm.isDisabled()).toBe(true)
    await dialog.locator('[data-confirm-name]').fill(lostCell)
    expect(await confirm.isDisabled()).toBe(false)
    await confirm.click()
    await expect.poll(() => dialog.count()).toBe(0)
    await expect.poll(() => row.textContent()).toContain('browser e2e host loss')
    await expect.poll(() => row.locator('td').nth(1).locator('.st').textContent()).toContain('lost')

    const state = await h.pool.query(
      `select status, lost_reason, lost_declared_by, lost_declared_at
         from plane_cells where cell_id=$1`,
      [lostCell]
    )
    expect(state.rows[0]).toMatchObject({
      status: 'LOST',
      lost_reason: 'browser e2e host loss',
    })
    expect(state.rows[0].lost_declared_by).toEqual(expect.any(String))
    expect(state.rows[0].lost_declared_at).toBeInstanceOf(Date)
    const audit = await h.pool.query(
      `select actor_kind, details from plane_audit_events
        where action='cell.declare_lost' and resource_id=$1`,
      [lostCell]
    )
    expect(audit.rows).toHaveLength(1)
    expect(audit.rows[0].details).toMatchObject({ reason: 'browser e2e host loss' })
    await page.context().close()
  }, 60_000)

  // ---------------------------------------------------------------- backups
  it('backups: back up now, destinations add/edit/toggle/remove, download', async () => {
    const page = await openPage('/backups')
    await expect.poll(() => page.getByText('No backups yet.').isVisible()).toBe(true)

    // ---- back up now: enqueues a pending manual job (no runner in the harness)
    await page.getByRole('button', { name: 'Back up now' }).click()
    const jobRow = page.locator('tbody tr', { hasText: 'manual' })
    await expect.poll(() => jobRow.textContent()).toContain('pending')
    // a second trigger while one is pending gets the plane's honest 409
    await page.getByRole('button', { name: 'Back up now' }).click()
    await expect
      .poll(() =>
        page
          .getByRole('main')
          .getByText('A backup job is already pending or running. Backups run one at a time.', {
            exact: true,
          })
          .isVisible()
      )
      .toBe(true)
    const { rows } = await h.pool.query('select id, kind, status from plane_backup_jobs')
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ kind: 'manual', status: 'pending' })

    // play the runner: the page polls active jobs and flips to done by itself
    const jobId = await completePendingBackup('manual')
    expect(jobId).toBe(rows[0].id)
    await expect.poll(() => jobRow.textContent(), { timeout: 10_000 }).toContain('done')
    expect(await jobRow.textContent()).toContain('2.0 MiB')

    // ---- download: harness plane has no backupDir, so the download answers
    // 503. It is a step-up read, so the page fetches it (a bare <a download>
    // cannot carry the confirmation) and shows the plane's error instead of
    // saving the JSON envelope as the archive.
    const direct = await api(h.consolePort, 'GET', `/api/v1/backups/${jobId}/download`)
    expect(direct.status).toBe(503)
    expect(direct.body.error?.message).toMatch(/Backup directory is not configured/)
    let downloaded = false
    page.once('download', () => (downloaded = true))
    await jobRow.getByRole('button', { name: 'download' }).click()
    await expect
      .poll(() => page.getByText(/Backup directory is not configured/).isVisible(), {
        timeout: 10_000,
      })
      .toBe(true)
    expect(downloaded).toBe(false)

    // ---- destinations
    const page2 = await openPage('/backups?tab=destinations')
    await expect.poll(() => page2.getByText('No offsite destinations').isVisible()).toBe(true)
    await page2.getByRole('button', { name: 'Add destination' }).click()
    // the built SPA and the current source differ in the form markup (ids vs
    // wrapping labels, "Add" vs "Add destination"); label + submit-type
    // selectors hold for both. The page also carries the backup settings
    // form (its own submit button), so scope to the form owning Endpoint.
    const form = page2.locator('main form', {
      has: page2.getByLabel('Endpoint', { exact: true }),
    })
    await form.getByLabel('Endpoint', { exact: true }).fill('https://acct.r2.cloudflarestorage.com')
    await form.getByLabel('Name', { exact: true }).fill(`offsite-${suffix}`)
    await form.getByLabel('Bucket', { exact: true }).fill('bk-backups')
    await form.getByLabel('Access key', { exact: true }).fill('AKIAFAKE')
    await form.getByLabel('Secret key', { exact: true }).fill('fake-secret-value')
    await form.getByLabel('Key prefix', { exact: true }).fill('nightly')
    await form.locator('button[type="submit"]').click()
    const destRow = page2.locator('tbody tr', { hasText: `offsite-${suffix}` })
    await expect.poll(() => destRow.textContent()).toContain('enabled')
    expect(await destRow.textContent()).toContain('bk-backups/nightly')
    expect(await form.count()).toBe(0)
    const destDb = async () =>
      (
        await h.pool.query(
          'select id, endpoint, bucket, enabled, secret_key from plane_backup_destinations where name=$1',
          [`offsite-${suffix}`]
        )
      ).rows[0]
    const d0 = await destDb()
    expect(d0.enabled).toBe(true)
    expect(d0.secret_key).not.toBe('fake-secret-value') // sealed at rest

    // ---- edit in place: endpoint + secret change under the same destination id
    await destRow.getByRole('button', { name: `Edit destination offsite-${suffix}` }).click()
    await form.getByLabel('Endpoint', { exact: true }).waitFor()
    expect(await form.getByLabel('Endpoint', { exact: true }).inputValue()).toBe(
      'https://acct.r2.cloudflarestorage.com'
    )
    expect(await form.getByLabel('Secret key', { exact: true }).inputValue()).toBe('')
    await expect
      .poll(() => form.getByText('Leave blank to keep the current secret key.').isVisible())
      .toBe(true)
    await form
      .getByLabel('Endpoint', { exact: true })
      .fill(`https://other-${suffix}.r2.cloudflarestorage.com`)
    await form.getByLabel('Secret key', { exact: true }).fill('rotated-secret-value')
    await form.locator('button[type="submit"]').click()
    await expect
      .poll(() => destRow.textContent())
      .toContain(`https://other-${suffix}.r2.cloudflarestorage.com`)
    expect(await form.count()).toBe(0)
    const d1 = await destDb()
    expect(d1.id).toBe(d0.id) // same destination, not delete + recreate
    expect(d1.endpoint).toBe(`https://other-${suffix}.r2.cloudflarestorage.com`)
    expect(d1.secret_key).not.toBe(d0.secret_key)
    expect(d1.secret_key).not.toBe('rotated-secret-value') // sealed at rest

    // ---- edit again with the secret left blank: the stored secret is unchanged
    await destRow.getByRole('button', { name: `Edit destination offsite-${suffix}` }).click()
    await form.getByLabel('Bucket', { exact: true }).waitFor()
    await form.getByLabel('Bucket', { exact: true }).fill('bk-renamed')
    await form.locator('button[type="submit"]').click()
    await expect.poll(() => destRow.textContent()).toContain('bk-renamed/nightly')
    const d2 = await destDb()
    expect(d2.id).toBe(d0.id)
    expect(d2.bucket).toBe('bk-renamed')
    expect(d2.secret_key).toBe(d1.secret_key)

    await destRow.getByRole('button', { name: `Disable destination offsite-${suffix}` }).click()
    await expect.poll(() => destRow.textContent()).toContain('disabled')
    expect((await destDb()).enabled).toBe(false)
    await destRow.getByRole('button', { name: `Enable destination offsite-${suffix}` }).click()
    await expect.poll(() => destRow.textContent()).toMatch(/\benabled\b/)
    expect((await destDb()).enabled).toBe(true)

    await destRow.getByRole('button', { name: 'remove' }).click()
    const removeDialog = page2.getByRole('alertdialog')
    await expect.poll(() => removeDialog.textContent()).toContain(`offsite-${suffix}`)
    expect((await destDb()).enabled).toBe(true)
    await removeDialog.getByLabel(`Confirm offsite-${suffix}`).fill(`offsite-${suffix}`)
    await removeDialog.getByRole('button', { name: 'Remove destination' }).click()
    await expect.poll(() => destRow.count()).toBe(0)
    await expect.poll(() => page2.getByText('No offsite destinations').isVisible()).toBe(true)
    expect(await destDb()).toBeUndefined()
    await page.context().close()
    await page2.context().close()
  }, 60_000)

  // ------------------------------------------------------------- failure states
  it('settings surfaces a GitHub installations load failure with retry', async () => {
    let failInstallations = true
    const page = await openPage('/settings#github', {
      beforeOpen: async (newPage) => {
        await newPage.route('**/api/v1/git-deploy/installations', async (route) => {
          if (!failInstallations || route.request().method() !== 'GET') return route.fallback()
          await route.fulfill({
            status: 503,
            contentType: 'application/json',
            body: JSON.stringify({ error: { message: 'installations unavailable' } }),
          })
        })
      },
    })
    try {
      const card = page.locator('#github')
      const failure = card.locator('[data-test="git-installations-load-error"]')
      await failure.waitFor()
      expect(await failure.innerText()).toContain('GitHub installations could not be loaded')
      expect(await failure.innerText()).toContain('installations unavailable')
      expect(await card.getByText('No installations', { exact: true }).count()).toBe(0)
      expect(await card.getByText('Not configured', { exact: true }).count()).toBe(0)
      // manual registration sits under the Advanced disclosure and stays disabled
      await card.locator('[data-test="git-installations-advanced"] summary').click()
      expect(
        await card.getByRole('button', { name: 'Add installation', exact: true }).isDisabled()
      ).toBe(true)

      failInstallations = false
      await failure.getByRole('button', { name: 'Retry', exact: true }).click()
      await expect
        .poll(() => card.locator('[data-test="git-installations-load-error"]').count())
        .toBe(0)
      await card.getByText('No installations', { exact: true }).waitFor()
    } finally {
      await page.context().close()
    }
  }, 60_000)

  it('alerts surfaces a team-scope fetch failure with retry', async () => {
    let failTeams = true
    const page = await openPage('/alerts', {
      beforeOpen: (newPage) => interceptTeams(newPage, () => failTeams),
    })
    try {
      const failure = page.locator('[data-test="alert-team-scope-error"]')
      await failure.waitFor()
      expect(await failure.innerText()).toContain('Could not load team scopes')
      expect(await failure.innerText()).toContain('teams unavailable')

      failTeams = false
      // refresh() clears the error as soon as the retry starts, before the
      // team list arrives; wait for the list itself so New rule opens with the
      // first team as its default scope instead of racing the response.
      const teamsLoaded = page.waitForResponse(
        (res) => new URL(res.url()).pathname === '/api/v1/teams' && res.ok()
      )
      await failure.getByRole('button', { name: 'Retry', exact: true }).click()
      await teamsLoaded
      await expect.poll(() => page.locator('[data-test="alert-team-scope-error"]').count()).toBe(0)
      await page.getByRole('button', { name: 'New rule', exact: true }).click()
      await expect.poll(() => page.getByLabel('Scope', { exact: true }).inputValue()).toBe(team)
    } finally {
      await page.context().close()
    }
  }, 60_000)

  it('notifications surfaces a team-scope fetch failure with retry', async () => {
    let failTeams = true
    const page = await openPage('/notifications', {
      beforeOpen: (newPage) => interceptTeams(newPage, () => failTeams),
    })
    try {
      const failure = page.locator('[data-test="notification-team-scope-error"]')
      await failure.waitFor()
      expect(await failure.innerText()).toContain('Could not load team scopes')
      expect(await failure.innerText()).toContain('teams unavailable')

      failTeams = false
      await failure.getByRole('button', { name: 'Retry', exact: true }).click()
      await expect
        .poll(() => page.locator('[data-test="notification-team-scope-error"]').count())
        .toBe(0)
      const scope = page.getByLabel('Channel scope', { exact: true })
      await expect
        .poll(() => scope.locator('option').allTextContents())
        .toContainEqual(`Team: Admin E2E`)
    } finally {
      await page.context().close()
    }
  }, 60_000)

  // ---------------------------------------------------------------- alert rules
  it('alerts: edit a rule threshold in place and write the update audit entry', async () => {
    const ruleName = `Mem high ${suffix}`
    const created = await api(h.consolePort, 'POST', '/api/v1/metrics/alert-rules', {
      name: ruleName,
      teamId: team,
      bucket: 'container',
      metric: 'memory_bytes',
      denominatorMetric: 'memory_max_bytes',
      groupBy: ['container_id', 'instance'],
      comparison: 'gt',
      threshold: 0.9,
      forMs: 600_000,
    })
    expect(created.status).toBe(201)
    const ruleId = (created.body as unknown as { data: { rule: { ruleId: string } } }).data.rule
      .ruleId
    try {
      const page = await openPage('/alerts')
      const row = page.locator('[data-rule-row]', { hasText: ruleName })
      await expect.poll(() => row.textContent()).toContain('0.9')

      await row.getByRole('button', { name: `Edit ${ruleName}` }).click()
      await page.getByLabel('Threshold', { exact: true }).waitFor()
      expect(await page.getByLabel('Threshold', { exact: true }).inputValue()).toBe('0.9')
      expect(await page.getByLabel('Metric', { exact: true }).isDisabled()).toBe(true)
      expect(await page.getByLabel('Scope', { exact: true }).isDisabled()).toBe(true)
      await page.getByLabel('Threshold', { exact: true }).fill('0.75')
      await page.getByRole('button', { name: 'Save changes' }).click()
      await expect.poll(() => row.textContent()).toContain('0.75')
      expect(await page.getByRole('button', { name: 'Save changes' }).count()).toBe(0)

      const { rows } = await h.pool.query(
        'select rule_id, threshold from plane_alert_rules where rule_id=$1',
        [ruleId]
      )
      expect(rows).toHaveLength(1)
      expect(Number(rows[0].threshold)).toBe(0.75)
      const audit = await h.pool.query(
        `select action from plane_audit_events
         where action='alert_rule.update' and resource_id=$1`,
        [ruleId]
      )
      expect(audit.rows.length).toBeGreaterThanOrEqual(1)
      await page.context().close()
    } finally {
      await api(h.consolePort, 'DELETE', `/api/v1/metrics/alert-rules/${ruleId}`).catch(
        () => undefined
      )
    }
  }, 60_000)

  // ---------------------------------------------------------------- settings
  it('side nav flags Settings with the available update version', async () => {
    // the shell polls the updater on mount: registry says v1.1.0 while the
    // deployment runs v1.0.0, so the Settings nav item carries the hint dot
    const page = await openPage('/workers')
    const dot = page.locator('nav.side button[data-k="Settings"] .upd-dot')
    await dot.waitFor()
    expect(await dot.getAttribute('aria-label')).toBe('Update available: v1.1.0')
    expect(await page.locator('nav.side button[data-k="Settings"] .upd-dot').count()).toBe(1)
    // the dot sits on the Settings nav row and on the Platform entry inside
    // its popover, which leads to the owning settings tab
    await page.locator('nav.side button[data-k="Settings"]').click()
    const platform = page.locator('nav.side .nv-pop a[data-k="SettingsPlatform"]')
    expect(await platform.locator('.upd-dot').count()).toBe(1)
    expect(await platform.locator('.upd-dot').getAttribute('aria-label')).toBe(
      'Update available: v1.1.0'
    )
    await platform.click()
    await expect
      .poll(() => {
        const url = new URL(page.url())
        return url.pathname + url.search
      })
      .toBe('/settings?tab=platform')
    await page.locator('[data-platform-update]').waitFor()
    await page.context().close()
  }, 30_000)

  it('settings: check for updates, upgrade confirm, job polling, reload console', async () => {
    // play the backup-runner for the console's pre-upgrade snapshot
    let runnerOn = true
    const runner = (async () => {
      while (runnerOn) {
        await completePendingBackup('pre-upgrade').catch(() => null)
        await new Promise((r) => setTimeout(r, 300))
      }
    })()
    try {
      const page = await openPage('/settings?tab=platform')
      // the page checks silently on entry when the updater supports it
      await expect.poll(() => updater.state.checks).toBeGreaterThanOrEqual(1)
      const metric = (label: string) => page.locator('.card', { hasText: label }).first()
      await expect.poll(() => metric('Current release').textContent()).toContain('v1.0.0')
      expect(updater.state.unauthorized).toBe(0)

      // ---- explicit check
      const checksBefore = updater.state.checks
      await page.getByRole('button', { name: 'Check for updates' }).click()
      await expect.poll(() => updater.state.checks).toBeGreaterThanOrEqual(checksBefore + 1)
      await expect.poll(() => page.getByText('release check complete').isVisible()).toBe(true)
      await expect.poll(() => metric('Latest stable').textContent()).toContain('v1.1.0')
      await expect.poll(() => page.getByText('v1.0.0 → v1.1.0').isVisible()).toBe(true)
      if (process.env.PU_SHOT)
        await page
          .locator('[data-platform-update]')
          .screenshot({ path: `${process.env.PU_SHOT}-available.png` })

      // ---- update channel: exact-confirm switch, then return to stable so
      // the rest of the platform-update scenario remains on the stable train
      await expect.poll(() => page.getByText(/Update channel/).isVisible()).toBe(true)
      await page.getByRole('button', { name: 'Switch to rc' }).click()
      const channelDlg = page.getByRole('alertdialog', { name: 'Switch update channel' })
      await expect.poll(() => channelDlg.textContent()).toContain('Switch update channel to rc?')
      expect(await channelDlg.getByRole('button', { name: 'Switch channel' }).isDisabled()).toBe(
        true
      )
      await channelDlg.locator('input').fill('rc')
      await channelDlg.getByRole('button', { name: 'Switch channel' }).click()
      await expect.poll(() => updater.state.channel).toBe('rc')
      expect(updater.state.channelBodies.at(-1)).toEqual({ channel: 'rc', confirmChannel: 'rc' })
      await expect
        .poll(() => page.getByText('update channel switched to rc').isVisible())
        .toBe(true)
      await page.getByRole('button', { name: 'Switch to stable' }).click()
      await channelDlg.locator('input').fill('stable')
      await channelDlg.getByRole('button', { name: 'Switch channel' }).click()
      await expect.poll(() => updater.state.channel).toBe('stable')

      // ---- upgrade confirmation: cancel, then exact-match gate
      // Sticky error toasts (the harness plane has no runtime settings store,
      // so /system/settings answers 503) sit bottom-centre, where the taller
      // confirm dialog now puts its footer; clear them before the dialog opens.
      for (const close of await page.locator('.toasts .toast.err .x').all()) await close.click()
      await expect.poll(() => page.locator('.toasts .toast.err').count()).toBe(0)
      await page.getByRole('button', { name: 'Upgrade to v1.1.0' }).click()
      const dlg = page.getByRole('alertdialog', { name: 'Upgrade platform' })
      await expect.poll(() => dlg.textContent()).toContain('Upgrade platform to v1.1.0?')
      expect(await dlg.textContent()).toContain('Included in this upgrade')
      expect(await dlg.textContent()).toContain('Target release headline feature')
      expect(await dlg.textContent()).toContain('v1.0.1')
      expect(await dlg.textContent()).toContain('Intermediate release fix')
      await expect
        .poll(() =>
          dlg.locator('.update-notes-scroll').evaluate((el) => ({
            height: getComputedStyle(el).height,
            scrolls: el.scrollHeight > el.clientHeight,
          }))
        )
        .toEqual({ height: '220px', scrolls: true })
      await dlg.getByRole('button', { name: 'Cancel' }).click()
      await expect.poll(() => dlg.count()).toBe(0)
      expect(updater.state.updateBodies).toHaveLength(0)

      await page.getByRole('button', { name: 'Upgrade to v1.1.0' }).click()
      const start = dlg.getByRole('button', { name: 'Start upgrade' })
      expect(await start.isDisabled()).toBe(true)
      await dlg.locator('input').fill('v1.1')
      expect(await start.isDisabled()).toBe(true)
      await dlg.locator('input').fill('v1.1.0')
      expect(await start.isDisabled()).toBe(false)
      await start.click()

      // console runs the pre-upgrade backup first, then hands off to the updater
      await expect.poll(() => updater.state.updateBodies.length, { timeout: 20_000 }).toBe(1)
      expect(updater.state.updateBodies[0]).toEqual({
        targetVersion: 'v1.1.0',
        confirmTarget: 'v1.1.0',
      })
      const pre = await h.pool.query(
        "select status from plane_backup_jobs where kind='pre-upgrade'"
      )
      expect(pre.rows.map((r) => r.status)).toEqual(['done'])
      await expect.poll(() => dlg.count()).toBe(0)
      const jobId = updater.state.job!.id

      // ---- job polling: running(runtime) with tenant-impact badge, then succeeded
      const jobCard = page.locator('.update-job')
      await expect.poll(() => jobCard.textContent(), { timeout: 15_000 }).toContain(jobId)
      await expect.poll(() => jobCard.textContent(), { timeout: 10_000 }).toContain('Running')
      await jobCard.locator('.job-spin').first().waitFor({ state: 'visible', timeout: 10_000 })
      if (process.env.PU_SHOT)
        await page
          .locator('[data-platform-update]')
          .screenshot({ path: `${process.env.PU_SHOT}-running.png` })
      await expect
        .poll(() => jobCard.textContent(), { timeout: 15_000 })
        .toMatch(/Succeeded|tenant traffic interruption window/)
      await expect.poll(() => jobCard.textContent(), { timeout: 15_000 }).toContain('Succeeded')
      expect(await jobCard.locator('.job-spin').count()).toBe(0)
      expect(updater.state.job!.polls).toBeGreaterThanOrEqual(5)
      expect(await jobCard.textContent()).toContain('Upgraded to v1.1.0')
      expect(await jobCard.locator('pre.update-log').textContent()).toContain(
        'verified release v1.1.0'
      )
      await expect.poll(() => page.getByText('platform updated to v1.1.0').isVisible()).toBe(true)
      await expect.poll(() => metric('Current release').textContent()).toContain('v1.1.0')

      // ---- reload console: a succeeded upgrade surfaces a celebration
      // dialog whose primary action is the reload — the dialog owns the
      // viewport, so it is the path the operator actually takes
      const success = page.getByRole('alertdialog', { name: 'Update complete' })
      await expect.poll(() => success.isVisible(), { timeout: 15_000 }).toBe(true)
      await expect.poll(() => success.textContent()).toContain('v1.1.0')
      await page.evaluate(() => ((window as unknown as { __marker: number }).__marker = 1))
      await Promise.all([
        page.waitForEvent('load'),
        success.getByRole('button', { name: 'Reload console' }).click(),
      ])
      await expect
        .poll(() => page.evaluate(() => (window as unknown as { __marker?: number }).__marker))
        .toBeUndefined()
      // after reload the acknowledged success is history, not state: the card
      // goes back to the up-to-date view instead of replaying the old job
      await expect
        .poll(() => page.locator('[data-pu-state]').first().getAttribute('data-pu-state'))
        .toBe('current')
      expect(await page.locator('.update-job').count()).toBe(0)
      if (process.env.PU_SHOT)
        await page
          .locator('[data-platform-update]')
          .screenshot({ path: `${process.env.PU_SHOT}-after.png` })
      expect(await page.locator('[data-platform-update]').textContent()).not.toContain(jobId)
      await page.context().close()
    } finally {
      runnerOn = false
      await runner
    }
  }, 90_000)

  // ---------------------------------------------------------------- edge mode
  it('settings: switch edge mode with confirm gate, job polling and mode flip', async () => {
    const page = await openPage('/settings?tab=platform')
    const edge = page.locator('section', { hasText: 'Cloudflare edge proxy' })

    // current mode renders with its badge and wildcard domain
    await expect.poll(() => edge.textContent()).toContain('proxied')
    expect(await edge.textContent()).toContain('*.edge.example.com')

    // ---- confirm gate: exact-match input required, cancel is clean
    await edge.getByRole('button', { name: 'Switch to dns-only' }).click()
    let dlg = page.getByRole('alertdialog', { name: 'Switch edge mode' })
    await expect.poll(() => dlg.textContent()).toContain('Switch edge mode to dns-only?')
    // the dns-only warning copy is the one shown for this direction
    expect(await dlg.textContent()).toContain("this host's public IP")
    const submit = dlg.getByRole('button', { name: 'Switch edge mode' })
    expect(await submit.isDisabled()).toBe(true)
    await dlg.locator('input').fill('dns')
    expect(await submit.isDisabled()).toBe(true)
    await dlg.getByRole('button', { name: 'Cancel' }).click()
    await expect.poll(() => dlg.count()).toBe(0)
    expect(updater.state.edgeBodies).toHaveLength(0)

    // ---- confirm for real
    await edge.getByRole('button', { name: 'Switch to dns-only' }).click()
    dlg = page.getByRole('alertdialog', { name: 'Switch edge mode' })
    await dlg.locator('input').fill('dns-only')
    await dlg.getByRole('button', { name: 'Switch edge mode' }).click()
    await expect
      .poll(() => updater.state.edgeBodies)
      .toEqual([{ mode: 'dns-only', confirmMode: 'dns-only' }])
    await expect
      .poll(() => page.getByText('edge mode switch to dns-only started').isVisible())
      .toBe(true)
    await expect.poll(() => dlg.count()).toBe(0)

    // ---- the edge-mode job renders inside the edge card, not the platform card
    await expect
      .poll(() => edge.textContent(), { timeout: 15_000 })
      .toContain('switching to dns-only')
    await expect.poll(() => edge.textContent(), { timeout: 10_000 }).toContain('Running')
    await edge.locator('.job-spin').first().waitFor({ state: 'visible', timeout: 10_000 })
    await expect.poll(() => edge.textContent(), { timeout: 15_000 }).toContain('Succeeded')
    expect(await edge.locator('.job-spin').count()).toBe(0)
    expect(await edge.textContent()).toContain('edge mode is now dns-only')
    // the completion toast names the edge switch — a platform-upgrade toast
    // here would be a lie, nothing was upgraded
    await expect
      .poll(() => page.getByText('edge mode switched to dns-only').isVisible(), { timeout: 15_000 })
      .toBe(true)
    expect(await page.locator('.toasts', { hasText: 'platform updated to' }).count()).toBe(0)
    // the update celebration is platform-upgrade only: an edge switch must not raise it
    expect(await page.getByRole('alertdialog', { name: 'Update complete' }).count()).toBe(0)

    // ---- after the flip the badge and the button direction follow the new mode
    const modeBadge = edge.locator('.badge', {
      hasText: /^(proxied|dns-only|unknown|unavailable)$/,
    })
    await expect.poll(() => modeBadge.textContent()).toBe('dns-only')
    await edge.getByRole('button', { name: 'Switch to proxied' }).waitFor()
    // the proxied direction warns about the SSL/TLS preflight
    await edge.getByRole('button', { name: 'Switch to proxied' }).click()
    dlg = page.getByRole('alertdialog', { name: 'Switch edge mode' })
    expect(await dlg.textContent()).toContain('Full (strict)')
    await dlg.getByRole('button', { name: 'Cancel' }).click()
    await page.context().close()
  }, 60_000)

  // ---------------------------------------------------------------- team members
  it('team members: create, done, row select, change role, rotate, remove, revoke', async () => {
    const page = await openPage('/settings?tab=team')
    const card = page.locator('details.members')
    const teamSelect = card.getByLabel('Membership team')
    await expect.poll(() => teamSelect.inputValue()).toBe(team)
    const login = `alice${suffix}`
    const grants = async () =>
      (await h.pool.query('select team_id, role from plane_team_members where login=$1', [login]))
        .rows
    const loginInput = card.getByLabel('Member login')

    // ---- create (one-time credential + Done)
    await loginInput.fill(login)
    await card.getByLabel('Team role').selectOption('deployer')
    await card.getByRole('button', { name: 'Create member' }).click()
    const secretBox = card.locator('input[readonly]')
    await expect.poll(() => secretBox.inputValue()).toMatch(/^ofm_[0-9a-f]{64}$/)
    const firstSecret = await secretBox.inputValue()
    expect(await card.textContent()).toContain(`Login credential for ${login} · shown once`)
    expect(await loginInput.isDisabled()).toBe(true)
    await card.getByRole('button', { name: 'Done' }).click()
    await expect.poll(() => secretBox.count()).toBe(0)
    expect(await grants()).toEqual([{ team_id: team, role: 'deployer' }])
    const memberRow = card.locator('tbody tr', { hasText: login })
    await expect.poll(() => memberRow.textContent()).toContain(`${team} · Deployer`)

    // ---- row select fills the form from the table
    await loginInput.fill('')
    await expect
      .poll(() => card.getByRole('button', { name: 'Create member' }).isVisible())
      .toBe(true)
    await memberRow.getByRole('button', { name: login }).click()
    await expect.poll(() => loginInput.inputValue()).toBe(login)
    await expect.poll(() => card.getByLabel('Team role').inputValue()).toBe('deployer')
    await expect
      .poll(() => card.getByRole('button', { name: 'Save team role' }).isVisible())
      .toBe(true)

    // ---- change role and save
    await card.getByLabel('Team role').selectOption('viewer')
    await card.getByRole('button', { name: 'Save team role' }).click()
    await expect.poll(() => memberRow.textContent()).toContain(`${team} · Viewer`)
    expect(await grants()).toEqual([{ team_id: team, role: 'viewer' }])

    // ---- rotate credential (confirmed in an alert dialog)
    const hashBefore = (
      await h.pool.query('select credential_hash from plane_members where login=$1', [login])
    ).rows[0].credential_hash
    await card.getByRole('button', { name: 'Rotate credential' }).click()
    let confirm = page.getByRole('alertdialog')
    await expect
      .poll(() => confirm.textContent())
      .toContain(`Replace the login credential for ${login}?`)
    await confirm.getByRole('button', { name: 'Cancel' }).click()
    await confirm.waitFor({ state: 'detached' })
    expect(
      (await h.pool.query('select credential_hash from plane_members where login=$1', [login]))
        .rows[0].credential_hash
    ).toBe(hashBefore)
    await card.getByRole('button', { name: 'Rotate credential' }).click()
    confirm = page.getByRole('alertdialog')
    await confirm.getByRole('button', { name: 'Replace credential' }).click()
    await confirm.waitFor({ state: 'detached' })
    await expect.poll(() => secretBox.inputValue().catch(() => '')).toMatch(/^ofm_[0-9a-f]{64}$/)
    expect(await secretBox.inputValue()).not.toBe(firstSecret)
    const hashAfter = (
      await h.pool.query('select credential_hash from plane_members where login=$1', [login])
    ).rows[0].credential_hash
    expect(hashAfter).not.toBe(hashBefore)
    await card.getByRole('button', { name: 'Done' }).click()
    await expect.poll(() => secretBox.count()).toBe(0)

    // ---- remove from team
    await card.getByRole('button', { name: 'Remove from team' }).click()
    confirm = page.getByRole('alertdialog')
    await expect.poll(() => confirm.textContent()).toContain(`Remove ${login} from ${team}?`)
    await confirm.getByRole('button', { name: 'Remove from team' }).click()
    await confirm.waitFor({ state: 'detached' })
    await expect.poll(() => memberRow.textContent()).toContain('No teams')
    expect(await grants()).toEqual([])
    expect(await card.getByRole('button', { name: 'Remove from team' }).count()).toBe(0)

    // ---- revoke all access
    await card.getByRole('button', { name: 'Revoke all access' }).click()
    confirm = page.getByRole('alertdialog')
    await expect.poll(() => confirm.textContent()).toContain(`Revoke all access for ${login}?`)
    await confirm.getByRole('button', { name: 'Revoke all access' }).click()
    await confirm.waitFor({ state: 'detached' })
    await expect.poll(() => memberRow.textContent()).toContain('Revoked')
    const revoked = (
      await h.pool.query('select revoked_at from plane_members where login=$1', [login])
    ).rows[0].revoked_at
    expect(revoked).not.toBeNull()
    expect(await card.getByRole('button', { name: 'Rotate credential' }).count()).toBe(0)
    expect(await card.getByRole('button', { name: 'Save team role' }).isDisabled()).toBe(true)
    await page.context().close()
  }, 60_000)
})
