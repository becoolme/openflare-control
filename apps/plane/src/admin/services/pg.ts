import type { Hono } from 'hono'
import { z } from 'zod'
import { lookup as dnsLookup } from 'node:dns/promises'
import { isIP } from 'node:net'
import { OfControlError } from 'openflare-control'
import {
  blockedEgressHost,
  normalizeHostname,
  resolvesGloballyRoutable,
  unbracketIpLiteral,
  type OutboundDnsLookup,
} from '../../outboundUrl.js'
import {
  type AdminDeps,
  generatedId,
  parse,
  readJson,
  requireTeam,
  resourceId,
  rows,
  teamId,
  withAdvisoryLocks,
} from '../context.js'
import { secretContexts } from '../../secretContexts.js'

function publicPgTenant(row: Record<string, unknown>): Record<string, unknown> {
  const {
    credential_token: _credentialToken,
    credential_version: _credentialVersion,
    ...rest
  } = row
  return {
    ...rest,
    credentialConfigured:
      typeof row.credential_token === 'string' && row.credential_token.length > 0,
  }
}

function validEndpoint(value: string): boolean {
  try {
    const url = new URL(value)
    return (
      (url.protocol === 'https:' || url.protocol === 'http:') &&
      url.username === '' &&
      url.password === '' &&
      url.search === '' &&
      url.hash === ''
    )
  } catch {
    return false
  }
}

function isClusterOrUnqualifiedHost(host: string): boolean {
  const lower = normalizeHostname(host)
  if (!lower) return true
  if (isIP(unbracketIpLiteral(lower)) !== 0) return false
  if (
    lower.endsWith('.svc') ||
    lower.endsWith('.svc.cluster.local') ||
    lower.endsWith('.cluster.local')
  ) {
    return true
  }
  return !lower.includes('.')
}

async function assertPublicPgEndpoint(value: string, resolve: OutboundDnsLookup): Promise<void> {
  if (!validEndpoint(value)) {
    throw new OfControlError(
      400,
      'PG endpoint must be an http(s) URL without credentials, query, or fragment'
    )
  }
  if (process.env.OF_ALLOW_PRIVATE_PG_ORIGIN === '1') return
  const hostname = new URL(value).hostname
  if (blockedEgressHost(hostname, 'public') || isClusterOrUnqualifiedHost(hostname)) {
    throw new OfControlError(400, 'PG endpoint host is not allowed by the egress policy')
  }
  if (!(await resolvesGloballyRoutable(hostname, resolve))) {
    throw new OfControlError(
      400,
      'PG endpoint host must resolve only to globally routable addresses'
    )
  }
}

export const createPgTenantInput = z
  .object({
    teamId,
    name: z.string().regex(/^[a-z0-9][a-z0-9-]{0,62}$/),
    endpoint: z.string().min(1).max(512),
    tenantSlug: z.string().regex(/^[A-Za-z0-9_-]{1,100}$/),
    readOnly: z.boolean().optional(),
    token: z.string().min(1).max(4096).optional(),
  })
  .strict()

/** Body of `PUT .../pg/{pgId}/credential`. Write-only. */
export const pgCredentialInput = z.object({ token: z.string().min(1).max(4096) }).strict()

export const patchPgTenantInput = z
  .object({
    endpoint: z.string().min(1).max(512).optional(),
    tenantSlug: z
      .string()
      .regex(/^[A-Za-z0-9_-]{1,100}$/)
      .optional(),
    readOnly: z.boolean().optional(),
  })
  .strict()
  .refine((value) => Object.keys(value).length > 0, 'at least one field is required')

