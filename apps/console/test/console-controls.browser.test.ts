// @vitest-environment node
import { existsSync, readdirSync } from 'node:fs'
import { resolve } from 'node:path'
import { chromium, type Page } from 'playwright'
import { expect, it } from 'vitest'
import { api, bootHarness, signedInContext } from './harness.js'

const hasApp = Boolean(process.env.DATABASE_URL) && existsSync('.output/public/index.html')

// Exercise every Nuxt page, including children of the Worker layout. Give
// dynamic routes real catalog records so their forms can actually render.
function consoleRoutes(namespace: string) {
  const values: Record<string, string> = {
    '/workers/[name]': '/workers/shop',
    '/durable-objects/[class]': '/durable-objects/Cart',
    // old /containers/:class URLs resolve the declaring worker
    '/containers/[...path]': '/containers/Cart',
    // app + project pages render their not-found / unsupported states until
    // the plane serves them; the controls still have to be the console's own
    '/apps/[name]': '/apps/web',
    '/projects/[project]': '/projects/shop',
    '/r2/[bucket]': '/r2/design-test',
    '/kv/[namespace]': '/kv/' + namespace,
    '/d1/[db]': '/d1/shop-db',
    '/queues/[name]': '/queues/shop-queue',
    '/workflows/[name]': '/workflows/shop-flow',
    '/hyperdrive/[name]': '/hyperdrive/shop-pg',
    // extension config renders its upload form for any well-formed id
    '/extensions/[id]': '/extensions/ext-alpha',
    // public account pages: an unknown link renders their invalid state
    '/invite/[token]': '/invite/ofi_' + '0'.repeat(64),
    '/reset-password/[token]': '/reset-password/ofr_' + '0'.repeat(64),
    // catch-all: an unknown console path renders the not-found page
    '/[...slug]': '/no-such-console-page',
  }
  const paths = new Set<string>()
  for (const file of readdirSync(resolve('app/pages'), { recursive: true, encoding: 'utf8' })) {
    if (!file.endsWith('.vue')) continue
    let path = '/' + file.slice(0, -4).replaceAll('\\', '/')
    path = path.replace(/\/index$/, '').replace('/[[...path]]', '') || '/'
    for (const [pattern, example] of Object.entries(values)) path = path.replace(pattern, example)
    expect(path, 'Seed a catalog record for this route').not.toContain('[')
    const query =
      path.startsWith('/workers/shop') || path.startsWith('/apps/web')
        ? '?team=design'
        : ['/workflows/shop-flow', '/durable-objects/Cart', '/containers/Cart'].includes(path)
          ? '?workerId=design:shop'
          : ''
    paths.add(path + query)
  }
  // The new-app form sits behind the source chooser.
  paths.add('/apps/new?source=image')
  return paths
}

async function checkControls(page: Page) {
  const unstyled = await page.locator('button,input,select,textarea').evaluateAll((nodes) =>
    nodes
      .filter((el) => el.getClientRects().length)
      .filter((el) => {
        const style = getComputedStyle(el)
        // In the light theme the design system's input-well surface (--s1) is
        // legitimately pure white, so white alone is not an unstyled signal
        // there — the outset/inset border checks below still catch genuinely
        // browser-default controls in both themes.
        const light = document.documentElement.dataset.theme === 'light'
        const defaultBackgrounds = light
          ? ['rgb(239, 239, 239)']
          : ['rgb(255, 255, 255)', 'rgb(239, 239, 239)']
        return (
          defaultBackgrounds.includes(style.backgroundColor) ||
          style.borderStyle === 'outset' ||
          (el.matches('input:not([type=checkbox]):not([type=radio]), textarea, select') &&
            style.borderStyle === 'inset') ||
          (el.matches('button.btn') && !el.matches('.btn-s,.btn-p,.btn-d'))
        )
      })
      .map((el) => el.tagName + ' ' + (el.getAttribute('aria-label') ?? el.className))
  )
  expect(unstyled, page.url()).toEqual([])
}

