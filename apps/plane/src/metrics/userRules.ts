/**
 * User-defined alert rules: team members watch their own containers/tenants,
 * platform operators watch anything. Rules live in Postgres and are evaluated
 * in the same maintenance round as the built-in alerts; their firing state
 * reuses plane_metric_alerts under `user:<rule_id>`, so disabling or deleting
 * a rule resolves its open alerts through the shared candidate diff.
 *
 * Semantics mirror the built-ins: within the window `[now-forMs, now]` every
 * one-minute slot must breach, at least two slots must exist, and the first
 * must start within a slot of the window edge — a breach that began 9 minutes
 * ago is not a 10-minute breach. With `comparison: 'gt'` the slot reads its
 * maximum sample (the worst case for "too high"), with `'lt'` its minimum.
 *
 * `denominatorMetric` turns the test into a ratio numerator/denominator (the
 * memory_bytes/memory_max_bytes shape). `rate` first derives the per-second
 * difference between consecutive slots, for the counter metrics (cpu_seconds,
 * net_*_bytes); slots after a counter reset carry no rate and do not count as
 * breaching, so a restart resolves instead of false-firing.
 *
 * Rules run on the metrics maintenance round (`PLANE_METRICS_MAINTAIN_MS`,
 * default five minutes); the window itself is still read in one-minute
 * slots. Evaluation is bounded: at most `MAX_RULES_PER_SCOPE` rules per team
 * (platform-global rules count as one scope), `MAX_CANDIDATES_PER_RULE`
 * subjects per rule, a separate cap on the stored series one rule reads,
 * and a per-round candidate and time budget. A rule that
 * throws, is truncated or is skipped for budget is reported in `held`, so
 * the shared diff keeps its previous alert state instead of resolving it.
 */
import type { Pool } from 'pg'
import { z } from 'zod'
import { OfControlError } from 'openflare-control'
import { MetricsQueryAbortedError, type MetricsStore, type QueryExecution } from './store.js'
import type { Series } from './types.js'

export const RULE_BUCKETS = ['host', 'cell', 'container', 'worker', 'tenant', 'resource'] as const
export type RuleBucket = (typeof RULE_BUCKETS)[number]

/** Team rules are enforced through a team equality label the member cannot
 *  remove; worker/host/cell/resource series carry no such label (or embed the
 *  team inside a composite id), so they stay operator-global. */
export const TEAM_RULE_LABEL: Partial<Record<RuleBucket, string>> = {
  container: 'team_id',
  tenant: 'tenant_id',
}

const MIN = 60_000
export const RULE_FOR_MS = { min: MIN, max: 24 * 60 * MIN }
const SLOT_MS = MIN

/** Bounds that keep one team (or one rule) from starving the round. */
export interface UserRuleLimits {
  /** Rules per team; platform-global rules (teamId null) share one scope. */
  rulesPerScope: number
  /** Subjects (groupBy combinations) one rule may yield per round. */
  candidatesPerRule: number
  /** Subjects all rules together may yield per round. */
  candidatesPerRound: number
  /** Stored series one rule may read per round. Independent of the subject
   * caps: `groupBy` can fold many input series into one subject. */
  inputSeriesPerRule: number
  /** Wall-clock budget for one round of user rules. */
  roundBudgetMs: number
}

export const USER_RULE_LIMITS: UserRuleLimits = {
  rulesPerScope: 50,
  candidatesPerRule: 200,
  candidatesPerRound: 5_000,
  inputSeriesPerRule: 5_000,
  roundBudgetMs: 5_000,
}

const metricName = z.string().regex(/^[a-z][a-z0-9_]{0,63}$/)
const labelName = z.string().regex(/^[a-z][a-z0-9_]{0,31}$/)

export const alertRuleInput = z
  .object({
    name: z.string().min(1).max(80),
    teamId: z.string().min(1).max(64).nullish(),
    bucket: z.enum(RULE_BUCKETS),
    metric: metricName,
    denominatorMetric: metricName.optional(),
    match: z.record(z.string(), z.string().min(1).max(128)).optional(),
    groupBy: z.array(labelName).max(8).optional(),
    comparison: z.enum(['gt', 'lt']),
    threshold: z.number().finite(),
    forMs: z.number().int().min(RULE_FOR_MS.min).max(RULE_FOR_MS.max),
    rate: z.boolean().optional(),
    enabled: z.boolean().optional(),
  })
  .strict()

