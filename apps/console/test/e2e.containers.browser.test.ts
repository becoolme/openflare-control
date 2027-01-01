// @vitest-environment node
/**
 * Browser e2e for Apps and worker containers: real plane + real console
 * server + Chromium. Worker containers are declared through deploy-source
 * (the same path the CLI uses), activated, and must then show up on the
 * worker's Containers tab. Standalone apps live under /apps, and the old
 * /containers URLs redirect to both.
 */
process.env.OPENFLARE_APP_CATALOG_FILE =
  process.env.OPENFLARE_APP_CATALOG_FILE ??
  new URL('../../plane/test-fixtures/app-catalog.v1.json', import.meta.url).pathname

import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { chromium, type Browser, type Page } from 'playwright'
import { api, bootHarness, type Harness, signedInContext } from './harness.js'
import { formatViolations, lintPage } from './ui-lint/index.js'
import { resetCatalogCacheForTests } from '../../plane/src/appCatalog.js'

const run =
  !!process.env.DATABASE_URL && existsSync(join(process.cwd(), '.output/public/index.html'))

const IMAGE = `registry.example.com/team/app@sha256:${'ab'.repeat(32)}`
const BACKUP_RECIPIENT = `age1${'q'.repeat(58)}`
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
  // A real team registry credential: worker versions may only name one the
  // team owns, scoped to the image's registry/repository (#912).
  let credentialRef = ''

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
    h = await bootHarness(undefined, {
      resolveImageDigest: async (image) =>
        image.includes('@') ? image : `${image.replace(/:[^:/]+$/, '')}@sha256:${'ee'.repeat(32)}`,
      backupAgeRecipients: [BACKUP_RECIPIENT],
    })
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
    const credential = await ok('POST', `/api/v1/teams/${team}/registry-credentials`, {
      name: 'ghcr-pull',
      registry: 'registry.example.com',
      username: 'bot',
      password: 'pat-fixture',
      repositoryPrefix: 'team/',
    })
    credentialRef = String(credential.credentialRef)
    await deployWithContainers('sandbox-api', 'Sandbox', [
      {
        className: 'Sandbox',
        schedulingPolicy: 'default',
        imageName: IMAGE,
        imageCredentialRef: credentialRef,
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

  async function openPage(
    path: string,
    c = cellId,
    beforeOpen?: (page: Page) => Promise<void>,
    session?: { login: string; password: string }
  ): Promise<Page> {
    const origin = `http://127.0.0.1:${h.consolePort}`
    const ctx = await signedInContext(browser, h.consolePort, {
      baseURL: origin,
      ...session,
    })
    await ctx.addCookies([
      { name: 'openflare-cell', value: c, url: origin },
      { name: 'openflare-team', value: team, url: origin },
    ])
    const page = await ctx.newPage()
    if (beforeOpen) await beforeOpen(page)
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
  async function mockStandalone(
    page: Page,
    detailOverrides: Record<string, unknown> = {},
    behavior: { failImageBuilds?: () => boolean } = {}
  ) {
    const row = { ...STANDALONE, teamId: team }
    const json = (data: unknown, status = 200) => ({
      status,
      contentType: 'application/json',
      body: JSON.stringify(status < 300 ? { data } : data),
    })
    // The list: /apps asks for `?kind=standalone`, which the plane answers
    // without worker rows.
    await page.route(
      (u) => u.pathname === `/api/v1/cells/${cellId}/containers`,
      async (route) => {
        const res = await route.fetch()
        const body = (await res.json()) as { data: { containers: unknown[] } }
        body.data.containers.push(row)
        await route.fulfill(json(body.data))
      }
    )
    const base = `**/api/v1/cells/${cellId}/teams/${team}/containers`
    const posted: unknown[] = []
    await page.route('**/api/v1/image-builds/settings', async (route) => {
      if (behavior.failImageBuilds?.()) {
        await route.fulfill(json({ error: { message: 'image build settings unavailable' } }, 503))
        return
      }
      await route.fulfill(
        json({ enabled: true, maxUploadBytes: 104_857_600, uploadTtlMs: 86_400_000 })
      )
    })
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
      const catalogTemplate =
        typeof body.template === 'object' &&
        body.template !== null &&
        (body.template as { source?: string }).source === 'catalog'
      // Catalog templates exercise the real plane create path. The older
      // official-template assertions below still use a synthetic response so
      // their one-time password markup does not depend on image resolution.
      if (catalogTemplate) return route.fallback()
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
      ...detailOverrides,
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

  it('/apps lists standalone apps only, with their source and an Internal label', async () => {
    const page = await openPage('/apps')
    await mockStandalone(page)
    await page.reload({ waitUntil: 'domcontentloaded' })
    const row = page.locator('[data-app="web"]')
    await expect.poll(() => row.count(), T).toBe(1)
    const text = (await row.innerText()).replace(/\s+/g, ' ')
    expect(text).toContain('Internal')
    expect(text).toContain('web / production')
    expect(await row.locator('[data-source="image"]').count()).toBe(1)
    // Worker-declared containers live on their worker, not here.
    expect(await page.locator('[data-app]').count()).toBe(1)
    expect(await page.getByText('Sandbox', { exact: true }).count()).toBe(0)
    expect(await page.getByRole('link', { name: 'New app' }).count()).toBeGreaterThan(0)
    // The sidebar points at /apps and has no Containers entry.
    expect(await page.locator('.side a[href="/apps"]').count()).toBeGreaterThan(0)
    expect(await page.locator('.side [data-k="Containers"]').count()).toBe(0)
    await page.getByLabel('Filter apps').fill('nothing-matches')
    await expect.poll(() => row.count(), T).toBe(0)
    expect(await page.getByText('0 apps').count()).toBe(1)
    await page.context().close()
  })

  it('/apps shows an empty state with a New app button', async () => {
    const page = await openPage('/apps')
    await page.route(
      (u) => u.pathname === `/api/v1/cells/${cellId}/containers`,
      (route) =>
        route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({ data: { containers: [] } }),
        })
    )
    await page.reload({ waitUntil: 'domcontentloaded' })
    const empty = page.locator('[data-apps-empty]')
    await empty.waitFor(T)
    await empty.getByRole('link', { name: 'New app' }).click()
    await page.waitForURL((u) => u.pathname === '/apps/new', T)
    await page.locator('[data-source-chooser]').waitFor(T)
    await page.context().close()
  })

  it('a cell without standalone apps says so on /apps', async () => {
    const page = await openPage('/apps', emptyCell)
    await page.locator('[data-apps-unavailable]').waitFor(T)
    expect(await page.locator('[data-app]').count()).toBe(0)
    await page.context().close()
  })

  it('app detail shows the tabs, Internal label and deployments', async () => {
    const page = await openPage('/apps')
    await mockStandalone(page, { runsAsRoot: true, diskEnforced: false })
    await page.goto(`/apps/web?team=${team}`, { waitUntil: 'domcontentloaded' })
    await expect.poll(() => page.locator('[data-internal]').count(), T).toBe(1)
    expect(await page.locator('[data-warn="root"]').count()).toBe(0)
    expect(await page.getByText('disk unlimited (not enforced)').count()).toBe(0)
    expect(await page.getByText('per replica', { exact: true }).count()).toBe(0)
    await expect.poll(() => page.locator('[data-instance="web-0"]').count(), T).toBe(1)
    expect(await page.locator('[data-replicas]').innerText()).toBe('1 / 1')
    for (const tab of [
      'Overview',
      'Deployments',
      'Logs',
      'Variables',
      'Domains',
      'Volumes',
      'Migration',
      'Settings',
    ])
      expect(await page.getByRole('link', { name: tab, exact: true }).count()).toBeGreaterThan(0)
    await page.getByRole('link', { name: 'Deployments', exact: true }).click()
    await page.waitForURL((u) => u.pathname === '/apps/web/deployments', T)
    await expect.poll(() => page.locator('[data-deployment]').count(), T).toBe(2)
    expect(await page.locator('[data-deployment="dep_1"]').innerText()).toContain('created')
    // The app's own Logs tab, not the side-nav Observability > Logs entry.
    await page.getByRole('main').getByRole('link', { name: 'Logs', exact: true }).click()
    await expect.poll(() => page.locator('[data-log-row]').count(), T).toBe(2)
    expect(await page.locator('[data-log-row]').first().innerText()).toContain('boom')
    await page.context().close()
  })

  it('app deployments show an image-build settings fetch failure with retry', async () => {
    let failImageBuilds = true
    const page = await openPage('/apps')
    await mockStandalone(page, {}, { failImageBuilds: () => failImageBuilds })
    try {
      await page.goto(`/apps/web/deployments?team=${team}`, { waitUntil: 'domcontentloaded' })
      const failure = page.locator('[data-upload-deploy-error]')
      await failure.waitFor(T)
      expect(await failure.innerText()).toContain('Could not load image build settings')
      expect(await failure.innerText()).toContain('image build settings unavailable')
      expect(await page.locator('[data-upload-deploy-disabled]').count()).toBe(0)
      expect(await page.locator('[data-upload-panel]').count()).toBe(0)

      failImageBuilds = false
      await failure.getByRole('button', { name: 'Retry', exact: true }).click()
      await expect.poll(() => page.locator('[data-upload-deploy-error]').count(), T).toBe(0)
      await page.locator('[data-upload-panel]').waitFor(T)
    } finally {
      await page.context().close()
    }
  })

  it('app deployments show a member-role fetch failure with retry', async () => {
    const login = `member-${suffix}`
    const created = await ok('POST', '/api/v1/members', { login, teamId: team, role: 'deployer' })
    const password = String(created.credential)
    let failIdentity = true
    const page = await openPage(
      '/workspace',
      cellId,
      async (newPage) => {
        await newPage.route('**/api/v1/identity/workers', async (route) => {
          if (!failIdentity) return route.fallback()
          await route.fulfill({
            status: 503,
            contentType: 'application/json',
            body: JSON.stringify({ error: { message: 'identity unavailable' } }),
          })
        })
      },
      { login, password }
    )
    await mockStandalone(page)
    try {
      // Member document loads are limited to the workspace, so exercise the
      // member-only branch through the SPA router rather than a second
      // document navigation that the console server would redirect back.
      await page.evaluate((path) => {
        window.history.pushState({}, '', path)
        window.dispatchEvent(new PopStateEvent('popstate'))
      }, `/apps/web/deployments?team=${team}`)
      const failure = page.locator('[data-member-role-error]')
      await failure.waitFor(T)
      expect(await failure.innerText()).toContain('Could not verify write access')
      expect(await failure.innerText()).toContain('identity unavailable')
      expect(await page.locator('[data-upload-panel]').count()).toBe(0)

      failIdentity = false
      await failure.getByRole('button', { name: 'Retry', exact: true }).click()
      await expect.poll(() => page.locator('[data-member-role-error]').count(), T).toBe(0)
      await page.locator('[data-upload-panel]').waitFor(T)
    } finally {
      await page.context().close()
    }
  }, 60_000)

  it('/apps/new asks for a source first, then the image form creates the app', async () => {
    const page = await openPage('/apps/new')
    const posted = await mockStandalone(page)
    await page.reload({ waitUntil: 'domcontentloaded' })
    const chooser = page.locator('[data-source-chooser]')
    await chooser.waitFor(T)
    // Sources that exist today get a card; GitHub import is listed first.
    expect(await chooser.locator('[data-source]').count()).toBe(3)
    expect(await chooser.locator('[data-source]').first().getAttribute('data-source')).toBe(
      'github'
    )
    await expect.poll(() => chooser.locator('[data-source="compose"]').count(), T).toBe(1)
    // The upload card carries a browser drop zone; it is not a source link,
    // so the source count above stays at three. The CLI fallback lives inside
    // the upload flow rather than crowding the first-level chooser.
    const upload = chooser.locator('[data-upload-card]')
    await expect.poll(() => upload.count(), T).toBe(1)
    await expect.poll(() => upload.getAttribute('data-builds'), T).toBe('enabled')
    await expect.poll(() => upload.locator('[data-upload-command]').count(), T).toBe(0)
    await chooser.locator('[data-source="image"]').click()
    await page.waitForURL((u) => u.searchParams.get('source') === 'image', T)
    // The form opens on the template catalog; a custom image is one click away.
    await page.getByRole('button', { name: 'Custom image' }).click()
    await page.getByLabel('Name', { exact: true }).fill('web')
    await page.getByLabel('Image reference').fill('ghcr.io/acme/web:1')
    await expect
      .poll(() => page.locator('[data-domain-preview]').innerText(), T)
      .toContain(`web.${team}.`)
    await page.getByRole('button', { name: 'Create app' }).click()
    await page.waitForURL((u) => u.pathname === '/apps/web', T)
    expect(posted).toHaveLength(1)
    expect(posted[0]).toMatchObject({ name: 'web', image: 'ghcr.io/acme/web:1', autoDomain: true })
    await page.context().close()
  })

  it('restores a volume-backed app elsewhere from a lost cell through the real plane', async () => {
    const lostCell = `ctr-lost-${suffix}`
    const restoreTarget = `ctr-restore-${suffix}`
    const appName = `lostrest-${suffix}`
    for (const c of [lostCell, restoreTarget]) await ok('POST', '/api/v1/cells', { cellId: c })
    await h.pool.query(
      "update plane_cells set capabilities=coalesce(capabilities,'{}'::jsonb)||$1::jsonb where cell_id=$2",
      [JSON.stringify({ standaloneContainers: true }), lostCell]
    )
    await h.pool.query(
      "update plane_cells set capabilities=coalesce(capabilities,'{}'::jsonb)||$1::jsonb where cell_id=$2",
      [
        JSON.stringify({
          standaloneContainers: true,
          containerExec: true,
          containerVolumeRestore: true,
        }),
        restoreTarget,
      ]
    )
    const created = await ok('POST', `/api/v1/cells/${lostCell}/teams/${team}/containers`, {
      name: appName,
      image: 'ghcr.io/acme/restoreme:1',
      ports: [{ name: 'http', containerPort: 8080 }],
      instance: 'basic',
      volumes: [{ name: 'data', mountPath: '/data', sizeGb: 1 }],
      autoDomain: false,
    })
    const container = created.container as { containerId: string; name: string }
    const volumeRows = await h.pool.query(
      'select volume_id from plane_container_volumes where container_id=$1',
      [container.containerId]
    )
    expect(volumeRows.rows).toHaveLength(1)
    const volumeId = String(volumeRows.rows[0]!.volume_id)
    const backupId = `vbk_${suffix.padEnd(20, '0')}`
    const recoveryPoint = '2026-01-02T03:04:05.000Z'
    await h.pool.query(
      `insert into plane_volume_backups
         (id, volume_id, team_id, cluster_id, container_id, volume_name, container_name,
          kind, status, destination_id, object_key, upload_completed_at, bytes, sha256,
          stopped_container, finished_at)
       values ($1,$2,$3,$4,$5,$6,$7,'manual','DONE',$8,$9,$10,$11,$12,false,$10)`,
      [
        backupId,
        volumeId,
        team,
        lostCell,
        container.containerId,
        'data',
        appName,
        `dest_browser_${suffix}`,
        `browser/${suffix}/data.tar.zst.age`,
        recoveryPoint,
        1024,
        'ab'.repeat(32),
      ]
    )
    await ok('POST', `/api/v1/cells/${lostCell}/declare-lost`, {
      expectLastPollBefore: new Date().toISOString(),
      reason: 'browser disaster-restore fixture',
    })

    const page = await openPage(`/apps/${appName}/volumes?team=${team}`, lostCell)
    try {
      await page.locator('[data-lost-restore]').waitFor(T)
      await page.locator('[data-restore-elsewhere-open]').click()
      await page.locator('[data-restore-target-cell]').selectOption(restoreTarget)
      await page.locator('[data-restore-confirm-input]').fill(recoveryPoint)
      await page.locator('[data-restore-submit]').click()
      await expect.poll(() => page.locator('.dlg-backdrop').count(), T).toBe(0)

      const migrationRows = await h.pool.query(
        `select migration_id, state, origin_kind, source_cell_id, target_cell_id
           from plane_container_migrations where container_id=$1`,
        [container.containerId]
      )
      expect(migrationRows.rows).toHaveLength(1)
      expect(migrationRows.rows[0]).toMatchObject({
        state: 'moving-data',
        origin_kind: 'lost-cell-restore',
        source_cell_id: lostCell,
        target_cell_id: restoreTarget,
      })
      const protection = await h.pool.query(
        'select protected, protected_by from plane_volume_backups where id=$1',
        [backupId]
      )
      expect(protection.rows[0]?.protected).toBe(true)
      expect(String(protection.rows[0]?.protected_by ?? '')).toContain(
        String(migrationRows.rows[0]!.migration_id)
      )
    } finally {
      await page.context().close()
    }
  }, 60_000)

  it('rotates a value shared by the services of a stack through the real plane', async () => {
    const appName = `stack-${suffix}`
    const stackCell = `ctr-stack-${suffix}`
    await ok('POST', '/api/v1/cells', { cellId: stackCell })
    await h.pool.query(
      "update plane_cells set capabilities=coalesce(capabilities,'{}'::jsonb)||$1::jsonb where cell_id=$2",
      [JSON.stringify({ standaloneContainers: true, containerTcpPorts: true }), stackCell]
    )
    const previousCatalog = process.env.OPENFLARE_APP_CATALOG_FILE
    process.env.OPENFLARE_APP_CATALOG_FILE = new URL(
      '../../plane/test-fixtures/app-catalog-stack.v1.json',
      import.meta.url
    ).pathname
    resetCatalogCacheForTests()
    let created: Record<string, unknown>
    try {
      created = await ok('POST', `/api/v1/cells/${stackCell}/teams/${team}/containers`, {
        name: appName,
        template: { source: 'catalog', id: 'acme-demo-stack' },
      })
    } finally {
      process.env.OPENFLARE_APP_CATALOG_FILE = previousCatalog
      resetCatalogCacheForTests()
    }
    const before = (created.generatedSecrets as { name: string; value: string }[]).find(
      (secret) => secret.name === 'POSTGRES_PASSWORD'
    )!.value

    const page = await openPage(`/apps/${appName}/services?team=${team}`, stackCell)
    try {
      const panel = page.locator('[data-stack-values]')
      const row = panel.locator('[data-stack-value]').filter({ hasText: 'POSTGRES_PASSWORD' })
      await row.waitFor(T)
      expect(await row.innerText()).toContain('DATABASE_URL')
      expect(await panel.innerText()).not.toContain(before)
      await row.locator('[data-stack-rotate]').click()
      const answer = page.waitForResponse((r) => r.url().endsWith('/rotate'), T)
      await page.locator('[data-stack-rotate-confirm]').click()
      const response = await answer
      const body = (await response.json()) as { data: { value: string; rotated: unknown[] } }
      expect(response.status(), JSON.stringify(body)).toBe(200)
      expect(body.data.value).not.toBe(before)
      expect(body.data.rotated).toHaveLength(2)
      await panel.getByText(body.data.value, { exact: true }).waitFor(T)
      if (process.env.STACK_SHOT) await page.screenshot({ path: process.env.STACK_SHOT })
      await panel.getByRole('button', { name: 'Done' }).click()
      await expect.poll(() => panel.innerText(), T).not.toContain(body.data.value)
    } finally {
      await page.context().close()
    }
  }, 60_000)

  it('a template creates a database and shows its generated password', async () => {
    const page = await openPage('/apps/new?source=image')
    const posted = await mockStandalone(page)
    await page.reload({ waitUntil: 'domcontentloaded' })
    await page.locator('[data-template="postgres"]').click()
    await page.getByLabel('Template app name').fill('db')
    await page.getByLabel('Version').selectOption('19')
    await expect.poll(() => page.locator('[data-version-note]').count(), T).toBe(1)
    await page.getByRole('button', { name: 'Create app' }).click()
    const created = page.locator('[data-template-created]')
    await expect.poll(() => created.count(), T).toBe(1)
    expect(await created.locator('[data-generated-secret]').innerText()).toContain('pw-once-123')
    expect(await created.locator('[data-connection="internal"]').innerText()).toContain(
      'db.internal:5432'
    )
    expect(posted).toHaveLength(1)
    expect(posted[0]).toMatchObject({ name: 'db', template: { id: 'postgres', major: '19' } })
    await page.getByRole('button', { name: /open app/ }).click()
    await page.waitForURL((u) => u.pathname === '/apps/db', T)
    await page.context().close()
  })

  it('the app catalog explains unavailable templates and creates a compatible one through the real plane', async () => {
    const page = await openPage('/apps/new?source=image')
    const posted = await mockStandalone(page)
    await page.reload({ waitUntil: 'domcontentloaded' })
    await page.getByRole('button', { name: 'App catalog' }).click()
    await expect
      .poll(async () => page.locator('[data-catalog-template]').count(), T)
      .toBeGreaterThan(0)

    // The unfiltered grid keeps the cards above the detail form, so a
    // selection must reveal the detail's nearest edge instead of rendering it
    // silently off-screen.
    await page.locator('[data-catalog-template]').first().click()
    await expect
      .poll(async () => {
        const box = await page.locator('[data-catalog-detail]').boundingBox()
        const viewport = page.viewportSize()
        return !!box && !!viewport && box.y < viewport.height && box.y + box.height > 0
      }, T)
      .toBe(true)

    await page.getByLabel('Search app catalog').fill('stack')
    await expect.poll(() => page.locator('[data-catalog-template="acme-stack"]').count(), T).toBe(1)
    await page.locator('[data-catalog-template="acme-stack"]').click()
    await expect.poll(() => page.locator('[data-catalog-reasons]').count(), T).toBe(1)
    expect(await page.locator('[data-catalog-reasons]').innerText()).toContain('multi-service')

    const appName = `ct-browser-${suffix}`
    await page.getByLabel('Search app catalog').fill('notes')
    await expect.poll(() => page.locator('[data-catalog-template="acme-notes"]').count(), T).toBe(1)
    await page.locator('[data-catalog-template="acme-notes"]').click()
    // Layout lint on the filled-in detail: the Settings rows once stacked
    // with no gap between one input and the next row's label.
    await expect.poll(() => page.locator('[data-catalog-setting]').count(), T).toBeGreaterThan(1)
    const layout = await lintPage(page, {
      where: 'catalog detail',
      root: '[data-catalog-detail]',
      contrast: false,
    })
    expect(layout, formatViolations(layout)).toEqual([])
    await page.getByLabel('Catalog app name').fill(appName)
    await page.getByRole('button', { name: 'Create app' }).click()
    const created = page.locator('[data-template-created]')
    await expect.poll(() => created.count(), T).toBe(1)
    const secretText = await created.locator('[data-generated-secret]').innerText()
    expect(secretText).toContain('NOTES_SECRET_KEY')
    expect(secretText).not.toContain('__OPENFLARE_GENERATED_')
    const secretValue = secretText.match(/NOTES_SECRET_KEY\s+([a-z0-9]{16})/)?.[1]
    expect(secretValue).toBeTruthy()
    expect(await created.locator('[data-created-hostnames]').innerText()).toContain(
      `${appName}.workers.example.com`
    )
    // This path intentionally was not intercepted: the browser created a real
    // row through the real plane, and the plane's readback never exposes the secret.
    expect(posted).toHaveLength(0)
    const detail = await ok('GET', `/api/v1/cells/${cellId}/teams/${team}/containers/${appName}`)
    expect((detail.container as { template?: unknown }).template).toMatchObject({
      id: 'catalog:acme-notes',
    })
    expect(JSON.stringify(detail)).toContain('NOTES_SECRET_KEY')
    expect(JSON.stringify(detail)).not.toContain(secretValue)
    await page.context().close()
  })

  it('the app catalog shows a load error and can retry it', async () => {
    // ofetch retries a failed GET once automatically, so the failing phase
    // must cover more than a single request: keep failing until the error
    // branch is visible, then allow the retry-through-click to pass.
    let failing = true
    const page = await openPage('/apps/new?source=image', cellId, async (newPage) => {
      await newPage.route(
        (url) => url.pathname === `/api/v1/cells/${cellId}/teams/${team}/app-catalog`,
        async (route) => {
          if (failing) {
            return route.fulfill({
              status: 500,
              contentType: 'application/json',
              body: JSON.stringify({ error: { message: 'catalog temporarily unavailable' } }),
            })
          }
          return route.fulfill({ response: await route.fetch() })
        }
      )
      await mockStandalone(newPage)
    })
    await page.getByRole('button', { name: 'App catalog' }).click()
    await expect
      .poll(() => page.locator('[data-app-catalog]').innerText(), T)
      .toContain('catalog temporarily unavailable')
    failing = false
    await page.getByRole('button', { name: 'Retry' }).click()
    await expect
      .poll(async () => page.locator('[data-catalog-template]').count(), T)
      .toBeGreaterThan(0)
    await page.context().close()
  }, 20_000)

  it('/apps/new keeps build, project and template fetch failures retryable', async () => {
    const projectName = `proj-${suffix}`
    await ok('POST', `/api/v1/teams/${team}/projects`, { name: projectName })
    let failBuilds = true
    let failProjects = true
    let failTemplates = true
    const json = (data: unknown, status = 200) => ({
      status,
      contentType: 'application/json',
      body: JSON.stringify(status < 300 ? { data } : data),
    })
    const failure = (message: string) => json({ error: { message } }, 500)
    const page = await openPage('/apps/new', cellId, async (newPage) => {
      await newPage.route('**/api/v1/image-builds/settings', (route) => {
        if (failBuilds) return route.fulfill(failure('builds temporarily unavailable'))
        return route.fulfill(
          json({ enabled: true, maxUploadBytes: 104_857_600, uploadTtlMs: 86_400_000 })
        )
      })
      await newPage.route(`**/api/v1/teams/${team}/projects`, (route) => {
        if (failProjects) return route.fulfill(failure('projects temporarily unavailable'))
        return route.continue()
      })
      await newPage.route(
        `**/api/v1/cells/${cellId}/teams/${team}/container-templates`,
        (route) => {
          if (failTemplates) return route.fulfill(failure('templates temporarily unavailable'))
          return route.fulfill(
            json({
              publicTcp: true,
              templates: [
                {
                  id: 'postgres',
                  name: 'PostgreSQL',
                  description: 'Relational database',
                  license: 'PostgreSQL',
                  versions: [{ major: '18', image: 'postgres:18', default: true }],
                  defaults: { volumeGb: 10, instance: 'standard-1', database: 'app' },
                  port: { name: 'pg', containerPort: 5432, protocol: 'tcp' },
                  available: true,
                },
              ],
            })
          )
        }
      )
    })

    const upload = page.locator('[data-upload-card]')
    await expect.poll(() => upload.getAttribute('data-builds'), T).toBe('error')
    expect(await upload.innerText()).toContain('builds temporarily unavailable')
    expect(await upload.innerText()).not.toContain('Image builds are disabled')
    failBuilds = false
    await upload.getByRole('button', { name: 'Retry' }).click()
    await expect.poll(() => upload.getAttribute('data-builds'), T).toBe('enabled')

    await page.locator('[data-source="image"]').click()
    await page.waitForURL((u) => u.searchParams.get('source') === 'image', T)
    const projectsError = page.locator('[data-projects-error]')
    const templatesError = page.locator('[data-templates-error]')
    await expect
      .poll(() => projectsError.innerText(), T)
      .toContain('projects temporarily unavailable')
    await expect
      .poll(() => templatesError.innerText(), T)
      .toContain('templates temporarily unavailable')
    expect(await page.locator('[data-template="postgres"]').count()).toBe(0)

    failProjects = false
    await projectsError.getByRole('button', { name: 'Retry' }).click()
    await expect.poll(() => projectsError.count(), T).toBe(0)
    await expect
      .poll(
        () => page.locator('select[aria-label="Project mode"] option[value="existing"]').count(),
        T
      )
      .toBe(1)

    failTemplates = false
    await templatesError.getByRole('button', { name: 'Retry' }).click()
    await expect.poll(() => templatesError.count(), T).toBe(0)
    await expect.poll(() => page.locator('[data-template="postgres"]').count(), T).toBe(1)
    await page.context().close()
  }, 30_000)

  it('API never leaks the registry credential ref', async () => {
    const r = await api(h.consolePort, 'GET', `/api/v1/cells/${cellId}/containers`)
    expect(r.status).toBe(200)
    expect(JSON.stringify(r.body)).not.toContain(credentialRef)
  })

  it("a worker's Containers tab shows its declaration, history and DO link", async () => {
    const page = await openPage(`/workers/sandbox-api/containers?team=${team}`)
    await expect.poll(() => page.locator('[data-image]').count(), T).toBe(1)
    expect(await page.locator('[data-image]').innerText()).toBe(IMAGE)
    const body = (await page.locator('main, body').first().innerText()).replace(/\s+/g, ' ')
    expect(body).toContain('1 vCPU · 4 GiB · 8 GB')
    expect(body).toContain('SQLite storage')
    expect(body).toContain('configured') // registry credential present, ref not shown
    expect(body).not.toContain(credentialRef)
    expect(body).toContain('not reported yet')
    // One class: no class picker.
    expect(await page.locator('[data-class-link]').count()).toBe(0)
    const versions = page.locator('[data-version]')
    expect(await versions.count()).toBe(1)
    expect(await versions.first().innerText()).toContain('active')
    await page.getByRole('link', { name: 'Durable Object', exact: true }).click()
    await expect.poll(() => new URL(page.url()).pathname, T).toBe('/durable-objects/Sandbox')
    await page.context().close()
  })

  it('the Containers tab lists named images for per-object scheduling', async () => {
    const page = await openPage(`/workers/runner/containers?team=${team}`)
    await expect.poll(() => page.locator('[data-named-image]').count(), T).toBe(2)
    expect(await page.locator('[data-named-image="python"]').innerText()).toContain(PY_IMAGE)
    expect(await page.getByText('durable_object · image chosen per object').count()).toBe(1)
    await page.context().close()
  })

  it('only workers that declare containers get a Containers tab', async () => {
    await ok('POST', `/api/v1/cells/${cellId}/workers`, { teamId: team, name: 'plain' })
    await ok('POST', `/api/v1/cells/${cellId}/teams/${team}/workers/plain/deploy-source`, {
      modules: [
        {
          name: 'main.js',
          type: 'esModule',
          text: 'export default{fetch(){return new Response("ok")}}',
        },
      ],
    })
    const tab = (p: Page) => p.getByRole('link', { name: 'Containers', exact: true })
    const page = await openPage(`/workers/sandbox-api?team=${team}`)
    await expect.poll(() => tab(page).count(), T).toBe(1)
    await tab(page).click()
    await page.waitForURL((u) => u.pathname === '/workers/sandbox-api/containers', T)
    await page.locator('[data-container-class="Sandbox"]').waitFor(T)
    await page.context().close()

    const plain = await openPage(`/workers/plain?team=${team}`)
    await plain.getByRole('link', { name: 'Bindings', exact: true }).waitFor(T)
    expect(await tab(plain).count()).toBe(0)
    await plain.context().close()
  })

  it('old /containers URLs redirect to their new homes', async () => {
    const page = await openPage(`/containers?project=shop`)
    await page.waitForURL((u) => u.pathname === '/apps', T)
    expect(new URL(page.url()).searchParams.get('project')).toBe('shop')

    await page.goto(`/containers/new?team=${team}`, { waitUntil: 'domcontentloaded' })
    await page.waitForURL((u) => u.pathname === '/apps/new', T)
    expect(new URL(page.url()).searchParams.get('source')).toBe('image')

    await page.goto('/containers/registry-credentials', { waitUntil: 'domcontentloaded' })
    await page.waitForURL((u) => u.pathname === '/apps/registry-credentials', T)

    await mockStandalone(page)
    await page.goto(`/containers/s/web/deployments?team=${team}`, {
      waitUntil: 'domcontentloaded',
    })
    await page.waitForURL((u) => u.pathname === '/apps/web/deployments', T)
    expect(new URL(page.url()).searchParams.get('team')).toBe(team)
    await expect.poll(() => page.locator('[data-deployment]').count(), T).toBe(2)

    // A worker container class goes to the declaring worker's Containers tab.
    await page.goto(`/containers/Runner?workerId=${encodeURIComponent(`${team}:runner`)}`, {
      waitUntil: 'domcontentloaded',
    })
    await page.waitForURL((u) => u.pathname === '/workers/runner/containers', T)
    expect(new URL(page.url()).searchParams.get('class')).toBe('Runner')
    await expect.poll(() => page.locator('[data-named-image]').count(), T).toBe(2)
    await page.context().close()
  })

  it('an old URL for an undeclared class says it was not found', async () => {
    const page = await openPage('/containers/Nope')
    await page.locator('[data-problem="404"]').waitFor(T)
    expect(await page.getByText('Container not found').count()).toBe(1)
    await page.context().close()
  })

  it('an old class URL declared by several workers asks which worker to open', async () => {
    // A second worker activates a version declaring the same class name, so
    // /containers/<class> without ?workerId cannot pick one.
    await deployWithContainers('sandbox-dup', 'Sandbox', [
      {
        className: 'Sandbox',
        schedulingPolicy: 'default',
        imageName: IMAGE,
        instance: { vcpuMicros: 500_000, memoryMib: 1024, diskMb: 2000 },
      },
    ])
    const page = await openPage('/containers/Sandbox')
    await page.locator('[data-problem="409"]').waitFor(T)
    const workers = page.locator('[data-declaring-worker]')
    await expect.poll(() => workers.count(), T).toBe(2)
    await page.locator('[data-declaring-worker="sandbox-api"]').click()
    await page.waitForURL((u) => u.pathname === '/workers/sandbox-api/containers', T)
    await expect.poll(() => page.locator('[data-image]').innerText(), T).toBe(IMAGE)
    // With ?workerId= the old URL still lands on one worker.
    await page.goto(`/containers/Sandbox?workerId=${encodeURIComponent(`${team}:sandbox-dup`)}`, {
      waitUntil: 'domcontentloaded',
    })
    await page.waitForURL((u) => u.pathname === '/workers/sandbox-dup/containers', T)
    await page.context().close()
  })

  it('the Container template deploys a worker whose container shows on its Containers tab', async () => {
    const page = await openPage('/workers', tplCell)
    await page.getByRole('button', { name: /^Container/ }).click()
    const dialog = page.getByRole('dialog', { name: 'Create Worker' })
    expect(await dialog.getByLabel('Source', { exact: true }).inputValue()).toBe('container')
    await dialog.getByPlaceholder('my-worker').fill('box')
    await dialog.getByRole('button', { name: 'Create and deploy' }).click()
    await dialog.waitFor({ state: 'detached', timeout: 20_000 })

    await page.goto(`/workers/box/containers?team=${team}`, { waitUntil: 'domcontentloaded' })
    await page.locator('[data-container-class="Sandbox"]').waitFor(T)
    await expect.poll(() => page.locator('[data-image]').innerText(), T).toContain('nginx')
    await page.getByText('SQLite storage').waitFor(T)
    await page.context().close()
  }, 60_000)
  async function setCaps(c: string, caps: Record<string, boolean>) {
    await h.pool.query('update plane_cells set capabilities=$1::jsonb where cell_id=$2', [
      JSON.stringify(caps),
      c,
    ])
  }

  it('Apps nav follows installation state; the Container template needs cell containers', async () => {
    // One standalone-capable cell makes the installation-wide Apps feature available.
    const apps = await openPage('/workers')
    await apps.locator('.side [data-k="Apps"]').waitFor(T)
    await apps.context().close()

    // Navigation is installation-wide rather than an active-cell capability
    // answer; the apps-capable cell above keeps Apps visible here too.
    const withCaps = await openPage('/workers', tplCell)
    await withCaps.getByRole('button', { name: /^Container/ }).waitFor(T)
    // Navigation hides feature-owned entries until /api/v1/features answers,
    // which can land after the template rows render: wait, do not sample.
    await withCaps.locator('.side [data-k="Apps"]').waitFor({ state: 'attached', ...T })
    await withCaps.context().close()

    await setCaps(noCapCell, { kv: true, d1: true })
    const page = await openPage('/workers', noCapCell)
    await page.getByRole('button', { name: /^Hello World/ }).waitFor(T)
    await page.locator('.side [data-k="Apps"]').waitFor({ state: 'attached', ...T })
    await page.locator('.side [data-k="Workflows"]').waitFor({ state: 'attached', ...T })
    expect(await page.getByRole('button', { name: /^Container/ }).count()).toBe(0)
    // Other templates the cell cannot run stay visible but disabled.
    const cron = page.getByRole('button', { name: /^Cron job/ })
    // capability data arrives after the template rows render — poll rather
    // than sampling a still-loading state
    await expect
      .poll(
        async () =>
          (await cron.isDisabled()) &&
          (await cron.innerText()).includes('Not available on this cell'),
        T
      )
      .toBe(true)
    await page.getByRole('button', { name: /^Hello World/ }).click()
    const dialog = page.getByRole('dialog', { name: 'Create Worker' })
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
    const dialog = page.getByRole('dialog', { name: 'Deploy Worker' })
    await dialog.getByText('was never deployed').waitFor(T)
    await page.context().close()
  }, 60_000)
})
