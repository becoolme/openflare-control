import { randomUUID } from 'node:crypto'
import type { Context, Hono } from 'hono'
import { z } from 'zod'
import { OfControlError } from 'openflare-control'
import { auditHint, recordAudit } from '../audit.js'
import { secretContexts } from '../secretContexts.js'
import {
  type AdminDeps,
  isMaster,
  parse,
  readJson,
  requireMasterToken,
  requireTeam,
  rows,
  teamId,
  withAdvisoryLocks,
} from './context.js'

export const cloudflareTokenInput = z
  .object({
    name: z
      .string()
      .trim()
      .min(1)
      .max(64)
      .regex(/^[\p{L}\p{N}\p{M} ._-]+$/u),
    token: z
      .string()
      .trim()
      .min(1)
      .max(512)
      .regex(/^[A-Za-z0-9._~-]+$/),
  })
  .strict()
export const cloudflareDnsStatus = z.enum([
  'configured',
  'no_match',
  'conflict',
  'unavailable',
  'no_target',
])
type Status = z.infer<typeof cloudflareDnsStatus>
const zone = z.object({
  id: z.string().regex(/^[a-zA-Z0-9_-]+$/),
  name: z.string().min(1),
  status: z.string(),
})
const record = z.object({ type: z.string(), name: z.string(), content: z.string().optional() })
const envelope = z.object({
  success: z.literal(true),
  result: z.unknown(),
  result_info: z
    .object({
      total_pages: z.number().int().nonnegative().optional(),
      total_count: z.number().int().nonnegative().optional(),
    })
    .optional(),
})
const root = 'https://api.cloudflare.com/client/v4/zones'
const maxTokens = 10
const maxProviderBytes = 1024 * 1024
type Token = { id: string; token: string }
type Match = Token & { zoneId: string; domain: string }

// Read provider bodies with a byte cap before JSON parsing so an oversized
// response cannot force the whole payload into memory.
async function providerJson(response: Response): Promise<unknown> {
  const declared = Number(response.headers.get('content-length') ?? '')
  if (Number.isFinite(declared) && declared > maxProviderBytes) {
    await response.body?.cancel().catch(() => {})
    throw new Error('Cloudflare response too large')
  }
  if (!response.body) throw new Error('Cloudflare response empty')
  const reader = response.body.getReader()
  const chunks: Buffer[] = []
  let total = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      total += value.byteLength
      if (total > maxProviderBytes) {
        await reader.cancel().catch(() => {})
        throw new Error('Cloudflare response too large')
      }
      chunks.push(Buffer.from(value))
    }
  } finally {
    reader.releaseLock()
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'))
}

// Keep provider bodies, headers and challenge values out of errors and audit.
async function request(
  key: Token,
  path: string,
  signal: AbortSignal,
  body?: Record<string, unknown>
) {
  const response = await fetch(root + path, {
    method: body ? 'POST' : 'GET',
    redirect: 'error',
    signal,
    headers: { Authorization: 'Bearer ' + key.token, 'Content-Type': 'application/json' },
    ...(body ? { body: JSON.stringify(body) } : {}),
  })
  if (!response.ok) throw new Error('Cloudflare request failed')
  return envelope.parse(await providerJson(response))
}

// Candidate zone names for a hostname, longest first. A zone can be the
// hostname itself or any parent domain with at least two labels.
function zoneCandidates(hostname: string): string[] {
  const labels = hostname.toLowerCase().split('.')
  const candidates: string[] = []
  for (let i = 0; i < labels.length - 1; i++) candidates.push(labels.slice(i).join('.'))
  return candidates
}

async function matchingZones(key: Token, hostname: string, signal: AbortSignal) {
  for (const name of zoneCandidates(hostname)) {
    const data = await request(
      key,
      '?name=' + encodeURIComponent(name) + '&status=active&per_page=50',
      signal
    )
    const found = z
      .array(zone)
      .parse(data.result)
      .filter((z) => z.status === 'active' && z.name.toLowerCase() === name)
    if (found.length) return found
  }
  return []
}

async function validateToken(key: Token, signal: AbortSignal): Promise<number> {
  const data = await request(key, '?status=active&per_page=1', signal)
  const batch = z
    .array(zone)
    .parse(data.result)
    .filter((z) => z.status === 'active')
  if (!batch.length) throw new Error('No zones')
  return data.result_info?.total_count ?? batch.length
}

