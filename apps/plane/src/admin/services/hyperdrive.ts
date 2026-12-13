import type { Hono } from 'hono'
import { z } from 'zod'
import { OfControlError, hyperdriveResourceId } from 'openflare-control'
import { isIP } from 'node:net'
import { lookup as dnsLookup } from 'node:dns/promises'
import { parseTcpOrigin } from '../../hyperdriveOrigin.js'
import {
  type OutboundDnsLookup,
  blockedEgressHost,
  globallyRoutableIp,
  normalizeHostname,
  unbracketIpLiteral,
} from '../../outboundUrl.js'
import {
  type AdminDeps,
  assertOriginNoCredentials,
  generatedId,
  maskOrigin,
  parse,
  readJson,
  requireTeam,
  resourceId,
  rows,
  teamId,
  withAdvisoryLocks,
} from '../context.js'

function publicHyperdrive(row: Record<string, unknown>): Record<string, unknown> {
  const {
    credential_user: credentialUser,
    credential_password: _credentialPassword,
    credential_version: _credentialVersion,
    ...rest
  } = row
  return {
    ...maskOrigin(rest as { origin: string }),
    credentialConfigured: typeof credentialUser === 'string' && credentialUser.length > 0,
  }
}

// Origins may carry a percent-encoded PEM chain in ?sslrootcert=, which dwarfs
// a bare host/database URL — the cap only exists to keep payloads sane.
const ORIGIN_MAX_LENGTH = 16384

export const createHyperdriveInput = z
  .object({
    teamId,
    name: z.string().regex(/^[a-z0-9][a-z0-9-]{0,62}$/),
    origin: z.string().min(1).max(ORIGIN_MAX_LENGTH),
    caching: z.boolean().optional(),
    credentials: z
      .object({
        user: z.string().min(1).max(128),
        password: z.string().min(1).max(1024),
      })
      .strict()
      .optional(),
  })
  .strict()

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
  // Reject bare single-label names (e.g. `postgres`, `redis`) that only resolve inside Docker/K8s.
  return !lower.includes('.')
}

/**
 * Creation/update-time egress screen for tenant-supplied postgres origins.
 * Beyond the synchronous name and literal checks, the hostname is resolved
 * once here and every answer must be globally routable: a tenant-controlled
 * name that resolves to loopback, RFC 1918, link-local or metadata addresses
 * would otherwise be dialed by the cell with the stored credentials. This is
 * a deploy-time screen, not a dial-time pin -- the cell's own resolution is
 * outside this repository, so pinned-lookup dialing remains the runtime's
 * responsibility.
 */
async function assertPublicHyperdriveHost(
  host: string,
  resolve: OutboundDnsLookup = dnsLookup as unknown as OutboundDnsLookup
): Promise<void> {
  if (process.env.OF_ALLOW_PRIVATE_PG_ORIGIN === '1') return
  if (blockedEgressHost(host, 'public') || isClusterOrUnqualifiedHost(host)) {
    throw new OfControlError(400, 'Hyperdrive origin host is not allowed by the egress policy')
  }
  const literal = unbracketIpLiteral(normalizeHostname(host))
  if (isIP(literal)) return
  let addresses: Array<{ address: string }>
  try {
    addresses = (await resolve(literal, { all: true, verbatim: true })) as Array<{
      address: string
    }>
  } catch {
    throw new OfControlError(400, 'Hyperdrive origin host does not resolve')
  }
  if (!Array.isArray(addresses) || addresses.length === 0) {
    throw new OfControlError(400, 'Hyperdrive origin host does not resolve')
  }
  if (!addresses.every((entry) => globallyRoutableIp(entry.address))) {
    throw new OfControlError(
      400,
      'Hyperdrive origin host resolves to an address that is not globally routable'
    )
  }
}

