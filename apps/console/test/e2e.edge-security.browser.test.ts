// @vitest-environment node
import { existsSync } from 'node:fs'
import { writeFile } from 'node:fs/promises'
import { it, expect } from 'vitest'
import { chromium } from 'playwright'
import { api, bootHarness, signedInContext } from './harness.js'
import { resolvePlaneSigningKey } from '../../plane/src/signing.js'

it.skipIf(!process.env.DATABASE_URL || !existsSync('.output/public/index.html'))(
  'publishes simulated, enforced, throttled and cleared policies through Chromium',
  async () => {
    const h = await bootHarness()
    const suffix = Math.random().toString(16).slice(2, 10)
    const cell = 'edge-' + suffix,
      team = 'team-' + suffix,
      name = 'site-' + suffix
    const resource = team + ':' + name
    const root = '/api/v1/cells/' + cell
    const path = '/api/v1/teams/' + team + '/edge-security'
    const host = name + '.workers.example.com'
    const snapshots: unknown[] = []
    const origin = 'http://127.0.0.1:' + h.consolePort
    const browser = await chromium.launch()
    try {
      const create = async (path: string, body: unknown) => {
        const result = await api(h.consolePort, 'POST', path, body)
        expect(result.status, JSON.stringify(result.body).slice(0, 300)).toBe(201)
      }
      await create('/api/v1/cells', { cellId: cell })
      await h.pool.query('update plane_cells set capabilities=$2 where cell_id=$1', [
        cell,
        { edgeSecurity: true, edgeSecurityV2: true, assets: true, cron: true },
      ])
      await create('/api/v1/teams', { teamId: team, name: team })
      await create(root + '/workers', { teamId: team, name })
      await create(root + '/teams/' + team + '/workers/' + name + '/deploy-source', {
        modules: [
          {
            name: 'main.js',
            type: 'esModule',
            text: 'export default {fetch(){return new Response("ok")}}',
          },
        ],
      })
      const ctx = await signedInContext(browser, h.consolePort, { baseURL: origin })
      await ctx.addCookies([
        { name: 'openflare-cell', value: cell, url: origin },
        { name: 'openflare-team', value: team, url: origin },
      ])
      const page = await ctx.newPage()
      page.setDefaultTimeout(5000)
      const errors: string[] = []
      page.on('pageerror', (err) => errors.push(err.message))
      await page.goto('/workers/' + name + '/domains?team=' + team, {
        waitUntil: 'domcontentloaded',
      })
      const link = page.locator('a[href*="/security?"][href*="host="]').first()
      await link.click()
      await page.waitForURL((url) => url.searchParams.get('host') === host)
      const panel = page.locator('section.security')
      const press = (name: string) => panel.getByRole('button', { name, exact: true }).click()
      const snapshot = async () => {
        const res = await h.pool.query(
          'select envelope from plane_publications where cell_id=$1 order by revision desc limit 1',
          [cell]
        )
        snapshots.push(res.rows[0].envelope)
      }
      const publish = async (button = 'Publish') => {
        const response = page.waitForResponse(
          (r) => r.request().method() === 'PUT' && r.url().endsWith(path)
        )
        await press(button)
        const result = await response
        expect(result.status(), (await result.text()).slice(0, 300)).toBe(200)
        await panel.locator('form').waitFor({ state: 'hidden' })
        await panel.getByRole('button', { name: 'Refresh' }).first().waitFor()
      }
      await press('Sensitive files')
      await publish()
      await snapshot()
      await press('Edit')
      await panel.getByLabel('Simulate').uncheck()
      await publish()
      await snapshot()
      await press('Sensitive files')
      await panel.getByLabel('Name', { exact: true }).fill('Maintenance')
      await panel.getByRole('combobox', { name: 'Action' }).selectOption('skip')
      await panel.getByLabel('Priority (lower first)').fill('10')
      await panel.getByRole('checkbox', { name: /Sensitive files/ }).check()
      await panel.getByLabel('Simulate').uncheck()
      await publish()
      await snapshot()
      await panel.getByText('Used by Skip · Maintenance').waitFor()
      await press('Remove')
      await publish('Confirm removal')
      await press('Remove')
      await publish('Confirm removal')
      await press('Rate limiting')
      await press('Login attempts')
      // Both /.env and /public now match. The signed ipHostPath dimension
      // must leave /public available after /.env exhausts its bucket.
      await panel.getByLabel('Operator', { exact: true }).first().selectOption('prefix')
      await panel.getByLabel('Value', { exact: true }).first().fill('/')
      await panel.getByLabel('Value', { exact: true }).last().fill('GET')
      await panel.getByLabel('Count by').selectOption('ipHostPath')
      await panel.getByLabel('Mitigation (s, 0 = off)').fill('90')
      await panel.getByLabel('Burst').fill('1')
      await panel.getByLabel('Simulate').uncheck()
      await publish()
      await snapshot()
      await press('Remove')
      await publish('Confirm removal')
      await snapshot()
      const saved = (await api(h.consolePort, 'GET', path)).body.data
      expect(saved).toMatchObject({ revision: 7, rules: [] })
      await h.pool.query(
        "insert into plane_security_counts values($1,date_trunc('hour',now(),'UTC'),$2,$3,'old-rule','CA',123,'limit',false,621)",
        [team, resource, host]
      )
      await press('Security Analytics')
      await panel.getByText('621', { exact: true }).first().waitFor()
      await press('7 days')
      await panel.getByText('AS123', { exact: true }).waitFor()
      await page.goto('/security')
      await page.getByRole('combobox', { name: 'Team', exact: true }).selectOption(team)
      await press('IP lists')
      await press('+ New list')
      await panel.getByLabel('Name', { exact: true }).fill('Office')
      await panel.locator('textarea').fill('192.0.2.5/24')
      const rejected = page.waitForResponse(
        (r) => r.request().method() === 'PUT' && r.url().endsWith(path)
      )
      await press('Publish')
      expect((await rejected).status()).toBe(400)
      await panel.getByRole('alert').filter({ hasText: 'Invalid IP network' }).waitFor()
      expect(await panel.locator('form').isVisible()).toBe(true)
      await panel.locator('textarea').fill('192.0.2.0/24, 2001:db8::1 192.0.2.0/24')
      await publish()
      await panel.getByText('Office', { exact: true }).first().waitFor()
      expect((await api(h.consolePort, 'GET', path)).body.data).toMatchObject({
        revision: 8,
        lists: [{ name: 'Office', entries: ['192.0.2.0/24', '2001:db8::1'] }],
      })
      expect(errors).toEqual([])
      if (process.env.OF_EDGE_FIXTURE)
        await writeFile(
          process.env.OF_EDGE_FIXTURE,
          JSON.stringify({
            cell,
            team,
            host,
            worker: resource,
            snapshots,
            publicKey: resolvePlaneSigningKey('console-e2e-signing-secret-0123456789').publicKey,
          }),
          { flag: 'wx', mode: 0o600 }
        )
    } finally {
      await browser.close()
      await h.close()
    }
  },
  60000
)
