/**
 * Built-in metric alerts, evaluated on the raw tier of the sqlite store after
 * each maintenance round. Firing/resolved state lives in Postgres
 * (`plane_metric_alerts`) so a restart neither re-notifies nor forgets.
 */
import { createHash } from 'node:crypto'
import type { Pool } from 'pg'
import { sanitizeJsonForPg, stripNul } from 'openflare-control'
import { DEFAULT_CELL_SILENT_PERIODS, observedCellReportPeriodMs } from './cellLiveness.js'
import type { MetricsStore } from './store.js'
import type { Series } from './types.js'

export type RuleId = 'disk_full' | 'disk_critical' | 'mem_low' | 'cell_silent' | 'container_mem'
const BUILT_IN_RULES: ReadonlySet<string> = new Set<RuleId>([
  'disk_full',
  'disk_critical',
  'mem_low',
  'cell_silent',
  'container_mem',
])
/** Built-in rule ids, or `user:<ruleId>` for user-defined rules (metrics/userRules). */
export type AnyRuleId = RuleId | `user:${string}`

export interface AlertEvent {
  rule: AnyRuleId
  subject: string
  teamId: string | null
  state: 'firing' | 'resolved'
  startedAt: number
  detail: Record<string, unknown>
  /**
   * Whether this transition's notification was delivered. Persisted through
   * `last_notified_at` (null means still pending): a transition is first
   * saved with `notified: false`, then flipped to true only after `notify`
   * succeeds, so a failed notify is retried on a later round with the same
   * `startedAt` (which is what lets the downstream notification dedupe pin
   * one notification per episode). Absent means notified, for events
   * constructed by older callers and persisted rows from before this flag.
   */
  notified?: boolean
}

export interface AlertStateStore {
  load(): Promise<Map<string, AlertEvent>>
  save(e: AlertEvent): Promise<void>
  /** Drop resolved alerts whose resolution is older than `before` (epoch ms). */
  prune?(before: number): Promise<void>
}

export interface AlertConfig {
  diskRatio: number
  diskCriticalRatio: number
  diskForMs: number
  memRatio: number
  memForMs: number
  cellSilentPeriods: number
  containerMemRatio: number
  containerMemForMs: number
}

const MIN = 60_000
/** Reads must stay within the raw tier (span <= 48h). */
const MAX_FOR_MS = 24 * 60 * MIN
/** Raw reads come back in one-minute slots. */
const SLOT_MS = MIN
/** Resolved alerts stay listed (`state=all`) this long, then are deleted. */
export const RESOLVED_RETENTION_MS = 30 * 24 * 60 * MIN

export const DEFAULT_ALERT_CONFIG: AlertConfig = {
  diskRatio: 0.85,
  diskCriticalRatio: 0.95,
  diskForMs: 10 * MIN,
  memRatio: 0.1,
  memForMs: 10 * MIN,
  cellSilentPeriods: DEFAULT_CELL_SILENT_PERIODS,
  containerMemRatio: 0.95,
  containerMemForMs: 5 * MIN,
}

const stateKey = (rule: string, subject: string) => `${rule}\u0000${subject}`

export const ALERT_SUBJECT_MAX_BYTES = 2048
export const ALERT_TEAM_ID_MAX_BYTES = 256

function truncateUtf8(value: string, maxBytes: number): string {
  if (Buffer.byteLength(value, 'utf8') <= maxBytes) return value
  let out = ''
  let bytes = 0
  for (const char of value) {
    const width = Buffer.byteLength(char, 'utf8')
    if (bytes + width > maxBytes) break
    out += char
    bytes += width
  }
  return out
}

function alertText(value: string, maxBytes: number): string {
  const stripped = stripNul(value)
  if (stripped === value && Buffer.byteLength(stripped, 'utf8') <= maxBytes) return stripped
  const suffix = `~${createHash('sha256').update(value, 'utf8').digest('hex').slice(0, 16)}`
  return truncateUtf8(stripped, maxBytes - Buffer.byteLength(suffix, 'utf8')) + suffix
}

function alertDetail(detail: Record<string, unknown>): Record<string, unknown> {
  const sanitized = sanitizeJsonForPg(detail)
  if (sanitized.ok) return sanitized.value as Record<string, unknown>
  return { detailOmitted: `not persistable as JSON (${sanitized.reason})` }
}

