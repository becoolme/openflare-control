import { BuildCachePolicyError } from './types.js'

/**
 * Build-cache Prometheus metrics (docs/build-cache.md §9.2).
 *
 * The build runner owns the counters: it records step hits and misses from
 * the raw progress parse, classifies each completed cache solve as hit,
 * cold or skipped, and records evictions by reason. This module only turns
 * those inputs plus the latest cache-entry snapshot into Prometheus text
 * exposition, so the runner and the policy tests share one definition of
 * the metric names, label sets and cardinality bound.
 *
 * Cardinality is bounded by construction: at most the configured number of
 * owner label sets in `openflare_build_cache_size_bytes` keep their
 * identifiers; every further owner aggregates into the `other` label set.
 * Labels are identifiers only — a storage id, a secret generation or any
 * secret-derived value is never an input here, and corrupt cache entries
 * (which have no trustworthy owner) must be excluded by the caller before
 * they reach a snapshot because their placeholder owner embeds a storage
 * id fragment.
 */

/** Metric names exported by the build runner's loopback endpoint (§9.2). */
export const BUILD_CACHE_METRIC_NAMES = {
  stepsTotal: 'openflare_build_cache_steps_total',
  buildsTotal: 'openflare_build_cache_builds_total',
  sizeBytes: 'openflare_build_cache_size_bytes',
  evictionsTotal: 'openflare_build_cache_evictions_total',
  evictedBytesTotal: 'openflare_build_cache_evicted_bytes_total',
  entries: 'openflare_build_cache_entries',
  protectedEntries: 'openflare_build_cache_protected_entries',
} as const

export type BuildCacheBuildMetricOutcome = 'hit' | 'cold' | 'skipped'

export type BuildCacheEvictionMetricReason =
  'ttl' | 'lru' | 'corrupt' | 'secret_leak' | 'over_capacity'

export const BUILD_CACHE_BUILD_METRIC_OUTCOMES = ['hit', 'cold', 'skipped'] as const

export const BUILD_CACHE_EVICTION_METRIC_REASONS = [
  'ttl',
  'lru',
  'corrupt',
  'secret_leak',
  'over_capacity',
] as const

/** Owner label set used when the per-owner cardinality cap is exceeded. */
export const BUILD_CACHE_OTHER_OWNER = {
  teamId: 'other',
  projectId: 'other',
  containerId: 'other',
} as const

/** Default number of owner label sets exported individually (§9.2 bound). */
export const DEFAULT_BUILD_CACHE_MAX_OWNER_LABEL_SETS = 100

/** Hard upper bound accepted for the configured owner-label cap. */
export const BUILD_CACHE_MAX_OWNER_LABEL_SETS_LIMIT = 10_000

/**
 * The three identifiers exported as labels. The full cache owner also
 * carries `environmentId`; the metric label set deliberately omits it
 * (§9.2), so several states of one app aggregate into one series.
 */
export interface BuildCacheMetricOwner {
  readonly teamId: string
  readonly projectId: string
  readonly containerId: string
}

export interface BuildCacheMetricEntry {
  readonly owner: BuildCacheMetricOwner
  readonly sizeBytes: number
}

/** One deleted cache state, counted under its eviction reason. */
export interface BuildCacheMetricEviction {
  readonly reason: BuildCacheEvictionMetricReason
  readonly sizeBytes: number
}

export interface BuildCacheMetricsSnapshotInput {
  /** Labelled entries for the size gauge; corrupt states are excluded. */
  readonly entries: readonly BuildCacheMetricEntry[]
  /** States protected from eviction in the latest snapshot. */
  readonly protectedEntries: number
  /**
   * Total cache entries including unlabelled (corrupt) ones. Defaults to
   * `entries.length` when the caller has nothing unlabelled to add.
   */
  readonly totalEntries?: number
}

interface AggregatedOwnerSize {
  readonly owner: BuildCacheMetricOwner
  sizeBytes: number
}

function metricsInputError(message: string): BuildCachePolicyError {
  return new BuildCachePolicyError('INVALID_METRICS_INPUT', message)
}

function requireNonNegativeSafeInteger(value: unknown, field: string): number {
  if (!Number.isSafeInteger(value) || (value as number) < 0) {
    throw metricsInputError(`${field} must be a non-negative safe integer`)
  }
  return value as number
}

