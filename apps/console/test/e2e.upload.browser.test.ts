// @vitest-environment node
/**
 * Cross-browser e2e for drop-to-deploy: real console, real plane, real gzip
 * upload into the plane's build-context store, and a queued deployment. The
 * same spec runs on Chromium, Firefox and WebKit because they disagree about
 * what a synthetic drop exposes: Chromium returns `null` from
 * `DataTransferItem.webkitGetAsEntry()`, while Firefox and WebKit return a
 * file-system entry whose `file()` may reject. The panel therefore reads the
 * item's own `getAsFile()` value and only walks an entry for a directory. The
 * archive case covers the fallback users are pointed at when folder traversal
 * is unavailable.
 */
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { chromium, firefox, webkit, type Browser, type BrowserType, type Page } from 'playwright'
import { strToU8, zipSync } from 'fflate'
import { api, bootHarness, signedInContext, type Harness } from './harness.js'

const run =
  !!process.env.DATABASE_URL && existsSync(join(process.cwd(), '.output/public/index.html'))

const ENGINES: ReadonlyArray<{ name: string; type: BrowserType }> = [
  { name: 'chromium', type: chromium },
  { name: 'firefox', type: firefox },
  { name: 'webkit', type: webkit },
]

const T = { timeout: 20_000 }
const Dockerfile = 'FROM node:22-alpine\nCOPY . .\nCMD ["node", "index.js"]\n'

interface DropFile {
  readonly name: string
  readonly bytes: Uint8Array
  readonly type?: string
}

/** A real browser drag payload: one DataTransfer item per file. */
async function dropFiles(page: Page, selector: string, files: readonly DropFile[]) {
  await page.evaluate(
    ({ selector, files }) => {
      const target = document.querySelector(selector)
      if (!target) throw new Error(`missing drop target: ${selector}`)
      const transfer = new DataTransfer()
      for (const file of files) {
        const binary = atob(file.base64)
        const bytes = new Uint8Array(binary.length)
        for (let index = 0; index < binary.length; index++) bytes[index] = binary.charCodeAt(index)
        transfer.items.add(new File([bytes], file.name, { type: file.type ?? '' }))
      }
      target.dispatchEvent(
        new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: transfer })
      )
    },
    {
      selector,
      files: files.map((file) => ({
        name: file.name,
        type: file.type,
        base64: Buffer.from(file.bytes).toString('base64'),
      })),
    }
  )
}

