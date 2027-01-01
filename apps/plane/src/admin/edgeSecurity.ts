import { edgeAnalyticsQuery, edgeAnalyticsRow, readEdgeAnalytics } from '../edgeAnalytics.js'
import { projectEdgePolicy } from '../edgeProjection.js'
import { CONTAINER_MIGRATION_SOURCE_SHADOW_STATES } from '../containerMigrationShadow.js'
import { isDeepStrictEqual } from 'node:util'
import type { Hono } from 'hono'
import type { Pool, PoolClient } from 'pg'
import { z } from 'zod'
import { OfControlError, parseCidr, parseIpv4 } from 'openflare-control'
import { auditHint, recordAudit } from '../audit.js'
import { createPlaneCellTx } from '../planeCellTx.js'
import { publishCellInTransaction } from '../publish.js'
import {
  type AdminDeps,
  parse,
  readJson,
  requireMasterToken,
  requireTeam,
  teamId,
} from './context.js'

const id = z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/)
const label = z.string().trim().min(1).max(80)
const invalidNetwork =
  'Invalid IP network: use a canonical CIDR without host bits or IPv4-mapped IPv6'
function validNetwork(value: string) {
  // Same grammar as the runtime policy check, which rejects the whole cell
  // snapshot when any tenant policy fails it: a canonical network (no bits
  // set beyond the prefix) and no IPv4-mapped IPv6 address, which would
  // never match the canonical IPv4 client address the runtime compares.
  const bare = !value.includes('/')
  const parsed = parseCidr(bare ? `${value}/${parseIpv4(value) === null ? 128 : 32}` : value)
  return !!parsed && (parsed.family === 4 || parsed.network >> 32n !== 0xffffn)
}
const condition = z
  .object({
    field: z.enum([
      'ip',
      'list',
      'country',
      'asn',
      'host',
      'path',
      'method',
      'header',
      'agent',
      'query',
    ]),
    op: z.enum(['is', 'not', 'prefix', 'contains', 'missing']),
    name: z.string().max(64),
    value: z.string().max(256),
  })
  .strict()
  .refine((c) => {
    if (c.field === 'header' && !/^[a-zA-Z0-9_-]+$/.test(c.name)) return false
    if (c.op === 'missing')
      return ['ip', 'asn', 'country', 'header', 'agent', 'query'].includes(c.field)
    if (!c.value) return false
    if (['ip', 'list', 'country', 'asn'].includes(c.field) && !['is', 'not'].includes(c.op))
      return false
    if (c.field === 'country') return /^[A-Z]{2}$/.test(c.value)
    if (c.field === 'asn') return /^\d{1,10}$/.test(c.value) && Number(c.value) <= 4294967295
    return true
  }, 'Invalid match')
const rule = z
  .object({
    id,
    name: label,
    resource: z.string().max(256),
    host: z.string().max(253),
    port: z.string().max(128),
    action: z.enum(['block', 'log', 'limit', 'skip']),
    priority: z.number().int().min(0).max(10000).optional(),
    countBy: z.enum(['ip', 'ipHost', 'ipPath', 'ipHostPath', 'identity']).optional(),
    mitigationSeconds: z.number().int().min(0).max(86400).optional(),
    skipRules: z.array(id).min(1).max(100).optional(),
    enabled: z.boolean(),
    simulate: z.boolean(),
    rate: z.number().int().min(1).max(1000000),
    burst: z.number().int().min(1).max(1000000),
    period: z.number().int().min(1).max(86400),
    groups: z.array(z.array(condition).min(1).max(8)).max(8),
  })
  .strict()
