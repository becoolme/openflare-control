import { readFileSync } from 'node:fs'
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
import { contracts } from './openapi/registry.js'
import {
  MCP_OPERATION_DECISIONS,
  mcpOperationDecision,
  requiresExplicitMcpDecision,
} from './mcp/access.js'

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

  it('never describes internal or runner surfaces', () => {
    for (const path of Object.keys(doc.paths)) {
      expect(path.startsWith('/api/v1/')).toBe(true)
      expect(path).not.toMatch(/^\/api\/internal|cli-auth|render-inputs/)
    }
  })

  it('requires an explicit x-mcp decision for credential and authentication-looking routes', () => {
    const routes = managementRoutes(app)
    const keys = new Set(routes.map((route) => `${route.method} ${route.path}`))
    const missing = routes.filter(
      (route) =>
        requiresExplicitMcpDecision(route.path) && !mcpOperationDecision(route.method, route.path)
    )
    expect(missing).toEqual([])
    for (const key of Object.keys(MCP_OPERATION_DECISIONS)) {
      expect(keys.has(key), `decision for unregistered route: ${key}`).toBe(true)
    }
  })

  it('publishes MCP availability metadata and keeps hidden credential routes in the runtime document', () => {
    expect(op('POST', '/api/v1/api-keys')).toMatchObject({ 'x-mcp': false })
    expect(op('POST', '/api/v1/auth/sign-in')).toMatchObject({ 'x-mcp': false })
    expect(op('POST', '/api/v1/cells/:cellId/token')).toMatchObject({ 'x-mcp': false })
    expect(
      op('PUT', '/api/v1/cells/:cellId/teams/:teamId/workers/:name/secrets/:key')
    ).toMatchObject({ 'x-mcp': true })
    expect(op('POST', '/api/v1/cli-auth/exchange')).toBeUndefined()

    const runtimeDocument = buildOpenApiDocument(app, { includeExcluded: true })
    const template = (path: string) => path.replace(/:([A-Za-z0-9_]+)/g, '{$1}')
    for (const path of ['/api/v1/cli-auth/exchange', '/api/v1/cells/:cellId/render-inputs']) {
      const converted = template(path)
      const operation =
        runtimeDocument.paths[converted]?.post ?? runtimeDocument.paths[converted]?.get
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
