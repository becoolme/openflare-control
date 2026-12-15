/**
 * E/pilot: security invariants derived from the live route surface.
 *
 * The dual-tenant route list is not hand-maintained here: it is generated
 * into contract/generated/security-scope.json from the actual Hono/OpenAPI
 * route discovery. This test instantiates those routes with two tenants and
 * independently inspects Postgres. It also covers the Console Basic-auth CSRF
 * rule and secret-canary non-disclosure for the same worker-env surface.
 */
import { readFileSync } from 'node:fs'
import { writeFileSync, mkdirSync } from 'node:fs'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { Pool } from 'pg'
import { createApp } from '../routes.js'
import { createPlaneStore } from '../store.js'
import { resolvePlaneSigningKey } from '../signing.js'
import { createSecretsCipher } from '../secretsCipher.js'
import { testMetricsStore } from '../metrics/testing.js'

const url = process.env.DATABASE_URL
const maybe = url ? describe : describe.skip
const TOKEN = 'security-matrix-admin-token'
const CANARY = 'of-canary-e596992a-9f3b7d2c-do-not-leak'

interface ScopeRoute {
  method: string
  path: string
  scopes: string[]
}

const scope = JSON.parse(
  readFileSync(
    new URL('../../../../contract/generated/security-scope.json', import.meta.url),
    'utf8'
  )
) as {
  pilots: { workerEnvDualTenant: { routes: ScopeRoute[] } }
}