export const alertRulePatch = z
  .object({
    name: z.string().min(1).max(80).optional(),
    match: z.record(z.string(), z.string().min(1).max(128)).optional(),
    groupBy: z.array(labelName).max(8).optional(),
    comparison: z.enum(['gt', 'lt']).optional(),
    threshold: z.number().finite().optional(),
    forMs: z.number().int().min(RULE_FOR_MS.min).max(RULE_FOR_MS.max).optional(),
    rate: z.boolean().optional(),
    enabled: z.boolean().optional(),
  })
  .strict()
  .refine((p) => Object.keys(p).length > 0, { message: 'patch must change at least one field' })

export interface AlertRule {
  ruleId: string
  teamId: string | null
  name: string
  bucket: RuleBucket
  metric: string
  denominatorMetric: string | null
  match: Record<string, string>
  groupBy: string[]
  comparison: 'gt' | 'lt'
  threshold: number
  forMs: number
  rate: boolean
  enabled: boolean
  createdAt: string
  updatedAt: string
}

type Row = Record<string, unknown>

function mapRow(r: Row): AlertRule {
  return {
    ruleId: r.rule_id as string,
    teamId: (r.team_id as string | null) ?? null,
    name: r.name as string,
    bucket: r.bucket as RuleBucket,
    metric: r.metric as string,
    denominatorMetric: (r.denominator_metric as string | null) ?? null,
    match: (r.match ?? {}) as Record<string, string>,
    groupBy: (r.group_by ?? []) as string[],
    comparison: r.comparison as 'gt' | 'lt',
    threshold: Number(r.threshold),
    forMs: Number(r.for_ms),
    rate: r.rate as boolean,
    enabled: r.enabled as boolean,
    createdAt: new Date(r.created_at as Date).toISOString(),
    updatedAt: new Date(r.updated_at as Date).toISOString(),
  }
}

/** Validate input shape semantics beyond zod; returns the normalized match/groupBy. */
export function validateRuleSemantics(input: {
  bucket: RuleBucket
  teamId?: string | null
  denominatorMetric?: string
  metric: string
  match?: Record<string, string>
  groupBy?: string[]
}): { match: Record<string, string>; groupBy: string[] } {
  const match = { ...(input.match ?? {}) }
  const groupBy = [...new Set(input.groupBy ?? [])]
  const keys = Object.keys(match)
  if (keys.length > 8) throw new OfControlError(400, 'Invalid request: at most 8 match labels')
  // Key shape is enforced here rather than in the zod key schema: the
  // contract-matrix derived fuzzer cannot sample key-regex shapes, and the
  // operator-facing 400 is identical.
  for (const key of keys)
    if (!labelName.safeParse(key).success)
      throw new OfControlError(
        400,
        `Invalid request: match label '${key}' must be a lowercase snake_case label name`
      )
  if (input.denominatorMetric === input.metric)
    throw new OfControlError(400, 'Invalid request: denominatorMetric must differ from metric')
  const teamLabel = TEAM_RULE_LABEL[input.bucket]
  if (input.teamId) {
    if (!teamLabel)
      throw new OfControlError(
        400,
        `Invalid request: team rules support the container and tenant buckets; ${input.bucket} series carry no enforceable team label`
      )
    // The team constraint is forced, not optional: a member must not broaden
    // or re-point it at another team, and removing it must be impossible.
    if (teamLabel in match && match[teamLabel] !== input.teamId)
      throw new OfControlError(
        400,
        `Invalid request: match.${teamLabel} is fixed to the rule's team`
      )
    match[teamLabel] = input.teamId
  } else if (teamLabel && teamLabel in match) {
    // A global rule may still pin one team deliberately; that is fine.
  }
  return { match, groupBy }
}

export async function listAlertRules(pool: Pick<Pool, 'query'>): Promise<AlertRule[]> {
  const { rows } = await pool.query(`select * from plane_alert_rules order by created_at asc`)
  return rows.map(mapRow)
}

