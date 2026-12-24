/* eslint-disable @typescript-eslint/no-explicit-any -- fake SQL rows in a unit test */
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { Hono } from 'hono'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { OfControlError } from 'openflare-control'
import { registerGitSourceDiscovery } from './gitCatalog.js'
import type { AdminDeps } from './context.js'

interface InstallationRow {
  installation_id: string
  app_id: string
  account_login: string
  account_type: string
  status: string
  private_key_secret_ref: string
  webhook_secret_ref: string
}

interface BindingRow {
  installation_id: string
  team_id: string
}

const installation = (id: string, status = 'ACTIVE'): InstallationRow => ({
  installation_id: id,
  app_id: '5001',
  account_login: `acct-${id}`,
  account_type: 'Organization',
  status,
  private_key_secret_ref: 'file:/run/secrets/private-sentinel.pem',
  webhook_secret_ref: 'env-file:WEBHOOK_SENTINEL',
})

/** In-memory stand-in for the claim SQL the handlers run. */
function fakePool(options: {
  installations: InstallationRow[]
  bindings: BindingRow[]
  teams: string[]
}) {
  const byId = (a: InstallationRow, b: InstallationRow) =>
    Number(BigInt(a.installation_id) - BigInt(b.installation_id))
  return {
    async query(text: string, values: unknown[] = []) {
      if (text.includes('from plane_teams')) {
        const found = options.teams.includes(String(values[0]))
        return { rows: found ? [{}] : [], rowCount: found ? 1 : 0 }
      }
      if (text.includes('from plane_github_installations') && text.includes('limit $2')) {
        const team = String(values[0])
        const limit = Number(values[1])
        const offset = Number(values[2])
        const usable = options.installations
          .filter(
            (row) =>
              row.status === 'ACTIVE' &&
              (!options.bindings.some(
                (b) => b.installation_id === row.installation_id && b.team_id !== team
              ) ||
                options.bindings.some(
                  (b) => b.installation_id === row.installation_id && b.team_id === team
                ))
          )
          .sort(byId)
        return { rows: usable.slice(offset, offset + limit), rowCount: usable.length }
      }
      if (text.includes('from plane_github_installations')) {
        const row = options.installations.find((r) => r.installation_id === String(values[0]))
        return { rows: row ? [row] : [], rowCount: row ? 1 : 0 }
      }
      if (text.includes('other_team')) {
        const [installationId, team] = values as [string, string]
        return {
          rows: [
            {
              other_team: options.bindings.some(
                (b) => b.installation_id === installationId && b.team_id !== team
              ),
              own_team: options.bindings.some(
                (b) => b.installation_id === installationId && b.team_id === team
              ),
            },
          ],
          rowCount: 1,
        }
      }
      return { rows: [], rowCount: 0 }
    },
  }
}

interface CatalogCall {
  params: Record<string, string>
  authorization: string | undefined
}