function persistentAlertFields<
  T extends { subject: string; teamId: string | null; detail: Record<string, unknown> },
>(value: T): T {
  return {
    ...value,
    subject: alertText(value.subject, ALERT_SUBJECT_MAX_BYTES),
    teamId: value.teamId === null ? null : alertText(value.teamId, ALERT_TEAM_ID_MAX_BYTES),
    detail: alertDetail(value.detail),
  }
}

function numberFrom(raw: string | undefined, min: number, max: number, fallback: number): number {
  if (raw === undefined || raw.trim() === '') return fallback
  const value = Number(raw)
  return Number.isFinite(value) && value >= min && value <= max ? value : fallback
}

export function alertConfigFromEnv(env: NodeJS.ProcessEnv): AlertConfig {
  const d = DEFAULT_ALERT_CONFIG
  const ratio = (name: string, fallback: number) => numberFrom(env[name], 0.001, 1, fallback)
  const forMs = (name: string, fallback: number) => numberFrom(env[name], MIN, MAX_FOR_MS, fallback)
  return {
    diskRatio: ratio('PLANE_ALERT_DISK_RATIO', d.diskRatio),
    diskCriticalRatio: ratio('PLANE_ALERT_DISK_CRITICAL_RATIO', d.diskCriticalRatio),
    diskForMs: forMs('PLANE_ALERT_DISK_FOR_MS', d.diskForMs),
    memRatio: ratio('PLANE_ALERT_MEM_RATIO', d.memRatio),
    memForMs: forMs('PLANE_ALERT_MEM_FOR_MS', d.memForMs),
    cellSilentPeriods: numberFrom(
      env.PLANE_ALERT_CELL_SILENT_PERIODS,
      1,
      1000,
      d.cellSilentPeriods
    ),
    containerMemRatio: ratio('PLANE_ALERT_CONTAINER_MEM_RATIO', d.containerMemRatio),
    containerMemForMs: forMs('PLANE_ALERT_CONTAINER_MEM_FOR_MS', d.containerMemForMs),
  }
}

/** One structured line per state change. */
export function logNotify(e: AlertEvent): void {
  console.log(
    `[openflare-plane] metric alert ${JSON.stringify({
      rule: e.rule,
      subject: e.subject,
      teamId: e.teamId,
      state: e.state,
      startedAt: new Date(e.startedAt).toISOString(),
      detail: e.detail,
    })}`
  )
}

export function pgAlertStateStore(pool: Pool): AlertStateStore {
  return {
    async load() {
      const { rows } = await pool.query(
        `select rule, subject, team_id, state, started_at, last_notified_at, detail
           from plane_metric_alerts`
      )
      const out = new Map<string, { event: AlertEvent; keyCanonical: boolean }>()
      for (const r of rows) {
        const stored: AlertEvent = {
          rule: r.rule as AnyRuleId,
          subject: r.subject as string,
          teamId: (r.team_id as string | null) ?? null,
          state: r.state as AlertEvent['state'],
          startedAt: new Date(r.started_at as Date).getTime(),
          detail: (r.detail ?? {}) as Record<string, unknown>,
          notified: r.last_notified_at != null,
        }
        const event = persistentAlertFields(stored)
        const key = stateKey(event.rule, event.subject)
        const keyCanonical = event.subject === stored.subject
        const prev = out.get(key)
        if (
          !prev ||
          (keyCanonical && !prev.keyCanonical) ||
          (keyCanonical === prev.keyCanonical &&
            event.state === 'firing' &&
            prev.event.state !== 'firing')
        )
          out.set(key, { event, keyCanonical })
      }
      return new Map([...out].map(([key, value]) => [key, value.event]))
    },
    async save(raw) {
      const e = persistentAlertFields(raw)
      const resolved = e.state === 'resolved'
      // `notified: false` is the pending-delivery save: it must clear (not
      // stamp) `last_notified_at` so a later round knows to retry the
      // notification. Absent/`true` keeps the historical stamp-a-fresh-save
      // behaviour for direct callers.
      const notified = e.notified !== false
      await pool.query(
        `insert into plane_metric_alerts
           (rule, subject, team_id, state, started_at, resolved_at, last_notified_at, detail)
         values ($1,$2,$3,$4,$5, case when $6 then now() end,
                 case when $8 then now() end, $7::jsonb)
         on conflict (rule, subject) do update set
           team_id=excluded.team_id, state=excluded.state, started_at=excluded.started_at,
           resolved_at=excluded.resolved_at, last_notified_at=excluded.last_notified_at,
           detail=excluded.detail`,
        [
          e.rule,
          e.subject,
          e.teamId,
          e.state,
          new Date(e.startedAt),
          resolved,
          JSON.stringify(e.detail),
          notified,
        ]
      )
    },
    async prune(before) {
      await pool.query(
        `delete from plane_metric_alerts where state = 'resolved' and resolved_at < $1`,
        [new Date(before)]
      )
    },
  }
}