maybe('contract matrix security invariant generation pilot', () => {
  const suffix = Math.random().toString(16).slice(2, 10)
  const cellA = `sec-a-${suffix}`
  const cellB = `sec-b-${suffix}`
  const teamA = `secta-${suffix}`
  const teamB = `sectb-${suffix}`
  const workerName = `w${suffix}`
  const headers = { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' }
  let pool: Pool
  let app: ReturnType<typeof createApp>
  const responses: { label: string; status: number; body: string }[] = []

  beforeAll(async () => {
    pool = new Pool({ connectionString: url })
    await pool.query(await readFileSync(new URL('../schema.sql', import.meta.url), 'utf8'))
    app = createApp({
      metrics: testMetricsStore(),
      store: createPlaneStore(pool),
      pool,
      bundleStore: { put: async () => ({ key: 'x', sha256: 'x' }), get: async () => null } as never,
      adminToken: TOKEN,
      secrets: createSecretsCipher('security-matrix-secrets-key'),
      signing: resolvePlaneSigningKey('security-matrix-signing-secret-0123456789abcdef'),
    })
    for (const cell of [cellA, cellB]) {
      await pool.query(
        'insert into plane_cells (cell_id, cluster_id) values ($1,$1) on conflict (cell_id) do nothing',
        [cell]
      )
    }
    for (const teamId of [teamA, teamB]) {
      expect((await call('POST', '/api/v1/teams', { teamId, name: teamId })).status).toBe(201)
    }
    expect(
      (
        await call('POST', `/api/v1/cells/${cellA}/workers`, {
          teamId: teamA,
          name: workerName,
        })
      ).status
    ).toBe(201)
  })
  afterAll(async () => {
    await pool.end()
  })

  async function call(method: string, path: string, body?: unknown, extraHeaders = {}) {
    const response = await app.request(path, {
      method,
      headers: { ...headers, ...extraHeaders },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    const text = await response.text()
    return { status: response.status, body: text, json: text ? JSON.parse(text) : null }
  }

  function instantiate(route: ScopeRoute, cell: string, team: string, key = 'SHARED') {
    return route.path
      .replace('{cellId}', cell)
      .replace('{teamId}', team)
      .replace('{name}', workerName)
      .replace('{key}', key)
  }

  async function record(label: string, response: { status: number; body: string }) {
    responses.push({ label, status: response.status, body: response.body })
    return response
  }

  it('derives every worker vars/secrets scoped route from the live surface', () => {
    const routes = scope.pilots.workerEnvDualTenant.routes
    const keys = routes.map((route) => `${route.method} ${route.path}`).sort()
    expect(keys).toEqual(
      [
        'DELETE /api/v1/cells/{cellId}/teams/{teamId}/workers/{name}/secrets/{key}',
        'DELETE /api/v1/cells/{cellId}/teams/{teamId}/workers/{name}/vars/{key}',
        'GET /api/v1/cells/{cellId}/teams/{teamId}/workers/{name}/secrets',
        'GET /api/v1/cells/{cellId}/teams/{teamId}/workers/{name}/vars',
        'PUT /api/v1/cells/{cellId}/teams/{teamId}/workers/{name}/secrets',
        'PUT /api/v1/cells/{cellId}/teams/{teamId}/workers/{name}/secrets/{key}',
        'PUT /api/v1/cells/{cellId}/teams/{teamId}/workers/{name}/vars',
        'PUT /api/v1/cells/{cellId}/teams/{teamId}/workers/{name}/vars/{key}',
      ].sort()
    )
    for (const route of routes) {
      expect(route.scopes).toContain('cellId')
      expect(route.scopes).toContain('teamId')
      expect(route.scopes).toContain('name')
    }
  })

  it('rejects every derived worker-env route across tenant and cell scopes without mutation or canary disclosure', async () => {
    const base = `/api/v1/cells/${cellA}/teams/${teamA}/workers/${workerName}`
    expect(
      (await record('seed-var', await call('PUT', `${base}/vars/SHARED`, { value: 'var-A' })))
        .status
    ).toBe(200)
    expect(
      (await record('seed-secret', await call('PUT', `${base}/secrets/CANARY`, { value: CANARY })))
        .status
    ).toBe(200)

    for (const route of scope.pilots.workerEnvDualTenant.routes) {
      const key = /\/secrets(\/|$)/.test(route.path) ? 'CANARY' : 'SHARED'
      // Batch routes (no {key}) take an entries list; send a well-formed one
      // so the scope check, not body validation, is what refuses it.
      const batch = !route.path.includes('{key}')
      const writeBody =
        route.method !== 'PUT'
          ? undefined
          : batch
            ? { entries: [{ key, value: 'attacker-write' }] }
            : { value: 'attacker-write' }
      for (const [label, cell, team] of [
        ['cross-tenant', cellA, teamB],
        ['cross-cell', cellB, teamA],
      ] as const) {
        const response = await record(
          `${label}:${route.method}:${route.path}`,
          await call(route.method, instantiate(route, cell, team, key), writeBody)
        )
        expect(response.status, `${label} ${route.method} ${route.path}`).toBe(404)
        expect(response.body).not.toContain(CANARY)
      }
    }

    const vars = await pool.query('select key,value from plane_vars where worker_id=$1', [
      `${teamA}:${workerName}`,
    ])
    expect(vars.rows).toEqual([{ key: 'SHARED', value: 'var-A' }])
    const secrets = await pool.query('select key,value from plane_secrets where worker_id=$1', [
      `${teamA}:${workerName}`,
    ])
    expect(secrets.rows.map((row) => row.key)).toEqual(['CANARY'])
    expect(secrets.rows[0].value).not.toContain(CANARY)
    const wrongTenantWorkers = await pool.query(
      'select count(*)::int as n from plane_workers where team_id=$1 and name=$2',
      [teamB, workerName]
    )
    expect(wrongTenantWorkers.rows[0].n).toBe(0)
  })

  it('keeps the secret canary out of successful and validation-error API responses', async () => {
    const base = `/api/v1/cells/${cellA}/teams/${teamA}/workers/${workerName}`
    const listed = await record('list-secrets', await call('GET', `${base}/secrets`))
    expect(listed.status).toBe(200)
    expect(listed.body).toContain('CANARY')
    expect(listed.body).not.toContain(CANARY + '"')
    expect(listed.body).not.toContain('do-not-leak')
    const invalid = await record(
      'invalid-secret-write',
      await call('PUT', `${base}/secrets/not valid`, { value: CANARY })
    )
    expect([400, 404]).toContain(invalid.status)
    for (const response of responses) expect(response.body).not.toContain(CANARY)
  })

  it('rejects encoded and double-encoded path-bypass-shaped keys without writes', async () => {
    const base = `/api/v1/cells/${cellA}/teams/${teamA}/workers/${workerName}/vars`
    for (const shaped of [
      '..%2F..%2Fescape',
      '%2e%2e%2F%2e%2e%2Fescape',
      '%252e%252e%252fescape',
    ]) {
      const response = await call('PUT', `${base}/${shaped}`, { value: 'escape' })
      expect([400, 404], shaped).toContain(response.status)
    }
    const rows = await pool.query(
      "select count(*)::int as n from plane_vars where worker_id=$1 and key like '%escape%'",
      [`${teamA}:${workerName}`]
    )
    expect(rows.rows[0].n).toBe(0)
  })

  it('requires the explicit console header for state-changing Basic member credentials', async () => {
    const login = `m${suffix}`
    const member = await call('POST', '/api/v1/members', {
      login,
      teamId: teamA,
      role: 'deployer',
    })
    expect(member.status).toBe(201)
    const credential = member.json.data.credential
    const basic = `Basic ${Buffer.from(`${login}:${credential}`).toString('base64')}`
    const projectPath = `/api/v1/teams/${teamA}/projects`
    const missing = await call(
      'POST',
      projectPath,
      { name: 'csrf-missing' },
      { authorization: basic }
    )
    expect(missing.status).toBe(403)
    expect(missing.body).toContain('Missing console request header')
    const withHeader = await call(
      'POST',
      projectPath,
      { name: 'csrf-explicit' },
      { authorization: basic, 'x-openflare-console-request': '1' }
    )
    expect(withHeader.status).toBe(201)
    const bearerWithoutHeader = await call(
      'POST',
      projectPath,
      { name: 'csrf-bearer' },
      { authorization: `Bearer ${credential}` }
    )
    expect(bearerWithoutHeader.status).toBe(201)
    const projects = await pool.query(
      'select name from plane_projects where team_id=$1 order by name',
      [teamA]
    )
    expect(projects.rows.map((row) => row.name)).toEqual(['csrf-bearer', 'csrf-explicit'])
  })

  it('writes a redacted machine-readable security evidence report', async () => {
    const report = {
      schemaVersion: 1,
      mechanism: 'E-security-invariants-pilot',
      generatedAt: new Date().toISOString(),
      derivedRouteCount: scope.pilots.workerEnvDualTenant.routes.length,
      routes: scope.pilots.workerEnvDualTenant.routes,
      assertions: [
        'cross-tenant-route-negative',
        'cross-cell-route-negative',
        'independent-postgres-readback',
        'secret-canary-response-and-ciphertext-scan',
        'encoded-path-key-negative',
        'member-basic-csrf-negative',
      ],
      responseCountScanned: responses.length,
      canaryDisclosed: responses.some((response) => response.body.includes(CANARY)),
    }
    expect(report.canaryDisclosed).toBe(false)
    mkdirSync(new URL('../../../../contract/reports', import.meta.url), { recursive: true })
    writeFileSync(
      new URL('../../../../contract/reports/security-invariants.json', import.meta.url),
      `${JSON.stringify(report, null, 2)}\n`
    )
  })
})
