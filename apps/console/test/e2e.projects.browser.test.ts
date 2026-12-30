// @vitest-environment node
/**
 * Browser e2e for project and environment management: rename and delete from
 * the project page against the real plane and console server.
 */
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { chromium, type Browser, type Page } from 'playwright'
import { api, bootHarness, signedInContext, type Harness } from './harness.js'

const run =
  !!process.env.DATABASE_URL && existsSync(join(process.cwd(), '.output/public/index.html'))
const T = { timeout: 15_000 }

describe.skipIf(!run)('console browser e2e: project and environment management', () => {
  let h: Harness
  let browser: Browser
  const suffix = Math.random().toString(16).slice(2, 8)
  const cell = `prj-${suffix}`
  const team = `prj-team-${suffix}`
  const projectName = `shop-${suffix}`
  const renamedProject = `store-${suffix}`
  const workerName = `api-${suffix}`

  async function ok(method: string, path: string, body?: unknown) {
    const result = await api(h.consolePort, method, path, body)
    expect(result.status, `${method} ${path}: ${JSON.stringify(result.body)}`).toBeLessThan(300)
    return result.body?.data as unknown as Record<string, unknown>
  }

  beforeAll(async () => {
    h = await bootHarness()
    browser = await chromium.launch()
    await ok('POST', '/api/v1/cells', { cellId: cell })
    await h.pool.query(
      "update plane_cells set capabilities=coalesce(capabilities,'{}'::jsonb)||$1::jsonb where cell_id=$2",
      [JSON.stringify({ standaloneContainers: true }), cell]
    )
    await ok('POST', '/api/v1/teams', { teamId: team, name: 'Projects Team' })
    await ok('POST', `/api/v1/teams/${team}/projects`, { name: projectName })
    await ok('POST', `/api/v1/teams/${team}/projects/${projectName}/environments`, {
      name: 'staging',
      egressMode: 'none',
    })
    await ok('POST', `/api/v1/cells/${cell}/workers`, { teamId: team, name: workerName })
    await ok('PUT', `/api/v1/cells/${cell}/teams/${team}/workers/${workerName}/environment`, {
      project: projectName,
      environment: 'production',
    })
  }, 60_000)

  afterAll(async () => {
    await browser?.close()
    await h?.close()
  })

  async function openPage(path: string): Promise<Page> {
    const origin = `http://127.0.0.1:${h.consolePort}`
    const ctx = await signedInContext(browser, h.consolePort, { baseURL: origin })
    await ctx.addCookies([
      { name: 'openflare-cell', value: cell, url: origin },
      { name: 'openflare-team', value: team, url: origin },
    ])
    const page = await ctx.newPage()
    await page.goto(path, { waitUntil: 'domcontentloaded', timeout: 20_000 })
    await page.getByRole('main').first().waitFor(T)
    return page
  }

  it('turns Top Paths off and on again from the Worker analytics and project pages', async () => {
    const enabled = async () => {
      const settings = await ok('GET', `/api/v1/teams/${team}/analytics/settings`)
      const rows = settings.projects as { projectName: string; topPathsEnabled: boolean }[]
      return rows.find((row) => row.projectName === projectName)?.topPathsEnabled
    }
    // On without anyone having touched it.
    expect(await enabled()).toBe(true)
    const page = await openPage(`/workers/${workerName}/analytics?team=${team}`)
    const toggle = page.locator('input[data-top-paths-switch], [data-top-paths-switch] input')
    await expect.poll(() => toggle.first().isChecked(), T).toBe(true)
    await toggle.first().click({ force: true })
    const confirm = page.getByRole('alertdialog')
    await confirm.waitFor(T)
    await confirm.getByRole('button', { name: 'Turn off', exact: false }).click()
    await confirm.waitFor({ state: 'detached', ...T })
    expect(await enabled()).toBe(false)

    await page.goto(new URL(`/projects/${projectName}?team=${team}`, page.url()).href)
    await expect.poll(() => toggle.first().isEnabled(), T).toBe(true)
    expect(await toggle.first().isChecked()).toBe(false)
    await toggle.first().click({ force: true })
    await expect.poll(enabled, T).toBe(true)
    await page.context().close()
  }, 60_000)

  it('renames and deletes projects and environments from the project page', async () => {
    const page = await openPage(`/projects/${projectName}?team=${team}`)
    await page.locator('[data-project-settings]').waitFor(T)
    await page.getByRole('link', { name: workerName, exact: true }).waitFor(T)

    // Project rename updates the route and the plane object.
    await page.getByRole('button', { name: 'Rename project', exact: true }).click()
    const renameDialog = page.getByRole('dialog')
    await renameDialog.locator('#project-rename-name').fill(renamedProject)
    await renameDialog.getByRole('button', { name: 'Rename', exact: true }).click()
    await page.waitForURL((url) => url.pathname === `/projects/${renamedProject}`, T)
    await expect.poll(() => page.locator('h1').innerText(), T).toBe(renamedProject)
    const renamed = await api(
      h.consolePort,
      'GET',
      `/api/v1/teams/${team}/projects/${renamedProject}`
    )
    expect(renamed.status).toBe(200)

    // A linked Worker blocks deletion and is listed in both delete dialogs.
    await page
      .locator('[data-environment-settings]')
      .getByRole('button', { name: 'Delete environment', exact: true })
      .click()
    const envDelete = page.getByRole('alertdialog')
    await envDelete.waitFor(T)
    expect(await envDelete.innerText()).toContain('Linked Workers and apps are not deleted')
    expect(await envDelete.locator('[data-linked-worker]').innerText()).toContain(workerName)
    expect(
      await envDelete.getByRole('button', { name: 'Delete environment', exact: true }).isDisabled()
    ).toBe(true)
    await envDelete.getByRole('button', { name: 'Cancel', exact: true }).click()
    await envDelete.waitFor({ state: 'detached', timeout: 5_000 })

    await page.getByRole('button', { name: 'Delete project', exact: true }).click()
    const projectDelete = page.getByRole('alertdialog')
    await projectDelete.waitFor(T)
    await projectDelete.locator('[data-linked-worker]').waitFor(T)
    expect(await projectDelete.locator('[data-linked-worker]').innerText()).toContain(workerName)
    expect(
      await projectDelete.getByRole('button', { name: 'Delete project', exact: true }).isDisabled()
    ).toBe(true)
    await projectDelete.getByRole('button', { name: 'Cancel', exact: true }).click()
    await projectDelete.waitFor({ state: 'detached', timeout: 5_000 })

    // Environment rename selects the renamed environment.
    await page
      .locator('[data-environment-settings]')
      .getByRole('button', { name: 'Rename environment', exact: true })
      .click()
    const envRename = page.getByRole('dialog')
    await envRename.locator('#project-rename-name').fill('qa')
    await envRename.getByRole('button', { name: 'Rename', exact: true }).click()
    await expect
      .poll(() => page.locator('button[aria-pressed="true"]').innerText(), T)
      .toContain('qa')
    await expect.poll(() => new URL(page.url()).searchParams.get('env'), T).toBe('qa')

    // Remove the Worker, then the empty environment can be deleted.
    await ok('DELETE', `/api/v1/cells/${cell}/teams/${team}/workers/${workerName}/environment`)
    await page.reload({ waitUntil: 'domcontentloaded' })
    await page.locator('[data-environment-settings]').waitFor(T)
    await page
      .locator('[data-environment-settings]')
      .getByRole('button', { name: 'Delete environment', exact: true })
      .click()
    const qaDelete = page.getByRole('alertdialog')
    await qaDelete.waitFor(T)
    await qaDelete.locator('[data-confirm-name]').fill('qa')
    await qaDelete.getByRole('button', { name: 'Delete environment', exact: true }).click()
    await qaDelete.waitFor({ state: 'detached', timeout: 15_000 })
    await expect.poll(() => new URL(page.url()).searchParams.get('env'), T).toBe('staging')
    const afterEnvDelete = await api(
      h.consolePort,
      'GET',
      `/api/v1/teams/${team}/projects/${renamedProject}`
    )
    expect(afterEnvDelete.status).toBe(200)
    expect(
      (
        afterEnvDelete.body.data as { project: { environments: { name: string }[] } }
      ).project.environments.map((environment) => environment.name)
    ).toEqual(['staging'])

    // The empty project deletes after typing its name and returns to the list.
    await page.getByRole('button', { name: 'Delete project', exact: true }).click()
    const storeDelete = page.getByRole('alertdialog')
    await storeDelete.waitFor(T)
    await storeDelete.locator('[data-confirm-name]').fill(renamedProject)
    await storeDelete.getByRole('button', { name: 'Delete project', exact: true }).click()
    await page.waitForURL((url) => url.pathname === '/projects', T)
    const gone = await api(h.consolePort, 'GET', `/api/v1/teams/${team}/projects/${renamedProject}`)
    expect(gone.status).toBe(404)
    await page.context().close()
  }, 60_000)
})
