import { readFileSync } from 'node:fs'
import { Hono } from 'hono'
import { describe, expect, it } from 'vitest'
import { createAdminApp } from './admin/index.js'
import {
  OPENAPI_EXCLUSIONS,
  OPENAPI_PATH,
  buildOpenApiDocument,
  isExcluded,
  managementRoutes,
  serializeOpenApiDocument,
} from './openapi/document.js'
import { GET_PAGINATION_DECISIONS, paginationDecisionErrors } from './openapi/pagination.js'
import { contracts } from './openapi/registry.js'
import { containersContracts } from './openapi/contracts/containers.js'
import { gitContracts } from './openapi/contracts/git.js'
import { identityContracts } from './openapi/contracts/identity.js'
import { platformContracts } from './openapi/contracts/platform.js'
import { storageContracts } from './openapi/contracts/storage.js'
import { workersContracts } from './openapi/contracts/workers.js'
import {
  MCP_OPERATION_DECISIONS,
  OPENAPI_EXCLUDED_EXTENSION,
  missingMcpDecisions,
  requiresExplicitMcpDecision,
} from './mcp/access.js'
import type { OpenApiDocument } from './openapi/document.js'

const ADMIN = 'openapi-unit-admin-token-0123456789'
const app = createAdminApp({
  pool: {} as never,
  adminToken: ADMIN,
  secrets: { encrypt: (v: string) => v, decrypt: (v: string) => v },
} as never)
const doc = buildOpenApiDocument(app)
const toOpenApi = (path: string) => path.replace(/:([A-Za-z0-9_]+)/g, '{$1}')
const op = (method: string, path: string) =>
  doc.paths[toOpenApi(path)]?.[method.toLowerCase()] as Record<string, unknown> | undefined

