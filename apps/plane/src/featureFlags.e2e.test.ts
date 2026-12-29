/* eslint-disable @typescript-eslint/no-explicit-any -- JSON assertions in this e2e test */
import { createHash, randomBytes } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { Pool } from 'pg'
import { describe, expect, it } from 'vitest'
import { createApp } from './routes.js'
import { FEATURE_OVERRIDE_SCOPE, FEATURE_OVERRIDE_SCOPE_ID, FeatureFlags } from './featureFlags.js'
import { base32Decode, hotp, totpStep } from './mfa/totp.js'
import { createSecretsCipher } from './secretsCipher.js'
import { createPlaneStore } from './store.js'
import { testMetricsStore } from './metrics/testing.js'

const databaseUrl = process.env.DATABASE_URL
const maybe = databaseUrl ? describe : describe.skip
const ADMIN = 'feature-test-admin-token-0123456789abcdef'
const PASSWORD = 'feature-test-console-password-0123456789abcdef'
const SECRETS_KEY = 'feature-test-secrets-key-0000000000000001'
const schemaSql = readFile(new URL('./schema.sql', import.meta.url), 'utf8')
const sha256 = (value: string) => createHash('sha256').update(value).digest('hex')

type Headers = Record<string, string>

interface PlaneFixture {
  app: ReturnType<typeof createApp>
  pool: Pool
  features: FeatureFlags
  replica: FeatureFlags
  call: (method: string, path: string, headers: Headers, body?: unknown) => Promise<any>
}

async function withPlane(
  run: (fixture: PlaneFixture) => Promise<void>,
  options: { provisioning?: Record<string, boolean>; consolePassword?: boolean } = {}
) {
  const schema = `features_${Date.now().toString(36)}_${randomBytes(4).toString('hex')}`
  const pool = new Pool({
    connectionString: databaseUrl,
    options: '-c search_path=' + schema + ',public',
  })
  await pool.query('create schema ' + schema)
  try {
    await pool.query(await schemaSql)
    const provisioning = {
      imageBuildPipeline: true,
      gitDeploymentPipeline: true,
      ...options.provisioning,
    }
    const features = new FeatureFlags(pool, { provisioning })
    const replica = new FeatureFlags(pool, { provisioning })
    await features.refresh()
    await replica.refresh()
    const app = createApp({
      pool,
      secrets: createSecretsCipher(SECRETS_KEY),
      adminToken: ADMIN,
      ...(options.consolePassword ? { consolePassword: PASSWORD } : {}),
      store: createPlaneStore(pool),
      metrics: testMetricsStore(),
      bundleStore: {
        async put() {
          throw Error()
        },
        async get() {
          return null
        },
      },
      featureFlags: features,
    })
    const call = async (method: string, path: string, headers: Headers, body?: unknown) => {
      const res = await app.request(path, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
      })
      const text = await res.text()
      let json: any
      try {
        json = JSON.parse(text)
      } catch {
        // ignore: non-JSON responses keep body null; assertions read res.text instead
        json = null
      }
      return { status: res.status, body: json, text }
    }
    await run({ app, pool, features, replica, call })
  } finally {
    await pool.query('drop schema ' + schema + ' cascade')
    await pool.end()
  }
}

const admin: Headers = { authorization: `Bearer ${ADMIN}`, 'content-type': 'application/json' }
const session = (token: string): Headers => ({
  authorization: `Session ${token}`,
  'content-type': 'application/json',
  'x-openflare-console-request': '1',
})

async function insertCell(pool: Pool, capabilities: Record<string, boolean> | null) {
  await pool.query('insert into plane_cells(cell_id, cluster_id, capabilities) values($1,$2,$3)', [
    'cell-a',
    'cluster-a',
    capabilities === null ? null : JSON.stringify(capabilities),
  ])
}

async function insertMember(pool: Pool, login: string, credential: string) {
  await pool.query('insert into plane_members(login, credential_hash) values($1,$2)', [
    login,
    sha256(credential),
  ])
}

async function insertTeam(pool: Pool, teamId: string) {
  await pool.query('insert into plane_teams(team_id, name) values($1,$2)', [
    teamId,
    `Team ${teamId}`,
  ])
}

async function grantTeamRole(pool: Pool, teamId: string, login: string, role: string) {
  await pool.query('insert into plane_team_members(team_id, login, role) values($1,$2,$3)', [
    teamId,
    login,
    role,
  ])
}

async function mintApiKey(fixture: PlaneFixture, scopes: string[]) {
  const created = await fixture.call('POST', '/api/v1/api-keys', admin, {
    label: `features-${scopes.join('-').replaceAll(':', '-')}`,
    scopes,
  })
  expect(created.status, created.text).toBe(201)
  return {
    authorization: `Bearer ${created.body.data.key.token}`,
    'content-type': 'application/json',
  }
}