export const edgeInput = z
  .object({
    revision: z.number().int().nonnegative(),
    rules: z.array(rule).max(100),
    lists: z
      .array(
        z
          .object({
            id,
            name: label,
            entries: z.array(z.string().max(49)).min(1).max(512),
          })
          .strict()
      )
      .max(32),
  })
  .strict()
  .refine(({ rules, lists }) => {
    const keys = new Set(lists.map((l) => l.id))
    return (
      rules.every((r) => !keys.has(r.id)) &&
      keys.size === lists.length &&
      new Set(rules.map((r) => r.id)).size === rules.length &&
      rules.every((r) => r.groups.flat().every((c) => c.field !== 'list' || keys.has(c.value)))
    )
  }, 'Duplicate ID or missing IP list')
  .superRefine(({ rules, lists }, ctx) => {
    const byId = new Map(rules.map((r, index) => [r.id, { r, index }]))
    for (const [index, r] of rules.entries()) {
      const problem = (message: string) =>
        ctx.addIssue({ code: 'custom', path: ['rules', index], message })
      if (r.action !== 'limit' && (r.countBy !== undefined || r.mitigationSeconds !== undefined))
        problem('Only rate limits can configure counting and mitigation')
      if (r.action !== 'skip') {
        if (r.skipRules) problem('Only Skip can select target rules')
        continue
      }
      if (
        !r.groups.length ||
        !r.skipRules?.length ||
        new Set(r.skipRules).size !== r.skipRules.length
      ) {
        problem('Skip requires conditions and distinct target rules')
        continue
      }
      for (const target of r.skipRules) {
        const entry = byId.get(target)
        if (
          !entry ||
          entry.r.resource !== r.resource ||
          entry.r.action === 'skip' ||
          (entry.r.action !== 'limit' &&
            ((entry.r.priority ?? 1000) < (r.priority ?? 1000) ||
              ((entry.r.priority ?? 1000) === (r.priority ?? 1000) && entry.index <= index)))
        ) {
          problem('Skip can only target later rules on the same resource')
          break
        }
      }
    }
    const badList = lists.some((l) => l.entries.some((entry) => !validNetwork(entry)))
    const badCondition = rules.some((r) =>
      r.groups.some((group) =>
        group.some((c) => c.field === 'ip' && c.op !== 'missing' && !validNetwork(c.value))
      )
    )
    if (badList || badCondition) ctx.addIssue({ code: 'custom', message: invalidNetwork })
  })
export type EdgePolicy = Pick<z.infer<typeof edgeInput>, 'rules' | 'lists'>

export const edgeEvent = z
  .object({
    team: teamId,
    resource: z.string().min(1).max(256),
    host: z.string().min(1).max(253),
    rule: id,
    time: z.number().int().nonnegative(),
    action: z.enum(['block', 'log', 'limit', 'skip']),
    simulate: z.boolean(),
    country: z.string().max(3).nullable(),
    asn: z.number().int().nonnegative().nullable(),
  })
  .strict()
// IDs are at most 64 characters. Together with six ID samples per change set,
// eight moved rules keep the worst-case audit shape (100 rules, 32 lists, every
// ID at full length) below the shared 4 KiB details cap.
export const AUDIT_MOVED_RULES_MAX = 8

/** Rule order changes among rules present before and after, so inserting or
 * removing a rule does not look like a reorder. Only IDs and positions are
 * returned, never rule conditions or list entries. */
function ruleOrderChange(before: readonly { id: string }[], after: readonly { id: string }[]) {
  const beforeIds = before.map((r) => r.id)
  const afterIds = after.map((r) => r.id)
  const afterSet = new Set(afterIds)
  const beforeShared = beforeIds.filter((id) => afterSet.has(id))
  const shared = new Set(beforeShared)
  const afterShared = afterIds.filter((id) => shared.has(id))
  const reordered = beforeShared.some((id, index) => afterShared[index] !== id)
  if (!reordered) return { orderChanged: false, moved: [], movedTotal: 0 }
  const beforePositions = new Map(beforeIds.map((id, index) => [id, index]))
  const afterPositions = new Map(afterIds.map((id, index) => [id, index]))
  const moved = afterShared.flatMap((id) => {
    const from = beforePositions.get(id)!
    const to = afterPositions.get(id)!
    return from === to ? [] : [{ id, from, to }]
  })
  return {
    orderChanged: true,
    moved: moved.slice(0, AUDIT_MOVED_RULES_MAX),
    movedTotal: moved.length,
  }
}

function idChanges<T extends { id: string }>(before: readonly T[], after: readonly T[]) {
  return {
    added: after.filter((a) => !before.some((b) => b.id === a.id)).map((a) => a.id),
    removed: before.filter((a) => !after.some((b) => b.id === a.id)).map((a) => a.id),
    updated: after
      .filter((a) => before.some((b) => b.id === a.id && !isDeepStrictEqual(b, a)))
      .map((a) => a.id),
  }
}

