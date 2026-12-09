/**
 * Team build quotas (docs/image-build-pipeline.md §13.1).
 *
 * A nullable quota column means the platform default; zero disables the
 * dimension. Enqueue is the admission point and counts every non-terminal
 * build. Claim re-checks concurrency against builds a runner already holds
 * (QUEUED rows excluded, since the build being claimed is one of them), so a
 * team whose concurrency was lowered after admission cannot start more
 * builds than the new limit. Monthly usage is always derived from terminal
 * build rows, never from a mutable counter, so it survives a plane restart
 * and a lost replica.
 */
import type { PoolClient } from 'pg'
import { OfControlError } from 'openflare-control'

export const DEFAULT_BUILD_CONCURRENCY = 2
export const DEFAULT_BUILDS_MONTH = 500
export const DEFAULT_BUILD_MINUTES_MONTH = 1000

/** Rough enqueue estimate: one minute per 10 MiB of compressed context. */
export const ESTIMATED_BUILD_BYTES_PER_MINUTE = 10 * 1024 * 1024

export const BUILD_QUOTA_CODE = 'OF_BUILD_QUOTA_EXCEEDED'

const NON_TERMINAL = "('QUEUED','PREPARING','BUILDING','PUSHING')"
const CLAIMED = "('PREPARING','BUILDING','PUSHING')"
const TERMINAL = "('SUCCEEDED','FAILED','CANCELED','SUPERSEDED')"

export type BuildQuotaDimension = 'buildConcurrency' | 'buildsMonth' | 'buildMinutesMonth'

export interface BuildQuotaLimits {
  concurrency: number
  buildsMonth: number
  minutesMonth: number
}

export interface BuildQuotaUsage {
  /** Every non-terminal build, queued or running (enqueue admission). */
  activeBuilds: number
  /** Non-terminal builds a runner has claimed (claim admission). */
  runningBuilds: number
  buildsThisMonth: number
  minutesThisMonth: number
}

export interface BuildQuotaDecision {
  allowed: boolean
  dimension: BuildQuotaDimension | null
  limit: number
  used: number
  estimatedMinutes: number
}

interface BuildQuotaRow {
  build_concurrency?: unknown
  builds_month?: unknown
  build_minutes_month?: unknown
}

function quotaValue(value: unknown, fallback: number): number {
  return value == null ? fallback : Number(value)
}

/** Resolve the effective limits for one team quota row (or a missing row). */
export function effectiveBuildQuotaLimits(row: BuildQuotaRow | undefined): BuildQuotaLimits {
  return {
    concurrency: quotaValue(row?.build_concurrency, DEFAULT_BUILD_CONCURRENCY),
    buildsMonth: quotaValue(row?.builds_month, DEFAULT_BUILDS_MONTH),
    minutesMonth: quotaValue(row?.build_minutes_month, DEFAULT_BUILD_MINUTES_MONTH),
  }
}

export function estimateBuildMinutes(sourceBytes: number): number {
  if (!Number.isFinite(sourceBytes) || sourceBytes <= 0) return 1
  return Math.max(1, Math.ceil(sourceBytes / ESTIMATED_BUILD_BYTES_PER_MINUTE))
}

function deny(
  dimension: BuildQuotaDimension,
  limit: number,
  used: number,
  estimatedMinutes = 0
): BuildQuotaDecision {
  return { allowed: false, dimension, limit, used, estimatedMinutes }
}

function allow(limit: number, used: number, estimatedMinutes = 0): BuildQuotaDecision {
  return { allowed: true, dimension: null, limit, used, estimatedMinutes }
}

/** Admission for a new build. Zero in any dimension refuses that dimension. */
export function evaluateBuildEnqueueQuota(
  limits: BuildQuotaLimits,
  usage: BuildQuotaUsage,
  estimatedMinutes: number
): BuildQuotaDecision {
  if (limits.concurrency === 0 || usage.activeBuilds >= limits.concurrency) {
    return deny('buildConcurrency', limits.concurrency, usage.activeBuilds, estimatedMinutes)
  }
  if (limits.buildsMonth === 0 || usage.buildsThisMonth >= limits.buildsMonth) {
    return deny('buildsMonth', limits.buildsMonth, usage.buildsThisMonth, estimatedMinutes)
  }
  if (
    limits.minutesMonth === 0 ||
    usage.minutesThisMonth + estimatedMinutes > limits.minutesMonth
  ) {
    return deny('buildMinutesMonth', limits.minutesMonth, usage.minutesThisMonth, estimatedMinutes)
  }
  return allow(limits.minutesMonth, usage.minutesThisMonth, estimatedMinutes)
}

/**
 * Claim only moves an already-admitted build, so it checks concurrency alone.
 * `runningBuilds` must exclude QUEUED rows: the build being claimed is still
 * queued, and enqueue admission already bounded the queued + running total.
 */
export function evaluateBuildClaimQuota(
  limits: BuildQuotaLimits,
  runningBuilds: number
): BuildQuotaDecision {
  if (limits.concurrency === 0 || runningBuilds >= limits.concurrency) {
    return deny('buildConcurrency', limits.concurrency, runningBuilds)
  }
  return allow(limits.concurrency, runningBuilds)
}

