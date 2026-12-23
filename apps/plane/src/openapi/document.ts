import type { Hono } from 'hono'
import { z } from 'zod'
import { staticScopeRequirement } from '../admin/apiKeys.js'
import { operationId, summaryFor, tagsFor } from '../mcp/catalog.js'
import { OPENAPI_EXCLUDED_EXTENSION, mcpOperationDecision } from '../mcp/access.js'
import {
  GET_PAGINATION_DECISIONS,
  paginationDecisionErrors,
  type PaginationDecision,
} from './pagination.js'
import { components, contracts, type OperationContract } from './registry.js'

/**
 * OpenAPI 3.1 description of the `/api/v1` management API, generated from the
 * live Hono route table plus the typed contracts in `registry.ts` and its
 * per-domain modules.
 *
 * Every registered `/api/v1` operation is emitted unless it is listed in
 * `OPENAPI_EXCLUSIONS`; a route cannot exist without either appearing in the
 * spec or being excluded on purpose (enforced by `openapi.unit.test.ts`).
 * Each operation's `x-openflare-scope` comes from `staticScopeRequirement`,
 * the same classifier `authorizeApiKey` enforces at request time.
 */

type Json = Record<string, unknown>

export const OPENAPI_VERSION = '3.1.0'
export const OPENAPI_PATH = '/api/v1/openapi.json'

/** Registered `/api/v1` routes deliberately left out of the spec. */
export const OPENAPI_EXCLUSIONS: ReadonlyArray<{
  method: string
  /** Hono route path; a trailing `*` matches the prefix. */
  path: string
  reason: string
}> = [
  {
    method: 'DELETE',
    path: '/api/v1/cli-auth/pending',
    reason:
      'Incident-response bulk revocation for interactive `of login` handshakes; approve and exchange are documented separately.',
  },
  {
    method: 'GET',
    path: '/api/v1/cells/:cellId/render-inputs',
    reason: 'Cell-controller render inputs carrying decrypted tenant secrets.',
  },
  {
    method: 'GET',
    path: '/api/v1/cells/:cellId/certificates',
    reason:
      'Cell-side imported-certificate material (including private keys) for the trusted tls-materializer.',
  },
]

const METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'] as const

export function isExcluded(method: string, path: string): boolean {
  return OPENAPI_EXCLUSIONS.some(
    (e) =>
      (e.method === '*' || e.method === method) &&
      (e.path.endsWith('*') ? path.startsWith(e.path.slice(0, -1)) : e.path === path)
  )
}

/** The `/api/v1` operations Hono will dispatch, as `METHOD path` keys. */
export function managementRoutes(app: Hono): Array<{ method: string; path: string }> {
  const seen = new Set<string>()
  const out: Array<{ method: string; path: string }> = []
  for (const { method, path } of app.routes) {
    if (!(METHODS as readonly string[]).includes(method)) continue
    if (!path.startsWith('/api/v1/') || path.includes('*')) continue
    const key = `${method} ${path}`
    if (seen.has(key)) continue
    seen.add(key)
    out.push({ method, path })
  }
  return out
}

const openApiPath = (path: string) => path.replace(/:([A-Za-z0-9_]+)/g, '{$1}')

const shapeOf = (path: string) =>
  path
    .split('/')
    .filter(Boolean)
    .map((s) => (s.startsWith(':') ? ':' : s))

/** Strip JSON-Schema noise and move `$defs` into `components.schemas`. */
function toSchema(schema: z.ZodType, io: 'input' | 'output', defs: Record<string, Json>): Json {
  const raw = z.toJSONSchema(schema, {
    target: 'draft-2020-12',
    io,
    unrepresentable: 'any',
    metadata: components,
  }) as Json
  const { $defs, ...root } = raw as Json & { $defs?: Record<string, Json> }
  for (const [id, def] of Object.entries($defs ?? {})) defs[id] = clean(def) as Json
  return clean(root) as Json
}

