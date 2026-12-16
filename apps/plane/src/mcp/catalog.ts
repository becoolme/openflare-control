import { existsSync, readFileSync } from 'node:fs'
import type { Hono } from 'hono'

export interface CatalogParameter {
  name: string
  in: 'path'
  required: true
  schema: { type: 'string' }
}

export interface CatalogOperation {
  operationId: string
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE'
  path: string
  summary: string
  tags: string[]
  parameters: CatalogParameter[]
}

export interface ManagementCatalog {
  kind: 'openflare-management-api-catalog'
  version: 1
  basePath: '/api/v1'
  operations: CatalogOperation[]
  paths: Record<string, Record<string, CatalogOperation>>
  authentication: {
    managementApi: string
    mcp: string
  }
  conventions: {
    successEnvelope: string
    errorEnvelope: string
    identifiers: Record<string, string>
  }
  documentation: {
    source: 'docs/management-api.md'
    markdown: string
    sections: Array<{ heading: string; markdown: string }>
  }
}

interface HonoRouteRecord {
  method: string
  path: string
}

const METHODS = new Set(['GET', 'POST', 'PUT', 'PATCH', 'DELETE'])
const STATIC_TAGS = new Set([
  'analytics',
  'api-keys',
  'assets',
  'backup-destinations',
  'backups',
  'browser-run',
  'bundles',
  'cache',
  'cells',
  'containers',
  'cron',
  'd1',
  'durable-objects',
  'edge',
  'git-deploy',
  'hyperdrive',
  'identity',
  'k2',
  'kv',
  'members',
  'pg',
  'projects',
  'publications',
  'queues',
  'r2',
  'secrets-store',
  'services',
  'teams',
  'users',
  'vectorize',
  'workers',
  'workflows',
])

const human = (segment: string): string => segment.replaceAll('-', ' ')

export function operationId(method: string, path: string): string {
  const parts = path
    .split('/')
    .filter(Boolean)
    .slice(2)
    .map((part) =>
      part.startsWith(':')
        ? 'by_' + part.slice(1).replace(/[^A-Za-z0-9_]/g, '_')
        : part.replace(/[^A-Za-z0-9_]/g, '_')
    )
  return [method.toLowerCase(), ...parts].join('_')
}

export function parametersFor(path: string): CatalogParameter[] {
  const seen = new Set<string>()
  const result: CatalogParameter[] = []
  for (const part of path.split('/')) {
    if (!part.startsWith(':')) continue
    const name = part.slice(1)
    if (seen.has(name)) continue
    seen.add(name)
    result.push({ name, in: 'path', required: true, schema: { type: 'string' } })
  }
  return result
}

export function tagsFor(path: string): string[] {
  const tags: string[] = []
  for (const part of path.split('/').filter(Boolean).slice(2)) {
    if (!part.startsWith(':') && STATIC_TAGS.has(part) && !tags.includes(part)) tags.push(part)
  }
  return tags.length ? tags : ['management']
}

export function summaryFor(method: string, path: string): string {
  const parts = path.split('/').filter(Boolean).slice(2)
  const staticParts = parts.filter((part) => !part.startsWith(':'))
  const lastStatic = staticParts.at(-1) ?? 'resources'
  const object = human(lastStatic)
  const collection = !parts.at(-1)?.startsWith(':') && parts.at(-1) === lastStatic
  if (method === 'GET') return collection ? `List ${object}` : `Get ${object}`
  if (method === 'POST') return collection ? `Create ${object}` : `Run ${object}`
  if (method === 'PUT') return `Put ${object}`
  if (method === 'PATCH') return `Update ${object}`
  return `Delete ${object}`
}

function parseDocSections(markdown: string): Array<{ heading: string; markdown: string }> {
  const sections: Array<{ heading: string; markdown: string }> = []
  let heading = 'Overview'
  let lines: string[] = []
  const flush = () => {
    const body = lines.join('\n').trim()
    if (body) sections.push({ heading, markdown: body })
  }
  for (const line of markdown.split('\n')) {
    if (/^#{2,3} /.test(line)) {
      flush()
      heading = line.replace(/^#{2,3} /, '').trim()
      lines = [line]
    } else {
      lines.push(line)
    }
  }
  flush()
  return sections
}

function loadManagementApiDocs(): string {
  const candidates = [
    // Built planes copy the document beside this compiled module (see package build).
    new URL('./management-api.md', import.meta.url),
    // tsx/vitest runs from TypeScript sources, where the canonical doc is at the repo root.
    new URL('../../../../docs/management-api.md', import.meta.url),
  ]
  for (const candidate of candidates) {
    try {
      if (existsSync(candidate)) return readFileSync(candidate, 'utf8')
    } catch {
      // Optional discovery data: the operation catalog remains useful without prose.
    }
  }
  return ''
}

/**
 * Build the machine-searchable management API catalog from Hono's registered
 * route table. This keeps `search` aligned with the implementation: a route
 * cannot drift out of the catalog without drifting out of the API itself.
 * Request/response prose comes from the checked-in management API reference;
 * executable requests still go through the real validators in each handler.
 */
export function buildManagementCatalog(adminApp: Hono): ManagementCatalog {
  const routeRecords = (adminApp as unknown as { routes?: HonoRouteRecord[] }).routes ?? []
  const operations = new Map<string, CatalogOperation>()
  for (const route of routeRecords) {
    if (!METHODS.has(route.method)) continue
    if (!route.path.startsWith('/api/v1/') || route.path.includes('*')) continue
    const method = route.method as CatalogOperation['method']
    const key = `${method} ${route.path}`
    if (operations.has(key)) continue
    operations.set(key, {
      operationId: operationId(method, route.path),
      method,
      path: route.path,
      summary: summaryFor(method, route.path),
      tags: tagsFor(route.path),
      parameters: parametersFor(route.path),
    })
  }
  const sorted = [...operations.values()].sort(
    (a, b) => a.path.localeCompare(b.path) || a.method.localeCompare(b.method)
  )
  const paths: ManagementCatalog['paths'] = {}
  for (const operation of sorted) {
    ;(paths[operation.path] ??= {})[operation.method.toLowerCase()] = operation
  }
  const markdown = loadManagementApiDocs()
  return {
    kind: 'openflare-management-api-catalog',
    version: 1,
    basePath: '/api/v1',
    operations: sorted,
    paths,
    authentication: {
      managementApi:
        'openflare.request() injects the OAuth-delegated management credential. Do not ask for or print that credential.',
      mcp: 'MCP clients authenticate to /mcp with an OAuth access token issued by this plane.',
    },
    conventions: {
      successEnvelope: 'Most JSON management endpoints return { data: ... }.',
      errorEnvelope:
        'Failures return { data: null, error: { code, message } } with an HTTP error status.',
      identifiers: {
        cellId: 'DNS-safe cell id, usually created with POST /api/v1/cells',
        teamId: 'DNS-safe team id; workerId is teamId:name',
        resourceId: 'most service resources use server-minted 26-character lowercase hex ids',
      },
    },
    documentation: {
      source: 'docs/management-api.md',
      markdown,
      sections: parseDocSections(markdown),
    },
  }
}