interface Candidate {
  rule: AnyRuleId
  subject: string
  teamId: string | null
  firing: boolean
  detail: Record<string, unknown>
}

/** Candidates from outside the built-in rules (user-defined rules). `held`
 *  names rules whose missing subjects must keep their previous state this
 *  round (the rule failed, was truncated or was skipped for budget). */
export interface ExtraCandidates {
  candidates: Candidate[]
  held?: ReadonlySet<string>
}

/** Per-slot samples where both series have a value, as `[firstTs, ...pairs]`. */
function paired(
  a: Series,
  b: Series | undefined
): { firstTs: number; pairs: Array<[number, number]> } {
  const bAt = new Map(b?.points.map((p) => [p.t, p.v]))
  const pairs: Array<[number, number]> = []
  let firstTs = Infinity
  for (const p of a.points) {
    const other = bAt.get(p.t)
    if (p.v === null || other === null || other === undefined) continue
    pairs.push([p.v, other])
    firstTs = Math.min(firstTs, p.lastTs ?? p.t)
  }
  return { firstTs, pairs }
}

/**
 * "For X": every one-minute slot in `[now-X, now]` breaches, at least two
 * slots exist, and the first one lies within a slot of the window start (so a
 * breach that began 9 minutes ago is not a 10-minute breach). Callers read the
 * breaching side of each slot as its worst sample (min free/available, max
 * used), so a breach inside a minute is not hidden by a recovered last sample.
 */
function holds(
  from: number,
  samples: { firstTs: number; pairs: Array<[number, number]> },
  test: (x: number, y: number) => boolean
): boolean {
  if (samples.pairs.length < 2 || samples.firstTs - from >= SLOT_MS) return false
  return samples.pairs.every(([x, y]) => test(x, y))
}

const key = (labels: Record<string, string>, ...names: string[]) =>
  names.map((n) => labels[n] ?? '').join('\u0000')

function byLabels(list: Series[], metric: string, names: string[]): Map<string, Series> {
  return new Map(list.filter((s) => s.metric === metric).map((s) => [key(s.labels, ...names), s]))
}

function hostRule(
  store: MetricsStore,
  now: number,
  rule: 'disk_full' | 'disk_critical' | 'mem_low',
  cfg: AlertConfig
): Candidate[] {
  const disk = rule !== 'mem_low'
  const threshold = disk
    ? rule === 'disk_critical'
      ? cfg.diskCriticalRatio
      : cfg.diskRatio
    : cfg.memRatio
  const forMs = disk ? cfg.diskForMs : cfg.memForMs
  const from = now - forMs
  const names = disk ? ['cell', 'node', 'mount'] : ['cell', 'node']
  const [totalMetric, otherMetric] = disk
    ? ['disk_total_bytes', 'disk_free_bytes']
    : ['mem_total_bytes', 'mem_available_bytes']
  const read = (metric: string, agg: 'last' | 'min') =>
    store.query('host', { metric, from, to: now + 1, agg, groupBy: names })
  // Totals keep `last` (their lastTs anchors the window); free/available take
  // each slot's minimum, the worst sample in that minute.
  const others = byLabels(read(otherMetric, 'min'), otherMetric, names)
  const out: Candidate[] = []
  for (const total of read(totalMetric, 'last')) {
    const samples = paired(total, others.get(key(total.labels, ...names)))
    const ratioOf = (t: number, o: number) => (disk ? 1 - o / t : o / t)
    const test = (t: number, o: number) =>
      t > 0 && (disk ? ratioOf(t, o) > threshold : ratioOf(t, o) < cfg.memRatio)
    const last = samples.pairs.at(-1)
    const { cell = '', node = '', mount = '' } = total.labels
    // A node named after its cell (the default, and the plane's own) keeps
    // the plain `host:<node>` subject; otherwise the cell disambiguates.
    const host = cell && cell !== node ? `${cell}/${node}` : node
    out.push({
      rule,
      subject: disk ? `host:${host}:${mount}` : `host:${host}:mem`,
      teamId: null,
      firing: holds(from, samples, test),
      detail: {
        ...(cell ? { cell } : {}),
        node,
        ...(disk ? { mount } : {}),
        threshold,
        forMs,
        ...(disk ? { level: rule === 'disk_critical' ? 'critical' : 'warning' } : {}),
        ...(last && last[0] > 0 ? { ratio: ratioOf(last[0], last[1]) } : {}),
      },
    })
  }
  return out
}