function clean(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(clean)
  if (!value || typeof value !== 'object') return value
  const out: Json = {}
  for (const [k, v] of Object.entries(value as Json)) {
    if (k === '$schema' || k === '$id') continue
    // Loose objects: an empty `additionalProperties` schema is the default.
    if (k === 'additionalProperties' && v && typeof v === 'object' && !Object.keys(v).length)
      continue
    if (k === '$ref' && typeof v === 'string') {
      out[k] = v.replace(/^#\/\$defs\//, '#/components/schemas/')
      continue
    }
    out[k] = clean(v)
  }
  return out
}

function envelope(data: Json): Json {
  return {
    type: 'object',
    properties: { data },
    required: ['data'],
  }
}

function pathParameters(path: string): Json[] {
  return [...path.matchAll(/:([A-Za-z0-9_]+)/g)].map(([, name]) => ({
    name,
    in: 'path',
    required: true,
    schema: { type: 'string' },
  }))
}

function queryParameters(contract: OperationContract, defs: Record<string, Json>): Json[] {
  if (!contract.query) return []
  const schema = toSchema(contract.query, 'input', defs) as {
    properties?: Record<string, Json>
    required?: string[]
  }
  return Object.entries(schema.properties ?? {}).map(([name, property]) => {
    const { description, ...rest } = property
    return {
      name,
      in: 'query',
      required: schema.required?.includes(name) ?? false,
      ...(description ? { description } : {}),
      schema: rest,
    }
  })
}

function scopeExtensions(method: string, path: string): Json {
  // `/api/v1/api-keys*` additionally sits behind a master-token middleware.
  const requirement = path.startsWith('/api/v1/api-keys')
    ? ({ type: 'none' } as const)
    : staticScopeRequirement(method, shapeOf(path))
  switch (requirement.type) {
    case 'anyOf':
      return { check: 'scope', scopes: [...requirement.scopes] }
    case 'deferred':
      return { check: 'deferred', scopes: [...requirement.admission] }
    case 'op-lookup':
    case 'op-unknown':
      return { check: 'op-kind', scopes: [] }
    case 'open':
      return { check: 'any-key', scopes: [] }
    case 'none':
      return { check: 'master-only', scopes: [] }
  }
}

function paginationExtension(decision: PaginationDecision): Json {
  if (decision.kind !== 'capped') return { kind: decision.kind }
  return { kind: decision.kind, cap: decision.cap, signal: decision.signal }
}

function operation(method: string, path: string, defs: Record<string, Json>): Json {
  const contract = contracts[`${method} ${path}`]
  const pagination = method === 'GET' ? GET_PAGINATION_DECISIONS[`${method} ${path}`] : undefined
  const mcpDecision = mcpOperationDecision(method, path)
  const scope = scopeExtensions(method, path) as { check: string; scopes: string[] }
  const isPublic = contract?.public === true
  const masterOnly = !isPublic && scope.check === 'master-only'
  const parameters = [...pathParameters(path), ...(contract ? queryParameters(contract, defs) : [])]
  const status = String(contract?.status ?? 200)
  if (contract && (contract.response === undefined) === (contract.opaque === undefined)) {
    throw new Error(`contract ${method} ${path} must define exactly one of response or opaque`)
  }
  const success = !contract
    ? { $ref: '#/components/responses/Untyped' }
    : contract.opaque
      ? {
          description: contract.opaque.description,
          ...(contract.opaque.contentType
            ? {
                content: {
                  [contract.opaque.contentType]: {
                    schema:
                      contract.opaque.contentType === 'application/json'
                        ? { type: 'object' }
                        : { type: 'string', format: 'binary' },
                  },
                },
              }
            : {}),
        }
      : {
          description: 'Success',
          content: {
            'application/json': {
              schema: envelope(toSchema(contract.response!, 'output', defs)),
            },
          },
        }
  const responses: Json = { [status]: success }
  for (const also of contract?.alsoStatus ?? []) responses[String(also)] = success
  responses.default = { $ref: '#/components/responses/Error' }

  return {
    operationId: operationId(method, path),
    summary: contract?.summary ?? summaryFor(method, path),
    ...(contract?.description ? { description: contract.description } : {}),
    ...(contract?.deprecated ? { deprecated: true } : {}),
    tags: tagsFor(path),
    ...(parameters.length ? { parameters } : {}),
    ...(contract?.body
      ? {
          requestBody: {
            required: !contract.bodyOptional,
            content: {
              'application/json': { schema: toSchema(contract.body, 'input', defs) },
            },
          },
        }
      : contract?.rawBody
        ? {
            requestBody: {
              required: true,
              content: {
                [contract.rawBody.contentType]: {
                  schema: {
                    type: 'string',
                    format: 'binary',
                    ...(contract.rawBody.description
                      ? { description: contract.rawBody.description }
                      : {}),
                  },
                },
              },
            },
          }
        : {}),
    responses,
    security: isPublic
      ? []
      : masterOnly
        ? [{ adminToken: [] }]
        : [{ adminToken: [] }, { apiKey: scope.scopes }],
    'x-openflare-scope': scope.scopes,
    'x-openflare-scope-check': scope.check,
    ...(masterOnly ? { 'x-openflare-master-only': true } : {}),
    'x-openflare-typed': Boolean(contract),
    ...(pagination ? { 'x-openflare-pagination': paginationExtension(pagination) } : {}),
    ...(mcpDecision ? { 'x-mcp': mcpDecision.available } : {}),
  }
}

function sortKeys<T>(record: Record<string, T>): Record<string, T> {
  return Object.fromEntries(Object.entries(record).sort(([a], [b]) => a.localeCompare(b)))
}

export interface OpenApiDocument extends Json {
  openapi: string
  paths: Record<string, Record<string, Json>>
}

export function buildOpenApiDocument(
  app: Hono,
  options: {
    includeExcluded?: boolean
    /** Dynamic visibility filter (for example feature state). Registration
     * completeness is still validated against the full route table; this only
     * decides which registered operations are emitted. */
    visibleRoute?: (method: string, path: string) => boolean
  } = {}
): OpenApiDocument {
  const defs: Record<string, Json> = {}
  const paths: Record<string, Record<string, Json>> = {}
  const tags = new Set<string>()
  const allRoutes = managementRoutes(app)
  const paginationErrors = paginationDecisionErrors(allRoutes)
  if (paginationErrors.length) throw new Error(paginationErrors.join('\n'))
  const registeredRoutes = allRoutes.filter(
    (r) => options.includeExcluded === true || !isExcluded(r.method, r.path)
  )
  const routes = registeredRoutes
    .filter((r) => options.visibleRoute?.(r.method, r.path) !== false)
    .sort((a, b) => a.path.localeCompare(b.path) || a.method.localeCompare(b.method))
  for (const { method, path } of routes) {
    const op = operation(method, path, defs)
    // Only the runtime (`includeExcluded`) document carries excluded routes;
    // MCP treats them as denied unless they hold an explicit `x-mcp: true`.
    if (isExcluded(method, path)) op[OPENAPI_EXCLUDED_EXTENSION] = true
    for (const tag of op.tags as string[]) tags.add(tag)
    ;(paths[openApiPath(path)] ??= {})[method.toLowerCase()] = op
  }
  for (const key of Object.keys(contracts)) {
    const [method, path] = key.split(' ') as [string, string]
    if (!registeredRoutes.some((r) => r.method === method && r.path === path))
      throw new Error(`OpenAPI contract for unregistered route: ${key}`)
  }
  return {
    openapi: OPENAPI_VERSION,
    info: {
      title: 'OpenFlare management API',
      version: 'v1',
      description: [
        'The `/api/v1` management API of the OpenFlare reference plane. Generated from the',
        'registered routes by `pnpm sync:openapi`; prose reference: docs/management-api.md.',
        '',
        'Every success response is `{"data": ...}`; failures are',
        '`{"data": null, "error": {"code", "message"}, "errorId"}`. Operations marked',
        '`x-openflare-typed: false` document path, auth and scope only.',
        '',
        '`x-openflare-scope` lists the API-key scopes of which any one admits the call',
        '(`*` grants all). `x-openflare-scope-check` says how they are applied:',
        '`scope` (any listed scope), `deferred` (a listed scope admits the request,',
        'then the exact scope is checked per operation kind), `op-kind` (the scope',
        'implied by the stored operation kind), `any-key` (any valid API key) and',
        '`master-only` (API keys are refused; also flagged `x-openflare-master-only`).',
        'Console member credentials (`ofm_`) and per-worker tokens (`ofw_`) reach',
        'narrower, separately documented subsets. A member credential is refused',
        '(403 OF_MEMBER_CREDENTIAL_REQUIRES_SESSION) once the member has a second',
        'factor; it then only signs in to the console.',
        '',
        'Step-up: when the step-up policy protects the matched operation and the caller is a',
        'console session (or a member credential), a request without a recent second-factor',
        'confirmation is refused with 403 OF_STEP_UP_REQUIRED, whose error also carries',
        '`action`, `label`, `methods`, `mode` and `resource`; confirm with',
        '`POST /api/v1/auth/verify` (`purpose: "step_up"`) and retry, sending the returned',
        'token as `x-openflare-step-up` in `always` mode. The master token, API keys and',
        'worker tokens are not asked (GET /api/v1/auth/step-up/actions lists the actions).',
        '',
        'Operations owned by an explicitly disabled optional feature are omitted from the',
        'runtime document and answer 404 OF_FEATURE_DISABLED until the feature is re-enabled.',
        '',
        'Every GET operation in this document carries `x-openflare-pagination` (`kind`: single,',
        'complete, cursor, page, stream or capped; capped operations also report `cap` and',
        '`signal`). See the Pagination section of docs/management-api.md for the collection contract.',
      ].join('\n'),
    },
    tags: [...tags].sort().map((name) => ({ name })),
    paths: sortKeys(paths),
    components: {
      securitySchemes: {
        adminToken: {
          type: 'http',
          scheme: 'bearer',
          description: 'The master `PLANE_ADMIN_TOKEN`. Grants every operation.',
        },
        apiKey: {
          type: 'http',
          scheme: 'bearer',
          bearerFormat: 'ofk_<48 hex>',
          description:
            'A scoped operator API key minted by `POST /api/v1/api-keys`. The scopes listed on each operation are alternatives.',
        },
      },
      responses: {
        Untyped: {
          description: 'Success; the payload is not described by this document yet.',
          content: {
            'application/json': {
              schema: { type: 'object', properties: { data: {} }, required: ['data'] },
            },
          },
        },
        Error: {
          description: 'Typed failure',
          content: {
            'application/json': { schema: { $ref: '#/components/schemas/Error' } },
          },
        },
      },
      schemas: sortKeys({
        ...defs,
        Error: {
          type: 'object',
          properties: {
            data: { type: 'null' },
            error: {
              type: 'object',
              properties: {
                code: { type: 'string' },
                message: { type: 'string' },
                feature: {
                  type: 'string',
                  description: 'OF_FEATURE_DISABLED: the disabled feature id.',
                },
                action: {
                  type: 'string',
                  description: 'OF_STEP_UP_REQUIRED: the step-up action id to confirm.',
                },
                label: { type: 'string', description: 'OF_STEP_UP_REQUIRED: its label.' },
                methods: {
                  type: 'array',
                  items: { type: 'string', enum: ['passkey', 'totp', 'recovery'] },
                  description:
                    'OF_STEP_UP_REQUIRED: the factors the caller can confirm with, in order; empty when this credential cannot step up.',
                },
                mode: { type: 'string', enum: ['grace', 'always'] },
                resource: {
                  type: 'string',
                  description: 'OF_STEP_UP_REQUIRED: the resource path the step-up must name.',
                },
                missing: {
                  type: 'array',
                  items: { type: 'string' },
                  description:
                    'OF_CELL_CAPABILITY_MISSING: the required cell capability keys the target cell does not report.',
                },
                cellId: {
                  type: 'string',
                  description: 'OF_CELL_CAPABILITY_MISSING: the target cell identity.',
                },
              },
              required: ['code', 'message'],
            },
            errorId: {
              type: 'string',
              pattern: '^err_[0-9a-f]{24}$',
              description:
                'Stable identifier of the structured plane error report for this response.',
            },
          },
          required: ['data', 'error', 'errorId'],
        },
      }),
    },
  }
}

/** Canonical serialization, shared by the CLI and the drift check. */
export function serializeOpenApiDocument(doc: OpenApiDocument): string {
  return JSON.stringify(doc, null, 2) + '\n'
}