export async function createAlertRule(
  pool: Pick<Pool, 'connect'>,
  input: z.infer<typeof alertRuleInput>,
  limits: Pick<UserRuleLimits, 'rulesPerScope'> = USER_RULE_LIMITS
): Promise<AlertRule> {
  const { match, groupBy } = validateRuleSemantics(input)
  const ruleId = `ar_${crypto.randomUUID().replaceAll('-', '')}`
  const teamId = input.teamId ?? null
  const client = await pool.connect()
  try {
    await client.query('begin')
    // Serialize creates per scope so concurrent requests cannot both pass
    // the cap check; the lock ends with the transaction.
    await client.query('select pg_advisory_xact_lock(hashtext($1))', [
      `plane-alert-rules:${teamId ?? ''}`,
    ])
    if (teamId) {
      const { rowCount } = await client.query('select 1 from plane_teams where team_id=$1', [
        teamId,
      ])
      if (!rowCount) throw new OfControlError(404, 'Team not found', 'OF_TEAM_NOT_FOUND')
    }
    const { rows: counted } = await client.query(
      'select count(*)::int as n from plane_alert_rules where team_id is not distinct from $1',
      [teamId]
    )
    if (Number(counted[0]?.n ?? 0) >= limits.rulesPerScope)
      throw new OfControlError(
        409,
        `${teamId ? 'This team' : 'The platform'} already has ${limits.rulesPerScope} alert rules; delete one before creating another`,
        'OF_ALERT_RULE_LIMIT'
      )
    const { rows } = await client.query(
      `insert into plane_alert_rules
         (rule_id, team_id, name, bucket, metric, denominator_metric, match, group_by,
          comparison, threshold, for_ms, rate, enabled)
       values ($1,$2,$3,$4,$5,$6,$7::jsonb,$8::jsonb,$9,$10,$11,$12,$13)
       returning *`,
      [
        ruleId,
        teamId,
        input.name,
        input.bucket,
        input.metric,
        input.denominatorMetric ?? null,
        JSON.stringify(match),
        JSON.stringify(groupBy),
        input.comparison,
        input.threshold,
        input.forMs,
        input.rate === true,
        input.enabled !== false,
      ]
    )
    await client.query('commit')
    return mapRow(rows[0])
  } catch (error) {
    await client.query('rollback').catch(() => {})
    throw error
  } finally {
    client.release()
  }
}

export async function patchAlertRule(
  pool: Pick<Pool, 'query'>,
  ruleId: string,
  patch: z.infer<typeof alertRulePatch>
): Promise<AlertRule> {
  const current = await getAlertRule(pool, ruleId)
  if (!current) throw new OfControlError(404, 'Alert rule not found', 'OF_ALERT_RULE_NOT_FOUND')
  // Re-validate the merged shape against the immutable identity and store the
  // normalized result: validateRuleSemantics forces the team label for a team
  // rule, and the caller must persist that forced value rather than the
  // caller-supplied match, or a patch could drop (or re-point) the team
  // constraint and evaluate across teams.
  const { match, groupBy } = validateRuleSemantics({
    bucket: current.bucket,
    teamId: current.teamId,
    metric: current.metric,
    denominatorMetric: current.denominatorMetric ?? undefined,
    match: patch.match ?? current.match,
    groupBy: patch.groupBy ?? current.groupBy,
  })
  const { rows } = await pool.query(
    `update plane_alert_rules set
       name=$2, match=$3::jsonb, group_by=$4::jsonb, comparison=$5, threshold=$6,
       for_ms=$7, rate=$8, enabled=$9, updated_at=now()
     where rule_id=$1 returning *`,
    [
      ruleId,
      patch.name ?? current.name,
      JSON.stringify(match),
      JSON.stringify(groupBy),
      patch.comparison ?? current.comparison,
      patch.threshold ?? current.threshold,
      patch.forMs ?? current.forMs,
      patch.rate ?? current.rate,
      patch.enabled ?? current.enabled,
    ]
  )
  return mapRow(rows[0])
}

export async function getAlertRule(
  pool: Pick<Pool, 'query'>,
  ruleId: string
): Promise<AlertRule | null> {
  const { rows } = await pool.query('select * from plane_alert_rules where rule_id=$1', [ruleId])
  return rows.length ? mapRow(rows[0]) : null
}

export async function deleteAlertRule(pool: Pick<Pool, 'query'>, ruleId: string): Promise<boolean> {
  const { rowCount } = await pool.query('delete from plane_alert_rules where rule_id=$1', [ruleId])
  return (rowCount ?? 0) > 0
}

/* ---------------------------------------------------------------- evaluation */

interface SlotSeries {
  labels: Record<string, string>
  /** slot timestamp -> value */
  slots: Map<number, number>
}

function seriesSlots(list: Series[]): Map<string, SlotSeries> {
  const out = new Map<string, SlotSeries>()
  for (const s of list) {
    const slots = new Map<number, number>()
    for (const p of s.points) if (p.v !== null) slots.set(p.t, p.v)
    out.set(
      Object.keys(s.labels)
        .sort()
        .map((k) => `${k}=${s.labels[k]}`)
        .join(''),
      { labels: s.labels, slots }
    )
  }
  return out
}

export interface RuleCandidate {
  rule: `user:${string}`
  subject: string
  teamId: string | null
  firing: boolean
  detail: Record<string, unknown>
}