export function registerPgService(app: Hono, deps: AdminDeps): void {
  const resolvePgHost = deps.hyperdriveDnsLookup ?? (dnsLookup as unknown as OutboundDnsLookup)
  app.get('/api/v1/cells/:cellId/pg', async (c) => {
    const team = c.req.query('teamId')
    const list = await rows(
      deps,
      `select * from plane_pg_tenants
        where cluster_id=$1 and ($2::text is null or team_id=$2)
        order by team_id, name`,
      [c.req.param('cellId'), team ?? null]
    )
    return c.json({
      data: { pgTenants: list.map((row) => publicPgTenant(row as Record<string, unknown>)) },
    })
  })

  app.post('/api/v1/cells/:cellId/pg', async (c) => {
    const cell = c.req.param('cellId')
    const body = parse(createPgTenantInput, await readJson(c))
    await assertPublicPgEndpoint(body.endpoint, resolvePgHost)
    const id = generatedId(`${cell}:${body.teamId}:pg:${body.name}`)
    await requireTeam(deps, body.teamId)
    const inserted = await deps.pool.query(
      `insert into plane_pg_tenants
         (pg_id, team_id, cluster_id, name, endpoint, tenant_slug, read_only, credential_token)
       values ($1,$2,$3,$4,$5,$6,$7,$8) on conflict do nothing`,
      [
        id,
        body.teamId,
        cell,
        body.name,
        body.endpoint,
        body.tenantSlug,
        body.readOnly ?? false,
        body.token
          ? deps.secrets.encrypt(body.token, secretContexts.pgTenantCredentialToken(id))
          : null,
      ]
    )
    // Like Hyperdrive credentials, the initial token is write-only: returning
    // an existing row would make it ambiguous whether the supplied token was
    // applied. Creation is non-idempotent; rotation uses the credential endpoint.
    if (inserted.rowCount === 0) throw new OfControlError(409, 'PG tenant already exists')
    const [tenant] = await rows(deps, 'select * from plane_pg_tenants where pg_id=$1', [id])
    return c.json({ data: { pgTenant: publicPgTenant(tenant as Record<string, unknown>) } }, 201)
  })

  app.get('/api/v1/cells/:cellId/pg/:pgId', async (c) => {
    const [tenant] = await rows(
      deps,
      `select * from plane_pg_tenants
        where pg_id=$1 and cluster_id=$2`,
      [parse(resourceId, c.req.param('pgId')), c.req.param('cellId')]
    )
    if (!tenant) throw new OfControlError(404, 'PG tenant not found')
    return c.json({ data: { pgTenant: publicPgTenant(tenant as Record<string, unknown>) } })
  })

  app.delete('/api/v1/cells/:cellId/pg/:pgId', async (c) => {
    const cell = c.req.param('cellId')
    const pgId = parse(resourceId, c.req.param('pgId'))
    return withAdvisoryLocks(deps, [`pg:ofpg:${pgId}`], async (lockClient) => {
      const [referenced] = await rows(
        lockClient,
        `select 1
         from plane_workers w
         join plane_versions v on v.worker_id=w.id,
              jsonb_array_elements(
                case when jsonb_typeof(v.row->'bindings')='array'
                  then v.row->'bindings' else '[]'::jsonb end
              ) binding
        where w.cluster_id=$1 and binding->>'type'='PG'
          and binding->>'resourceId'=$2
        limit 1`,
        [cell, `ofpg:${pgId}`]
      )
      if (referenced) throw new OfControlError(409, 'PG tenant is referenced by a version')
      const deleted = await lockClient.query(
        'delete from plane_pg_tenants where pg_id=$1 and cluster_id=$2',
        [pgId, cell]
      )
      if (deleted.rowCount === 0) throw new OfControlError(404, 'PG tenant not found')
      return c.json({ data: { deleted: true } })
    })
  })

  app.patch('/api/v1/cells/:cellId/pg/:pgId', async (c) => {
    const body = parse(patchPgTenantInput, await readJson(c))
    const pgId = parse(resourceId, c.req.param('pgId'))
    if (body.endpoint !== undefined) {
      await assertPublicPgEndpoint(body.endpoint, resolvePgHost)
    } else {
      const [existing] = await rows(
        deps,
        'select endpoint from plane_pg_tenants where pg_id=$1 and cluster_id=$2',
        [pgId, c.req.param('cellId')]
      )
      if (!existing) throw new OfControlError(404, 'PG tenant not found')
      await assertPublicPgEndpoint(String(existing.endpoint), resolvePgHost)
    }
    return withAdvisoryLocks(deps, [`pg:ofpg:${pgId}`], async (lockClient) => {
      const updated = await lockClient.query(
        `update plane_pg_tenants
            set endpoint=coalesce($3, endpoint),
                tenant_slug=coalesce($4, tenant_slug),
                read_only=coalesce($5, read_only),
                credential_version=credential_version+1
          where pg_id=$1 and cluster_id=$2`,
        [
          pgId,
          c.req.param('cellId'),
          body.endpoint ?? null,
          body.tenantSlug ?? null,
          body.readOnly ?? null,
        ]
      )
      if (updated.rowCount === 0) throw new OfControlError(404, 'PG tenant not found')
      const [tenant] = await rows(lockClient, 'select * from plane_pg_tenants where pg_id=$1', [
        pgId,
      ])
      return c.json({ data: { pgTenant: publicPgTenant(tenant as Record<string, unknown>) } })
    })
  })

  app.put('/api/v1/cells/:cellId/pg/:pgId/credential', async (c) => {
    const body = parse(pgCredentialInput, await readJson(c))
    const pgId = parse(resourceId, c.req.param('pgId'))
    const [existing] = await rows(
      deps,
      'select endpoint from plane_pg_tenants where pg_id=$1 and cluster_id=$2',
      [pgId, c.req.param('cellId')]
    )
    if (!existing) throw new OfControlError(404, 'PG tenant not found')
    await assertPublicPgEndpoint(String(existing.endpoint), resolvePgHost)
    const updated = await deps.pool.query(
      `update plane_pg_tenants
          set credential_token=$3, credential_version=credential_version+1
        where pg_id=$1 and cluster_id=$2`,
      [
        pgId,
        c.req.param('cellId'),
        deps.secrets.encrypt(body.token, secretContexts.pgTenantCredentialToken(pgId)),
      ]
    )
    if (updated.rowCount === 0) throw new OfControlError(404, 'PG tenant not found')
    return c.json({ data: { credentialConfigured: true } })
  })

  app.get('/api/v1/cells/:cellId/pg/:pgId/binding', async (c) => {
    const [tenant] = await rows(
      deps,
      `select * from plane_pg_tenants
        where pg_id=$1 and cluster_id=$2`,
      [parse(resourceId, c.req.param('pgId')), c.req.param('cellId')]
    )
    if (!tenant) throw new OfControlError(404, 'PG tenant not found')
    return c.json({
      data: {
        binding: {
          type: 'PG',
          resourceId: `ofpg:${String(tenant.pg_id)}`,
        },
        credentialConfigured:
          typeof tenant.credential_token === 'string' && tenant.credential_token.length > 0,
        credentialNote:
          'PG tokens are write-only in the plane and delivered only to the cell provider',
      },
    })
  })
}
