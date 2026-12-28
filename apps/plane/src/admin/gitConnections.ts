/**
 * Operator API for self-hosted forge connections (GitLab, Gitea).
 *
 * A connection holds a validated https base URL, an access token and a
 * webhook secret. Both secrets are sealed with the plane secrets cipher before
 * they reach the database and are never returned: the access token is write
 * only, and the webhook secret is shown exactly once (on create, or on an
 * explicit rotation) so the operator can paste it into the forge.
 *
 * The base URL is immutable after creation. Moving an existing token to a new
 * host would let a metadata edit redirect a stored credential; operators
 * create a new connection instead.
 *
 * Connections are installation-global credential material, so creating one
 * or patching it (including rotating the webhook secret, whose new value the
 * PATCH response returns once) is master-only, mirroring the GitHub App
 * surfaces in `githubApps.ts`. Reads and the `git-deploy` deploy/binding
 * operations keep their scoped-key rules.
 */
import { randomBytes } from 'node:crypto'
import type { Context, Hono } from 'hono'
import { z } from 'zod'
import { OfControlError } from 'openflare-control'
import {
  CONNECTION_GIT_PROVIDER_IDS,
  getGitProvider,
  validateForgeBaseUrl,
} from '../gitProviders/index.js'
import {
  type AdminDeps,
  parse,
  readJson,
  requireMasterToken,
  rows,
  withTransaction,
} from './context.js'
import { secretContexts } from '../secretContexts.js'
import { lockForProviderRemoval } from '../gitProviderGuard.js'
import { sqlFragment } from '../sqlFragment.js'

type SqlRow = Record<string, unknown>

const connectionId = z.string().regex(/^gc[a-z0-9]{24}$/)
const displayName = z
  .string()
  .min(1)
  // Count code points, not UTF-16 code units: Zod's `.max(100)` would reject
  // 51–100 astral characters (each emoji is two UTF-16 units) that the
  // Postgres `length(display_name) <= 100` check counts as one character each.
  .refine((value) => [...value].length <= 100, 'display name must be at most 100 characters')
  // Reject C0 control characters and DEL without a control-character regex.
  .refine((value) => ![...value].some((ch) => ch.charCodeAt(0) < 0x20 || ch.charCodeAt(0) === 0x7f))
// Personal/project/OAuth tokens are opaque printable strings. The bounds match
// what the runner's cloner accepts, so a stored token is always usable.
const accessToken = z.string().regex(/^[!-~]{10,512}$/)
const webhookSecret = z.string().regex(/^[!-~]{16,256}$/)
const tokenUsername = z
  .string()
  .regex(/^[A-Za-z0-9][A-Za-z0-9_.-]{0,99}$/)
  .nullable()

export const createGitConnectionInput = z
  .object({
    provider: z.enum(CONNECTION_GIT_PROVIDER_IDS),
    displayName,
    baseUrl: z.string().max(2048),
    accessToken,
    /** HTTP basic username paired with the token for git clone; defaults per provider. */
    tokenUsername: tokenUsername.optional(),
    /** Optional operator-chosen secret; one is generated when omitted. */
    webhookSecret: webhookSecret.optional(),
  })
  .strict()

export const patchGitConnectionInput = z
  .object({
    displayName: displayName.optional(),
    status: z.enum(['ACTIVE', 'SUSPENDED', 'REMOVED']).optional(),
    accessToken: accessToken.optional(),
    tokenUsername: tokenUsername.optional(),
    rotateWebhookSecret: z.literal(true).optional(),
  })
  .strict()
  .refine((value) => Object.keys(value).length > 0, { message: 'empty patch' })

export interface GitConnectionDto {
  connectionId: string
  provider: string
  displayName: string
  baseUrl: string
  tokenUsername: string | null
  /** Always true: tokens are write-only and never echoed. */
  hasAccessToken: true
  status: string
  /** Path to configure as the forge webhook URL (relative to the hooks origin). */
  webhookPath: string
  createdAt: string | null
  updatedAt: string | null
  bindings?: number
}

const iso = (value: unknown): string | null =>
  value == null ? null : new Date(value as string | Date).toISOString()

export function mapGitConnection(row: SqlRow): GitConnectionDto {
  const id = String(row.connection_id)
  const provider = getGitProvider(String(row.provider))
  return {
    connectionId: id,
    provider: provider.id,
    displayName: String(row.display_name),
    baseUrl: String(row.base_url),
    tokenUsername: row.token_username == null ? null : String(row.token_username),
    hasAccessToken: true,
    status: String(row.status),
    webhookPath: provider.webhookPath.replace(':connectionId', id),
    createdAt: iso(row.created_at),
    updatedAt: iso(row.updated_at),
    ...(row.bindings === undefined ? {} : { bindings: Number(row.bindings) }),
  }
}

const newConnectionId = (): string => `gc${randomBytes(12).toString('hex')}`
const newWebhookSecret = (): string => randomBytes(32).toString('base64url')