/** Per-second differences between consecutive slots; resets and gaps yield none. */
function rateSlots(slots: Map<number, number>): Map<number, number> {
  const sorted = [...slots.entries()].sort((a, b) => a[0] - b[0])
  const out = new Map<number, number>()
  for (let i = 1; i < sorted.length; i++) {
    const [t, v] = sorted[i]!
    const [pt, pv] = sorted[i - 1]!
    const dt = (t - pt) / 1000
    if (dt <= 0 || v < pv) continue
    out.set(t, (v - pv) / dt)
  }
  return out
}

/** The match a rule is actually evaluated with. A team rule's team label is
 *  forced here as well as on write: rows created before the write path forced
 *  it must not read another team's series.
 */
export function effectiveMatch(rule: AlertRule): Record<string, string> {
  const teamId = rule.teamId
  if (!teamId) return rule.match
  const teamLabel = TEAM_RULE_LABEL[rule.bucket]
  if (!teamLabel) return rule.match
  return { ...rule.match, [teamLabel]: teamId }
}

export interface EvaluateRuleOptions {
  /** Maximum stored series each metric query may read. */
  seriesLimit?: number
  /** Round-clock check enforced inside the store's bounded row chunks. */
  shouldStop?: () => boolean
}

export interface RuleEvaluationResult {
  candidates: RuleCandidate[]
  inputTruncated: boolean
}

/** Evaluate one rule into at most one candidate per subject group. */
export function evaluateRule(store: MetricsStore, rule: AlertRule, now: number): RuleCandidate[] {
  return evaluateRuleDetailed(store, rule, now).candidates
}

export function evaluateRuleDetailed(
  store: MetricsStore,
  rule: AlertRule,
  now: number,
  options: EvaluateRuleOptions = {}
): RuleEvaluationResult {
  const from = now - rule.forMs
  const worst = rule.comparison === 'gt' ? 'max' : 'min'
  // Rate mode reads one extra slot before the window: the first in-window
  // rate needs the slot preceding it, or the breach can never start at the
  // window edge and the rule would silently never fire.
  const queryFrom = rule.rate ? from - SLOT_MS : from
  const match = effectiveMatch(rule)
  const execution: QueryExecution = {}
  if (options.shouldStop) execution.shouldStop = options.shouldStop
  let inputTruncated = false
  const read = (metric: string, agg: 'last' | 'min' | 'max') => {
    const result = store.queryDetailed(
      rule.bucket,
      {
        metric,
        match,
        from: queryFrom,
        to: now + 1,
        agg,
        groupBy: rule.groupBy,
        ...(options.seriesLimit !== undefined ? { seriesLimit: options.seriesLimit } : {}),
      },
      execution
    )
    inputTruncated ||= result.inputTruncated
    return result.series
  }
  const primaries = seriesSlots(read(rule.metric, worst as 'min' | 'max'))
  const denominators = rule.denominatorMetric
    ? seriesSlots(read(rule.denominatorMetric, 'last'))
    : null
  const test = (value: number) =>
    rule.comparison === 'gt' ? value > rule.threshold : value < rule.threshold
  const out: RuleCandidate[] = []
  for (const primary of primaries.values()) {
    // Pair the slots: with a denominator both sides need a value.
    let slots = new Map<number, number>()
    if (denominators) {
      const other = denominators.get(
        Object.keys(primary.labels)
          .sort()
          .map((k) => `${k}=${primary.labels[k]}`)
          .join('')
      )
      if (!other) continue
      for (const [t, v] of primary.slots) {
        const d = other.slots.get(t)
        if (d !== undefined && d > 0) slots.set(t, v / d)
      }
    } else {
      slots = primary.slots
    }
    if (rule.rate) slots = rateSlots(slots)
    const sorted = [...slots.entries()].filter(([t]) => t >= from).sort((a, b) => a[0] - b[0])
    const subjectLabels = rule.groupBy.map((g) => primary.labels[g] ?? '')
    // Fewer than two slots, or a first slot starting after the window edge:
    // the condition cannot hold, but the candidate must still exist so a
    // previously firing alert resolves rather than sticking.
    const firing =
      sorted.length >= 2 && sorted[0]![0] - from < SLOT_MS && sorted.every(([, v]) => test(v))
    out.push({
      rule: `user:${rule.ruleId}`,
      subject: `${rule.bucket}:${subjectLabels.join(':')}`,
      teamId: rule.teamId,
      firing,
      detail: {
        ruleId: rule.ruleId,
        ruleName: rule.name,
        metric: rule.metric,
        ...(rule.denominatorMetric ? { denominatorMetric: rule.denominatorMetric } : {}),
        comparison: rule.comparison,
        threshold: rule.threshold,
        forMs: rule.forMs,
        ...(rule.rate ? { rate: true } : {}),
        ...(sorted.length ? { value: sorted.at(-1)![1] } : {}),
        ...Object.fromEntries(
          Object.entries(primary.labels).filter(([k]) => rule.groupBy.includes(k))
        ),
      },
    })
  }
  return { candidates: out, inputTruncated }
}