maybe('feature overrides e2e', () => {
  it('serves the admin and member reads and scopes API-key access', async () => {
    await withPlane(async (fixture) => {
      const read = await fixture.call('GET', '/api/v1/features', admin)
      expect(read.status, read.text).toBe(200)
      const mcp = read.body.data.features.find((feature: any) => feature.id === 'mcp')
      expect(mcp).toMatchObject({
        status: 'on',
        overridden: false,
        default: true,
        stage: 'stable',
        revision: 0,
      })

      const memberCredential = 'ofm_' + randomBytes(32).toString('hex')
      await insertMember(fixture.pool, 'feature-member', memberCredential)
      const memberRead = await fixture.call('GET', '/api/v1/features', {
        authorization: `Bearer ${memberCredential}`,
      })
      expect(memberRead.status, memberRead.text).toBe(200)
      const memberMcp = memberRead.body.data.features.find((feature: any) => feature.id === 'mcp')
      expect(memberMcp).toEqual({ id: 'mcp', on: true })
      expect(memberMcp).not.toHaveProperty('status')
      expect(memberMcp).not.toHaveProperty('revision')

      const featuresRead = await mintApiKey(fixture, ['features:read'])
      expect((await fixture.call('GET', '/api/v1/features', featuresRead)).status).toBe(200)
      const otherKey = await mintApiKey(fixture, ['teams:read'])
      expect((await fixture.call('GET', '/api/v1/features', otherKey)).status).toBe(403)
    })
  }, 90000)

  it('gates routes and OpenAPI dynamically when previews are disabled and re-enabled', async () => {
    await withPlane(async (fixture) => {
      const workerPreviews = '/api/v1/cells/cell-a/teams/team-a/workers/worker-a/version-previews'
      const openApiPreviewPath =
        '/api/v1/cells/{cellId}/teams/{teamId}/workers/{name}/version-previews'
      const before = await fixture.call('GET', workerPreviews, admin)
      expect(before.status).toBe(404)
      expect(before.body.error.code).not.toBe('OF_FEATURE_DISABLED')
      const documentBefore = await fixture.call('GET', '/api/v1/openapi.json', admin)
      expect(documentBefore.status, documentBefore.text).toBe(200)
      expect(documentBefore.body.paths[openApiPreviewPath]?.get).toBeDefined()

      const disabled = await fixture.call('PUT', '/api/v1/system/features/previews', admin, {
        enabled: false,
        revision: 0,
      })
      expect(disabled.status, disabled.text).toBe(200)
      const gated = await fixture.call('GET', workerPreviews, admin)
      expect(gated.status).toBe(404)
      expect(gated.body.error).toMatchObject({ code: 'OF_FEATURE_DISABLED', feature: 'previews' })
      const documentWhileOff = await fixture.call('GET', '/api/v1/openapi.json', admin)
      expect(documentWhileOff.status, documentWhileOff.text).toBe(200)
      expect(documentWhileOff.body.paths[openApiPreviewPath]?.get).toBeUndefined()
      expect(documentWhileOff.body.paths['/api/v1/cells']?.get).toBeDefined()

      const reset = await fixture.call('PUT', '/api/v1/system/features/previews', admin, {
        enabled: null,
        revision: 1,
      })
      expect(reset.status, reset.text).toBe(200)
      const restored = await fixture.call('GET', workerPreviews, admin)
      expect(restored.status).toBe(404)
      expect(restored.body.error.code).not.toBe('OF_FEATURE_DISABLED')
      const documentRestored = await fixture.call('GET', '/api/v1/openapi.json', admin)
      expect(documentRestored.status, documentRestored.text).toBe(200)
      expect(documentRestored.body.paths[openApiPreviewPath]?.get).toBeDefined()
    })
  }, 90000)

  it('omits off-feature operations from MCP search and restores them without restarting', async () => {
    await withPlane(async (fixture) => {
      const accessToken = `mcp_at_${randomBytes(32).toString('hex')}`
      await fixture.pool.query(
        `insert into plane_oauth_tokens
           (access_token_hash,refresh_token_hash,client_id,resource,scope,principal_type,principal_id,principal_credential,credential_fingerprint,authorization_code_hash,access_token_expires_at,refresh_token_expires_at)
         values ($1,null,$2,$3,'mcp','admin','admin',null,$4,null,now()+interval '1 hour',now()+interval '1 day')`,
        [sha256(accessToken), 'feature-test-client', 'http://localhost/mcp', sha256(ADMIN)]
      )
      const previewPath = '/api/v1/cells/:cellId/teams/:teamId/workers/:name/version-previews'
      const probe = `async () => ({
        visible: spec.operations.some((op) => op.path === ${JSON.stringify(previewPath)}),
        inPaths: Boolean(spec.paths[${JSON.stringify(previewPath)}]?.get),
      })`
      const search = async () => {
        const response = await fixture.call(
          'POST',
          '/mcp',
          {
            authorization: `Bearer ${accessToken}`,
            accept: 'application/json, text/event-stream',
            'content-type': 'application/json',
          },
          {
            jsonrpc: '2.0',
            id: 1,
            method: 'tools/call',
            params: { name: 'search', arguments: { code: probe } },
          }
        )
        expect(response.status, response.text).toBe(200)
        expect(response.body.result.isError).toBeUndefined()
        return JSON.parse(response.body.result.content[0].text)
      }

      await expect(search()).resolves.toEqual({ visible: true, inPaths: true })
      const disabled = await fixture.call('PUT', '/api/v1/system/features/previews', admin, {
        enabled: false,
        revision: 0,
      })
      expect(disabled.status, disabled.text).toBe(200)
      await expect(search()).resolves.toEqual({ visible: false, inPaths: false })
      const reset = await fixture.call('PUT', '/api/v1/system/features/previews', admin, {
        enabled: null,
        revision: 1,
      })
      expect(reset.status, reset.text).toBe(200)
      await expect(search()).resolves.toEqual({ visible: true, inPaths: true })
    })
  }, 90000)

  it('gates the MCP endpoints dynamically and keeps core routes available with every feature off', async () => {
    await withPlane(async (fixture) => {
      const mcpHeaders = {
        accept: 'application/json, text/event-stream',
        'content-type': 'application/json',
      }
      const before = await fixture.call('POST', '/mcp', mcpHeaders, {
        jsonrpc: '2.0',
        id: 1,
        method: 'ping',
      })
      expect(before.status).toBe(401)
      const webhookBefore = await fixture.call(
        'POST',
        '/api/integrations/github/webhook',
        { 'content-type': 'application/json' },
        {}
      )
      expect([401, 503]).toContain(webhookBefore.status)
      expect(webhookBefore.body?.error?.code).not.toBe('OF_FEATURE_DISABLED')

      for (const feature of [
        'apps',
        'workerContainers',
        'imageBuilds',
        'gitDeploy',
        'previews',
        'browserRun',
        'analytics',
        'mcp',
      ]) {
        const disabled = await fixture.call('PUT', `/api/v1/system/features/${feature}`, admin, {
          enabled: false,
          revision: 0,
        })
        expect(disabled.status, `${feature}: ${disabled.text}`).toBe(200)
      }

      const gated = await fixture.call('POST', '/mcp', mcpHeaders, {
        jsonrpc: '2.0',
        id: 1,
        method: 'ping',
      })
      expect(gated.status).toBe(404)
      expect(gated.body.error).toMatchObject({ code: 'OF_FEATURE_DISABLED', feature: 'mcp' })
      for (const [method, path] of [
        ['POST', '/oauth/token'],
        ['GET', '/.well-known/oauth-authorization-server'],
      ] as const) {
        const surface = await fixture.call(method, path, {}, method === 'POST' ? {} : undefined)
        expect(surface.status, `${method} ${path}: ${surface.text}`).toBe(404)
        expect(surface.body.error).toMatchObject({ code: 'OF_FEATURE_DISABLED', feature: 'mcp' })
      }
      expect((await fixture.call('GET', '/api/v1/cells', admin)).status).toBe(200)
      expect((await fixture.call('GET', '/api/v1/features', admin)).status).toBe(200)
      expect((await fixture.call('GET', '/healthz', {})).status).toBe(200)

      const webhookGated = await fixture.call(
        'POST',
        '/api/integrations/github/webhook',
        { 'content-type': 'application/json' },
        {}
      )
      expect(webhookGated.status).toBe(404)
      expect(webhookGated.body.error).toMatchObject({
        code: 'OF_FEATURE_DISABLED',
        feature: 'gitDeploy',
      })
      for (const [method, path] of [
        ['GET', '/api/internal/clusters/cell-a/of/desired'],
        ['POST', '/api/internal/clusters/cell-a/of/meter/batch'],
        ['POST', '/api/internal/git-deploy/jobs/claim'],
        ['POST', '/api/internal/image-builds/jobs/claim'],
      ] as const) {
        const internal = await fixture.call(method, path, {}, method === 'POST' ? {} : undefined)
        expect(internal.status, `${method} ${path}: ${internal.text}`).toBe(401)
        expect(internal.body?.error?.code).not.toBe('OF_FEATURE_DISABLED')
      }

      const reset = await fixture.call('PUT', '/api/v1/system/features/mcp', admin, {
        enabled: null,
        revision: 1,
      })
      expect(reset.status, reset.text).toBe(200)
      const restored = await fixture.call('POST', '/mcp', mcpHeaders, {
        jsonrpc: '2.0',
        id: 1,
        method: 'ping',
      })
      expect(restored.status).toBe(401)
    })
  }, 90000)

  it('previews disable impact with the fresh feature revision without writing state', async () => {
    await withPlane(async (fixture) => {
      await fixture.pool.query(
        `insert into plane_oauth_clients
           (client_id, client_name, redirect_uris, grant_types, response_types)
         values ('client-one', 'Client One', '[]'::jsonb, '[]'::jsonb, '[]'::jsonb)`
      )
      const enabled = await fixture.call('PUT', '/api/v1/system/features/mcp', admin, {
        enabled: true,
        revision: 0,
      })
      expect(enabled.status, enabled.text).toBe(200)

      const preview = await fixture.call('GET', '/api/v1/system/features/mcp/impact', admin)
      expect(preview.status, preview.text).toBe(200)
      expect(preview.body.data).toEqual({
        feature: {
          id: 'mcp',
          status: 'on',
          overridden: true,
          default: true,
          stage: 'stable',
          revision: 1,
        },
        impact: {
          message: 'Existing resources are not stopped by this override.',
          counts: { registeredClients: 1 },
        },
      })

      await fixture.pool.query(
        `update plane_feature_overrides
            set revision=4
          where scope=$1 and scope_id=$2 and feature_id='mcp'`,
        [FEATURE_OVERRIDE_SCOPE, FEATURE_OVERRIDE_SCOPE_ID]
      )
      const replicated = await fixture.call('GET', '/api/v1/system/features/mcp/impact', admin)
      expect(replicated.status, replicated.text).toBe(200)
      expect(replicated.body.data.feature.revision).toBe(4)

      const missing = await fixture.call(
        'GET',
        '/api/v1/system/features/not-a-feature/impact',
        admin
      )
      expect(missing.status).toBe(404)
      const writeKey = await mintApiKey(fixture, ['features:write'])
      const denied = await fixture.call('GET', '/api/v1/system/features/mcp/impact', writeKey)
      expect(denied.status).toBe(403)

      const audit = await fixture.pool.query(
        "select count(*)::int as count from plane_audit_events where action='feature.update'"
      )
      expect(audit.rows[0].count).toBe(1)
    })
  }, 90000)

  it('writes overrides transactionally, conflicts on stale revisions and replicates on refresh', async () => {
    await withPlane(async (fixture) => {
      const path = '/api/v1/system/features/mcp'
      const enable = await fixture.call('PUT', path, admin, { enabled: true, revision: 0 })
      expect(enable.status, enable.text).toBe(200)
      expect(enable.body.data.feature).toMatchObject({
        id: 'mcp',
        status: 'on',
        overridden: true,
        revision: 1,
      })

      const stale = await fixture.call('PUT', path, admin, { enabled: true, revision: 0 })
      expect(stale.status).toBe(409)
      expect(stale.body.error.code).toBe('OF_FEATURE_CONFLICT')

      await fixture.pool.query(
        `insert into plane_oauth_clients
           (client_id, client_name, redirect_uris, grant_types, response_types)
         values ('client-one', 'Client One', '[]'::jsonb, '[]'::jsonb, '[]'::jsonb)`
      )
      const disable = await fixture.call('PUT', path, admin, { enabled: false, revision: 1 })
      expect(disable.status, disable.text).toBe(200)
      expect(disable.body.data.feature).toMatchObject({ status: 'off', revision: 2 })
      expect(disable.body.data.impact).toEqual({
        message: 'Existing resources are not stopped by this override.',
        counts: { registeredClients: 1 },
      })

      expect(fixture.replica.view().features.find((feature) => feature.id === 'mcp')?.status).toBe(
        'on'
      )
      await fixture.replica.refresh()
      expect(fixture.replica.view().features.find((feature) => feature.id === 'mcp')).toMatchObject(
        { status: 'off', overridden: true, revision: 2 }
      )

      const audit = await fixture.pool.query(
        "select actor_kind, actor_id, action, resource_kind, resource_id, details from plane_audit_events where action='feature.update' order by id"
      )
      expect(audit.rowCount).toBe(2)
      expect(audit.rows[1]).toMatchObject({
        actor_kind: 'admin',
        actor_id: 'master',
        resource_kind: 'feature',
        resource_id: 'mcp',
      })
      expect(audit.rows[1].details).toEqual({
        scope: 'instance',
        from: true,
        to: false,
        stage: 'stable',
      })

      const reset = await fixture.call('PUT', path, admin, { enabled: null, revision: 2 })
      expect(reset.status, reset.text).toBe(200)
      expect(reset.body.data.feature).toMatchObject({
        status: 'on',
        overridden: false,
        revision: 0,
      })
      const stored = await fixture.pool.query(
        "select * from plane_feature_overrides where feature_id='mcp'"
      )
      expect(stored.rowCount).toBe(0)
    })
  }, 90000)

  it('refuses unavailable enables with resolver reasons and leaves no partial write', async () => {
    await withPlane(
      async (fixture) => {
        await insertCell(fixture.pool, { standaloneContainers: true })
        await fixture.features.refresh()
        const blocked = await fixture.call('PUT', '/api/v1/system/features/imageBuilds', admin, {
          enabled: true,
          revision: 0,
        })
        expect(blocked.status).toBe(409)
        expect(blocked.body.error).toMatchObject({
          code: 'OF_FEATURE_UNAVAILABLE',
          reason: { code: 'not_installed', check: 'imageBuildPipeline' },
        })
        const stored = await fixture.pool.query('select * from plane_feature_overrides')
        expect(stored.rowCount).toBe(0)
        const audit = await fixture.pool.query(
          "select * from plane_audit_events where action='feature.update'"
        )
        expect(audit.rowCount).toBe(0)
      },
      { provisioning: { imageBuildPipeline: false } }
    )

    await withPlane(async (fixture) => {
      await insertCell(fixture.pool, { standaloneContainers: true })
      await fixture.features.refresh()
      const disabled = await fixture.call('PUT', '/api/v1/system/features/apps', admin, {
        enabled: false,
        revision: 0,
      })
      expect(disabled.status, disabled.text).toBe(200)
      const blocked = await fixture.call('PUT', '/api/v1/system/features/imageBuilds', admin, {
        enabled: true,
        revision: 0,
      })
      expect(blocked.status).toBe(409)
      expect(blocked.body.error).toMatchObject({
        code: 'OF_FEATURE_UNAVAILABLE',
        reason: { code: 'dependency_off', featureIds: ['apps'] },
      })
    })
  }, 90000)

  it('answers an impact summary for every feature with existing resources', async () => {
    await withPlane(async (fixture) => {
      const countKeys: Record<string, string> = {
        apps: 'existingApps',
        imageBuilds: 'activeBuilds',
        gitDeploy: 'activeBindings',
        previews: 'livePreviews',
        mcp: 'registeredClients',
        queues: 'existingQueues',
        hyperdrive: 'existingHyperdrives',
        workflows: 'existingWorkflows',
        durableObjects: 'existingDurableObjectClasses',
        r2PublicAccess: 'publicR2Buckets',
        d1TimeTravel: 'existingD1Databases',
        tcpIngress: 'existingTcpRoutes',
      }
      for (const [featureId, countKey] of Object.entries(countKeys)) {
        const disabled = await fixture.call('PUT', `/api/v1/system/features/${featureId}`, admin, {
          enabled: false,
          revision: 0,
        })
        expect(disabled.status, `${featureId}: ${disabled.text}`).toBe(200)
        expect(disabled.body.data.impact).toEqual({
          message:
            featureId === 'tcpIngress'
              ? 'Turning this off closes the public TCP listeners of existing routes. The routes stay stored and reopen when it is turned back on.'
              : 'Existing resources are not stopped by this override.',
          counts: { [countKey]: 0 },
        })
        await fixture.pool.query('delete from plane_feature_overrides where feature_id=$1', [
          featureId,
        ])
      }
    })
  }, 90000)

  it('keeps feature writes master-only even for scoped API keys', async () => {
    await withPlane(async (fixture) => {
      const writeKey = await mintApiKey(fixture, ['features:write'])
      const denied = await fixture.call('PUT', '/api/v1/system/features/mcp', writeKey, {
        enabled: false,
        revision: 0,
      })
      expect(denied.status).toBe(403)
      expect(denied.body.error.code).toBe('OF_API_KEY_SCOPE')
      const wildcard = await mintApiKey(fixture, ['*'])
      const wildcardDenied = await fixture.call('PUT', '/api/v1/system/features/mcp', wildcard, {
        enabled: false,
        revision: 0,
      })
      expect(wildcardDenied.status).toBe(403)
      expect(wildcardDenied.body.error.code).toBe('OF_API_KEY_SCOPE')
      const stored = await fixture.pool.query('select * from plane_feature_overrides')
      expect(stored.rowCount).toBe(0)
    })
  }, 90000)

  it('imports PLANE_MCP_ENABLED=0 once as database state', async () => {
    await withPlane(async ({ pool, features }) => {
      const first = await features.importEnvironment({ mcpEnabled: false })
      expect(first).toEqual({ imported: true })
      const row = await pool.query(
        "select enabled, revision, updated_by from plane_feature_overrides where feature_id='mcp'"
      )
      expect(row.rows).toEqual([{ enabled: false, revision: 1, updated_by: 'system' }])
      expect(features.view().features.find((feature) => feature.id === 'mcp')).toMatchObject({
        status: 'off',
        overridden: true,
      })
      const audit = await pool.query(
        "select actor_kind, actor_id, details from plane_audit_events where action='feature.import'"
      )
      expect(audit.rowCount).toBe(1)
      expect(audit.rows[0]).toMatchObject({ actor_kind: 'system', actor_id: 'system' })
      expect(audit.rows[0].details).toEqual({
        scope: 'instance',
        from: null,
        to: false,
        stage: 'stable',
      })

      // Clearing the row is an operator reset. The one-way marker prevents a
      // later boot replica from applying the legacy environment again.
      await pool.query("delete from plane_feature_overrides where feature_id='mcp'")
      const second = await features.importEnvironment({ mcpEnabled: false })
      expect(second).toEqual({ imported: false })
      expect(
        (await pool.query("select * from plane_feature_overrides where feature_id='mcp'")).rowCount
      ).toBe(0)
    })
  }, 90000)

  it('refuses enables blocked by cell capabilities with the resolver reason', async () => {
    // No cell has reported yet: the honest answer is unknown, not missing.
    await withPlane(async (fixture) => {
      const blocked = await fixture.call('PUT', '/api/v1/system/features/apps', admin, {
        enabled: true,
        revision: 0,
      })
      expect(blocked.status).toBe(409)
      expect(blocked.body.error).toMatchObject({
        code: 'OF_FEATURE_UNAVAILABLE',
        reason: { code: 'capability_unknown', cells: [] },
      })
    })

    // A cell that has not reported capabilities yet is unknown rather than missing.
    await withPlane(async (fixture) => {
      await insertCell(fixture.pool, null)
      await fixture.features.refresh()
      const blocked = await fixture.call('PUT', '/api/v1/system/features/apps', admin, {
        enabled: true,
        revision: 0,
      })
      expect(blocked.status).toBe(409)
      expect(blocked.body.error).toMatchObject({
        code: 'OF_FEATURE_UNAVAILABLE',
        reason: { code: 'capability_unknown', cells: ['cell-a'] },
      })
    })

    // A fleet that reported but lacks the bit is missing; one that has it admits the write.
    await withPlane(async (fixture) => {
      await insertCell(fixture.pool, {})
      await fixture.features.refresh()
      const blocked = await fixture.call('PUT', '/api/v1/system/features/apps', admin, {
        enabled: true,
        revision: 0,
      })
      expect(blocked.status).toBe(409)
      expect(blocked.body.error).toMatchObject({
        code: 'OF_FEATURE_UNAVAILABLE',
        reason: { code: 'capability_missing', missingKeys: ['standaloneContainers'] },
      })
      const stored = await fixture.pool.query('select * from plane_feature_overrides')
      expect(stored.rowCount).toBe(0)
    })

    await withPlane(async (fixture) => {
      await insertCell(fixture.pool, { standaloneContainers: true })
      await fixture.features.refresh()
      const enabled = await fixture.call('PUT', '/api/v1/system/features/apps', admin, {
        enabled: true,
        revision: 0,
      })
      expect(enabled.status, enabled.text).toBe(200)
      expect(enabled.body.data.feature).toMatchObject({
        id: 'apps',
        status: 'on',
        overridden: true,
      })
    })
  }, 90000)

  it('creates the tables on upgrade and resolves the same defaults', async () => {
    await withPlane(async (fixture) => {
      const sql = await schemaSql
      const before = await fixture.features.refresh()
      expect(
        before.features.every((feature) => !feature.overridden && feature.revision === 0)
      ).toBe(true)

      // Boot re-applies the idempotent schema over an install that already has it.
      await fixture.pool.query(sql)
      expect(await fixture.features.refresh()).toEqual(before)

      // An install written before the tables existed gets them at boot, and
      // every feature still resolves exactly to its registry default.
      await fixture.pool.query('drop table plane_feature_overrides, plane_feature_imports')
      await fixture.pool.query(sql)
      const upgraded = await fixture.features.refresh()
      expect(upgraded).toEqual(before)

      // PLANE_MCP_ENABLED=0 on such an upgrade imports MCP off exactly once.
      const imported = await fixture.features.importEnvironment({ mcpEnabled: false })
      expect(imported).toEqual({ imported: true })
      expect(
        (await fixture.features.refresh()).features.find((feature) => feature.id === 'mcp')
      ).toMatchObject({ status: 'off', overridden: true, revision: 1 })
    })
  }, 90000)

  it('requires step-up for an interactive admin session', async () => {
    await withPlane(
      async (fixture) => {
        const signIn = await fixture.call(
          'POST',
          '/api/v1/auth/sign-in',
          { 'content-type': 'application/json' },
          { login: 'admin', password: PASSWORD }
        )
        expect(signIn.status, signIn.text).toBe(201)
        const started = await fixture.call(
          'POST',
          '/api/v1/auth/mfa/totp',
          session(signIn.body.data.token),
          { password: PASSWORD }
        )
        expect(started.status, started.text).toBe(201)
        const secret = started.body.data.secret as string
        const confirmed = await fixture.call(
          'POST',
          '/api/v1/auth/mfa/totp/confirm',
          session(signIn.body.data.token),
          { code: hotp(base32Decode(secret), totpStep(Date.now())) }
        )
        expect(confirmed.status, confirmed.text).toBe(200)

        const pending = await fixture.call(
          'POST',
          '/api/v1/auth/sign-in',
          { 'content-type': 'application/json' },
          { login: 'admin', password: PASSWORD }
        )
        expect(pending.status, pending.text).toBe(201)
        await fixture.pool.query(
          'update plane_mfa_totp set last_step=null where principal_kind=$1 and login=$2',
          ['admin', 'admin']
        )
        const verified = await fixture.call(
          'POST',
          '/api/v1/auth/verify',
          session(pending.body.data.token),
          { method: 'totp', code: hotp(base32Decode(secret), totpStep(Date.now())) }
        )
        expect(verified.status, verified.text).toBe(200)
        const token = verified.body.data.token as string
        await fixture.pool.query(
          `update plane_console_sessions set step_up_at = now() - interval '1 hour' where id_hash=$1`,
          [sha256(token)]
        )
        const denied = await fixture.call('PUT', '/api/v1/system/features/mcp', session(token), {
          enabled: false,
          revision: 0,
        })
        expect(denied.status).toBe(403)
        expect(denied.body.error).toMatchObject({
          code: 'OF_STEP_UP_REQUIRED',
          action: 'system.features.update',
        })
        const stored = await fixture.pool.query('select * from plane_feature_overrides')
        expect(stored.rowCount).toBe(0)
      },
      { consolePassword: true }
    )
  }, 90000)

  it('lets a team owner govern team-scoped primitives inside the instance ceiling', async () => {
    await withPlane(async (fixture) => {
      await insertTeam(fixture.pool, 'team-a')
      const ownerCredential = 'ofm_' + randomBytes(32).toString('hex')
      const viewerCredential = 'ofm_' + randomBytes(32).toString('hex')
      await insertMember(fixture.pool, 'team-owner', ownerCredential)
      await insertMember(fixture.pool, 'team-viewer', viewerCredential)
      await grantTeamRole(fixture.pool, 'team-a', 'team-owner', 'owner')
      await grantTeamRole(fixture.pool, 'team-a', 'team-viewer', 'viewer')
      const owner = {
        authorization: `Bearer ${ownerCredential}`,
        'content-type': 'application/json',
      }
      const viewer = {
        authorization: `Bearer ${viewerCredential}`,
        'content-type': 'application/json',
      }

      const missingTeam = await fixture.call('GET', '/api/v1/teams/not-a-team/features', admin)
      expect(missingTeam.status).toBe(404)
      expect(missingTeam.body.error.code).toBe('OF_TEAM_NOT_FOUND')

      const detailed = await fixture.call('GET', '/api/v1/teams/team-a/features', owner)
      expect(detailed.status, detailed.text).toBe(200)
      expect(detailed.body.data.features.map((feature: any) => feature.id)).toEqual([
        'queues',
        'hyperdrive',
        'workflows',
        'durableObjects',
        'r2PublicAccess',
        'd1TimeTravel',
        'tcpIngress',
      ])
      const queues = detailed.body.data.features.find((feature: any) => feature.id === 'queues')
      expect(queues).toMatchObject({
        status: 'on',
        overridden: false,
        default: true,
        stage: 'stable',
        revision: 0,
        instance: { status: 'on', overridden: false, revision: 0 },
      })
      const narrow = await fixture.call('GET', '/api/v1/teams/team-a/features', viewer)
      expect(narrow.status, narrow.text).toBe(200)
      expect(narrow.body.data.features.find((feature: any) => feature.id === 'queues')).toEqual({
        id: 'queues',
        on: true,
      })

      const writeKey = await mintApiKey(fixture, ['features:write'])
      const keyDenied = await fixture.call('GET', '/api/v1/teams/team-a/features', writeKey)
      expect(keyDenied.status).toBe(403)
      expect(keyDenied.body.error.code).toBe('OF_API_KEY_SCOPE')
      const readKey = await mintApiKey(fixture, ['features:read'])
      const keyRead = await fixture.call('GET', '/api/v1/teams/team-a/features', readKey)
      expect(keyRead.status, keyRead.text).toBe(200)
      const keyImpactDenied = await fixture.call(
        'GET',
        '/api/v1/teams/team-a/features/queues/impact',
        readKey
      )
      expect(keyImpactDenied.status).toBe(403)
      expect(keyImpactDenied.body.error.code).toBe('OF_API_KEY_SCOPE')

      const impact = await fixture.call('GET', '/api/v1/teams/team-a/features/queues/impact', owner)
      expect(impact.status, impact.text).toBe(200)
      expect(impact.body.data.impact).toEqual({
        message: 'Existing resources are not stopped by this override.',
        counts: { existingQueues: 0 },
      })

      const stepUpDenied = await fixture.call(
        'PUT',
        '/api/v1/teams/team-a/features/queues',
        owner,
        {
          enabled: false,
          revision: 0,
        }
      )
      expect(stepUpDenied.status).toBe(403)
      expect(stepUpDenied.body.error).toMatchObject({
        code: 'OF_STEP_UP_REQUIRED',
        action: 'teams.features.update',
      })

      await fixture.pool.query(
        `insert into plane_step_up_policy (id, member_bearer_allowed) values (1, true)
         on conflict (id) do update set member_bearer_allowed=true`
      )
      const viewerDenied = await fixture.call(
        'PUT',
        '/api/v1/teams/team-a/features/queues',
        viewer,
        { enabled: false, revision: 0 }
      )
      expect(viewerDenied.status).toBe(403)
      expect(viewerDenied.body.error.code).toBe('OF_TEAM_OWNER_REQUIRED')

      const disabled = await fixture.call('PUT', '/api/v1/teams/team-a/features/queues', owner, {
        enabled: false,
        revision: 0,
      })
      expect(disabled.status, disabled.text).toBe(200)
      expect(disabled.body.data.feature).toMatchObject({
        id: 'queues',
        status: 'off',
        overridden: true,
        revision: 1,
        instance: { status: 'on', overridden: false, revision: 0 },
      })
      expect(disabled.body.data.impact).toEqual({
        message: 'Existing resources are not stopped by this override.',
        counts: { existingQueues: 0 },
      })
      const stored = await fixture.pool.query(
        "select enabled, revision, updated_by from plane_feature_overrides where scope='team' and scope_id='team-a' and feature_id='queues'"
      )
      expect(stored.rows).toEqual([{ enabled: false, revision: 1, updated_by: 'team-owner' }])

      const stale = await fixture.call('PUT', '/api/v1/teams/team-a/features/queues', owner, {
        enabled: false,
        revision: 0,
      })
      expect(stale.status).toBe(409)
      expect(stale.body.error.code).toBe('OF_FEATURE_CONFLICT')

      expect(fixture.replica.isTeamOff('queues', 'team-a')).toBe(false)
      await fixture.replica.refresh()
      expect(fixture.replica.isTeamOff('queues', 'team-a')).toBe(true)
      expect(fixture.replica.isTeamOff('queues', 'team-b')).toBe(false)

      const createHidden = await fixture.call('POST', '/api/v1/cells/cell-a/queues', admin, {
        teamId: 'team-a',
        name: 'jobs',
      })
      expect(createHidden.status).toBe(404)
      expect(createHidden.body.error).toMatchObject({
        code: 'OF_FEATURE_DISABLED',
        feature: 'queues',
      })
      const listHidden = await fixture.call(
        'GET',
        '/api/v1/cells/cell-a/queues?teamId=team-a',
        admin
      )
      expect(listHidden.status).toBe(404)
      await fixture.pool.query(
        "insert into plane_queues(queue_id, team_id, cluster_id, name) values('queue-a','team-a','cell-a','jobs')"
      )
      const patchHidden = await fixture.call(
        'PATCH',
        '/api/v1/cells/cell-a/queues/queue-a',
        admin,
        { deliveryDelaySeconds: 0 }
      )
      expect(patchHidden.status).toBe(404)
      expect(patchHidden.body.error).toMatchObject({
        code: 'OF_FEATURE_DISABLED',
        feature: 'queues',
      })

      const instanceDisabled = await fixture.call('PUT', '/api/v1/system/features/queues', admin, {
        enabled: false,
        revision: 0,
      })
      expect(instanceDisabled.status, instanceDisabled.text).toBe(200)
      const enableAboveCeiling = await fixture.call(
        'PUT',
        '/api/v1/teams/team-a/features/queues',
        owner,
        { enabled: true, revision: 1 }
      )
      expect(enableAboveCeiling.status).toBe(409)
      expect(enableAboveCeiling.body.error).toMatchObject({
        code: 'OF_FEATURE_UNAVAILABLE',
        reason: { code: 'instance_off' },
      })
      const stillStored = await fixture.pool.query(
        "select enabled, revision from plane_feature_overrides where scope='team' and scope_id='team-a' and feature_id='queues'"
      )
      expect(stillStored.rows).toEqual([{ enabled: false, revision: 1 }])

      const audit = await fixture.pool.query(
        `select actor_kind, actor_id, action, resource_kind, resource_id, details
           from plane_audit_events
          where action='feature.update' and details->>'scope'='team'
          order by id`
      )
      expect(audit.rowCount).toBe(1)
      expect(audit.rows[0]).toMatchObject({
        actor_kind: 'member',
        actor_id: 'team-owner',
        resource_kind: 'feature',
        resource_id: 'queues',
      })
      expect(audit.rows[0].details).toEqual({
        scope: 'team',
        scopeId: 'team-a',
        from: null,
        to: false,
        stage: 'stable',
      })
    })
  }, 90000)

  it('filters cell-wide primitive reads per team without hiding other teams rows', async () => {
    await withPlane(async (fixture) => {
      await insertCell(fixture.pool, {})
      await insertTeam(fixture.pool, 'team-a')
      await insertTeam(fixture.pool, 'team-b')
      for (const team of ['team-a', 'team-b']) {
        await fixture.pool.query(
          'insert into plane_workers(id, team_id, cluster_id, name) values($1,$2,$3,$4)',
          [`${team}:worker`, team, 'cell-a', 'worker']
        )
        await fixture.pool.query(
          'insert into plane_queues(queue_id, team_id, cluster_id, name) values($1,$2,$3,$4)',
          [`queue-${team}`, team, 'cell-a', 'jobs']
        )
        await fixture.pool.query(
          `insert into plane_hyperdrives(hyperdrive_id, team_id, cluster_id, name, origin)
           values($1,$2,$3,$4,$5)`,
          [
            `hyperdrive-${team}`,
            team,
            'cell-a',
            'pg',
            'postgres://user:password@db.example.com:5432/app',
          ]
        )
        await fixture.pool.query(
          `insert into plane_do_classes(worker_id, class_name, unique_key)
           values($1,$2,$3)`,
          [`${team}:worker`, 'Counter', `do-${team}`]
        )
        await fixture.pool.query(
          `insert into plane_workflows(workflow_id, worker_id, team_id, cluster_id, name, class_name)
           values($1,$2,$3,$4,$5,$6)`,
          [`workflow-${team}`, `${team}:worker`, team, 'cell-a', 'flow', 'Flow']
        )
        await fixture.pool.query(
          `insert into plane_d1_databases(database_id, team_id, cluster_id, name)
           values($1,$2,$3,$4)`,
          [`d1${team === 'team-a' ? 'a'.repeat(24) : 'b'.repeat(24)}`, team, 'cell-a', 'db']
        )
        await fixture.pool.query(
          `insert into plane_r2_buckets(bucket_name, bucket_id, team_id, cluster_id)
           values($1,$2,$3,$4)`,
          [`bucket-${team}`, `r2-${team}`, team, 'cell-a']
        )
      }

      for (const feature of [
        'queues',
        'hyperdrive',
        'durableObjects',
        'workflows',
        'r2PublicAccess',
        'd1TimeTravel',
      ]) {
        const disabled = await fixture.call(
          'PUT',
          `/api/v1/teams/team-a/features/${feature}`,
          admin,
          { enabled: false, revision: 0 }
        )
        expect(disabled.status, `${feature}: ${disabled.text}`).toBe(200)
      }

      const queues = await fixture.call('GET', '/api/v1/cells/cell-a/queues', admin)
      expect(queues.status, queues.text).toBe(200)
      expect(queues.body.data.queues.map((row: any) => row.team_id)).toEqual(['team-b'])

      const hyperdrives = await fixture.call('GET', '/api/v1/cells/cell-a/hyperdrive', admin)
      expect(hyperdrives.status, hyperdrives.text).toBe(200)
      expect(hyperdrives.body.data.hyperdrives.map((row: any) => row.team_id)).toEqual(['team-b'])

      const classes = await fixture.call(
        'GET',
        '/api/v1/cells/cell-a/durable-object-classes',
        admin
      )
      expect(classes.status, classes.text).toBe(200)
      expect(classes.body.data.classes.map((row: any) => row.teamId)).toEqual(['team-b'])

      const doStats = await fixture.call(
        'GET',
        '/api/v1/cells/cell-a/durable-objects/Counter/stats',
        admin
      )
      expect(doStats.status, doStats.text).toBe(200)
      expect(doStats.body.data.declarations).toEqual([{ workerId: 'team-b:worker', active: false }])

      const doInstances = await fixture.call(
        'GET',
        '/api/v1/cells/cell-a/durable-objects/Counter/instances',
        admin
      )
      expect(doInstances.status, doInstances.text).toBe(200)

      const workflowInstances = await fixture.call(
        'GET',
        '/api/v1/cells/cell-a/workflows/flow/instances',
        admin
      )
      expect(workflowInstances.status, workflowInstances.text).toBe(200)

      const hiddenWorkflow = await fixture.call(
        'GET',
        '/api/v1/cells/cell-a/workflows/flow/instances?workerId=team-a%3Aworker',
        admin
      )
      expect(hiddenWorkflow.status).toBe(404)
      expect(hiddenWorkflow.body.error).toMatchObject({
        code: 'OF_FEATURE_DISABLED',
        feature: 'workflows',
      })

      const hiddenD1 = await fixture.call(
        'POST',
        `/api/v1/cells/cell-a/d1/databases/d1${'a'.repeat(24)}/time-travel`,
        admin,
        { atMs: 1, dryRun: true }
      )
      expect(hiddenD1.status).toBe(404)
      expect(hiddenD1.body.error).toMatchObject({
        code: 'OF_FEATURE_DISABLED',
        feature: 'd1TimeTravel',
      })
      const visibleD1 = await fixture.call(
        'POST',
        `/api/v1/cells/cell-a/d1/databases/d1${'b'.repeat(24)}/time-travel`,
        admin,
        { atMs: 1, dryRun: true }
      )
      expect(visibleD1.body?.error?.code).not.toBe('OF_FEATURE_DISABLED')

      const hiddenR2 = await fixture.call(
        'PUT',
        '/api/v1/cells/cell-a/r2/buckets/bucket-team-a/public-access',
        admin,
        { enabled: false }
      )
      expect(hiddenR2.status).toBe(404)
      expect(hiddenR2.body.error).toMatchObject({
        code: 'OF_FEATURE_DISABLED',
        feature: 'r2PublicAccess',
      })
      const visibleR2 = await fixture.call(
        'PUT',
        '/api/v1/cells/cell-a/r2/buckets/bucket-team-b/public-access',
        admin,
        {}
      )
      expect(visibleR2.body?.error?.code).not.toBe('OF_FEATURE_DISABLED')
    })
  }, 90000)

  it('keeps team feature governance to team-scoped features and cleans rows up with the team', async () => {
    await withPlane(async (fixture) => {
      await insertTeam(fixture.pool, 'team-a')
      const notTeamScoped = await fixture.call('PUT', '/api/v1/teams/team-a/features/apps', admin, {
        enabled: false,
        revision: 0,
      })
      expect(notTeamScoped.status).toBe(404)
      const unknown = await fixture.call(
        'PUT',
        '/api/v1/teams/team-a/features/not-a-feature',
        admin,
        {
          enabled: false,
          revision: 0,
        }
      )
      expect(unknown.status).toBe(404)

      const disabled = await fixture.call('PUT', '/api/v1/teams/team-a/features/queues', admin, {
        enabled: false,
        revision: 0,
      })
      expect(disabled.status, disabled.text).toBe(200)
      const beforeDelete = await fixture.pool.query(
        "select count(*)::int as count from plane_feature_overrides where scope='team' and scope_id='team-a'"
      )
      expect(beforeDelete.rows[0].count).toBe(1)
      const deleted = await fixture.call('DELETE', '/api/v1/teams/team-a', admin)
      expect(deleted.status, deleted.text).toBe(200)
      const afterDelete = await fixture.pool.query(
        "select count(*)::int as count from plane_feature_overrides where scope='team' and scope_id='team-a'"
      )
      expect(afterDelete.rows[0].count).toBe(0)

      await insertTeam(fixture.pool, 'team-a')
      const recreated = await fixture.call('GET', '/api/v1/teams/team-a/features', admin)
      expect(recreated.status, recreated.text).toBe(200)
      expect(
        recreated.body.data.features.find((feature: any) => feature.id === 'queues')
      ).toMatchObject({ status: 'on', overridden: false, revision: 0 })
    })
  }, 90000)
})