const selectWithBindings = `
  select gc.connection_id, gc.provider, gc.display_name, gc.base_url, gc.token_username,
         gc.status, gc.created_at, gc.updated_at,
         (select count(*)::int from plane_git_repositories b
           where b.connection_id=gc.connection_id) as bindings
    from plane_git_connections gc`

function notFound(): never {
  throw new OfControlError(404, 'Git connection not found', 'OF_GIT_CONNECTION_NOT_FOUND')
}

function requireMaster(c: Context, deps: AdminDeps): void {
  requireMasterToken(
    c,
    deps,
    'OF_GIT_CONNECTION_MASTER_ONLY',
    'Creating and managing forge connections requires the master admin token'
  )
}

export function registerGitConnections(app: Hono, deps: AdminDeps): void {
  app.get('/api/v1/git-deploy/connections', async (c) => {
    const list = await rows(
      deps,
      `${selectWithBindings} where gc.status <> 'REMOVED' order by gc.created_at, gc.connection_id`
    )
    return c.json({ data: { connections: list.map(mapGitConnection) } })
  })

  app.post('/api/v1/git-deploy/connections', async (c) => {
    requireMaster(c, deps)
    const body = parse(createGitConnectionInput, await readJson(c, 16 * 1024))
    const base = validateForgeBaseUrl(body.baseUrl)
    if (!base.ok) {
      throw new OfControlError(
        400,
        `Invalid request: baseUrl (${base.reason})`,
        'OF_GIT_CONNECTION_BASE_URL_INVALID'
      )
    }
    const secret = body.webhookSecret ?? newWebhookSecret()
    const connectionId = newConnectionId()
    const result = await deps.pool.query(
      `insert into plane_git_connections
         (connection_id, provider, display_name, base_url, token_username,
          access_token, webhook_secret)
       values ($1,$2,$3,$4,$5,$6,$7)
       returning connection_id, provider, display_name, base_url, token_username,
                 status, created_at, updated_at`,
      [
        connectionId,
        body.provider,
        body.displayName,
        base.baseUrl,
        body.tokenUsername ?? null,
        deps.secrets.encrypt(
          body.accessToken,
          secretContexts.gitConnectionAccessToken(connectionId)
        ),
        deps.secrets.encrypt(secret, secretContexts.gitConnectionWebhookSecret(connectionId)),
      ]
    )
    return c.json(
      {
        data: {
          connection: mapGitConnection({ ...result.rows[0], bindings: 0 }),
          // Shown once. Generated secrets cannot be read back later.
          ...(body.webhookSecret === undefined ? { webhookSecret: secret } : {}),
        },
      },
      201
    )
  })

  app.get('/api/v1/git-deploy/connections/:connectionId', async (c) => {
    const id = parse(connectionId, c.req.param('connectionId'))
    const [row] = await rows(deps, `${selectWithBindings} where gc.connection_id=$1`, [id])
    if (!row) notFound()
    return c.json({ data: { connection: mapGitConnection(row) } })
  })

  app.patch('/api/v1/git-deploy/connections/:connectionId', async (c) => {
    requireMaster(c, deps)
    const id = parse(connectionId, c.req.param('connectionId'))
    const body = parse(patchGitConnectionInput, await readJson(c, 16 * 1024))
    const sets: string[] = []
    const values: unknown[] = [id]
    const set = (column: string, value: unknown) => {
      values.push(value)
      sets.push(`${column}=$${values.length}`)
    }
    if (body.displayName !== undefined) set('display_name', body.displayName)
    if (body.status !== undefined) set('status', body.status)
    if (body.accessToken !== undefined)
      set(
        'access_token',
        deps.secrets.encrypt(body.accessToken, secretContexts.gitConnectionAccessToken(id))
      )
    if (body.tokenUsername !== undefined) set('token_username', body.tokenUsername)
    const rotated = body.rotateWebhookSecret ? newWebhookSecret() : undefined
    if (rotated !== undefined)
      set(
        'webhook_secret',
        deps.secrets.encrypt(rotated, secretContexts.gitConnectionWebhookSecret(id))
      )
    // Return the full mapped row (as create does) so a transient follow-up
    // read cannot lose a one-time rotated secret after the commit. The binding
    // count rides a subquery instead of a second query for the same reason.
    const update = `update plane_git_connections set ${sqlFragment(sets.join(', '))}, updated_at=now()
        where connection_id=$1
        returning connection_id, provider, display_name, base_url, token_username,
                  status, created_at, updated_at,
                  (select count(*)::int from plane_git_repositories b
                    where b.connection_id=plane_git_connections.connection_id) as bindings`
    const result =
      body.status === 'REMOVED'
        ? await withTransaction(deps, async (client) => {
            await lockForProviderRemoval(client, 'connection', id)
            return client.query(update, values)
          })
        : await deps.pool.query(update, values)
    const row = result.rows[0] as SqlRow | undefined
    if (!row) notFound()
    return c.json({
      data: {
        connection: mapGitConnection(row),
        ...(rotated === undefined ? {} : { webhookSecret: rotated }),
      },
    })
  })
}
