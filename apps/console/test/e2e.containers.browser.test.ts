// @vitest-environment node
/**
 * Browser e2e for the Containers page: real plane + real console server +
 * Chromium. Containers are declared through deploy-source (the same path the
 * CLI uses), activated, and must then show up on /containers for the cell.
 */
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { chromium, type Browser, type Page } from 'playwright'
import { api, bootHarness, PASSWORD, type Harness } from './harness.js'

const run =
  !!process.env.DATABASE_URL && existsSync(join(process.cwd(), '.output/public/index.html'))

const IMAGE = `registry.example.com/team/app@sha256:${'ab'.repeat(32)}`
const PY_IMAGE = `registry.example.com/team/py@sha256:${'cd'.repeat(32)}`

describe.skipIf(!run)('console browser e2e: containers', () => {
  let h: Harness
  let browser: Browser
  const suffix = Math.random().toString(16).slice(2, 8)
  const cellId = `ctr-${suffix}`
  const emptyCell = `ctr-empty-${suffix}`
  const tplCell = `ctr-tpl-${suffix}`
  const noCapCell = `ctr-nocap-${suffix}`
  const team = `acme-${suffix}`
  const T = { timeout: 15_000 }

  async function ok(method: string, path: string, body?: unknown) {
    const r = await api(h.consolePort, method, path, body)
    expect(r.status, `${method} ${path}: ${JSON.stringify(r.body)}`).toBeLessThan(300)
    return r.body?.data as unknown as Record<string, unknown>
  }
  async function deployWithContainers(name: string, className: string, containers: unknown[]) {
    await ok('POST', `/api/v1/cells/${cellId}/workers`, { teamId: team, name })
    const worker = `/api/v1/cells/${cellId}/teams/${team}/workers/${name}`
    await ok('POST', `${worker}/durable-object-classes`, { className, enableSql: true })
    await ok('POST', `${worker}/deploy-source`, {
      modules: [
        {
          name: 'main.js',
          type: 'esModule',
          text: 'export default{fetch(){return new Response("ok")}}',
        },
      ],
      containers,
    })
  }

  beforeAll(async () => {
    h = await bootHarness()
    browser = await chromium.launch()
    for (const c of [cellId, emptyCell, tplCell, noCapCell])
      await ok('POST', '/api/v1/cells', { cellId: c })
    await ok('POST', '/api/v1/teams', { teamId: team, name: 'Acme' })
    await h.pool.query(
      "update plane_cells set capabilities=coalesce(capabilities,'{}'::jsonb)||$1::jsonb where cell_id=$2",
      [
        JSON.stringify({
          containers: true,
          containerInstanceTypes: true,
          containerMaxInstances: true,
          containerRegistryCredentials: true,
          // standalone container endpoints are mocked per test below until
          // the plane side merges; the capability only unlocks the UI
          standaloneContainers: true,
        }),
        cellId,
      ]
    )
    await h.pool.query(
      "update plane_cells set capabilities=coalesce(capabilities,'{}'::jsonb)||$1::jsonb where cell_id=$2",
      [JSON.stringify({ containers: true }), tplCell]
    )
    await deployWithContainers('sandbox-api', 'Sandbox', [
      {
        className: 'Sandbox',
        schedulingPolicy: 'default',
        imageName: IMAGE,
        imageCredentialRef: 'ghcr-pull',
        instance: { vcpuMicros: 1_000_000, memoryMib: 4096, diskMb: 8000 },
        maxInstances: 5,
      },
    ])
    await deployWithContainers('runner', 'Runner', [
      {
        className: 'Runner',
        schedulingPolicy: 'durable_object',
        namedImages: [
          { name: 'python', image: PY_IMAGE },
          { name: 'node', image: IMAGE },
        ],
      },
    ])
  }, 60_000)

  afterAll(async () => {
    await browser?.close()
    await h?.close()
  })

  async function openPage(path: string, c = cellId): Promise<Page> {
    const origin = `http://127.0.0.1:${h.consolePort}`
    const ctx = await browser.newContext({
      httpCredentials: { username: 'admin', password: PASSWORD },
      baseURL: origin,
    })
    await ctx.addCookies([
      { name: 'openflare-cell', value: c, url: origin },
      { name: 'openflare-team', value: team, url: origin },
    ])
    const page = await ctx.newPage()
    page.on('pageerror', (err) => console.error('[pageerror]', String(err).slice(0, 200)))
    // no `networkidle`: pages that poll never reach network silence. The SPA
    // is client-rendered, so wait for `<main>` (present only once Vue has
    // mounted) and let the tests' explicit waits do the fine-grained
    // synchronization.
    await page.goto(path, { waitUntil: 'domcontentloaded', timeout: 20_000 })
    await page.getByRole('main').first().waitFor()
    return page
  }

  // ---- standalone containers: plane endpoints not merged yet, so the
  // browser intercepts them. TODO(OPENFLARE_CONTRACT_REV): drop the mocks
  // once the pinned plane serves them.
  const STANDALONE = {
    kind: 'standalone',
    name: 'web',
    teamId: '',
    image: 'ghcr.io/acme/web:1',
    status: 'running',
    hostnames: [] as string[],
    projectName: 'web',
    environmentName: 'production',
  }
  async function mockStandalone(page: Page) {
    const row = { ...STANDALONE, teamId: team }
    const json = (data: unknown, status = 200) => ({
      status,
      contentType: 'application/json',
      body: JSON.stringify(status < 300 ? { data } : data),
    })
    await page.route(`**/api/v1/cells/${cellId}/containers`, async (route) => {
      const res = await route.fetch()
      const body = (await res.json()) as { data: { containers: unknown[] } }
      body.data.containers.push(row)
      await route.fulfill(json(body.data))
    })
    const base = `**/api/v1/cells/${cellId}/teams/${team}/containers`
    const posted: unknown[] = []
    await page.route(`**/api/v1/cells/${cellId}/teams/${team}/container-templates`, (route) =>
      route.fulfill(
        json({
          publicTcp: true,
          templates: [
            {
              id: 'postgres',
              name: 'PostgreSQL',
              description: 'Relational database',
              license: 'PostgreSQL',
              versions: [
                { major: '18', image: 'postgres:18', default: true },
                { major: '19', image: 'postgres:19', default: false, note: 'Beta' },
              ],
              defaults: { volumeGb: 10, instance: 'standard-1', database: 'app' },
              port: { name: 'pg', containerPort: 5432, protocol: 'tcp' },
              available: true,
            },
          ],
        })
      )
    )
    await page.route(base, async (route) => {
      if (route.request().method() !== 'POST') return route.fallback()
      const body = route.request().postDataJSON() as { name: string; template?: unknown }
      posted.push(body)
      await route.fulfill(
        json(
          body.template
            ? {
                container: { ...row, name: body.name },
                generatedSecrets: [{ name: 'POSTGRES_PASSWORD', value: 'pw-once-123' }],
                connection: {
                  internal: `postgres://app:pw-once-123@${body.name}.internal:5432/app`,
                  cli: `psql -h ${body.name}.internal -U app app`,
                },
              }
            : { container: { ...row, name: body.name } },
          201
        )
      )
    })
    // The detail shape the plane serves: spec nested, hostnames as objects.
    const container = {
      containerId: 'ctr_1',
      name: 'web',
      teamId: team,
      projectName: 'web',
      environmentName: 'production',
      status: 'ACTIVE',
      activeDeploymentId: 'dep_2',
      runsAsRoot: true,
      spec: {
        image: 'ghcr.io/acme/web:1',
        ports: [{ name: 'http', containerPort: 8080, protocol: 'http' }],
        instance: 'standard-1',
        instanceSize: { vcpuMicros: 1_000_000, memoryMib: 1024, diskMb: 4000 },
        replicas: 1,
        restartPolicy: 'always',
        readonlyRootfs: true,
      },
      hostnames: [],
      runtime: {
        deploymentId: 'dep_2',
        desiredReplicas: 1,
        readyReplicas: 1,
        error: null,
        observedAt: '2026-12-01T00:00:00Z',
        publicTcp: [],
        instances: [
          { id: 'web-0', state: 'running', restarts: 0, startedAt: '2026-12-01T00:00:00Z' },
        ],
      },
    }
    await page.route(`${base}/web`, (route) => route.fulfill(json({ container })))
    await page.route(`${base}/web/vars`, (route) => route.fulfill(json({ vars: [] })))
    await page.route(`${base}/web/logs?**`, (route) =>
      route.fulfill(
        json({
          logs: [
            {
              id: '2',
              bootId: 'ofc-web-1',
              tsMs: 2000,
              level: 'error',
              kind: 'stderr',
              message: 'boom',
            },
            {
              id: '1',
              bootId: 'ofc-web-1',
              tsMs: 1000,
              level: 'info',
              kind: 'stdout',
              message: 'listening on :8080',
            },
          ],
          hasMore: false,
          nextCursor: null,
        })
      )
    )
    await page.route(`${base}/web/secrets`, (route) =>
      route.fulfill(json({ secrets: [{ key: 'TOKEN', asFile: true }] }))
    )
    await page.route(`${base}/web/deployments`, (route) =>
      route.fulfill(
        json({
          deployments: [
            {
              deploymentId: 'dep_2',
              cause: 'CONFIG',
              spec: { image: 'ghcr.io/acme/web:1', imageDigest: 'ghcr.io/acme/web@sha256:22' },
              active: true,
              createdAt: '2026-12-01T00:00:00Z',
            },
            {
              deploymentId: 'dep_1',
              cause: 'CREATE',
              createdBy: 'admin',
              spec: { image: 'ghcr.io/acme/web:1', imageDigest: 'ghcr.io/acme/web@sha256:11' },
              createdAt: '2026-11-30T00:00:00Z',
            },
          ],
        })
      )
    )
    return posted
  }

  it('standalone rows join the list, are labelled Internal and filter by kind', async () => {
    const page = await openPage('/containers')
    await mockStandalone(page)
    await page.reload({ waitUntil: 'domcontentloaded' })
    const row = page.locator('[data-standalone="web"]')
    await expect.poll(() => row.count(), T).toBe(1)
    const text = (await row.innerText()).replace(/\s+/g, ' ')
    expect(text).toContain('Standalone')
    expect(text).toContain('Internal')
    expect(text).toContain('web / production')
    await page.getByLabel('Container kind').getByRole('button', { name: 'Standalone' }).click()
    await expect.poll(() => page.locator('[data-container]').count(), T).toBe(0)
    expect(await row.count()).toBe(1)
    await page.getByLabel('Container kind').getByRole('button', { name: 'Worker' }).click()
    await expect.poll(() => row.count(), T).toBe(0)
    expect(await page.locator('[data-container]').count()).toBeGreaterThan(0)
    await page.context().close()
  })

  it('standalone detail shows the tabs, Internal label and deployments', async () => {
    const page = await openPage('/containers')
    await mockStandalone(page)
    await page.goto(`/containers/s/web?team=${team}`, { waitUntil: 'domcontentloaded' })
    await expect.poll(() => page.locator('[data-internal]').count(), T).toBe(1)
    expect(await page.locator('[data-warn="root"]').count()).toBe(1)
    await expect.poll(() => page.locator('[data-instance="web-0"]').count(), T).toBe(1)
    expect(await page.locator('[data-replicas]').innerText()).toBe('1 / 1')
    for (const tab of [
      'Overview',
      'Deployments',
      'Logs',
      'Variables',
      'Domains',
      'Volumes',
      'Settings',
    ])
      expect(await page.getByRole('link', { name: tab, exact: true }).count()).toBeGreaterThan(0)
    await page.getByRole('link', { name: 'Deployments', exact: true }).click()
    await expect.poll(() => page.locator('[data-deployment]').count(), T).toBe(2)
    expect(await page.locator('[data-deployment="dep_1"]').innerText()).toContain('created')
    await page.getByRole('link', { name: 'Logs', exact: true }).click()
    await expect.poll(() => page.locator('[data-log-row]').count(), T).toBe(2)
    expect(await page.locator('[data-log-row]').first().innerText()).toContain('boom')
    await page.context().close()
  })

  it('the wizard posts the container and opens its detail', async () => {
    const page = await openPage('/containers/new')
    const posted = await mockStandalone(page)
    await page.reload({ waitUntil: 'domcontentloaded' })
    // The wizard opens on the template catalog; a custom image is one click away.
    await page.getByRole('button', { name: 'Custom image' }).click()
    await page.getByLabel('Name', { exact: true }).fill('web')
    await page.getByLabel('Image reference').fill('ghcr.io/acme/web:1')
    await expect
      .poll(() => page.locator('[data-domain-preview]').innerText(), T)
      .toContain(`web.${team}.`)
    await page.getByRole('button', { name: 'Create container' }).click()
    await page.waitForURL((u) => u.pathname === '/containers/s/web', T)
    expect(posted).toHaveLength(1)
    expect(posted[0]).toMatchObject({ name: 'web', image: 'ghcr.io/acme/web:1', autoDomain: true })
    await page.context().close()
  })

  it('a template creates a database and shows its password once', async () => {
    const page = await openPage('/containers/new')
    const posted = await mockStandalone(page)
    await page.reload({ waitUntil: 'domcontentloaded' })
    await page.locator('[data-template="postgres"]').click()
    await page.getByLabel('Template container name').fill('db')
    await page.getByLabel('Version').selectOption('19')
    await expect.poll(() => page.locator('[data-version-note]').count(), T).toBe(1)
    await page.getByRole('button', { name: 'Create container' }).click()
    const created = page.locator('[data-template-created]')
    await expect.poll(() => created.count(), T).toBe(1)
    expect(await created.locator('[data-generated-secret]').innerText()).toContain('pw-once-123')
    expect(await created.locator('[data-connection="internal"]').innerText()).toContain(
      'db.internal:5432'
    )
    expect(posted).toHaveLength(1)
    expect(posted[0]).toMatchObject({ name: 'db', template: { id: 'postgres', major: '19' } })
    await page.getByRole('button', { name: /open container/ }).click()
    await page.waitForURL((u) => u.pathname === '/containers/s/db', T)
    await page.context().close()
  })

  it('API never leaks the registry credential ref', async () => {
    const r = await api(h.consolePort, 'GET', `/api/v1/cells/${cellId}/containers`)
    expect(r.status).toBe(200)
    expect(JSON.stringify(r.body)).not.toContain('ghcr-pull')
  })

  it('lists declared containers with image, instance type and ceiling', async () => {
    const page = await openPage('/containers')
    const sandbox = page.locator(`[data-container="${team}:sandbox-api:Sandbox"]`)
    await expect.poll(() => sandbox.count(), T).toBe(1)
    const text = (await sandbox.innerText()).replace(/\s+/g, ' ')
    expect(text).toContain('Sandbox')
    expect(text).toContain('sandbox-api')
    expect(text).toContain('registry.example.com/team/app')
    expect(text).toContain(`sha256:${'ab'.repeat(6)}`)
    expect(text).toContain('1 vCPU · 4 GiB · 8 GB')
    expect(text).toContain('5')

    const runner = page.locator(`[data-container="${team}:runner:Runner"]`)
    const rtext = (await runner.innerText()).replace(/\s+/g, ' ')
    expect(rtext).toContain('2 named images')
    expect(rtext).toContain('node, python')
    expect(rtext).toContain('per object')
    expect(rtext).toContain('—')

    // Runner has no ceiling, so the aggregate ceiling is unknown; nothing
    // reports live instances yet.
    expect(await page.getByText('not reported yet').count()).toBeGreaterThan(0)
    expect(await page.getByText('2 containers').count()).toBe(1)
    // sidebar entry points at the page
    expect(await page.locator('a[href="/containers"]').count()).toBeGreaterThan(0)
    await page.context().close()
  })

  it('filter narrows by class, worker and image', async () => {
    const page = await openPage('/containers')
    const rows = page.locator('[data-container]')
    await expect.poll(() => rows.count(), T).toBe(2)
    const filter = page.getByLabel('Filter containers')
    await filter.fill('runner')
    await expect.poll(() => rows.count(), T).toBe(1)
    await filter.fill('team/py')
    await expect.poll(() => rows.count(), T).toBe(1)
    expect(await rows.first().getAttribute('data-container')).toBe(`${team}:runner:Runner`)
    await filter.fill('team/app')
    await expect.poll(() => rows.count(), T).toBe(2)
    await filter.fill('nothing-matches')
    await expect.poll(() => rows.count(), T).toBe(0)
    expect(await page.getByText('0 containers').count()).toBe(1)
    await page.context().close()
  })

  it('worker link opens the worker detail', async () => {
    const page = await openPage('/containers')
    const row = page.locator(`[data-container="${team}:sandbox-api:Sandbox"]`)
    await expect.poll(() => row.count(), T).toBe(1)
    await row.getByRole('link', { name: 'sandbox-api' }).click()
    await expect.poll(() => new URL(page.url()).pathname, T).toBe('/workers/sandbox-api')
    await page.context().close()
  })

  it('a cell without containers shows the empty state', async () => {
    const page = await openPage('/containers', emptyCell)
    await expect.poll(() => page.getByText('No containers declared').count(), T).toBe(1)
    expect(await page.locator('[data-container]').count()).toBe(0)
    await page.context().close()
  })
  it('class link opens the detail: declaration, history and DO link', async () => {
    const page = await openPage('/containers')
    const row = page.locator(`[data-container="${team}:sandbox-api:Sandbox"]`)
    await expect.poll(() => row.count(), T).toBe(1)
    await row.getByRole('link', { name: 'Sandbox', exact: true }).click()
    await expect.poll(() => new URL(page.url()).pathname, T).toBe('/containers/Sandbox')
    expect(new URL(page.url()).searchParams.get('workerId')).toBe(`${team}:sandbox-api`)
    await expect.poll(() => page.locator('[data-image]').count(), T).toBe(1)
    expect(await page.locator('[data-image]').innerText()).toBe(IMAGE)
    const body = (await page.locator('main, body').first().innerText()).replace(/\s+/g, ' ')
    expect(body).toContain('1 vCPU · 4 GiB · 8 GB')
    expect(body).toContain('SQLite storage')
    expect(body).toContain('configured') // registry credential present, ref not shown
    expect(body).not.toContain('ghcr-pull')
    expect(body).toContain('not reported yet')
    const versions = page.locator('[data-version]')
    expect(await versions.count()).toBe(1)
    expect(await versions.first().innerText()).toContain('active')
    await page.getByRole('link', { name: 'Durable Object', exact: true }).click()
    await expect.poll(() => new URL(page.url()).pathname, T).toBe('/durable-objects/Sandbox')
    await page.context().close()
  })

  it('detail lists named images for per-object scheduling', async () => {
    const page = await openPage(
      `/containers/Runner?workerId=${encodeURIComponent(`${team}:runner`)}`
    )
    await expect.poll(() => page.locator('[data-named-image]').count(), T).toBe(2)
    expect(await page.locator('[data-named-image="python"]').innerText()).toContain(PY_IMAGE)
    expect(await page.getByText('durable_object · image chosen per object').count()).toBe(1)
    await page.context().close()
  })

  it('detail shows not-found for an undeclared class', async () => {
    const page = await openPage('/containers/Nope')
    await expect.poll(() => page.getByText('Container not found').count(), T).toBe(1)
    await page.context().close()
  })

  it('detail with several declaring workers asks to pick one; the list disambiguates', async () => {
    // a second worker activates a version declaring the same class name —
    // /containers/<class> without ?workerId cannot guess between them
    await deployWithContainers('sandbox-dup', 'Sandbox', [
      {
        className: 'Sandbox',
        schedulingPolicy: 'default',
        imageName: IMAGE,
        instance: { vcpuMicros: 500_000, memoryMib: 1024, diskMb: 2000 },
      },
    ])
    const page = await openPage('/containers/Sandbox')
    await expect.poll(() => page.getByText('Several workers declare this class').count(), T).toBe(1)
    // the way out is the list, whose rows carry the declaring workerId
    await page.getByRole('link', { name: 'containers list' }).click()
    await page.waitForURL((u) => u.pathname === '/containers', T)
    const rows = page.locator('[data-container$=":Sandbox"]')
    await expect.poll(() => rows.count(), T).toBe(2)
    // opening the original declarer from the list lands on a working detail
    await page
      .locator(`[data-container="${team}:sandbox-api:Sandbox"]`)
      .getByRole('link', { name: 'Sandbox', exact: true })
      .click()
    await page.waitForURL(/\/containers\/Sandbox\?workerId=/, T)
    await expect.poll(() => page.getByText('Several workers declare this class').count(), T).toBe(0)
    await expect.poll(() => page.locator('h1').first().textContent(), T).toBe('Sandbox')
    await page.context().close()
  })

  it('the Container template deploys a worker whose container shows up on /containers', async () => {
    const page = await openPage('/workers', tplCell)
    await page.getByRole('button', { name: /^Container/ }).click()
    const dialog = page.getByRole('dialog', { name: 'Create worker' })
    expect(await dialog.getByLabel('Source', { exact: true }).inputValue()).toBe('container')
    await dialog.getByPlaceholder('my-worker').fill('box')
    await dialog.getByRole('button', { name: 'Create and deploy' }).click()
    await dialog.waitFor({ state: 'detached', timeout: 20_000 })

    await page.goto('/containers', { waitUntil: 'domcontentloaded' })
    const row = page.locator(`[data-container="${team}:box:Sandbox"]`)
    await expect.poll(() => row.count(), T).toBe(1)
    expect(await row.innerText()).toContain('nginx')
    await row.getByRole('link', { name: 'Sandbox', exact: true }).click()
    await page.waitForURL(/\/containers\/Sandbox\?workerId=/, T)
    await page.getByText('SQLite storage').waitFor(T)
    await page.context().close()
  }, 60_000)
  async function setCaps(c: string, caps: Record<string, boolean>) {
    await h.pool.query('update plane_cells set capabilities=$1::jsonb where cell_id=$2', [
      JSON.stringify(caps),
      c,
    ])
  }

  it('a cell without containers hides the Containers nav and template', async () => {
    // A cell with containers shows both.
    const withCaps = await openPage('/workers', tplCell)
    await withCaps.locator('.side [data-k="Containers"]').waitFor(T)
    await withCaps.getByRole('button', { name: /^Container/ }).waitFor(T)
    await withCaps.context().close()

    await setCaps(noCapCell, { kv: true, d1: true })
    const page = await openPage('/workers', noCapCell)
    await page.getByRole('button', { name: /^Hello World/ }).waitFor(T)
    expect(await page.locator('.side [data-k="Containers"]').count()).toBe(0)
    expect(await page.locator('.side [data-k="Workflows"]').count()).toBe(1)
    expect(await page.getByRole('button', { name: /^Container/ }).count()).toBe(0)
    // Other templates the cell cannot run stay visible but disabled.
    const cron = page.getByRole('button', { name: /^Cron job/ })
    // capability data arrives after the template rows render — poll rather
    // than sampling a still-loading state
    await expect
      .poll(
        async () => (await cron.isDisabled()) && (await cron.innerText()).includes('lacks cron'),
        T
      )
      .toBe(true)
    await page.getByRole('button', { name: /^Hello World/ }).click()
    const dialog = page.getByRole('dialog', { name: 'Create worker' })
    expect(
      await dialog.locator('select[aria-label="Source"] option[value="container"]').count()
    ).toBe(0)
    await dialog.getByLabel('Source', { exact: true }).click()
    const listed = page.locator('.ui-select__list').getByRole('option', { name: /^Cron job/ })
    expect(await listed.getAttribute('aria-disabled')).toBe('true')
    expect(
      await page
        .locator('.ui-select__list')
        .getByRole('option', { name: /^Container/ })
        .count()
    ).toBe(0)
    // Creating through the API is refused before any Worker exists.
    const refused = await api(h.consolePort, 'POST', `/api/v1/cells/${noCapCell}/workers`, {
      teamId: team,
      name: 'box-nocap',
      creationKey: crypto.randomUUID(),
      template: 'container',
    })
    expect(refused.status).toBe(409)
    const workers = await api(h.consolePort, 'GET', `/api/v1/cells/${noCapCell}/workers`)
    expect(JSON.stringify(workers.body)).not.toContain('box-nocap')
    await page.context().close()
  }, 60_000)

  it('a Worker whose template never deployed says so instead of showing starter code', async () => {
    await setCaps(noCapCell, { cron: true, containers: true })
    await ok('POST', `/api/v1/cells/${noCapCell}/workers`, {
      teamId: team,
      name: 'box-pending',
      creationKey: crypto.randomUUID(),
      template: 'container',
    })
    await setCaps(noCapCell, { cron: true })
    const page = await openPage(`/workers/box-pending?team=${team}`, noCapCell)
    const banner = page.getByRole('status').filter({ hasText: 'template has not been deployed' })
    await banner.waitFor(T)
    expect(await banner.innerText()).toContain('container')
    await banner.getByRole('button', { name: 'Resume template' }).click()
    await expect
      .poll(() => page.getByRole('alert').filter({ hasText: 'containers' }).count(), T)
      .toBeGreaterThan(0)
    await page.getByRole('button', { name: 'Deploy', exact: true }).click()
    const dialog = page.getByRole('dialog', { name: 'Deploy worker' })
    await dialog.getByText('was never deployed').waitFor(T)
    await page.context().close()
  }, 60_000)
})