/** Audit details for a policy update: changed IDs plus a bounded rule order
 * indicator and moved rule IDs/positions. */
export function edgePolicyAuditChanges(
  before: readonly { id: string }[],
  after: readonly { id: string }[]
) {
  return { ...idChanges(before, after), ...ruleOrderChange(before, after) }
}

type EdgeAuditPolicy = {
  rules?: ReadonlyArray<{ id: string } & Record<string, unknown>>
  lists?: ReadonlyArray<{ id: string } & Record<string, unknown>>
}

// Counts and omission numbers stay exact; only the ID lists are sampled.
export const AUDIT_ID_SAMPLE_LIMIT = 6

function summarizeIds(ids: string[]) {
  return {
    count: ids.length,
    sampleIds: ids.slice(0, AUDIT_ID_SAMPLE_LIMIT),
    omittedCount: Math.max(0, ids.length - AUDIT_ID_SAMPLE_LIMIT),
  }
}

function summarizeIdChanges(changes: ReturnType<typeof idChanges>) {
  return {
    added: summarizeIds(changes.added),
    removed: summarizeIds(changes.removed),
    updated: summarizeIds(changes.updated),
  }
}

/** Bounded audit details for a policy replacement. Only identifiers and rule
 * positions are copied: rule conditions and list networks never enter the
 * audit log. */
export function edgePolicyAuditDetails(
  revision: number,
  before: EdgeAuditPolicy | undefined,
  after: EdgeAuditPolicy
): Record<string, unknown> {
  const rules = edgePolicyAuditChanges(before?.rules ?? [], after.rules ?? [])
  return {
    revision,
    rules: {
      ...summarizeIdChanges(rules),
      orderChanged: rules.orderChanged,
      moved: rules.moved,
      movedTotal: rules.movedTotal,
    },
    lists: summarizeIdChanges(idChanges(before?.lists ?? [], after.lists ?? [])),
  }
}

export const edgeView = z.object({
  revision: z.number(),
  rules: z.array(rule),
  lists: edgeInput.shape.lists,
  resources: z.array(
    z.object({
      id: z.string(),
      name: z.string(),
      kind: z.string(),
      cell: z.string(),
      ports: z.array(z.string()),
      hosts: z.array(z.string()),
    })
  ),
  events: z.array(edgeEvent),
  analytics: z.array(edgeAnalyticsRow).optional(),
})
async function resources(db: Pool | PoolClient, team: string) {
  return (
    await db.query<{
      id: string
      name: string
      cell: string
      kind: string
      ports: string[]
      hosts: string[]
    }>(
      `
 select w.id,coalesce((select b.bucket_name from plane_r2_buckets b
 where b.team_id=w.team_id and w.name='sys-r2-'||left(regexp_replace(b.bucket_id,'^(ofp|of)-',''),24)),w.name) as name,w.cluster_id as cell,case when w.name like 'sys-r2-%' then 'R2' else 'Worker' end as kind,
 array[]::text[] as ports,array(select hostname from plane_hostnames h where h.worker_id=w.id order by hostname) as hosts
 from plane_workers w where w.team_id=$1 and w.runtime='OF'
 union all
 select a.container_id,a.name,a.cluster_id,'App',
 array(select port->>'name' from jsonb_array_elements(d.spec->'ports') port where port->>'protocol'='http'),
 array(select hostname from plane_hostnames h where h.container_id=a.container_id order by hostname)
 from plane_containers a left join plane_container_deployments d on d.deployment_id=a.active_deployment_id
 where a.team_id=$1 and a.deleted_at is null order by name,id`,
      [team]
    )
  ).rows
}

