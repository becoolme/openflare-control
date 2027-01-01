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
 * and a lost replica. The image storage quota at the bottom of this module
 * is the completion-time dual: unique blob bytes recorded at activation.
 */
import type { Pool, PoolClient } from 'pg'
import { OfControlError } from 'openflare-control'
import type { DeclaredBlob } from './buildRegistryQuota.js'
import { sqlFragment } from './sqlFragment.js'

export const DEFAULT_BUILD_CONCURRENCY = 2
export const DEFAULT_BUILDS_MONTH = 500
export const DEFAULT_BUILD_MINUTES_MONTH = 1000
/**
 * Platform-default per-team image storage quota (§13.1): 10 GiB of unique
 * referenced blobs. This must stay equal to the registry shim's default
 * (`DEFAULT_BUILD_REGISTRY_TEAM_QUOTA_BYTES` in buildRegistryQuota.ts), which
 * enforces the same quota at manifest-PUT time. A team quota of 0 disables
 * the completion check, mirroring the registry-side opt-out.
 */
export const DEFAULT_IMAGE_STORAGE_BYTES = 10 * 1024 * 1024 * 1024

/** Terminal build-row error code for an over-quota completion refusal. */
export const BUILD_STORAGE_QUOTA_ERROR_CODE = 'BUILD_STORAGE_QUOTA_EXCEEDED'

/** Rough enqueue estimate: one minute per 10 MiB of compressed context. */
export const ESTIMATED_BUILD_BYTES_PER_MINUTE = 10 * 1024 * 1024

export const BUILD_QUOTA_CODE = 'OF_BUILD_QUOTA_EXCEEDED'

const NON_TERMINAL = "('QUEUED','PREPARING','BUILDING','PUSHING')"
const CLAIMED = "('PREPARING','BUILDING','PUSHING')"
const TERMINAL = "('SUCCEEDED','FAILED','CANCELED','SUPERSEDED')"