export interface UserRuleEvaluation {
  candidates: RuleCandidate[]
  /** Rules whose previous alert state must be kept this round: the rule
   *  threw, was truncated at the per-rule cap, or was skipped for budget.
   *  Without this, their missing candidates would resolve open alerts. */
  held: Set<`user:${string}`>
}

export interface EvaluateUserRulesOptions {
  limits?: Partial<UserRuleLimits>
  /** Monotonic clock for the round budget (tests inject one). */
  clock?: () => number
  log?: (msg: string, extra?: Record<string, unknown>) => void
}

const defaultLog = (msg: string, extra?: Record<string, unknown>) =>
  console.warn(`[openflare-plane] ${msg}`, extra ? JSON.stringify(extra) : '')

/** All enabled rules' candidates; disabled and deleted rules yield nothing,
 *  which is exactly what resolves their open alerts in the shared diff.
 *
 *  Each rule is isolated: a rule that throws is logged and held, and the
 *  other rules (and the built-in alerts evaluated by the caller) still run.
 *  The round starts at a rotating offset so a budget that runs out does not
 *  always skip the same rules. */
export async function evaluateUserRules(
  store: MetricsStore,
  pool: Pick<Pool, 'query'>,
  now: number,
  options: EvaluateUserRulesOptions = {}
): Promise<UserRuleEvaluation> {
  const limits = { ...USER_RULE_LIMITS, ...options.limits }
  const clock = options.clock ?? (() => performance.now())
  const log = options.log ?? defaultLog
  const rules = (await listAlertRules(pool)).filter((r) => r.enabled)
  const candidates: RuleCandidate[] = []
  const held = new Set<`user:${string}`>()
  const started = clock()
  const offset = rules.length ? Math.floor(now / SLOT_MS) % rules.length : 0
  const skipped: string[] = []
  for (let i = 0; i < rules.length; i++) {
    const rule = rules[(offset + i) % rules.length]!
    const id = `user:${rule.ruleId}` as const
    if (
      candidates.length >= limits.candidatesPerRound ||
      clock() - started >= limits.roundBudgetMs
    ) {
      held.add(id)
      skipped.push(rule.ruleId)
      continue
    }
    const room = Math.min(limits.candidatesPerRule, limits.candidatesPerRound - candidates.length)
    if (room <= 0) {
      held.add(id)
      skipped.push(rule.ruleId)
      continue
    }
    let evaluation: RuleEvaluationResult
    try {
      evaluation = evaluateRuleDetailed(store, rule, now, {
        // Bounds the series one rule reads, not the subjects it yields: an
        // aggregating rule may fold many series into a few subjects, so the
        // output room cannot bound its input. Subjects are capped below.
        seriesLimit: limits.inputSeriesPerRule,
        shouldStop: () => clock() - started >= limits.roundBudgetMs,
      })
    } catch (error) {
      held.add(id)
      if (error instanceof MetricsQueryAbortedError) {
        skipped.push(rule.ruleId)
      } else {
        log('alert rule evaluation failed', {
          ruleId: rule.ruleId,
          error: error instanceof Error ? error.message : String(error),
        })
      }
      continue
    }
    if (evaluation.inputTruncated) {
      // A partial aggregate can be wrong rather than merely incomplete, so a
      // series-truncated rule emits no candidates this round; `held` keeps
      // every previous alert state instead of resolving or refiring it.
      held.add(id)
      log('alert rule truncated', {
        ruleId: rule.ruleId,
        inputTruncated: true,
        seriesLimit: limits.inputSeriesPerRule,
      })
      continue
    }
    let out = evaluation.candidates
    if (out.length > room) {
      held.add(id)
      log('alert rule truncated', { ruleId: rule.ruleId, subjects: out.length, kept: room })
      // Deterministic: the same subjects survive every round.
      out = out.sort((a, b) => (a.subject < b.subject ? -1 : a.subject > b.subject ? 1 : 0))
      out = out.slice(0, room)
    }
    candidates.push(...out)
  }
  if (skipped.length)
    log('alert rule round budget exhausted', { skipped: skipped.length, rules: rules.length })
  return { candidates, held }
}