export function registerHyperdriveService(app: Hono, deps: AdminDeps): void {
  app.get('/api/v1/cells/:cellId/hyperdrive', async (c) => {
    const team = c.req.query('teamId')
    const list = await rows(
      deps,
      `select * from plane_hyperdrives
        where cluster_id=$1 and ($2::text is null or team_id=$2)
        order by team_id, name`,
      [c.req.param('cellId'), team ?? null]
    )
    return c.json({
      data: { hyperdrives: list.map((r) => publicHyperdrive(r as Record<string, unknown>)) },
    })
  })

  app.post('/api/v1/cells/:cellId/hyperdrive', async (c) => {
    const cell = c.req.param('cellId')
    const body = parse(createHyperdriveInput, await readJson(c))
    assertOriginNoCredentials(body.origin)
    const originShape = parseTcpOrigin(body.origin)
    if (!originShape.ok) {
      throw new OfControlError(400, originShape.error)
    }
    await assertPublicHyperdriveHost(originShape.parts.host, deps.resolveDns)
    const id = generatedId(`${cell}:${body.teamId}:hyperdrive:${body.name}`)
    await requireTeam(deps, body.teamId)
    const inserted = await deps.pool.query(
      `insert into plane_hyperdrives
         (hyperdrive_id, team_id, cluster_id, name, origin, caching, credential_user, credential_password)
       values ($1,$2,$3,$4,$5,$6,$7,$8) on conflict do nothing`,
      [
        id,
        body.teamId,
        cell,
        body.name,
        body.origin,
        body.caching ?? true,
        body.credentials?.user ?? null,
        body.credentials ? deps.secrets.encrypt(body.credentials.password) : null,
      ]
    )
    // Credentials are write-only, so returning an existing row here would be
    // a false success: the caller cannot tell whether the credential they
    // just supplied was applied. Creation is therefore explicitly
    // non-idempotent; rotation must go through the credential endpoint.
    if (inserted.rowCount === 0) throw new OfControlError(409, 'Hyperdrive already exists')
    const [hyperdrive] = await rows(
      deps,
      'select * from plane_hyperdrives where hyperdrive_id=$1',
      [id]
    )
    return c.json(
      { data: { hyperdrive: publicHyperdrive(hyperdrive as Record<string, unknown>) } },
      201
    )
  })

  app.get('/api/v1/cells/:cellId/hyperdrive/:hyperdriveId', async (c) => {
    const [hyperdrive] = await rows(
      deps,
      `select * from plane_hyperdrives
        where hyperdrive_id=$1 and cluster_id=$2`,
      [parse(resourceId, c.req.param('hyperdriveId')), c.req.param('cellId')]
    )
    if (!hyperdrive) throw new OfControlError(404, 'Hyperdrive not found')
    return c.json({ data: { hyperdrive: publicHyperdrive(hyperdrive as Record<string, unknown>) } })
  })

  app.delete('/api/v1/cells/:cellId/hyperdrive/:hyperdriveId', async (c) => {
    const cell = c.req.param('cellId')
    const hyperdriveId = parse(resourceId, c.req.param('hyperdriveId'))
    return withAdvisoryLocks(deps, [`hyperdrive:ofdb:${hyperdriveId}`], async (lockClient) => {
      const [referenced] = await rows(
        lockClient,
        `select 1
         from plane_workers w
         join plane_versions v on v.worker_id=w.id,
              jsonb_array_elements(
                case when jsonb_typeof(v.row->'bindings')='array'
                  then v.row->'bindings' else '[]'::jsonb end
              ) binding
        where w.cluster_id=$1 and binding->>'type'='HYPERDRIVE'
          and binding->>'resourceId'=$2
        limit 1`,
        [cell, `ofdb:${hyperdriveId}`]
      )
      if (referenced) throw new OfControlError(409, 'Hyperdrive is referenced by a version')
      const deleted = await lockClient.query(
        'delete from plane_hyperdrives where hyperdrive_id=$1 and cluster_id=$2',
        [hyperdriveId, cell]
      )
      if (deleted.rowCount === 0) throw new OfControlError(404, 'Hyperdrive not found')
      return c.json({ data: { deleted: true } })
    })
  })

  app.put('/api/v1/cells/:cellId/hyperdrive/:hyperdriveId/credential', async (c) => {
    const body = parse(
      z
        .object({
          user: z.string().min(1).max(128),
          password: z.string().min(1).max(1024),
        })
        .strict(),
      await readJson(c)
    )
    const hyperdriveId = parse(resourceId, c.req.param('hyperdriveId'))
    const [existing] = await rows(
      deps,
      'select origin from plane_hyperdrives where hyperdrive_id=$1 and cluster_id=$2',
      [hyperdriveId, c.req.param('cellId')]
    )
    if (!existing) throw new OfControlError(404, 'Hyperdrive not found')
    if (!parseTcpOrigin(String(existing.origin)).ok) {
      throw new OfControlError(
        409,
        'Hyperdrive origin is not a valid postgres TCP URL; recreate the resource before configuring credentials'
      )
    }
    await deps.pool.query(
      `update plane_hyperdrives
          set credential_user=$3, credential_password=$4, credential_version=credential_version+1
        where hyperdrive_id=$1 and cluster_id=$2`,
      [hyperdriveId, c.req.param('cellId'), body.user, deps.secrets.encrypt(body.password)]
    )
    return c.json({ data: { credentialConfigured: true } })
  })

  // Replace the whole connection target in one write: origin plus the
  // credentials that came embedded in the connection URL. Bumping the
  // credential version makes the provider drop sessions on the old target.
  app.put('/api/v1/cells/:cellId/hyperdrive/:hyperdriveId/connection', async (c) => {
    const body = parse(
      z
        .object({
          origin: z.string().min(1).max(ORIGIN_MAX_LENGTH),
          user: z.string().min(1).max(128),
          password: z.string().min(1).max(1024),
        })
        .strict(),
      await readJson(c)
    )
    assertOriginNoCredentials(body.origin)
    const connectionShape = parseTcpOrigin(body.origin)
    if (!connectionShape.ok) {
      throw new OfControlError(400, connectionShape.error)
    }
    await assertPublicHyperdriveHost(connectionShape.parts.host, deps.resolveDns)
    const hyperdriveId = parse(resourceId, c.req.param('hyperdriveId'))
    const updated = await deps.pool.query(
      `update plane_hyperdrives
          set origin=$3, credential_user=$4, credential_password=$5,
              credential_version=credential_version+1
        where hyperdrive_id=$1 and cluster_id=$2`,
      [
        hyperdriveId,
        c.req.param('cellId'),
        body.origin,
        body.user,
        deps.secrets.encrypt(body.password),
      ]
    )
    if (updated.rowCount === 0) throw new OfControlError(404, 'Hyperdrive not found')
    const [hyperdrive] = await rows(
      deps,
      'select * from plane_hyperdrives where hyperdrive_id=$1',
      [hyperdriveId]
    )
    return c.json({ data: { hyperdrive: publicHyperdrive(hyperdrive as Record<string, unknown>) } })
  })

  // Workers whose versions bind this config — the same reference set that
  // blocks deletion, with whether the active version is among them.
  app.get('/api/v1/cells/:cellId/hyperdrive/:hyperdriveId/workers', async (c) => {
    const cell = c.req.param('cellId')
    const hyperdriveId = parse(resourceId, c.req.param('hyperdriveId'))
    const [exists] = await rows(
      deps,
      'select 1 from plane_hyperdrives where hyperdrive_id=$1 and cluster_id=$2',
      [hyperdriveId, cell]
    )
    if (!exists) throw new OfControlError(404, 'Hyperdrive not found')
    const list = await rows(
      deps,
      `select w.id as worker_id, w.name, w.team_id,
              bool_or(v.version_id = w.active_version_id) as active,
              coalesce(array_agg(distinct binding->>'name')
                filter (where binding->>'name' is not null), '{}') as binding_names
         from plane_workers w
         join plane_versions v on v.worker_id=w.id,
              jsonb_array_elements(
                case when jsonb_typeof(v.row->'bindings')='array'
                  then v.row->'bindings' else '[]'::jsonb end
              ) binding
        where w.cluster_id=$1 and binding->>'type'='HYPERDRIVE'
          and binding->>'resourceId'=$2
        group by w.id, w.name, w.team_id
        order by w.team_id, w.name`,
      [cell, `ofdb:${hyperdriveId}`]
    )
    return c.json({
      data: {
        workers: list.map((r) => ({
          workerId: String(r.worker_id),
          name: String(r.name),
          teamId: String(r.team_id),
          active: r.active === true,
          bindingNames: (r.binding_names as string[] | null) ?? [],
        })),
      },
    })
  })

  // The binding carries only a server-minted identity; credential material is
  // write-only here and is exposed solely through the cell render-inputs channel.
  app.get('/api/v1/cells/:cellId/hyperdrive/:hyperdriveId/binding', async (c) => {
    const [hyperdrive] = await rows(
      deps,
      `select * from plane_hyperdrives
        where hyperdrive_id=$1 and cluster_id=$2`,
      [parse(resourceId, c.req.param('hyperdriveId')), c.req.param('cellId')]
    )
    if (!hyperdrive) throw new OfControlError(404, 'Hyperdrive not found')
    return c.json({
      data: {
        binding: {
          type: 'HYPERDRIVE',
          resourceId: hyperdriveResourceId('database', String(hyperdrive.hyperdrive_id)),
        },
        credentialConfigured:
          typeof hyperdrive.credential_user === 'string' && hyperdrive.credential_user.length > 0,
        credentialNote:
          'connection credentials are write-only in the plane and delivered only to the cell provider',
      },
    })
  })
}