it.skipIf(!hasApp)(
  'uses console controls on every page and in the R2 backend dialogs',
  async () => {
    const harness = await bootHarness()
    const browser = await chromium.launch()
    try {
      const origin = 'http://127.0.0.1:' + harness.consolePort
      const base = '/api/v1/cells/local'
      const worker = base + '/teams/design/workers/shop'
      async function create(path: string, body: unknown) {
        const response = await api(harness.consolePort, 'POST', path, body)
        expect(response.status, path + ': ' + response.body.error?.message).toBeLessThan(300)
        return response.body.data
      }
      await create('/api/v1/cells', { cellId: 'local' })
      await create('/api/v1/teams', { teamId: 'design', name: 'Design' })
      await create(base + '/workers', { teamId: 'design', name: 'shop' })
      await create(base + '/r2/buckets', { teamId: 'design', bucketName: 'design-test' })
      await create(base + '/d1/databases', { teamId: 'design', name: 'shop-db' })
      await create(base + '/queues', { teamId: 'design', name: 'shop-queue' })
      await create(base + '/hyperdrive', {
        teamId: 'design',
        name: 'shop-pg',
        origin: 'postgres://db.example.com:5432/shop',
      })
      const kv = (await create(base + '/kv/namespaces', {
        teamId: 'design',
        title: 'shop-kv',
      })) as unknown as { namespace: { namespaceId: string } }
      await create(worker + '/durable-object-classes', { className: 'Cart', enableSql: true })
      await create(worker + '/deploy-source', {
        modules: [
          {
            name: 'main.js',
            type: 'esModule',
            text: 'export default {fetch(){return new Response("ok")}}',
          },
        ],
      })
      await harness.pool.query(
        "update plane_cells set capabilities=coalesce(capabilities,'{}'::jsonb)||$1::jsonb where cell_id='local'",
        [JSON.stringify({ workflows: true })]
      )
      const page = await (await signedInContext(browser, harness.consolePort)).newPage()
      const workflow = await page.request.post(origin + worker + '/workflows', {
        headers: { 'x-openflare-console-request': '1', 'if-none-match': '*' },
        data: { name: 'shop-flow', className: 'Process', binding: 'FLOW' },
      })
      expect(workflow.ok(), await workflow.text()).toBe(true)
      const checkThemes = async (target: Page) => {
        for (const theme of ['dark', 'light']) {
          await target.evaluate((t) => {
            document.documentElement.dataset.theme = t
          }, theme)
          await checkControls(target)
        }
      }
      // The sign-in page sends a signed-in browser onward: check it signed out.
      const signedOut = await (await browser.newContext()).newPage()
      await signedOut.goto(origin + '/sign-in', { waitUntil: 'domcontentloaded' })
      await signedOut.getByRole('button', { name: 'Sign in', exact: true }).waitFor()
      await checkThemes(signedOut)
      await signedOut.context().close()
      for (const path of consoleRoutes(kv.namespace.namespaceId)) {
        if (path === '/sign-in') continue
        await page.goto(origin + path, { waitUntil: 'domcontentloaded' })
        await page.getByRole('main').first().waitFor()
        await page
          .locator('details')
          .evaluateAll((nodes) => nodes.forEach((el) => ((el as HTMLDetailsElement).open = true)))
        // controls must be styled by the design system in BOTH themes — the
        // browser-default white background is a legit input well in light but
        // an unstyled signal in dark, so the same page is checked both ways
        await checkThemes(page)
      }
      await page.goto(origin + '/r2')
      await page.getByRole('button', { name: 'Create bucket', exact: true }).click()
      const dialog = page.getByRole('dialog', { name: 'Create bucket' })
      await page.setViewportSize({ width: 390, height: 700 })
      for (const backend of ['cloudflare-r2', 's3']) {
        await dialog.getByLabel('Backend').selectOption(backend)
        await checkControls(page)
        const field = dialog.getByLabel('Remote bucket')
        await field.focus()
        expect(await field.evaluate((el) => getComputedStyle(el).outlineStyle)).toBe('solid')
        await dialog.getByRole('button', { name: 'Create', exact: true }).scrollIntoViewIfNeeded()
        const box = await dialog.boundingBox()
        expect(box!.width).toBeLessThanOrEqual(390)
        expect(box!.height).toBeLessThanOrEqual(700)
      }
    } finally {
      await browser.close()
      await harness.close()
    }
  },
  120000
)