describe.skipIf(!run)('console browser e2e: drop-to-deploy', () => {
  let h: Harness
  const suffix = Math.random().toString(16).slice(2, 8)

  beforeAll(async () => {
    h = await bootHarness(undefined, { imageBuilds: true })
  }, 60_000)

  afterAll(async () => {
    await h?.close()
  }, 60_000)

  async function ok(method: string, path: string, body?: unknown) {
    const r = await api(h.consolePort, method, path, body)
    expect(r.status, `${method} ${path}: ${JSON.stringify(r.body)}`).toBeLessThan(300)
    return r.body?.data as unknown as Record<string, unknown>
  }

  async function setup(cell: string, team: string) {
    await ok('POST', '/api/v1/cells', { cellId: cell })
    await h.pool.query(
      "update plane_cells set capabilities=coalesce(capabilities,'{}'::jsonb)||$1::jsonb where cell_id=$2",
      [JSON.stringify({ standaloneContainers: true }), cell]
    )
    await ok('POST', '/api/v1/teams', { teamId: team, name: 'Acme' })
  }

  async function openNewApp(browser: Browser, cell: string, team: string): Promise<Page> {
    const origin = `http://127.0.0.1:${h.consolePort}`
    const ctx = await signedInContext(browser, h.consolePort, { baseURL: origin })
    await ctx.addCookies([
      { name: 'openflare-cell', value: cell, url: origin },
      { name: 'openflare-team', value: team, url: origin },
    ])
    const page = await ctx.newPage()
    page.on('pageerror', (err) => console.error('[pageerror]', String(err).slice(0, 200)))
    await page.goto('/apps/new', { waitUntil: 'domcontentloaded', timeout: 20_000 })
    await page.getByRole('main').first().waitFor()
    const card = page.locator('[data-upload-card]')
    await card.waitFor(T)
    await expect.poll(() => card.getAttribute('data-builds'), T).toBe('enabled')
    return page
  }

  /** The uploaded bytes must be readable by the plane and enqueue one build. */
  async function expectEnqueued(cell: string, team: string, name: string) {
    await expect
      .poll(
        async () => {
          const r = await h.pool.query(
            `select upload_id, bytes from plane_container_uploads
              where cell_id=$1 and team_id=$2 and container_name=$3`,
            [cell, team, name]
          )
          return r.rowCount
        },
        { timeout: 20_000 }
      )
      .toBe(1)
    const uploads = await h.pool.query(
      `select upload_id, bytes from plane_container_uploads
        where cell_id=$1 and team_id=$2 and container_name=$3`,
      [cell, team, name]
    )
    const uploadId = String(uploads.rows[0]!.upload_id)

    // Read the stored archive back through the plane's detection preview, so a
    // malformed browser-built tar cannot pass as a successful upload.
    const preview = await api(
      h.consolePort,
      'GET',
      `/api/v1/cells/${cell}/teams/${team}/containers/${name}/uploads/${uploadId}/detection-preview`
    )
    expect(preview.status).toBe(200)
    expect((preview.body as { data: { dockerfilePresent: boolean } }).data.dockerfilePresent).toBe(
      true
    )

    const builds = await h.pool.query(
      `select b.status, b.source_kind, b.strategy_preference
         from plane_image_builds b
         join plane_containers c on c.container_id=b.container_id
        where c.name=$1 and c.team_id=$2`,
      [name, team]
    )
    expect(builds.rowCount).toBe(1)
    expect(builds.rows[0]).toMatchObject({
      status: 'QUEUED',
      source_kind: 'upload',
      strategy_preference: 'dockerfile',
    })
  }

  async function submit(page: Page, name: string) {
    await page.locator('[data-upload-name]').fill(name)
    await page.locator('[data-upload-submit]').click()
    const result = page.locator('[data-upload-result]')
    await result.waitFor({ timeout: 30_000 })
    await expect.poll(() => result.locator('[data-upload-status]').innerText(), T).toBe('BUILDING')
    expect(await result.innerText()).toContain(name)
  }

  for (const engine of ENGINES) {
    describe(engine.name, () => {
      let browser: Browser

      beforeAll(async () => {
        browser = await engine.type.launch()
      }, 60_000)

      afterAll(async () => {
        await browser?.close()
      }, 30_000)

      it('drops project files and creates an app from the packed context', async () => {
        const cell = `upl-${engine.name}-${suffix}`
        const team = `upl-team-${engine.name}-${suffix}`
        const name = `drop-${engine.name}-${suffix}`
        await setup(cell, team)
        const page = await openNewApp(browser, cell, team)

        await dropFiles(page, '[data-upload-card] [data-upload-drop]', [
          { name: 'Dockerfile', bytes: strToU8(Dockerfile), type: 'text/plain' },
          { name: 'index.js', bytes: strToU8('console.log("dropped")\n'), type: 'text/javascript' },
        ])

        const panel = page.locator('[data-upload-page]')
        await panel.waitFor(T)
        await expect.poll(() => page.locator('[data-upload-summary]').innerText(), T).toContain('2')
        await expect
          .poll(
            () => page.locator('[data-detection-state]').getAttribute('data-detection-state'),
            T
          )
          .toBe('dockerfile')

        // Invalid input stays in the browser: the control is marked, the
        // message is linked to it, and focus moves there before any upload.
        await expect.poll(() => page.locator('[data-upload-submit]').isEnabled(), T).toBe(true)
        await page.locator('[data-upload-submit]').click()
        await page.waitForFunction(() => document.activeElement?.id === 'app-upload-name')
        const invalidName = page.locator('#app-upload-name')
        expect(await invalidName.getAttribute('aria-invalid')).toBe('true')
        expect(await invalidName.getAttribute('aria-describedby')).toBe('app-upload-name-error')
        await expect
          .poll(() => page.locator('#app-upload-name-error').innerText(), T)
          .toContain('lowercase DNS label')
        expect(
          await page.evaluate(() => Boolean(document.querySelector('[data-upload-progress]')))
        ).toBe(false)

        await submit(page, name)
        await expectEnqueued(cell, team, name)
        await page.context().close()
      }, 120_000)

      it('drops a project archive as the traversal fallback', async () => {
        const cell = `zip-${engine.name}-${suffix}`
        const team = `zip-team-${engine.name}-${suffix}`
        const name = `zip-${engine.name}-${suffix}`
        const archive = zipSync({
          Dockerfile: strToU8(Dockerfile),
          'src/index.js': strToU8('console.log("zip")\n'),
        })
        await setup(cell, team)
        const page = await openNewApp(browser, cell, team)

        await dropFiles(page, '[data-upload-card] [data-upload-drop]', [
          { name: 'project.zip', bytes: archive, type: 'application/zip' },
        ])

        const panel = page.locator('[data-upload-page]')
        await panel.waitFor(T)
        await expect.poll(() => page.locator('[data-upload-summary]').innerText(), T).toContain('2')
        await expect
          .poll(
            () => page.locator('[data-detection-state]').getAttribute('data-detection-state'),
            T
          )
          .toBe('dockerfile')

        await submit(page, name)
        await expectEnqueued(cell, team, name)
        await page.context().close()
      }, 120_000)
    })
  }
})
