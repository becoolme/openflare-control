import { createHash, randomBytes } from 'node:crypto'
import type { Context, Hono } from 'hono'
import { z } from 'zod'
import { VrtControlError } from 'openflare-control'
import { type AdminDeps, parse, readJson, rows } from './context.js'

declare module 'hono' {
  interface ContextVariableMap {
    apiKey?: { id: string }
  }
}

/**
 * Operator API keys — plural, scoped credentials for the management API.
 *
 * Scope model: `<resource>:read` / `<resource>:write` where the resource is
 * derived from the request path's first resource segment. `*` is the full
 * wildcard for operators who want a secondary full-access credential that is
 * still revocable and expirable. The one hard exclusion is key management
 * itself: these endpoints require the master token, so a leaked key — even
 * a `*` key — can never mint new credentials or extend its own life.
 */

export const API_KEY_RESOURCES = [
  'workers',
  'kv',
  'd1',
  'r2',
  'queues',
  'hyperdrive',
  'workflows',
  'durable-objects',
  'domains',
  'cells',
  'teams',
  'backups',
  'edge',
  'git-deploy',
  'assets',
] as const

const scopeShape = z
  .array(z.enum(['*', ...API_KEY_RESOURCES.flatMap((r) => [`${r}:read`, `${r}:write`] as const)]))
  .min(1)
  .max(64)

const tokenHash = (token: string) => createHash('sha256').update(token).digest('hex')

/** Path segment → resource. Nested resources hang under cells/teams
 * scaffolding (/cells/:c/teams/:t/kv/...), so the LAST matching segment is
 * the operative resource — the earlier ones are containment, not the object
 * of the operation. Unmatched paths are master-token-only surface (key
 * management, members, config ops) that no API key may touch. */
function requiredScope(method: string, pathname: string): string | null {
  const segments = pathname.split('/').filter(Boolean)
  const match = [...segments]
    .reverse()
    .find((s) => (API_KEY_RESOURCES as readonly string[]).includes(s))
  const resource = match
  if (!resource) return null
  const action = method === 'GET' || method === 'HEAD' ? 'read' : 'write'
  return `${resource}:${action}`
}

export async function authorizeApiKey(c: Context, deps: AdminDeps, token: string): Promise<void> {
  const {
    rows: [key],
  } = await deps.pool.query(
    `select id,scopes from plane_api_keys
      where token_hash=$1 and revoked_at is null and (expires_at is null or expires_at>now())`,
    [tokenHash(token)]
  )
  if (!key) throw new VrtControlError(401, 'Invalid management token')
  const scopes = Array.isArray(key.scopes) ? (key.scopes as string[]) : []
  const url = new URL(c.req.url)
  const need = requiredScope(c.req.method, url.pathname)
  if (!need || (!scopes.includes('*') && !scopes.includes(need))) {
    throw new VrtControlError(
      403,
      need
        ? `API key lacks the required scope '${need}'`
        : 'API keys may not use this part of the management surface',
      'VRT_API_KEY_SCOPE'
    )
  }
  // Last-used bookkeeping is observability, not a gate — fire and forget,
  // and never let a write hiccup fail an otherwise authorized call.
  deps.pool
    .query('update plane_api_keys set last_used_at=now() where id=$1', [key.id])
    .catch(() => {})
  c.set('apiKey', { id: key.id })
}

const createInput = z
  .object({
    label: z.string().min(1).max(80),
    scopes: scopeShape,
    expiresAt: z.string().datetime({ offset: true }).optional(),
  })
  .strict()
const patchInput = z
  .object({
    label: z.string().min(1).max(80).optional(),
    scopes: scopeShape.optional(),
    expiresAt: z.string().datetime({ offset: true }).nullable().optional(),
  })
  .strict()

const mapKey = (r: Record<string, unknown>) => ({
  id: r.id,
  label: r.label,
  scopes: r.scopes,
  createdAt: r.created_at,
  expiresAt: r.expires_at,
  revokedAt: r.revoked_at,
  lastUsedAt: r.last_used_at,
  // token plaintext never appears here — it is returned once at creation.
})

export function registerApiKeys(app: Hono, deps: AdminDeps): void {
  // Hard master-token gate for the whole key-management surface. This runs
  // after the /api/v1/* auth middleware, so a scoped key arrives here
  // authenticated — and is then refused, because key management may not be
  // exercised by anything but the master credential.
  app.use('/api/v1/api-keys*', async (c, next) => {
    const header = c.req.header('authorization') ?? ''
    const token = header.startsWith('Bearer ') ? header.slice(7).trim() : ''
    const a = createHash('sha256').update(token).digest()
    const b = createHash('sha256')
      .update(deps.adminToken ?? '')
      .digest()
    if (!deps.adminToken || a.length !== b.length || !a.equals(b)) {
      throw new VrtControlError(
        403,
        'API key management requires the master admin token',
        'VRT_API_KEY_MASTER_ONLY'
      )
    }
    await next()
  })

  app.get('/api/v1/api-keys', async (c) => {
    const list = await rows(deps, 'select * from plane_api_keys order by created_at desc limit 200')
    return c.json({ data: { keys: list.map(mapKey) } })
  })

  app.post('/api/v1/api-keys', async (c) => {
    const body = parse(createInput, await readJson(c))
    const id = randomBytes(8).toString('hex')
    // ofk_ prefix makes keys recognizable in logs and leak scans, same
    // convention as ofw_ worker tokens.
    const token = `ofk_${randomBytes(24).toString('hex')}`
    await deps.pool.query(
      'insert into plane_api_keys (id,label,token_hash,scopes,expires_at) values ($1,$2,$3,$4,$5)',
      [id, body.label, tokenHash(token), JSON.stringify(body.scopes), body.expiresAt ?? null]
    )
    const [row] = await rows(deps, 'select * from plane_api_keys where id=$1', [id])
    return c.json({ data: { key: { ...mapKey(row!), token } } }, 201)
  })

  app.patch('/api/v1/api-keys/:id', async (c) => {
    const id = c.req.param('id')
    const [existing] = await rows(deps, 'select id from plane_api_keys where id=$1', [id])
    if (!existing) throw new VrtControlError(404, 'API key not found', 'VRT_API_KEY_NOT_FOUND')
    const body = parse(patchInput, await readJson(c))
    const sets: string[] = []
    const values: unknown[] = []
    const push = (column: string, value: unknown) => {
      values.push(value)
      sets.push(`${column}=$${values.length}`)
    }
    if (body.label !== undefined) push('label', body.label)
    if (body.scopes !== undefined) push('scopes', JSON.stringify(body.scopes))
    if (body.expiresAt !== undefined) push('expires_at', body.expiresAt)
    if (sets.length > 0) {
      values.push(id)
      await deps.pool.query(
        `update plane_api_keys set ${sets.join(', ')} where id=$${values.length}`,
        values
      )
    }
    const [row] = await rows(deps, 'select * from plane_api_keys where id=$1', [id])
    return c.json({ data: { key: mapKey(row!) } })
  })

  app.delete('/api/v1/api-keys/:id', async (c) => {
    const id = c.req.param('id')
    // Revoke, never delete: the audit value of a leaked key's row surviving
    // outweighs the tidiness of removal.
    const result = await deps.pool.query(
      'update plane_api_keys set revoked_at=now() where id=$1 and revoked_at is null',
      [id]
    )
    if ((result.rowCount ?? 0) === 0) {
      throw new VrtControlError(
        404,
        'API key not found or already revoked',
        'VRT_API_KEY_NOT_FOUND'
      )
    }
    return c.json({ data: { revoked: true } })
  })
}
