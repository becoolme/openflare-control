import type { Hono } from 'hono'
import { z } from 'zod'
import { OfControlError, hyperdriveResourceId } from 'openflare-control'
import { lookup as dnsLookup } from 'node:dns/promises'
import { isIP } from 'node:net'
import { parseTcpOrigin } from '../../hyperdriveOrigin.js'
import {
  blockedEgressHost,
  normalizeHostname,
  resolvesGloballyRoutable,
  unbracketIpLiteral,
  type OutboundDnsLookup,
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
import { filterRowsForTeamFeature } from '../../featureGates.js'
import { secretContexts } from '../../secretContexts.js'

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

/** Body of `PUT .../hyperdrive/{hyperdriveId}/credential`. Write-only. */
export const hyperdriveCredentialInput = z
  .object({
    user: z.string().min(1).max(128),
    password: z.string().min(1).max(1024),
  })
  .strict()

/** Body of `PUT .../hyperdrive/{hyperdriveId}/connection`. Write-only. */
export const hyperdriveConnectionInput = z
  .object({
    origin: z.string().min(1).max(ORIGIN_MAX_LENGTH),
    user: z.string().min(1).max(128),
    password: z.string().min(1).max(1024),
  })
  .strict()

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

async function assertPublicHyperdriveHost(host: string, resolve: OutboundDnsLookup): Promise<void> {
  if (process.env.OF_ALLOW_PRIVATE_PG_ORIGIN === '1') return
  if (blockedEgressHost(host, 'public') || isClusterOrUnqualifiedHost(host)) {
    throw new OfControlError(400, 'Hyperdrive origin host is not allowed by the egress policy')
  }
  if (!(await resolvesGloballyRoutable(host, resolve))) {
    throw new OfControlError(
      400,
      'Hyperdrive origin host must resolve only to globally routable addresses'
    )
  }
}

export function registerHyperdriveService(app: Hono, deps: AdminDeps): void {
  const resolveHyperdriveHost =
    deps.hyperdriveDnsLookup ?? (dnsLookup as unknown as OutboundDnsLookup)
  app.get('/api/v1/cells/:cellId/hyperdrive', async (c) => {
    const team = c.req.query('teamId')
    const list = await rows(
      deps,
      `select * from plane_hyperdrives
        where cluster_id=$1 and ($2::text is null or team_id=$2)
        order by team_id, name`,
      [c.req.param('cellId'), team ?? null]
    )
    const visible = filterRowsForTeamFeature(deps.featureFlags, 'hyperdrive', list, (row) =>
      typeof row.team_id === 'string' ? row.team_id : null
    )
    return c.json({
      data: { hyperdrives: visible.map((r) => publicHyperdrive(r as Record<string, unknown>)) },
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
    await assertPublicHyperdriveHost(originShape.parts.host, resolveHyperdriveHost)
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
        body.credentials
          ? deps.secrets.encrypt(
              body.credentials.password,
              secretContexts.hyperdriveCredentialPassword(id)
            )
          : null,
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
    const body = parse(hyperdriveCredentialInput, await readJson(c))
    const hyperdriveId = parse(resourceId, c.req.param('hyperdriveId'))
    const [existing] = await rows(
      deps,
      'select origin from plane_hyperdrives where hyperdrive_id=$1 and cluster_id=$2',
      [hyperdriveId, c.req.param('cellId')]
    )
    if (!existing) throw new OfControlError(404, 'Hyperdrive not found')
    const originShape = parseTcpOrigin(String(existing.origin))
    if (!originShape.ok) {
      throw new OfControlError(
        409,
        'Hyperdrive origin is not a valid postgres TCP URL; recreate the resource before configuring credentials'
      )
    }
    await assertPublicHyperdriveHost(originShape.parts.host, resolveHyperdriveHost)
    await deps.pool.query(
      `update plane_hyperdrives
          set credential_user=$3, credential_password=$4, credential_version=credential_version+1
        where hyperdrive_id=$1 and cluster_id=$2`,
      [
        hyperdriveId,
        c.req.param('cellId'),
        body.user,
        deps.secrets.encrypt(
          body.password,
          secretContexts.hyperdriveCredentialPassword(hyperdriveId)
        ),
      ]
    )
    return c.json({ data: { credentialConfigured: true } })
  })

  // Replace the whole connection target in one write: origin plus the
  // credentials that came embedded in the connection URL. Bumping the
  // credential version makes the provider drop sessions on the old target.
  app.put('/api/v1/cells/:cellId/hyperdrive/:hyperdriveId/connection', async (c) => {
    const body = parse(hyperdriveConnectionInput, await readJson(c))
    assertOriginNoCredentials(body.origin)
    const connectionShape = parseTcpOrigin(body.origin)
    if (!connectionShape.ok) {
      throw new OfControlError(400, connectionShape.error)
    }
    await assertPublicHyperdriveHost(connectionShape.parts.host, resolveHyperdriveHost)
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
        deps.secrets.encrypt(
          body.password,
          secretContexts.hyperdriveCredentialPassword(hyperdriveId)
        ),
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