function requireMaxOwnerLabelSets(value: unknown): number {
  const cap = requireNonNegativeSafeInteger(value, 'maxOwnerLabelSets')
  if (cap > BUILD_CACHE_MAX_OWNER_LABEL_SETS_LIMIT) {
    throw metricsInputError(
      `maxOwnerLabelSets must not exceed ${BUILD_CACHE_MAX_OWNER_LABEL_SETS_LIMIT}`
    )
  }
  return cap
}

function hasControlCharacter(value: string): boolean {
  for (const character of value) {
    const code = character.codePointAt(0) ?? 0
    if (code <= 0x1f || code === 0x7f) return true
  }
  return false
}

/** Validate and copy one metric owner label set. */
export function validateBuildCacheMetricOwner(value: unknown): BuildCacheMetricOwner {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw metricsInputError('metric owner must be an identifier object')
  }
  const record = value as Record<string, unknown>
  /** @param {string} field */
  const part = (field: string): string => {
    const partValue = record[field]
    if (
      typeof partValue !== 'string' ||
      partValue.length === 0 ||
      partValue.length > 256 ||
      hasControlCharacter(partValue)
    ) {
      throw metricsInputError(`metric owner field ${field} is invalid`)
    }
    return partValue
  }
  return {
    teamId: part('teamId'),
    projectId: part('projectId'),
    containerId: part('containerId'),
  }
}

function ownerKey(owner: BuildCacheMetricOwner): string {
  return JSON.stringify([owner.teamId, owner.projectId, owner.containerId])
}

function compareOwners(left: BuildCacheMetricOwner, right: BuildCacheMetricOwner): number {
  for (const field of ['teamId', 'projectId', 'containerId'] as const) {
    if (left[field] !== right[field]) return left[field] < right[field] ? -1 : 1
  }
  return 0
}

/**
 * Aggregate per-state sizes into per-owner label sets under the cardinality
 * cap. The largest owners keep their identifiers (ties break on the label
 * tuple, so the selection is deterministic); every remaining owner's bytes
 * fold into the `other` bucket. A cap of `0` aggregates everything.
 */
export function aggregateBuildCacheOwnerSizes(
  entries: readonly BuildCacheMetricEntry[],
  maxOwnerLabelSets: number
): AggregatedOwnerSize[] {
  const cap = requireMaxOwnerLabelSets(maxOwnerLabelSets)
  /** @type {Map<string, AggregatedOwnerSize>} */
  const byOwner = new Map()
  for (const entry of entries) {
    const owner = validateBuildCacheMetricOwner(entry.owner)
    const sizeBytes = requireNonNegativeSafeInteger(entry.sizeBytes, 'entry.sizeBytes')
    const key = ownerKey(owner)
    const existing = byOwner.get(key)
    if (existing === undefined) {
      byOwner.set(key, { owner, sizeBytes })
    } else {
      const total = existing.sizeBytes + sizeBytes
      if (!Number.isSafeInteger(total)) {
        throw metricsInputError('aggregated owner size exceeds the safe integer range')
      }
      existing.sizeBytes = total
    }
  }

  const ranked = [...byOwner.values()].sort((left, right) => {
    if (left.sizeBytes !== right.sizeBytes) return right.sizeBytes - left.sizeBytes
    return compareOwners(left.owner, right.owner)
  })
  const kept = ranked.slice(0, cap)
  const overflow = ranked.slice(cap)

  /** @type {Map<string, AggregatedOwnerSize>} */
  const result = new Map(kept.map((entry) => [ownerKey(entry.owner), { ...entry }]))
  if (overflow.length > 0) {
    let otherBytes = 0
    for (const entry of overflow) {
      otherBytes += entry.sizeBytes
      if (!Number.isSafeInteger(otherBytes)) {
        throw metricsInputError('aggregated other size exceeds the safe integer range')
      }
    }
    const key = ownerKey(BUILD_CACHE_OTHER_OWNER)
    const existing = result.get(key)
    if (existing === undefined) {
      result.set(key, { owner: { ...BUILD_CACHE_OTHER_OWNER }, sizeBytes: otherBytes })
    } else {
      const total = existing.sizeBytes + otherBytes
      if (!Number.isSafeInteger(total)) {
        throw metricsInputError('aggregated other size exceeds the safe integer range')
      }
      existing.sizeBytes = total
    }
  }

  return [...result.values()].sort((left, right) => compareOwners(left.owner, right.owner))
}

