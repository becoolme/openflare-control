// @vitest-environment node
/**
 * Browser e2e for Settings → Features: an administrator disables Apps from
 * the real page, the feature's navigation, console route and API disappear,
 * the existing app row is not stopped or deleted, and re-enabling restores
 * every surface without restarting either server. Real plane + real console
 * server + Chromium; nothing is mocked.
 */
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { chromium, type Browser, type Page } from 'playwright'
import { api, bootHarness, type Harness, SECRETS_KEY, signedInContext } from './harness.js'
// @ts-expect-error -- same workspace source import as the plane factory
import { createSecretsCipher } from '../../plane/src/secretsCipher.js'
// @ts-expect-error -- same workspace source import as the plane factory
import { secretContexts } from '../../plane/src/secretContexts.js'

const run =
  !!process.env.DATABASE_URL && existsSync(join(process.cwd(), '.output/public/index.html'))

describe.skipIf(!run)('console features settings browser e2e', { timeout: 90_000 }, () => {
  let h: Harness
  let browser: Browser
  let origin = ''
  const suffix = Math.random().toString(16).slice(2, 8)
  const cell = `feat-${suffix}`
  const team = `fte-${suffix}`
  const projectId = `prj_feat_${suffix}`
  const environmentId = `env_feat_${suffix}`
  const containerId = `ctr_feat_${suffix}`
  const deploymentId = `dep_feat_${suffix}`
  const snapshotId = `snap_feat_${suffix}`
  const appsApi = `/api/v1/cells/${cell}/teams/${team}/containers`
  const runtimeSecretRef = `ctrsec:${containerId}:RUNTIME_SECRET`
  let cellToken = ''

  async function ok(method: string, path: string, body?: unknown) {
    const res = await api(h.consolePort, method, path, body)
    if (res.status >= 300)
      throw new Error(`${method} ${path} -> ${res.status} ${JSON.stringify(res.body)}`)
    return res
  }

  beforeAll(async () => {
    h = await bootHarness()
    origin = `http://127.0.0.1:${h.consolePort}`
    browser = await chromium.launch()
    await ok('POST', '/api/v1/cells', { cellId: cell })
    await ok('POST', '/api/v1/teams', { teamId: team, name: team })
    await h.pool.query(
      "update plane_cells set capabilities=coalesce(capabilities,'{}'::jsonb)||$1::jsonb where cell_id=$2",
      [JSON.stringify({ standaloneContainers: true }), cell]
    )
    await h.pool.query('insert into plane_projects(project_id, team_id, name) values($1,$2,$3)', [
      projectId,
      team,
      'feature-apps',
    ])
    await h.pool.query(
      'insert into plane_project_environments(environment_id, project_id, name) values($1,$2,$3)',
      [environmentId, projectId, 'production']
    )
    await h.pool.query(
      `insert into plane_containers
         (container_id, team_id, cluster_id, environment_id, name, active_deployment_id, status)
       values ($1,$2,$3,$4,'web',null,'ACTIVE')`,
      [containerId, team, cell, environmentId]
    )
    await h.pool.query(
      'insert into plane_container_env_snapshots(snapshot_id, container_id, ciphertext) values($1,$2,$3)',
      [snapshotId, containerId, 'sealed-test-environment']
    )
    await h.pool.query(
      `insert into plane_container_deployments
         (deployment_id, container_id, spec, cause, image_digest, freeze_state, env_snapshot_id)
       values ($1,$2,$3::jsonb,'test',$4,'frozen',$5)`,
      [
        deploymentId,
        containerId,
        JSON.stringify({ image: `registry.example.com/team/web@sha256:${'ab'.repeat(32)}` }),
        `sha256:${'ab'.repeat(32)}`,
        snapshotId,
      ]
    )
    await h.pool.query(
      'update plane_containers set active_deployment_id=$1 where container_id=$2',
      [deploymentId, containerId]
    )
    const cipher = createSecretsCipher(SECRETS_KEY)
    await h.pool.query(
      'insert into plane_container_secrets(container_id, key, value) values($1,$2,$3)',
      [
        containerId,
        'RUNTIME_SECRET',
        cipher.encrypt(
          'runtime-secret-still-served',
          secretContexts.containerSecret(containerId, 'RUNTIME_SECRET')
        ),
      ]
    )
    const token = await ok('POST', `/api/v1/cells/${cell}/token`)
    cellToken = (token.body as { data?: { token?: string } }).data?.token ?? ''
    if (!cellToken) throw new Error('cell token missing')
  }, 60_000)

  afterAll(async () => {
    await browser?.close()
    await h?.close()
  }, 60_000)

  async function openPage(path: string): Promise<Page> {
    const ctx = await signedInContext(browser, h.consolePort, { baseURL: origin })
    await ctx.addCookies([
      { name: 'openflare-cell', value: cell, url: origin },
      { name: 'openflare-team', value: team, url: origin },
    ])
    const page = await ctx.newPage()
    page.on('pageerror', (err) => console.error('[pageerror]', String(err).slice(0, 200)))
    await page.goto(path, { waitUntil: 'domcontentloaded', timeout: 20_000 })
    await page.getByRole('main').first().waitFor()
    return page
  }

  async function renderInputsSecret() {
    const planePort = (h.planeServer.address() as { port: number }).port
    const response = await fetch(
      `http://127.0.0.1:${planePort}/api/internal/clusters/${cell}/of/render-inputs`,
      { headers: { authorization: `Bearer ${cellToken}` } }
    )
    expect(response.status).toBe(200)
    const body = (await response.json()) as {
      tenants?: Record<string, { secrets?: Record<string, string> }>
    }
    return body.tenants?.[team]?.secrets?.[runtimeSecretRef]
  }

  async function containerState() {
    const result = await h.pool.query<{
      status: string
      deleted_at: string | null
      active_deployment_id: string | null
    }>(
      'select status, deleted_at, active_deployment_id from plane_containers where container_id=$1',
      [containerId]
    )
    return result.rows[0]
  }

  it('disables Apps from the features page, preserves the existing app and restores the feature', async () => {
    const page = await openPage('/settings/features')
    try {
      expect(new URL(page.url()).pathname).toBe('/settings/features')
      const row = page.locator('[data-test="feature-row-apps"]')
      await row.waitFor()
      await expect.poll(() => row.textContent()).toContain('On')
      await expect
        .poll(() =>
          page
            .getByRole('navigation', { name: 'Sections' })
            .getByRole('link', { name: 'Apps', exact: true })
            .count()
        )
        .toBe(1)
      expect(await renderInputsSecret()).toBe('runtime-secret-still-served')
      const before = await containerState()
      expect(before).toMatchObject({
        status: 'ACTIVE',
        deleted_at: null,
        active_deployment_id: deploymentId,
      })

      await row.locator('[data-test="switch-feature-apps"]').click()
      const dialog = page.getByRole('alertdialog', { name: 'Disable Apps?' })
      await dialog.waitFor()
      await expect
        .poll(() => dialog.textContent())
        .toContain('Existing resources keep running and stay metered')
      await expect
        .poll(() => dialog.textContent())
        .toContain('Creation and build or preview jobs pause')
      await expect.poll(() => dialog.textContent()).toContain('No data is deleted')
      await expect
        .poll(() => dialog.locator('[data-test="feature-impact"]').textContent())
        .toContain('Existing apps')
      await expect
        .poll(() => dialog.locator('[data-test="feature-impact"]').textContent())
        .toContain('1')
      await dialog.getByRole('button', { name: 'Disable feature' }).click()
      await expect.poll(() => dialog.count()).toBe(0)
      await expect.poll(() => row.textContent()).toContain('Off by administrator')

      await expect
        .poll(() =>
          page
            .getByRole('navigation', { name: 'Sections' })
            .getByRole('link', { name: 'Apps', exact: true })
            .count()
        )
        .toBe(0)
      await expect
        .poll(() =>
          page
            .getByRole('navigation', { name: 'Sections' })
            .getByRole('link', { name: 'Projects', exact: true })
            .count()
        )
        .toBe(0)

      const gatedApi = await api(h.consolePort, 'GET', appsApi)
      expect(gatedApi.status).toBe(404)
      expect(
        (gatedApi.body as { error?: { code?: string; feature?: string } }).error
      ).toMatchObject({ code: 'OF_FEATURE_DISABLED', feature: 'apps' })
      expect(await containerState()).toMatchObject({
        status: 'ACTIVE',
        deleted_at: null,
        active_deployment_id: deploymentId,
      })
      expect(await renderInputsSecret()).toBe('runtime-secret-still-served')

      await page.goto('/apps', { waitUntil: 'domcontentloaded' })
      await page.waitForURL((url) => url.pathname === '/feature-off')
      expect(new URL(page.url()).searchParams.get('feature')).toBe('apps')

      await page.goto('/settings/features', { waitUntil: 'domcontentloaded' })
      await row.waitFor()
      await row.locator('[data-test="switch-feature-apps"]').click()
      await expect.poll(() => row.textContent()).toContain('On')
      await expect
        .poll(() =>
          page
            .getByRole('navigation', { name: 'Sections' })
            .getByRole('link', { name: 'Apps', exact: true })
            .count()
        )
        .toBe(1)

      const restoredApi = await api(h.consolePort, 'GET', appsApi)
      expect(restoredApi.status).toBeLessThan(300)
      expect((restoredApi.body as { error?: { code?: string } }).error?.code ?? '').not.toBe(
        'OF_FEATURE_DISABLED'
      )
      await page.goto('/apps', { waitUntil: 'domcontentloaded' })
      await expect.poll(() => new URL(page.url()).pathname).toBe('/apps')
      expect(await containerState()).toMatchObject({
        status: 'ACTIVE',
        deleted_at: null,
        active_deployment_id: deploymentId,
      })
    } finally {
      await page.context().close()
    }
  })
})