export type BuildQuotaDimension =
  'buildConcurrency' | 'buildsMonth' | 'buildMinutesMonth' | 'imageStorageBytes'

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
  image_storage_bytes?: unknown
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
    case 'imageStorageBytes':
      return `Build quota exceeded: imageStorageBytes (${decision.used}/${decision.limit} bytes)`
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
              where b.team_id=$1 and b.status in ${sqlFragment(NON_TERMINAL)}) as active_builds,
            (select count(*)::int
               from plane_image_builds b
              where b.team_id=$1 and b.status in ${sqlFragment(CLAIMED)}) as running_builds,
            (select count(*)::int
               from plane_image_builds b
              where b.team_id=$1 and b.status in ${sqlFragment(TERMINAL)}
                and b.finished_at >= $2 and b.finished_at < $3) as builds_this_month,
            (select coalesce(sum(greatest(0,
                      ceil(extract(epoch from
                        (b.finished_at - b.claimed_at)) / 60))),0)::bigint
               from plane_image_builds b
              where b.team_id=$1 and b.status in ${sqlFragment(TERMINAL)}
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

/**
 * Per-team image storage quota (§13.1, §13.3), checked at build completion
 * before activation. Usage is the sum of the unique blob sizes the plane
 * recorded for the team's retained activated images in
 * `plane_team_image_blobs` (collected images and deleted containers do not
 * count), so a
 * layer shared by two of the team's images is charged once — the same
 * accounting the registry shim applies at push time. A completion is charged
 * only for declared digests the team does not already reference. The caller
 * must hold the team build quota lock (see `lockTeamBuildQuota`) so the read,
 * the decision and the blob insert at activation stay one snapshot.
 */
export interface ImageStorageQuotaEvaluation {
  decision: BuildQuotaDecision
  /** Effective quota in bytes; 0 disables the check. */
  quotaBytes: number
  /** Unique referenced bytes before this image. */
  usageBytes: number
  /** Bytes this image adds (declared digests not already referenced). */
  newBytes: number
  /** Total declared bytes of this image, already-referenced digests included. */
  imageBytes: number
}

/** Resolve the effective image storage quota for one team quota row. */
export function effectiveImageStorageBytes(
  row: BuildQuotaRow | undefined,
  platformDefault: number = DEFAULT_IMAGE_STORAGE_BYTES
): number {
  const fallback =
    Number.isSafeInteger(platformDefault) && platformDefault >= 0
      ? platformDefault
      : DEFAULT_IMAGE_STORAGE_BYTES
  return quotaValue(row?.image_storage_bytes, fallback)
}

/**
 * Decide a completion against the storage quota. `used` in the decision is
 * the projected total (usage plus the new bytes), so the typed error names
 * the dimension with the bytes that would be retained. A quota of 0 disables
 * the check, mirroring the registry-side opt-out.
 */
export function evaluateImageStorageQuota(input: {
  quotaBytes: number
  usageBytes: number
  newBytes: number
}): BuildQuotaDecision {
  const projected = input.usageBytes + input.newBytes
  // A completion that adds no new blob bytes cannot grow retained storage,
  // so it is never refused: refusing it would delete a manifest whose every
  // blob the team already stores (a reproducible rebuild of the serving
  // image, for example) while freeing nothing.
  if (input.quotaBytes > 0 && input.newBytes > 0 && projected > input.quotaBytes) {
    return deny('imageStorageBytes', input.quotaBytes, projected)
  }
  return allow(input.quotaBytes, projected)
}

/**
 * Read the quota and usage for one completion and decide it. The caller must
 * already hold the team lock in this transaction.
 */
export async function evaluateTeamImageStorageQuota(
  client: PoolClient,
  teamId: string,
  declared: readonly DeclaredBlob[],
  platformDefault: number = DEFAULT_IMAGE_STORAGE_BYTES
): Promise<ImageStorageQuotaEvaluation> {
  const quotaRows = await client.query(
    'select image_storage_bytes from plane_team_quotas where team_id=$1',
    [teamId]
  )
  const quotaBytes = effectiveImageStorageBytes(quotaRows.rows[0] as BuildQuotaRow, platformDefault)
  // Only images the team still retains count: an image the build image GC
  // collected (`plane_collected_build_images`) or one whose container was
  // deleted no longer holds storage the plane accounts for, so its blobs
  // stop counting unless another retained image shares them.
  const usageRows = await client.query(
    `select distinct on (b.digest) b.digest, b.bytes
       from plane_team_image_blobs b
      where b.team_id = $1
        and not exists (
          select 1 from plane_collected_build_images g
           where g.registry = b.registry
             and g.repository = b.repository
             and g.digest = b.image_digest
        )
        and exists (
          select 1 from plane_containers c
           where c.team_id = b.team_id
             and b.repository = c.team_id || '/' || c.name
             and c.deleted_at is null
        )
      order by b.digest`,
    [teamId]
  )
  const known = new Map<string, number>()
  let usageBytes = 0
  for (const row of usageRows.rows as { digest: string; bytes: unknown }[]) {
    known.set(String(row.digest), Number(row.bytes))
    usageBytes += Number(row.bytes)
  }
  let newBytes = 0
  let imageBytes = 0
  const counted = new Set<string>()
  for (const blob of declared) {
    if (counted.has(blob.digest)) continue
    counted.add(blob.digest)
    imageBytes += blob.size
    if (!known.has(blob.digest)) newBytes += blob.size
  }
  return {
    decision: evaluateImageStorageQuota({ quotaBytes, usageBytes, newBytes }),
    quotaBytes,
    usageBytes,
    newBytes,
    imageBytes,
  }
}

/** The registry image (manifest) an activated build's blobs belong to. */
export interface TeamImageRef {
  registry: string
  repository: string
  /** Manifest digest of the activated image. */
  digest: string
}

/**
 * Record an activated image's blobs for future completions, keyed by the
 * image that references them so usage can drop an image once the build
 * image GC collects it. Re-recording the same image is a no-op
 * (content-addressed blobs cannot change size under one digest).
 */
export async function recordTeamImageBlobs(
  client: PoolClient,
  teamId: string,
  image: TeamImageRef,
  declared: readonly DeclaredBlob[]
): Promise<void> {
  const seen = new Set<string>()
  for (const blob of declared) {
    if (seen.has(blob.digest)) continue
    seen.add(blob.digest)
    await client.query(
      `insert into plane_team_image_blobs
         (team_id, registry, repository, image_digest, digest, bytes)
       values ($1,$2,$3,$4,$5,$6)
       on conflict (team_id, registry, repository, image_digest, digest) do nothing`,
      [teamId, image.registry, image.repository, image.digest, blob.digest, blob.size]
    )
  }
}

/**
 * Drop the ledger rows of an image the build image GC collected. Usage
 * already ignores collected images; this keeps the ledger bounded. A later
 * activation of the same digest records its blobs again.
 */
export async function forgetTeamImageBlobs(
  db: Pick<Pool, 'query'> | PoolClient,
  image: TeamImageRef
): Promise<void> {
  await db.query(
    'delete from plane_team_image_blobs where registry=$1 and repository=$2 and image_digest=$3',
    [image.registry, image.repository, image.digest]
  )
}