/** Escape one label value for Prometheus text exposition. */
function escapeLabelValue(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n')
}

/** Render `name{label="value",...} value` lines sorted by label tuple. */
function renderSeries(
  name: string,
  series: readonly {
    readonly labels: readonly (readonly [string, string])[]
    readonly value: number
  }[]
): string[] {
  return series
    .map((entry) => ({
      labels: entry.labels,
      value: entry.value,
      rendered: entry.labels
        .map(([label, value]) => `${label}="${escapeLabelValue(value)}"`)
        .join(','),
    }))
    .sort((left, right) =>
      left.rendered < right.rendered ? -1 : left.rendered > right.rendered ? 1 : 0
    )
    .map((entry) =>
      entry.labels.length === 0
        ? `${name} ${entry.value}`
        : `${name}{${entry.rendered}} ${entry.value}`
    )
}

/**
 * In-process counter and gauge state for one build runner. Counters start
 * at zero (and are exported at zero) so a scrape right after startup, before
 * the first build, already shows the full §9.2 surface.
 */
export class BuildCacheMetrics {
  readonly maxOwnerLabelSets: number
  private readonly steps = { hit: 0, miss: 0 }
  private readonly builds: Record<BuildCacheBuildMetricOutcome, number> = {
    hit: 0,
    cold: 0,
    skipped: 0,
  }
  private readonly evictions = new Map<BuildCacheEvictionMetricReason, number>(
    BUILD_CACHE_EVICTION_METRIC_REASONS.map((reason) => [reason, 0])
  )
  private readonly evictedBytes = new Map<BuildCacheEvictionMetricReason, number>(
    BUILD_CACHE_EVICTION_METRIC_REASONS.map((reason) => [reason, 0])
  )
  private snapshotEntries: BuildCacheMetricEntry[] = []
  private snapshotProtectedEntries = 0
  private snapshotTotalEntries: number | null = null

  constructor(options: { readonly maxOwnerLabelSets?: number } = {}) {
    this.maxOwnerLabelSets = requireMaxOwnerLabelSets(
      options.maxOwnerLabelSets ?? DEFAULT_BUILD_CACHE_MAX_OWNER_LABEL_SETS
    )
  }

  /**
   * Record one completed cache solve: its outcome classification plus the
   * hit/miss step counts from the raw progress parse. Callers pass zero
   * counts when progress was unavailable instead of guessing.
   */
  recordBuild(input: {
    readonly outcome: BuildCacheBuildMetricOutcome
    readonly hitSteps?: number
    readonly missSteps?: number
  }): void {
    if (!(BUILD_CACHE_BUILD_METRIC_OUTCOMES as readonly string[]).includes(input.outcome)) {
      throw metricsInputError('build outcome is invalid')
    }
    const hitSteps = requireNonNegativeSafeInteger(input.hitSteps ?? 0, 'hitSteps')
    const missSteps = requireNonNegativeSafeInteger(input.missSteps ?? 0, 'missSteps')
    this.steps.hit = this.add(this.steps.hit, hitSteps, 'steps hit counter')
    this.steps.miss = this.add(this.steps.miss, missSteps, 'steps miss counter')
    this.builds[input.outcome] = this.add(this.builds[input.outcome], 1, 'builds counter')
  }

  /** Record states that were actually deleted, by eviction reason. */
  recordEvictions(evictions: readonly BuildCacheMetricEviction[]): void {
    for (const eviction of evictions) {
      if (!(BUILD_CACHE_EVICTION_METRIC_REASONS as readonly string[]).includes(eviction.reason)) {
        throw metricsInputError('eviction reason is invalid')
      }
      const sizeBytes = requireNonNegativeSafeInteger(eviction.sizeBytes, 'eviction.sizeBytes')
      const reason = eviction.reason
      this.evictions.set(reason, this.add(this.evictions.get(reason) ?? 0, 1, 'evictions counter'))
      this.evictedBytes.set(
        reason,
        this.add(this.evictedBytes.get(reason) ?? 0, sizeBytes, 'evicted bytes counter')
      )
    }
  }

  /**
   * Record one eviction pass that ended over capacity: the protected set
   * alone exceeds the cap, so new cache writes are refused (§8.3). Counted
   * once per such pass under `reason="over_capacity"`; no bytes are freed
   * by that label.
   */
  recordOverCapacityPass(): void {
    this.evictions.set(
      'over_capacity',
      this.add(this.evictions.get('over_capacity') ?? 0, 1, 'evictions counter')
    )
  }