export function registerEdgeSecurity(app: Hono, deps: AdminDeps) {
  const base = '/api/v1/teams/:teamId/edge-security'
  app.get(base, async (c) => {
    requireMasterToken(c, deps)
    const team = parse(teamId, c.req.param('teamId'))
    await requireTeam(deps, team)
    const filters = parse(edgeAnalyticsQuery, c.req.query())
    const [saved, targets, events, analytics] = await Promise.all([
      deps.pool.query('select revision,policy from plane_edge_security where team_id=$1', [team]),
      resources(deps.pool, team),
      deps.pool.query(
        "select sample from plane_security_events where team_id=$1 and observed_at>now()-interval '7 days' order by observed_at desc limit 200",
        [team]
      ),
      filters.window ? readEdgeAnalytics(deps.pool, team, filters) : undefined,
    ])
    const row = saved.rows[0]
    return c.json({
      data: {
        revision: row?.revision ?? 0,
        rules: row?.policy.rules ?? [],
        lists: row?.policy.lists ?? [],
        resources: targets,
        events: events.rows.map((r) => r.sample),
        analytics,
      },
    })
  })
  app.put(base, async (c) => {
    requireMasterToken(c, deps)
    const team = parse(teamId, c.req.param('teamId'))
    await requireTeam(deps, team)
    const event = {
      teamId: team,
      action: 'security.policy.update',
      resourceKind: 'edge_security',
      resourceId: team,
    }
    auditHint(c, event)
    const { rules, lists, revision } = parse(edgeInput, await readJson(c, 128 * 1024))
    const signing = deps.signing
    if (!signing) throw new OfControlError(501, 'Signing is not configured')
    const client = await deps.pool.connect()
    try {
      await client.query('begin')
      await client.query('select 1 from plane_teams where team_id=$1 for update', [team])
      const saved = (
        await client.query('select revision,policy from plane_edge_security where team_id=$1', [
          team,
        ])
      ).rows[0]
      if ((saved?.revision ?? 0) !== revision)
        throw new OfControlError(409, 'Policy changed. Refresh and retry.')
      const targets = await resources(client, team)
      for (const rule of rules) {
        if (!rule.resource && !rule.host && !rule.port) continue
        const target = targets.find((r) => r.id === rule.resource)
        // An unchanged orphan is inert. Removing a domain or app must not
        // prevent edits to unrelated rules.
        if (saved?.policy.rules.some((old: unknown) => isDeepStrictEqual(old, rule))) continue
        if (
          !target ||
          (rule.host && !target.hosts.includes(rule.host)) ||
          (rule.port && !target.ports.includes(rule.port)) ||
          (rule.host && rule.port)
        )
          throw new OfControlError(400, 'Invalid security scope')
      }
      await client.query(
        'insert into plane_edge_security(team_id,revision,policy) values ($1,$2,$3) on conflict(team_id) do update set revision=excluded.revision,policy=excluded.policy',
        [team, revision + 1, { rules, lists }]
      )
      const retained = await client.query<{ id: string; cell: string }>(
        `
        select m.container_id as id,m.source_cell_id as cell from plane_container_migrations m
        join plane_containers a on a.container_id=m.container_id
        where a.team_id=$1 and a.deleted_at is null and m.state=any($2::text[])
        and m.source_cleanup_state='retained'
        and (m.source_retain_until>now() or (m.origin_kind='lost-cell-restore' and m.source_retain_until is null))`,
        [team, [...CONTAINER_MIGRATION_SOURCE_SHADOW_STATES]]
      )
      const byCell = new Map<string, Set<string>>()
      for (const target of [...targets, ...retained.rows]) {
        const ids = byCell.get(target.cell) ?? new Set<string>()
        ids.add(target.id)
        byCell.set(target.cell, ids)
      }
      // Compare both sides so moves, list changes and removals reach every
      // affected cell without republishing unrelated workloads.
      const cells = [...byCell.keys()].sort()
      for (const cellId of cells) {
        const ids = byCell.get(cellId)!
        if (
          isDeepStrictEqual(
            projectEdgePolicy(saved?.policy, ids),
            projectEdgePolicy({ rules, lists }, ids)
          )
        )
          continue
        await client.query('select 1 from plane_cells where cluster_id=$1 for update', [cellId])
        await publishCellInTransaction(createPlaneCellTx(client, cellId), {
          cellId,
          signing,
          cause: 'EDGE_SECURITY',
          requestTeamId: team,
        })
      }
      await recordAudit(
        c,
        {
          ...event,
          details: edgePolicyAuditDetails(revision + 1, saved?.policy, { rules, lists }),
        },
        client
      )
      await client.query('commit')
      return c.json({ data: { revision: revision + 1 } })
    } catch (err) {
      await client.query('rollback')
      throw err
    } finally {
      client.release()
    }
  })
}