function quotaMessage(decision: BuildQuotaDecision): string {
  switch (decision.dimension) {
    case 'buildConcurrency':
      return `Build quota exceeded: buildConcurrency (${decision.used}/${decision.limit} non-terminal builds)`
    case 'buildsMonth':
      return `Build quota exceeded: buildsMonth (${decision.used}/${decision.limit} builds this month)`
    case 'buildMinutesMonth':
      return `Build quota exceeded: buildMinutesMonth (${decision.used}/${decision.limit} minutes this month, ${decision.estimatedMinutes} estimated)`
    default:
      return 'Build quota exceeded'
  }
}

export function buildQuotaError(decision: BuildQuotaDecision): OfControlError {
  return new OfControlError(429, quotaMessage(decision), BUILD_QUOTA_CODE)
}

/**
 * Serialize every build admission for one team on the same transaction-scoped
 * advisory lock, so concurrent enqueue requests cannot both observe the last
 * free slot. The caller must already be in a transaction and keep using this
 * client for the supersede, count and insert.
 */
export async function lockTeamBuildQuota(client: PoolClient, teamId: string): Promise<void> {
  await client.query('select pg_advisory_xact_lock(hashtextextended($1, 0))', [
    `plane-image-build-team:${teamId}`,
  ])
}

function monthBounds(now = new Date()): { start: Date; end: Date } {
  const start = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1))
  const end = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1))
  return { start, end }
}

/**
 * Read limits and usage in one snapshot. Active builds count every
 * non-terminal row and running builds count claimed non-terminal rows; monthly
 * counters use terminal rows whose `finished_at` falls in the current UTC
 * month. Minutes count only claimed execution time (`claimed_at` to
 * `finished_at`): a build superseded or canceled while still queued never ran,
 * so time spent waiting for a runner is not charged as build minutes.
 */
export async function readTeamBuildQuota(
  client: PoolClient,
  teamId: string,
  now = new Date()
): Promise<{ limits: BuildQuotaLimits; usage: BuildQuotaUsage }> {
  const { start, end } = monthBounds(now)
  const { rows } = await client.query(
    `select q.team_id is not null as configured,
            q.build_concurrency, q.builds_month, q.build_minutes_month,
            (select count(*)::int
               from plane_image_builds b
              where b.team_id=$1 and b.status in ${NON_TERMINAL}) as active_builds,
            (select count(*)::int
               from plane_image_builds b
              where b.team_id=$1 and b.status in ${CLAIMED}) as running_builds,
            (select count(*)::int
               from plane_image_builds b
              where b.team_id=$1 and b.status in ${TERMINAL}
                and b.finished_at >= $2 and b.finished_at < $3) as builds_this_month,
            (select coalesce(sum(greatest(0,
                      ceil(extract(epoch from
                        (b.finished_at - b.claimed_at)) / 60))),0)::bigint
               from plane_image_builds b
              where b.team_id=$1 and b.status in ${TERMINAL}
                and b.claimed_at is not null
                and b.finished_at >= $2 and b.finished_at < $3) as minutes_this_month
       from (select $1::text as team_id) t
       left join plane_team_quotas q on q.team_id=t.team_id`,
    [teamId, start, end]
  )
  const row = rows[0] as
    | (BuildQuotaRow & {
        configured?: boolean
        active_builds?: unknown
        running_builds?: unknown
        builds_this_month?: unknown
        minutes_this_month?: unknown
      })
    | undefined
  return {
    limits: effectiveBuildQuotaLimits(row?.configured === false ? undefined : row),
    usage: {
      activeBuilds: Number(row?.active_builds ?? 0),
      runningBuilds: Number(row?.running_builds ?? 0),
      buildsThisMonth: Number(row?.builds_this_month ?? 0),
      minutesThisMonth: Number(row?.minutes_this_month ?? 0),
    },
  }
}

/** Refuse a build enqueue after the caller superseded older queued builds. */
export async function assertBuildEnqueueQuota(
  client: PoolClient,
  teamId: string,
  estimatedMinutes: number
): Promise<void> {
  const { limits, usage } = await readTeamBuildQuota(client, teamId)
  const decision = evaluateBuildEnqueueQuota(limits, usage, estimatedMinutes)
  if (!decision.allowed) throw buildQuotaError(decision)
}

/**
 * Re-check concurrency before a runner claims an already-queued build. The
 * caller must already be in a transaction; the team lock serializes the check
 * with enqueue so a claim cannot start work under a stale count.
 */
export async function assertBuildClaimQuota(
  client: PoolClient,
  teamId: string
): Promise<BuildQuotaLimits> {
  await lockTeamBuildQuota(client, teamId)
  const { limits, usage } = await readTeamBuildQuota(client, teamId)
  const decision = evaluateBuildClaimQuota(limits, usage.runningBuilds)
  if (!decision.allowed) throw buildQuotaError(decision)
  return limits
}