  /** Replace the gauge snapshot with the latest measured cache entries. */
  setSnapshot(input: BuildCacheMetricsSnapshotInput): void {
    const entries = input.entries.map((entry) => ({
      owner: validateBuildCacheMetricOwner(entry.owner),
      sizeBytes: requireNonNegativeSafeInteger(entry.sizeBytes, 'entry.sizeBytes'),
    }))
    const protectedEntries = requireNonNegativeSafeInteger(
      input.protectedEntries,
      'protectedEntries'
    )
    const totalEntries =
      input.totalEntries === undefined
        ? null
        : requireNonNegativeSafeInteger(input.totalEntries, 'totalEntries')
    if (totalEntries !== null && totalEntries < entries.length) {
      throw metricsInputError('totalEntries must cover every labelled entry')
    }
    this.snapshotEntries = entries
    this.snapshotProtectedEntries = protectedEntries
    this.snapshotTotalEntries = totalEntries
  }

  /** Render the current state in Prometheus text exposition format. */
  render(): string {
    const names = BUILD_CACHE_METRIC_NAMES
    const lines: string[] = []

    lines.push(
      '# HELP openflare_build_cache_steps_total Completed BuildKit steps by cache result.',
      '# TYPE openflare_build_cache_steps_total counter',
      ...renderSeries(names.stepsTotal, [
        { labels: [['result', 'hit']], value: this.steps.hit },
        { labels: [['result', 'miss']], value: this.steps.miss },
      ])
    )

    lines.push(
      '# HELP openflare_build_cache_builds_total Completed cache solves by cache outcome.',
      '# TYPE openflare_build_cache_builds_total counter',
      ...renderSeries(
        names.buildsTotal,
        BUILD_CACHE_BUILD_METRIC_OUTCOMES.map((outcome) => ({
          labels: [['cache', outcome]] as const,
          value: this.builds[outcome],
        }))
      )
    )

    lines.push(
      '# HELP openflare_build_cache_size_bytes Allocated bytes per cache owner.',
      '# TYPE openflare_build_cache_size_bytes gauge',
      ...renderSeries(
        names.sizeBytes,
        aggregateBuildCacheOwnerSizes(this.snapshotEntries, this.maxOwnerLabelSets).map(
          (entry) => ({
            labels: [
              ['team_id', entry.owner.teamId],
              ['project_id', entry.owner.projectId],
              ['container_id', entry.owner.containerId],
            ] as const,
            value: entry.sizeBytes,
          })
        )
      )
    )

    lines.push(
      '# HELP openflare_build_cache_evictions_total Deleted cache states by eviction reason.',
      '# TYPE openflare_build_cache_evictions_total counter',
      ...renderSeries(
        names.evictionsTotal,
        BUILD_CACHE_EVICTION_METRIC_REASONS.map((reason) => ({
          labels: [['reason', reason]] as const,
          value: this.evictions.get(reason) ?? 0,
        }))
      )
    )

    lines.push(
      '# HELP openflare_build_cache_evicted_bytes_total Evicted bytes by eviction reason.',
      '# TYPE openflare_build_cache_evicted_bytes_total counter',
      ...renderSeries(
        names.evictedBytesTotal,
        BUILD_CACHE_EVICTION_METRIC_REASONS.map((reason) => ({
          labels: [['reason', reason]] as const,
          value: this.evictedBytes.get(reason) ?? 0,
        }))
      )
    )

    lines.push(
      '# HELP openflare_build_cache_entries Cache states currently on disk.',
      '# TYPE openflare_build_cache_entries gauge',
      ...renderSeries(names.entries, [
        { labels: [], value: this.snapshotTotalEntries ?? this.snapshotEntries.length },
      ]),
      '# HELP openflare_build_cache_protected_entries Cache states protected from eviction.',
      '# TYPE openflare_build_cache_protected_entries gauge',
      ...renderSeries(names.protectedEntries, [
        { labels: [], value: this.snapshotProtectedEntries },
      ])
    )

    return `${lines.join('\n')}\n`
  }

  /** @param {number} current @param {number} delta @param {string} field */
  private add(current: number, delta: number, field: string): number {
    const next = current + delta
    if (!Number.isSafeInteger(next)) {
      throw metricsInputError(`${field} exceeds the safe integer range`)
    }
    return next
  }
}