describe('git source discovery routes', () => {
  let server: Server
  let baseUrl: string
  const catalogCalls: CatalogCall[] = []

  beforeAll(async () => {
    server = createServer((req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1')
      catalogCalls.push({
        params: Object.fromEntries(url.searchParams),
        authorization: req.headers.authorization,
      })
      const page = url.searchParams.get('page')
      const nextPage = page === '1' ? 2 : null
      const body = url.searchParams.has('repositoryId')
        ? {
            branches: [
              { name: 'main', sha: 'a'.repeat(40) },
              { name: 'feature/topic', sha: 'b'.repeat(40) },
            ],
            nextPage,
          }
        : {
            repositories: [
              {
                id: 42,
                name: 'site',
                defaultBranch: 'main',
                pushedAt: '2026-12-01T10:00:00Z',
              },
              // A runner older than the plane omits pushedAt.
              { id: 43, name: 'docs', defaultBranch: 'main' },
            ],
            nextPage,
          }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify(body))
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/catalog`
  })

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()))
  })

  function appFor(options: Parameters<typeof fakePool>[0]) {
    const app = new Hono()
    app.onError((error, c) =>
      error instanceof OfControlError
        ? c.json({ error: { code: error.errorCode, message: error.message } }, error.status as 400)
        : c.json({ error: { code: 'INTERNAL_ERROR' } }, 500)
    )
    registerGitSourceDiscovery(app, {
      pool: fakePool(options),
      gitCatalogUrl: baseUrl,
      gitRunnerToken: 'runner-token',
    } as unknown as AdminDeps)
    return app
  }

  const scope = (team: string) =>
    `/api/v1/cells/cell-a/teams/${team}/containers/git-deploy/installations`

  const installations = [
    installation('101'),
    installation('102'),
    installation('103'),
    installation('104', 'SUSPENDED'),
    installation('105'),
  ]
  const bindings: BindingRow[] = [
    { installation_id: '102', team_id: 'team-a' },
    { installation_id: '103', team_id: 'team-b' },
    { installation_id: '105', team_id: 'team-a' },
    { installation_id: '105', team_id: 'team-b' },
  ]

  it('lists only installations the team may use and never returns secret material', async () => {
    const app = appFor({ installations, bindings, teams: ['team-a', 'team-b'] })
    const res = await app.request(scope('team-a'))
    expect(res.status).toBe(200)
    const body = (await res.json()) as any
    // 101 is unclaimed, 102 is this team's, 105 is bound by this team too.
    // 103 was claimed by team-b first; 104 is suspended.
    expect(body.data.installations.map((i: any) => i.installationId)).toEqual(['101', '102', '105'])
    expect(body.data.nextPage).toBeNull()
    for (const item of body.data.installations) {
      expect(Object.keys(item).sort()).toEqual([
        'accountLogin',
        'accountType',
        'appId',
        'installationId',
        'status',
      ])
    }
    const text = JSON.stringify(body)
    expect(text).not.toContain('private-sentinel')
    expect(text).not.toContain('WEBHOOK_SENTINEL')
    expect(text).not.toContain('secret')
  })

  it('paginates the installation list by page', async () => {
    const many = Array.from({ length: 105 }, (_, index) => installation(String(200 + index)))
    const app = appFor({ installations: many, bindings: [], teams: ['team-a'] })
    const first = (await (await app.request(scope('team-a'))).json()) as any
    expect(first.data.installations).toHaveLength(100)
    expect(first.data.installations[0].installationId).toBe('200')
    expect(first.data.nextPage).toBe(2)
    const second = (await (await app.request(scope('team-a') + '?page=2')).json()) as any
    expect(second.data.installations).toHaveLength(5)
    expect(second.data.installations[0].installationId).toBe('300')
    expect(second.data.nextPage).toBeNull()
  })

  it('returns repositories through the runner catalog for a usable installation', async () => {
    catalogCalls.length = 0
    const app = appFor({ installations, bindings, teams: ['team-a'] })
    const res = await app.request(scope('team-a') + '/101/catalog?page=1')
    expect(res.status).toBe(200)
    const body = (await res.json()) as any
    expect(body.data.repositories).toEqual([
      { id: 42, name: 'site', defaultBranch: 'main', pushedAt: '2026-12-01T10:00:00Z' },
      { id: 43, name: 'docs', defaultBranch: 'main' },
    ])
    expect(body.data.nextPage).toBe(2)
    expect(catalogCalls).toHaveLength(1)
    expect(catalogCalls[0]!.params).toMatchObject({
      appId: '5001',
      installationId: '101',
      page: '1',
    })
    expect(catalogCalls[0]!.params).not.toHaveProperty('repositoryId')
    expect(catalogCalls[0]!.authorization).toMatch(/^Bearer [0-9a-f]{64}$/)
  })

  it("returns a repository's branches when repositoryId is given", async () => {
    catalogCalls.length = 0
    const app = appFor({ installations, bindings, teams: ['team-a'] })
    const res = await app.request(scope('team-a') + '/102/catalog?page=1&repositoryId=42')
    expect(res.status).toBe(200)
    const body = (await res.json()) as any
    expect(body.data.branches).toEqual([
      { name: 'main', sha: 'a'.repeat(40) },
      { name: 'feature/topic', sha: 'b'.repeat(40) },
    ])
    expect(catalogCalls[0]!.params).toMatchObject({ installationId: '102', repositoryId: '42' })
  })

  it('refuses the catalog of an installation claimed by another team without calling the runner', async () => {
    catalogCalls.length = 0
    const app = appFor({ installations, bindings, teams: ['team-a'] })
    const res = await app.request(scope('team-a') + '/103/catalog')
    expect(res.status).toBe(403)
    expect(((await res.json()) as any).error.code).toBe('OF_GIT_INSTALLATION_NOT_OWNED')
    expect(catalogCalls).toEqual([])
  })

  it('answers 404 for an unknown installation and 409 for a suspended one', async () => {
    catalogCalls.length = 0
    const app = appFor({ installations, bindings, teams: ['team-a'] })
    const missing = await app.request(scope('team-a') + '/999/catalog')
    expect(missing.status).toBe(404)
    expect(((await missing.json()) as any).error.code).toBe('OF_GITHUB_INSTALLATION_NOT_FOUND')
    const suspended = await app.request(scope('team-a') + '/104/catalog')
    expect(suspended.status).toBe(409)
    expect(((await suspended.json()) as any).error.code).toBe('OF_GITHUB_INSTALLATION_INACTIVE')
    expect(catalogCalls).toEqual([])
  })

  it('answers 404 for an unknown team', async () => {
    const app = appFor({ installations, bindings, teams: ['team-a'] })
    const res = await app.request(scope('team-ghost'))
    expect(res.status).toBe(404)
    expect(((await res.json()) as any).error.code).toBe('OF_TEAM_NOT_FOUND')
  })
})