describe('OpenAPI management spec', () => {
  it('documents every /api/v1 route unless it is explicitly excluded', () => {
    const routes = managementRoutes(app)
    expect(routes.length).toBeGreaterThan(200)
    const undocumented = routes.filter(
      (r) => !isExcluded(r.method, r.path) && !op(r.method, r.path)
    )
    expect(undocumented).toEqual([])
    // Exclusions must keep matching something, or they are dead allow-list entries.
    for (const exclusion of OPENAPI_EXCLUSIONS) {
      const matched = routes.filter((r) =>
        isExcluded(exclusion.method === '*' ? r.method : exclusion.method, r.path)
      )
      expect(matched.length, exclusion.path).toBeGreaterThan(0)
      expect(exclusion.reason.length).toBeGreaterThan(10)
    }
    for (const r of routes.filter((route) => isExcluded(route.method, route.path)))
      expect(op(r.method, r.path)).toBeUndefined()
  })

  it('requires a pagination decision for every GET operation', () => {
    const routes = managementRoutes(app)
    expect(paginationDecisionErrors(routes)).toEqual([])
    const missing = paginationDecisionErrors([
      ...routes,
      { method: 'GET', path: '/api/v1/widgets' },
    ])
    expect(missing).toEqual(['GET route has no pagination decision: GET /api/v1/widgets'])
    const dropped = '/api/v1/api-keys'
    const stale = paginationDecisionErrors(
      routes.filter((route) => !(route.method === 'GET' && route.path === dropped))
    )
    expect(stale).toContain(`pagination decision names an unregistered GET route: GET ${dropped}`)
    const runtimeDocument = buildOpenApiDocument(app, { includeExcluded: true })
    for (const route of routes.filter((route) => route.method === 'GET')) {
      const decision = GET_PAGINATION_DECISIONS[`GET ${route.path}`]
      expect(decision, route.path).toBeDefined()
      const runtimeOp = runtimeDocument.paths[toOpenApi(route.path)]?.get
      expect(runtimeOp?.['x-openflare-pagination'], route.path).toMatchObject({
        kind: decision!.kind,
      })
    }
    const synthetic = new Hono()
    synthetic.get('/api/v1/widgets', (c) => c.text('ok'))
    expect(() => buildOpenApiDocument(synthetic)).toThrow(
      'GET route has no pagination decision: GET /api/v1/widgets'
    )
  })

  it('never describes internal or runner surfaces', () => {
    for (const path of Object.keys(doc.paths)) {
      expect(path.startsWith('/api/v1/')).toBe(true)
      expect(path).not.toMatch(/^\/api\/internal|render-inputs/)
      expect(path).not.toBe('/api/v1/cli-auth/pending')
    }
  })

  it('requires an explicit x-mcp decision for master-only, excluded and sensitive-looking routes', () => {
    const routes = managementRoutes(app)
    const keys = new Set(routes.map((route) => `${route.method} ${route.path}`))
    const runtimeDocument = buildOpenApiDocument(app, { includeExcluded: true })
    expect(missingMcpDecisions(runtimeDocument)).toEqual([])
    for (const key of Object.keys(MCP_OPERATION_DECISIONS)) {
      expect(keys.has(key), `decision for unregistered route: ${key}`).toBe(true)
    }
    // Every excluded route is marked in the runtime document only.
    for (const route of routes.filter((r) => isExcluded(r.method, r.path))) {
      const runtimeOperation = runtimeDocument.paths[toOpenApi(route.path)]?.[
        route.method.toLowerCase()
      ] as Record<string, unknown> | undefined
      expect(runtimeOperation?.[OPENAPI_EXCLUDED_EXTENSION], route.path).toBe(true)
    }
    expect(JSON.stringify(doc)).not.toContain(OPENAPI_EXCLUDED_EXTENSION)
  })

  it('flags an undeclared sensitive, master-only or excluded operation', () => {
    const operation = (extra: Record<string, unknown>) => ({
      'x-openflare-scope-check': 'scope',
      ...extra,
    })
    const synthetic: OpenApiDocument = {
      openapi: '3.1.0',
      paths: {
        '/api/v1/widgets': { get: operation({}) },
        '/api/v1/widgets/{id}/purge': {
          post: operation({ 'x-openflare-scope-check': 'master-only' }),
        },
        '/api/v1/internal-feed': { get: operation({ [OPENAPI_EXCLUDED_EXTENSION]: true }) },
        '/api/v1/sso/providers': { post: operation({}) },
        '/api/v1/widgets/{id}/signing-keys': { post: operation({}) },
        '/api/v1/widgets/{id}/archive/download': { get: operation({}) },
        '/api/v1/teams/{teamId}/oidcClients': { put: operation({}) },
        '/api/v1/widgets/{id}/reviewed': {
          post: operation({ 'x-openflare-scope-check': 'master-only', 'x-mcp': true }),
        },
      },
    }
    expect(missingMcpDecisions(synthetic)).toEqual([
      'GET /api/v1/internal-feed',
      'GET /api/v1/widgets/:id/archive/download',
      'POST /api/v1/sso/providers',
      'POST /api/v1/widgets/:id/purge',
      'POST /api/v1/widgets/:id/signing-keys',
      'PUT /api/v1/teams/:teamId/oidcClients',
    ])
  })

  it('matches credential-looking segments by substring and key-material suffix', () => {
    for (const path of [
      '/api/v1/oauth-clients',
      '/api/v1/mcp-settings',
      '/api/v1/teams/:teamId/sessions',
      '/api/v1/teams/:teamId/login-policy',
      '/api/v1/passkeys',
      '/api/v1/saml/metadata',
      '/api/v1/grants',
      '/api/v1/things/:id/rotate-now',
      '/api/v1/things/:id/reveal',
      '/api/v1/enrollments',
      '/api/v1/bootstrap',
      '/api/v1/backups',
      '/api/v1/things/:id/download',
      '/api/v1/invitations',
      '/api/v1/ssh-keys',
      '/api/v1/signing-key',
      '/api/v1/things/:tokenId',
    ])
      expect(requiresExplicitMcpDecision(path), path).toBe(true)
    for (const path of [
      '/api/v1/cells',
      '/api/v1/cells/:cellId/teams/:teamId/workers/:name/vars/:key',
      '/api/v1/teams/:teamId/projects',
    ])
      expect(requiresExplicitMcpDecision(path), path).toBe(false)
  })

  it('publishes MCP availability metadata and keeps hidden credential routes in the runtime document', () => {
    expect(op('POST', '/api/v1/api-keys')).toMatchObject({ 'x-mcp': false })
    expect(op('POST', '/api/v1/auth/sign-in')).toMatchObject({ 'x-mcp': false })
    expect(op('POST', '/api/v1/cells/:cellId/token')).toMatchObject({ 'x-mcp': false })
    // Backup history rows presign bearer download URLs: an export surface,
    // not bookkeeping.
    expect(op('GET', '/api/v1/backups/volumes/:volumeId/history')).toMatchObject({
      'x-mcp': false,
    })
    // The container preview link decrypts the access token into accessUrl —
    // the same persistent-secret refusal as its Worker sibling.
    expect(
      op(
        'POST',
        '/api/v1/cells/:cellId/teams/:teamId/containers/:name/git-deploy/previews/:previewId/link'
      )
    ).toMatchObject({ 'x-mcp': false })
    expect(
      op('PUT', '/api/v1/cells/:cellId/teams/:teamId/workers/:name/secrets/:key')
    ).toMatchObject({ 'x-mcp': true })
    expect(op('POST', '/api/v1/cli-auth/exchange')).toMatchObject({
      'x-mcp': false,
      'x-openflare-typed': true,
      security: [],
    })

    const runtimeDocument = buildOpenApiDocument(app, { includeExcluded: true })
    const template = (path: string) => path.replace(/:([A-Za-z0-9_]+)/g, '{$1}')
    for (const path of ['/api/v1/cli-auth/pending', '/api/v1/cells/:cellId/render-inputs']) {
      const converted = template(path)
      const operation =
        runtimeDocument.paths[converted]?.post ??
        runtimeDocument.paths[converted]?.get ??
        runtimeDocument.paths[converted]?.delete
      expect(operation, path).toMatchObject({ 'x-mcp': false })
    }
  })

  it('derives x-openflare-scope from the API-key authorizer', () => {
    expect(op('POST', '/api/v1/teams')).toMatchObject({
      'x-openflare-scope': ['teams:write'],
      'x-openflare-scope-check': 'scope',
      security: [{ adminToken: [] }, { apiKey: ['teams:write'] }],
    })
    expect(op('GET', '/api/v1/cells/:cellId/workers')).toMatchObject({
      'x-openflare-scope': ['workers:read'],
    })
    for (const path of [
      '/api/v1/cells/:cellId/teams/:teamId/app-catalog',
      '/api/v1/cells/:cellId/teams/:teamId/app-catalog/:templateId',
    ])
      expect(op('GET', path), `GET ${path}`).toMatchObject({
        'x-openflare-scope': ['containers:read', 'containers:write'],
      })
    for (const method of ['GET', 'POST'])
      expect(op(method, '/api/v1/api-keys')).toMatchObject({
        'x-openflare-scope': [],
        'x-openflare-scope-check': 'master-only',
        'x-openflare-master-only': true,
        security: [{ adminToken: [] }],
      })
    // Credential-issuing routes never admit an API key, not even `*`.
    const worker = '/api/v1/cells/:cellId/teams/:teamId/workers/:name'
    for (const [method, path] of [
      ['POST', '/api/v1/cells/:cellId/token'],
      ['GET', '/api/v1/edge/tokens'],
      ['POST', '/api/v1/edge/tokens'],
      ['DELETE', '/api/v1/edge/tokens/:tokenHash'],
      ['GET', worker + '/api-tokens'],
      ['POST', worker + '/api-tokens'],
      ['DELETE', worker + '/api-tokens/:tokenId'],
    ] as const)
      expect(op(method, path), `${method} ${path}`).toMatchObject({
        'x-openflare-scope': [],
        'x-openflare-scope-check': 'master-only',
        'x-openflare-master-only': true,
        security: [{ adminToken: [] }],
      })
    // Secrets stored for a team are consumed by that team's Workers, so team
    // management scopes never reach the secrets-store routes.
    const secrets = '/api/v1/cells/:cellId/teams/:teamId/secrets-store'
    for (const [method, path] of [
      ['GET', secrets],
      ['GET', `${secrets}/:storeId/:secretName/references`],
      ['PUT', `${secrets}/:storeId/:secretName`],
      ['DELETE', `${secrets}/:storeId/:secretName`],
    ] as const)
      expect(op(method, path), `${method} ${path}`).toMatchObject({
        'x-openflare-scope': [],
        'x-openflare-scope-check': 'master-only',
        'x-openflare-master-only': true,
        security: [{ adminToken: [] }],
      })
    // Flagship apps are feature-flag configuration consumed by a team's
    // Workers, so they carry their own scope rather than inheriting the
    // containing `teams` segment.
    const flagship = '/api/v1/cells/:cellId/teams/:teamId/flagship/apps'
    expect(op('GET', flagship)).toMatchObject({
      'x-openflare-scope': ['flagship:read'],
      'x-openflare-scope-check': 'scope',
      security: [{ adminToken: [] }, { apiKey: ['flagship:read'] }],
    })
    for (const method of ['PUT', 'DELETE']) {
      expect(op(method, `${flagship}/:appId`), `${method} flagship app`).toMatchObject({
        'x-openflare-scope': ['flagship:write'],
        'x-openflare-scope-check': 'scope',
        security: [{ adminToken: [] }, { apiKey: ['flagship:write'] }],
      })
    }
    expect(op('GET', '/api/v1/identity')).toMatchObject({ 'x-openflare-scope-check': 'any-key' })
    expect(op('GET', OPENAPI_PATH)).toMatchObject({ 'x-openflare-scope-check': 'any-key' })
    expect(op('GET', '/api/v1/cells/:cellId/ops/:id')).toMatchObject({
      'x-openflare-scope-check': 'op-kind',
    })
    const masterOnly = Object.values(doc.paths)
      .flatMap((item) => Object.values(item))
      .filter((operation) => operation['x-openflare-master-only'])
    expect(masterOnly.length).toBeGreaterThan(4)
  })

  it('publishes the classified fallout scope mappings', () => {
    expect(op('GET', '/api/v1/backup-destinations')).toMatchObject({
      'x-openflare-scope': ['backups:read'],
      'x-openflare-scope-check': 'scope',
    })
    expect(op('POST', '/api/v1/backup-destinations')).toMatchObject({
      'x-openflare-scope': ['backups:write'],
      'x-openflare-scope-check': 'scope',
    })
    expect(op('GET', '/api/v1/cron/preview')).toMatchObject({
      'x-openflare-scope': ['workers:read'],
    })
    expect(op('GET', '/api/v1/worker-compatibility')).toMatchObject({
      'x-openflare-scope': ['workers:read'],
    })
    expect(op('GET', '/api/v1/metrics/host')).toMatchObject({
      'x-openflare-scope': ['observability:read'],
    })
    expect(op('GET', '/api/v1/system/settings')).toMatchObject({
      'x-openflare-scope': ['system:read'],
    })
    expect(op('PUT', '/api/v1/system/settings')).toMatchObject({
      'x-openflare-scope': ['system:write'],
    })
    expect(op('POST', '/api/v1/maintenance/prune')).toMatchObject({
      'x-openflare-scope': ['system:write'],
    })
    expect(op('GET', '/api/v1/enrollment-info')).toMatchObject({
      'x-openflare-scope': ['system:read'],
    })
    for (const [method, path] of [
      ['GET', '/api/v1/system/advisories'],
      ['POST', '/api/v1/system/advisories/:id/dismiss'],
      ['DELETE', '/api/v1/system/advisories/:id/dismiss'],
      ['POST', '/api/v1/system/update/start'],
      ['POST', '/api/v1/system/update/channel'],
      ['POST', '/api/v1/system/update/edge-mode'],
      ['POST', '/api/v1/system/update/scale-zero'],
    ] as const) {
      expect(op(method, path), `${method} ${path}`).toMatchObject({
        'x-openflare-scope': [],
        'x-openflare-scope-check': 'master-only',
        'x-openflare-master-only': true,
      })
    }
  })

  it('composes per-domain contract modules without duplicate keys', () => {
    const modules = [
      platformContracts,
      identityContracts,
      workersContracts,
      gitContracts,
      containersContracts,
      storageContracts,
    ]
    const keys = modules.flatMap((module) => Object.keys(module))
    expect(new Set(keys).size).toBe(keys.length)
    expect(new Set(keys)).toEqual(new Set(Object.keys(contracts)))
  })

  it('types every documented operation', () => {
    const untyped = managementRoutes(app)
      .filter((route) => !isExcluded(route.method, route.path))
      .filter((route) => op(route.method, route.path)?.['x-openflare-typed'] !== true)
      .map((route) => `${route.method} ${route.path}`)
    expect(untyped).toEqual([])
  })

  it('types member rotation, installation step-up hooks and analytics datasets', () => {
    const dataSchema = (method: string, path: string) => {
      const operation = op(method, path) as
        | {
            responses?: Record<
              string,
              { content?: Record<string, { schema?: { properties?: Record<string, unknown> } }> }
            >
          }
        | undefined
      return operation?.responses?.['200']?.content?.['application/json']?.schema?.properties
        ?.data as Record<string, unknown> | undefined
    }
    expect(dataSchema('POST', '/api/v1/members/:login/rotate')).toMatchObject({
      type: 'object',
      properties: { login: { type: 'string' }, credential: { type: 'string' } },
      required: ['login', 'credential'],
    })
    for (const path of [
      '/api/v1/system/update/channel',
      '/api/v1/system/update/edge-mode',
      '/api/v1/system/update/scale-zero',
    ])
      expect(dataSchema('POST', path), path).toMatchObject({
        type: 'object',
        properties: { authorized: { type: 'boolean', const: true } },
        required: ['authorized'],
      })
    expect(dataSchema('GET', '/api/v1/cells/:cellId/analytics/datasets')).toMatchObject({
      type: 'object',
      properties: {
        datasets: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              dataset: { type: 'string' },
              workers: { type: 'array', items: { type: 'string' } },
            },
            required: ['dataset', 'workers'],
          },
        },
      },
      required: ['datasets'],
    })
  })

  it('types the stable contracts with the handlers’ own validators', () => {
    for (const key of Object.keys(contracts)) {
      const [method, path] = key.split(' ') as [string, string]
      expect(op(method, path), key).toMatchObject({ 'x-openflare-typed': true })
    }
    const create = op('POST', '/api/v1/teams') as {
      requestBody: { required: boolean; content: Record<string, { schema: unknown }> }
      responses: Record<string, unknown>
    }
    expect(create.requestBody.required).toBe(true)
    expect(create.responses['201']).toBeDefined()
    expect(create.responses.default).toEqual({ $ref: '#/components/responses/Error' })
    const components = doc.components as {
      responses: { Error: { content: { 'application/json': { schema: { $ref: string } } } } }
      schemas: Record<string, { required: string[]; properties: Record<string, unknown> }>
    }
    const errorRef = components.responses.Error.content['application/json'].schema.$ref
    expect(errorRef).toBe('#/components/schemas/Error')
    const errorBody = components.schemas['Error']!
    expect(errorBody.required).toContain('errorId')
    expect(errorBody.properties.errorId).toMatchObject({
      type: 'string',
      pattern: '^err_[0-9a-f]{24}$',
    })
    const schemas = (doc.components as { schemas: Record<string, unknown> }).schemas
    expect(Object.keys(schemas)).toEqual(expect.arrayContaining(['Team', 'Worker', 'Op']))
    // Every $ref resolves within the document.
    const refs = [...JSON.stringify(doc).matchAll(/"\$ref":"#\/components\/(\w+)\/(\w+)"/g)]
    expect(refs.length).toBeGreaterThan(0)
    for (const [, section, name] of refs)
      expect(
        (doc.components as Record<string, Record<string, unknown>>)[section!]?.[name!],
        `${section}/${name}`
      ).toBeDefined()
  })

  it('documents the build-argument/secret collision at build enqueue', () => {
    const operation = op('POST', '/api/v1/cells/:cellId/teams/:teamId/containers/:name/deployments')
    expect(operation?.description).toContain('400 OF_BUILD_ARG_SECRET_COLLISION')
    expect(operation?.description).toContain('during this enqueue')
    expect(operation?.description).toContain('build-environment write cannot perform that check')
    const save = op('PUT', '/api/v1/cells/:cellId/teams/:teamId/containers/:name/build-environment')
    expect(save?.description).toContain('does not compare names')
    expect(save?.description).toContain('when a build is enqueued')
  })

  it('types the P1 credential, volume and D1 transfer routes without exposing write-only values', () => {
    const container = '/api/v1/cells/:cellId/teams/:teamId/containers/:name'
    const schemas = (doc.components as { schemas: Record<string, unknown> }).schemas
    // Secret values are write-only: accepted in requests, absent from responses.
    const putSecret = op('PUT', `${container}/secrets/:key`) as {
      requestBody: { content: Record<string, { schema: Record<string, unknown> }> }
      responses: Record<string, { content: Record<string, { schema: unknown }> }>
    }
    expect(JSON.stringify(putSecret.requestBody)).toContain('"value"')
    expect(JSON.stringify(putSecret.requestBody)).toContain('"asFile"')
    expect(JSON.stringify(putSecret.responses)).not.toContain('"value"')
    expect(
      (op('GET', `${container}/secrets`)?.responses as Record<string, unknown>)['200']
    ).toBeDefined()
    expect(schemas).toMatchObject({
      BackupDestination: expect.anything(),
      RegistryCredential: expect.anything(),
      WorkerGitBinding: expect.anything(),
    })
    const destination = schemas['BackupDestination'] as {
      properties: Record<string, unknown>
    }
    expect(destination.properties).not.toHaveProperty('secretKey')
    const registryCredential = schemas['RegistryCredential'] as {
      properties: Record<string, unknown>
    }
    expect(registryCredential.properties).not.toHaveProperty('password')
    // The volume read carries the usage fields that motivated typing it.
    expect(JSON.stringify(op('GET', `${container}/volumes`))).toContain('usedBytes')
    expect(JSON.stringify(op('GET', `${container}/volumes`))).toContain('usedBytesAt')
    for (const [method, path] of [
      ['POST', '/api/v1/cells/:cellId/token'],
      ['PUT', '/api/v1/cells/:cellId/hyperdrive/:hyperdriveId/credential'],
      ['PUT', '/api/v1/cells/:cellId/hyperdrive/:hyperdriveId/connection'],
      ['PUT', '/api/v1/cells/:cellId/pg/:pgId/credential'],
      ['POST', '/api/v1/cells/:cellId/d1/databases/:databaseId/export'],
      ['POST', '/api/v1/cells/:cellId/d1/databases/:databaseId/import-assets'],
      ['POST', '/api/v1/cells/:cellId/d1/databases/:databaseId/exports/:opId/download-url'],
      ['PUT', '/api/v1/cells/:cellId/teams/:teamId/workers/:name/git-deploy/binding'],
      ['PUT', '/api/v1/cells/:cellId/teams/:teamId/workers/:name/git-deploy/build-environment'],
    ] as const)
      expect(op(method, path), `${method} ${path}`).toMatchObject({ 'x-openflare-typed': true })
  })

  it('has unique operationIds', () => {
    const ids = Object.values(doc.paths).flatMap((item) =>
      Object.values(item).map((operation) => operation.operationId)
    )
    expect(new Set(ids).size).toBe(ids.length)
  })

  it('matches the committed docs/openapi.json (run `pnpm sync:openapi`)', () => {
    const committed = readFileSync(new URL('../../../docs/openapi.json', import.meta.url), 'utf8')
    expect(serializeOpenApiDocument(doc) === committed).toBe(true)
  })

  it('serves the document at GET /api/v1/openapi.json behind management auth', async () => {
    const res = await app.request(OPENAPI_PATH, {
      headers: { authorization: `Bearer ${ADMIN}` },
    })
    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')).toContain('application/json')
    expect(res.headers.get('cache-control')).toBe('no-store')
    expect(await res.text()).toBe(serializeOpenApiDocument(doc))
  })
})