async function cellRule(
  store: MetricsStore,
  cells: () => Promise<string[]>,
  now: number,
  cfg: AlertConfig
): Promise<Candidate[]> {
  const out: Candidate[] = []
  for (const cell of await cells()) {
    const latest = store.latestTs('cell', { cell })
    if (latest === null) continue // registered, never reported: nothing to be silent about
    const period = observedCellReportPeriodMs(store, cell, latest)
    const silentMs = now - latest
    out.push({
      rule: 'cell_silent',
      subject: `cell:${cell}`,
      teamId: null,
      firing: silentMs > cfg.cellSilentPeriods * period,
      detail: { cell, lastReportAt: latest, silentMs, periodMs: period },
    })
  }
  return out
}

function containerRule(store: MetricsStore, now: number, cfg: AlertConfig): Candidate[] {
  const from = now - cfg.containerMemForMs
  const names = ['container_id', 'team_id', 'instance']
  // Pair used/max per cell: during a move both cells report the same id.
  const perCell = [...names, 'cell']
  const read = (metric: string, agg: 'last' | 'max') =>
    store.query('container', { metric, from, to: now + 1, agg, groupBy: perCell })
  // Limits keep `last` (their lastTs anchors the window and picks the cell);
  // usage takes each slot's maximum, the worst sample in that minute.
  const useds = byLabels(read('memory_bytes', 'max'), 'memory_bytes', perCell)
  // One candidate per (team, container, instance): the cell that reported last.
  const chosen = new Map<string, { used: Series; max: Series; lastTs: number }>()
  for (const max of read('memory_max_bytes', 'last')) {
    const used = useds.get(key(max.labels, ...perCell))
    if (!used) continue
    const lastTs = Math.max(
      ...max.points.map((p) => (p.v === null ? -Infinity : (p.lastTs ?? p.t)))
    )
    const k = key(max.labels, ...names)
    const prev = chosen.get(k)
    if (!prev || lastTs > prev.lastTs) chosen.set(k, { used, max, lastTs })
  }
  const out: Candidate[] = []
  for (const { used, max } of chosen.values()) {
    const samples = paired(max, used)
    const test = (limit: number, m: number) => limit > 0 && m >= cfg.containerMemRatio * limit
    const last = samples.pairs.at(-1)
    const { container_id = '', team_id = '', instance = '' } = max.labels
    out.push({
      rule: 'container_mem',
      subject: `container:${team_id}:${container_id}:${instance}`,
      teamId: team_id || null,
      firing: holds(from, samples, test),
      detail: {
        containerId: container_id,
        instance,
        threshold: cfg.containerMemRatio,
        forMs: cfg.containerMemForMs,
        ...(last ? { memoryBytes: last[1], memoryMaxBytes: last[0] } : {}),
      },
    })
  }
  return out
}

/**
 * Evaluate every rule, diff against the persisted state and call `notify` +
 * `save` only on a change: a new firing alert, or firing <-> resolved. A
 * firing alert whose subject no longer yields a candidate (series gone, cell
 * deregistered) resolves. Returns the changed events.
 */