export function registerCloudflareDns(app: Hono, deps: AdminDeps) {
  const base = '/api/v1/teams/:teamId/cloudflare-tokens'
  app.get(base, async (c) => {
    requireMasterToken(c, deps)
    const team = parse(teamId, c.req.param('teamId'))
    await requireTeam(deps, team)
    const tokens = await rows(
      deps,
      'select id,name from plane_cloudflare_tokens where team_id=$1 order by created_at,id',
      [team]
    )
    return c.json({ data: { tokens } })
  })
  app.post(base, async (c) => {
    requireMasterToken(c, deps)
    const team = parse(teamId, c.req.param('teamId'))
    await requireTeam(deps, team)
    const id = randomUUID()
    const event = { teamId: team, resourceKind: 'cloudflare_token', resourceId: id }
    auditHint(c, { ...event, action: 'cloudflare.token.create' })
    const input = parse(cloudflareTokenInput, await readJson(c))
    if (input.name === input.token)
      throw new OfControlError(400, 'Use a separate name for the token')
    // Refuse a duplicate name or a full team before making a provider call.
    await withAdvisoryLocks(deps, ['cloudflare:' + team], async (client) => {
      const existing = await rows(
        client,
        'select name from plane_cloudflare_tokens where team_id=$1',
        [team]
      )
      if (existing.length >= maxTokens || existing.some((t) => t.name === input.name))
        throw new OfControlError(409, 'Token name already used or team limit reached')
    })
    let count: number
    try {
      count = await validateToken({ id, token: input.token }, AbortSignal.timeout(8000))
    } catch {
      await recordAudit(c, { ...event, action: 'cloudflare.zone.list', outcome: 'failed' })
      throw new OfControlError(
        400,
        'No accessible active Cloudflare zones. Check the token and Zone Read permission.'
      )
    }
    await recordAudit(c, { ...event, action: 'cloudflare.zone.list', details: { count } })
    await withAdvisoryLocks(deps, ['cloudflare:' + team], async (client) => {
      const existing = await rows(
        client,
        'select name from plane_cloudflare_tokens where team_id=$1',
        [team]
      )
      if (existing.length >= maxTokens || existing.some((t) => t.name === input.name))
        throw new OfControlError(409, 'Token name already used or team limit reached')
      await client.query(
        'insert into plane_cloudflare_tokens (id,team_id,name,sealed) values ($1,$2,$3,$4)',
        [
          id,
          team,
          input.name,
          deps.secrets.encrypt(input.token, secretContexts.cloudflareToken(team, id)),
        ]
      )
      await recordAudit(c, { ...event, action: 'cloudflare.token.create' }, client)
    })
    return c.json({ data: { id, name: input.name } }, 201)
  })
  app.delete(`${base}/:id`, async (c) => {
    requireMasterToken(c, deps)
    const team = parse(teamId, c.req.param('teamId'))
    const id = parse(z.string().uuid(), c.req.param('id'))
    const event = {
      teamId: team,
      action: 'cloudflare.token.delete',
      resourceKind: 'cloudflare_token',
      resourceId: id,
    }
    auditHint(c, event)
    await withAdvisoryLocks(deps, ['cloudflare:' + team], async (client) => {
      const result = await client.query(
        'delete from plane_cloudflare_tokens where team_id=$1 and id=$2',
        [team, id]
      )
      if (!result.rowCount) throw new OfControlError(404, 'Cloudflare token not found')
      await recordAudit(c, event, client)
    })
    return c.json({ data: { deleted: true } })
  })
}