export async function evaluateAlerts(
  store: MetricsStore,
  state: AlertStateStore,
  cells: () => Promise<string[]>,
  now: number,
  notify: (e: AlertEvent) => void | Promise<void>,
  cfg: AlertConfig = DEFAULT_ALERT_CONFIG,
  extraCandidates: () => Promise<ExtraCandidates> = async () => ({ candidates: [] })
): Promise<AlertEvent[]> {
  // User-defined rules share the candidate diff: a rule that stops yielding
  // a candidate for a subject (series gone, rule disabled or deleted)
  // resolves exactly like a built-in whose subject disappeared. A failure
  // there must not stop the built-ins, and must not resolve the user alerts
  // it could not evaluate, so it holds every non-built-in rule instead.
  let extra: ExtraCandidates
  let holdAllExtra = false
  try {
    extra = await extraCandidates()
  } catch (error) {
    console.error(
      '[openflare-plane] user alert rules evaluation failed; built-in alerts still evaluated:',
      error instanceof Error ? error.message : error
    )
    extra = { candidates: [] }
    holdAllExtra = true
  }
  const held = (rule: string) =>
    holdAllExtra ? !BUILT_IN_RULES.has(rule) : (extra.held?.has(rule) ?? false)
  const candidates = [
    ...hostRule(store, now, 'disk_full', cfg),
    ...hostRule(store, now, 'disk_critical', cfg),
    ...hostRule(store, now, 'mem_low', cfg),
    ...(await cellRule(store, cells, now, cfg)),
    ...containerRule(store, now, cfg),
    ...extra.candidates,
  ].map(persistentAlertFields)
  const previous = await state.load()
  const changed: AlertEvent[] = []
  /**
   * Deliver one transition without ever losing its notification:
   *
   * 1. Save the new state as pending (`notified: false`). This pins
   *    `startedAt`, so a retry notifies about the same episode.
   * 2. Notify. Failure leaves the pending save in place; the next round
   *    retries the same transition instead of seeing a steady state and
   *    staying quiet forever.
   * 3. Only after notify succeeds, save again as notified. If that save
   *    fails, the pending state retries the notify next round with the same
   *    `startedAt`, which the downstream dedupe key pins to one
   *    notification per episode.
   *
   * A failure at any step is logged and the round continues with the next
   * transition. Only a transition that reaches step 3 is reported changed:
   * a step-2 failure is reported by the round that finally delivers it.
   */
  const emit = async (raw: AlertEvent) => {
    const event = persistentAlertFields(raw)
    try {
      await state.save({ ...event, notified: false })
    } catch (error) {
      console.error(
        `[openflare-plane] metric alert state save failed for ${event.rule} ${event.subject}; continuing round:`,
        error instanceof Error ? error.message : error
      )
      return
    }
    const delivered = { ...event, notified: true }
    try {
      await notify(delivered)
    } catch (error) {
      console.error(
        `[openflare-plane] metric alert notification failed for ${event.rule} ${event.subject}; will retry next round:`,
        error instanceof Error ? error.message : error
      )
      return
    }
    try {
      await state.save(delivered)
    } catch (error) {
      console.error(
        `[openflare-plane] metric alert notified-state save failed for ${event.rule} ${event.subject}; will retry notification next round:`,
        error instanceof Error ? error.message : error
      )
      return
    }
    changed.push(delivered)
  }

  const seen = new Set<string>()
  for (const c of candidates) {
    const k = stateKey(c.rule, c.subject)
    seen.add(k)
    const prev = previous.get(k)
    const wasFiring = prev?.state === 'firing'
    if (c.firing && !wasFiring) {
      await emit({
        rule: c.rule,
        subject: c.subject,
        teamId: c.teamId,
        state: 'firing',
        startedAt: now,
        detail: c.detail,
      })
    } else if (c.firing && prev && wasFiring && prev.notified === false) {
      // The firing episode is recorded but its notification never landed.
      // Retry it with the original `startedAt` and the freshest detail.
      await emit({ ...prev, detail: { ...prev.detail, ...c.detail } })
    } else if (!c.firing && prev && wasFiring) {
      await emit({ ...prev, state: 'resolved', detail: { ...prev.detail, ...c.detail } })
    } else if (!c.firing && prev && prev.state === 'resolved' && prev.notified === false) {
      // Same retry for a resolved transition whose notification was lost.
      await emit({ ...prev, detail: { ...prev.detail, ...c.detail } })
    }
  }
  for (const [k, prev] of previous) {
    if (seen.has(k) || held(prev.rule)) continue
    if (prev.state === 'firing') {
      await emit({ ...prev, state: 'resolved' })
    } else if (prev.notified === false) {
      // A resolved transition for a vanished subject lost its notification.
      await emit({ ...prev })
    }
  }
  await state.prune?.(now - RESOLVED_RETENTION_MS)
  return changed
}