// The claim has committed. External calls must not hold a publication lock or
// suppress the normal audit event for the parent domain operation.
export async function configureCloudflareDns(
  c: Context,
  deps: AdminDeps,
  team: string,
  hostname: string,
  challenge: string | undefined,
  target: string | null
): Promise<{ cloudflareDns?: Status }> {
  if (!challenge || !isMaster(c)) return {}
  const recorded = c.get('auditRecorded')
  const signal = AbortSignal.timeout(12000)
  const log = async (
    id: string,
    action: string,
    details: Record<string, unknown>,
    failed = false
  ) => {
    await recordAudit(c, {
      teamId: team,
      action: 'cloudflare.' + action,
      resourceKind: 'cloudflare_token',
      resourceId: id,
      details: { hostname, ...details },
      outcome: failed ? 'failed' : 'success',
    })
  }
  try {
    const stored = await rows(
      deps,
      'select id,sealed from plane_cloudflare_tokens where team_id=$1 order by created_at,id',
      [team]
    )
    if (!stored.length) return {}
    if (!target || target === hostname) return { cloudflareDns: 'no_target' }
    const matches: Match[] = []
    let failed = false
    for (const row of stored) {
      const id = String(row.id)
      try {
        const token = deps.secrets.decrypt(
          String(row.sealed),
          secretContexts.cloudflareToken(team, id)
        )
        const candidates = await matchingZones({ id, token }, hostname, signal)
        await log(id, 'zone.list', { matched: candidates.length })
        for (const z of candidates) matches.push({ id, token, zoneId: z.id, domain: z.name })
      } catch {
        failed = true
        await log(id, 'zone.list', {}, true)
      }
    }
    matches.sort((a, b) => b.domain.length - a.domain.length)
    const best = matches[0]
    if (!best) return { cloudflareDns: failed ? 'unavailable' : 'no_match' }
    // Never retry via a parent zone or across two conflicting zone IDs.
    const sameZone = matches.filter((m) => m.domain === best.domain)
    if (sameZone.some((m) => m.zoneId !== best.zoneId)) {
      await log(best.id, 'dns.conflict', { zone: best.domain }, true)
      return { cloudflareDns: 'conflict' }
    }
    for (const key of sameZone) {
      const path = '/' + key.zoneId + '/dns_records'
      const plan: { type: string; name: string; content: string }[] = [
        { type: 'CNAME', name: hostname, content: target },
        { type: 'TXT', name: '_openflare.' + hostname, content: challenge },
      ]
      const missing: typeof plan = []
      let operation = 'dns.list'
      let type = ''
      try {
        for (const item of plan) {
          type = item.type
          const data = await request(
            key,
            path + '?name=' + encodeURIComponent(item.name) + '&per_page=100',
            signal
          )
          if ((data.result_info?.total_pages ?? 1) > 1) throw new Error('Incomplete DNS records')
          const existing = z
            .array(record)
            .parse(data.result)
            .filter((r) => r.name.toLowerCase() === item.name)
          await log(key.id, operation, { type, zone: key.domain })
          const conflict = existing.some(
            (r) =>
              r.type === 'NS' ||
              (type === 'CNAME'
                ? ['A', 'AAAA'].includes(r.type) ||
                  (r.type === 'CNAME' && r.content?.toLowerCase().replace(/\.$/, '') !== target)
                : r.type === 'CNAME')
          )
          if (conflict) {
            await log(key.id, 'dns.conflict', { type, zone: key.domain }, true)
            return { cloudflareDns: 'conflict' }
          }
          if (
            !existing.some(
              (r) =>
                r.type === type &&
                (type === 'CNAME' || r.content === challenge || r.content === '"' + challenge + '"')
            )
          )
            missing.push(item)
        }
        // Write the verification record first. Never update or remove existing records.
        operation = 'dns.create'
        for (const item of missing.reverse()) {
          type = item.type
          await log(key.id, 'dns.attempt', { type, zone: key.domain })
          await request(key, path, signal, {
            ...item,
            ttl: 1,
            ...(type === 'CNAME' ? { proxied: false } : { content: '"' + challenge + '"' }),
          })
          await log(key.id, operation, { type, zone: key.domain })
        }
        await log(key.id, 'dns.ready', { zone: key.domain, created: missing.length })
        return { cloudflareDns: 'configured' }
      } catch {
        await log(key.id, operation, { type, zone: key.domain }, true)
      }
    }
    return { cloudflareDns: 'unavailable' }
  } catch {
    // The hostname has already committed. Report failure without logging the
    // provider response, request headers, or any part of the credential.
    console.warn('Cloudflare DNS setup unavailable', { team, hostname })
    return { cloudflareDns: 'unavailable' }
  } finally {
    c.set('auditRecorded', recorded ?? false)
  }
}
