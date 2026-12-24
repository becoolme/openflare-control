/**
 * TLS verification lifecycle for custom hostnames — state machine, probe
 * persistence and the background sweep.
 *
 * Persisted columns on plane_hostnames (all nullable except the action marker
 * — a row that was never probed has no honest state to backfill):
 *
 * - tls_status:          ACTIVE | PENDING | FAILED, or NULL when untested
 * - tls_error_kind:      coarse machine class of the last failure (see tlsProbe)
 * - tls_error:           concise operator-safe description of the last failure
 * - tls_checked_at:      when the last probe ran — freshness is data, not a claim
 * - cert_expires_at:     expiry of the certificate the last probe observed
 * - tls_action_required: the persisted verdict needs operator remediation
 * - tls_next_retry_at:   when the automatic sweep is expected to retry
 *
 * State semantics:
 *
 * - ACTIVE means the probe completed a handshake whose certificate chain
 *   validated against the probe's trust roots, was inside its validity
 *   window and covered the hostname. Nothing weaker ever maps to ACTIVE.
 * - PENDING means the probe failed in a way consistent with DNS propagation
 *   or ACME issuance still being in flight (no answer, no certificate yet),
 *   the hostname was verified only recently (inside pendingWindowMs) and a
 *   valid certificate was never observed. PENDING is time-bounded honesty:
 *   it never claims issuance *is* in progress — the plane cannot see
 *   Traefik's ACME state — it says the failure is still consistent with it.
 * - FAILED is everything else: concrete certificate problems always fail
 *   immediately (a served wrong/expired/untrusted certificate is broken
 *   today, not "still propagating"), and infrastructure failures fail once
 *   the grace window passes or after a previously working certificate
 *   disappears.
 *
 * Probe execution is tri-state at the persistence boundary. A completed and
 * classified handshake is `ok` or `failed` and rewrites the row; an
 * inconclusive probe-runner error is `unknown` and leaves every stored field
 * unchanged. This distinction keeps a transient local resolver, network or
 * substituted-probe failure from overwriting a healthy observed certificate
 * with a fabricated error verdict.
 *
 * The sweep re-probes every verified custom hostname on a fixed cadence,
 * oldest-first. Rows are written per-probe in short transactions — a probe
 * is slow network I/O and must never hold a database transaction open. Every
 * probe runs under a per-host PostgreSQL advisory lock because the first
 * handshake against a new exact-host route is also what triggers Traefik's
 * ACME issuance; the sweep, the manual retry endpoint and post-deploy audits
 * therefore share one issuance-trigger critical section per hostname. The
 * lock is try-only: a contender skips instead of queueing, and the holder
 * enforces a per-host minimum interval between handshakes, so bursts of
 * retries collapse into at most one handshake per interval.
 *
 * The per-host lock bounds one hostname, not the process: a probe keeps its
 * pooled connection for the whole outbound handshake, so ten concurrent
 * probes for ten distinct hostnames could still pin every pooled connection.
 * A process-wide probe limiter (see tlsProbeLimiter) therefore bounds how many
 * handshakes run at once and how many of them one team may run on demand. The
 * slot is taken before `pool.connect()`, so a refused probe performs no
 * database work; background work queues for a slot, while an interactive
 * check answers 429 instead of making the request wait on network I/O.
 */
import type { Pool, PoolClient } from 'pg'
import { OfControlError } from 'openflare-control'
import { enqueueNotification } from './notifications/outbox.js'
import { createTlsProbeLimiter, type TlsProbeLimiter } from './tlsProbeLimiter.js'
import {
  probeHostnameTls,
  DEFAULT_TLS_PROBE_INTERVAL_MS,
  TLS_CHECK_FRESH_MS,
  TLS_PROBE_MIN_INTERVAL_MS,
  type TlsProbeConfig,
  type TlsProbeErrorKind,
  type TlsProbeFn,
  type TlsProbeResult,
} from './tlsProbe.js'

export type TlsStatus = 'ACTIVE' | 'PENDING' | 'FAILED'

/** Certificates inside this window should already have renewed; the edge
 * renewal pipeline starts well before expiry, so this is actionable evidence
 * even though the certificate is still technically valid. */
export const TLS_RENEWAL_OVERDUE_MS = 14 * 86_400_000

/** Failures that can legitimately still be DNS propagation or in-flight ACME
 * issuance. Certificate-content failures are never transitional: a wrong,
 * expired or untrusted certificate is already broken for real clients. A
 * `blocked` verdict (the hostname resolves only to non-public addresses) is
 * likewise concrete, not transitional, and fails immediately. */
const PROGRESS_CONSISTENT_KINDS: ReadonlySet<TlsProbeErrorKind> = new Set([
  'dns',
  'connect',
  'timeout',
  'no-cert',
])

export interface TlsVerdict {
  status: TlsStatus
  error: string | null
  errorKind: TlsProbeErrorKind | null
  certExpiresAt: Date | null
}

/** Pure state machine — exported separately from persistence so tests drive
 * every transition without a database or network. */
export function classifyProbeOutcome(args: {
  result: TlsProbeResult
  verifiedAt: Date | null
  priorStatus: string | null
  now: Date
  pendingWindowMs: number
}): TlsVerdict {
  const { result, verifiedAt, priorStatus, now, pendingWindowMs } = args
  if (result.ok) {
    return { status: 'ACTIVE', error: null, errorKind: null, certExpiresAt: result.certExpiresAt }
  }
  const withinWindow = verifiedAt !== null && now.getTime() - verifiedAt.getTime() < pendingWindowMs
  const pending =
    PROGRESS_CONSISTENT_KINDS.has(result.kind) && withinWindow && priorStatus !== 'ACTIVE'
  return {
    status: pending ? 'PENDING' : 'FAILED',
    error: result.error,
    errorKind: result.kind,
    certExpiresAt: result.certExpiresAt,
  }
}

export interface TlsProbeDeps {
  pool: Pool
  probe: TlsProbeFn
  probeConfig: TlsProbeConfig
  pendingWindowMs: number
  /** Automatic retry cadence. It exposes the next retry time and, for the
   * sweep, defines the due cutoff and default pass budget. */
  intervalMs?: number
  /** Per-host floor between two handshakes; defaults to
   * TLS_PROBE_MIN_INTERVAL_MS. A stored verdict younger than this is returned
   * instead of probing again, even when it is actionable. */
  minProbeIntervalMs?: number
  /** Process-wide probe concurrency gate. Every probe path of one process
   * should share one limiter; an absent binding uses the module default so
   * tests and embedders still get a bound. */
  limiter?: TlsProbeLimiter
}

export interface HostnameTlsRow {
  id: string
  hostname: string
  verified_at: Date | null
  tls_status: string | null
  /** Owning team, charged against the per-team probe cap. Absent/null rows
   * are charged only against the process-wide cap. */
  team_id?: string | null
  /** Optional route eligibility columns re-read inside the advisory lock. */
  status?: string | null
  kind?: string | null
  route_enabled?: boolean | null
}

interface StoredTlsFields {
  hostname: string
  status: TlsStatus
  error: string | null
  errorKind: TlsProbeErrorKind | null
  checkedAt: Date
  certExpiresAt: Date | null
  actionRequired: boolean
  nextRetryAt: Date | null
}

export interface PersistedTlsState extends StoredTlsFields {
  /** `ok`/`failed` describe the completed probe observation, not the stored
   * lifecycle state: an issuance-consistent failure can still persist PENDING. */
  outcome: 'ok' | 'failed'
}

/** No handshake ran: the stored verdict was observed inside the per-host
 * minimum probe interval and is returned as-is. */
export interface CachedTlsState extends StoredTlsFields {
  outcome: 'cached'
}

export interface UnknownTlsState {
  outcome: 'unknown'
  hostname: string
  error: string
  checkedAt: Date
}

/** Another probe for the same hostname holds the issuance lock. Nothing ran
 * and nothing was written; the holder's result lands in the stored state. */
export interface BusyTlsState {
  outcome: 'busy'
  hostname: string
  checkedAt: Date
}

/** The process is already running its maximum number of TLS handshakes (or the
 * team already holds its on-demand probe slot). No handshake ran, no pooled
 * connection was taken, and nothing was written. */
export interface ThrottledTlsState {
  outcome: 'throttled'
  hostname: string
  error: string
  checkedAt: Date
}

export type TlsProbeRunState =
  PersistedTlsState | CachedTlsState | UnknownTlsState | BusyTlsState | ThrottledTlsState

export interface TlsProbeRunOptions {
  /** Queue for a free probe slot instead of returning `throttled` at once.
   * Background work (the sweep, post-deploy audits) queues; an interactive
   * request refuses so a client never waits on someone else's handshake. */
  waitForSlot?: boolean
  /** Per-team slot cap for this run. The sweep passes Infinity so one team's
   * backlog drains in a single pass; on-demand checks keep the default. */
  maxProbesPerTeam?: number
}

/** Process-wide gate shared by every probe path when deps do not carry one. */
const defaultTlsProbeLimiter = createTlsProbeLimiter()

export type TlsHostnameLockResult<T> = { acquired: true; value: T } | { acquired: false }

/**
 * Run `fn` while holding the per-hostname probe/issuance lock, or return
 * `{ acquired: false }` immediately when another session holds it. Waiting is
 * deliberately impossible: a waiter would pin a pooled connection for the
 * whole length of someone else's network probe, and a burst of waiters could
 * exhaust the pool. The lock is a PostgreSQL session advisory lock on a
 * dedicated client, because the critical section spans slow network I/O but
 * no transaction; `fn` receives that client and must run every query of the
 * critical section on it, so one probe never needs a second connection.
 * The key is a 64-bit extended hash; collisions only over-serialize.
 */
export async function withTlsHostnameLock<T>(
  pool: Pool,
  hostname: string,
  fn: (client: PoolClient) => Promise<T>
): Promise<TlsHostnameLockResult<T>> {
  const client = await pool.connect()
  const key = `openflare/tls-probe/${hostname}`
  let acquired: boolean
  try {
    const res = await client.query<{ locked: boolean }>(
      'select pg_try_advisory_lock(hashtextextended($1, 0)) as locked',
      [key]
    )
    acquired = res.rows[0]?.locked === true
  } catch (error) {
    // The server may have granted the lock before the error surfaced (for
    // example a dropped response). Destroying the connection ends the session
    // and with it any session lock, so it can never return to the pool.
    client.release(true)
    throw error
  }
  if (!acquired) {
    client.release()
    return { acquired: false }
  }
  try {
    return { acquired: true, value: await fn(client) }
  } finally {
    let destroy: boolean
    try {
      const res = await client.query<{ unlocked: boolean }>(
        'select pg_advisory_unlock(hashtextextended($1, 0)) as unlocked',
        [key]
      )
      destroy = res.rows[0]?.unlocked !== true
    } catch {
      destroy = true
    }
    // An unlock that failed or released nothing leaves the session state in
    // doubt; destroying the connection is what guarantees PostgreSQL drops
    // every session-level lock it might still hold.
    client.release(destroy ? true : undefined)
  }
}

function conciseProbeError(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error)
  return `probe runner error: ${message.replace(/\s+/g, ' ').trim().slice(0, 120) || 'unknown'}`
}

type LockedHostnameRow = HostnameTlsRow & Omit<TlsStateRow, 'tls_status'>

function storedTlsState(row: LockedHostnameRow, now: Date): CachedTlsState {
  return {
    outcome: 'cached',
    hostname: row.hostname,
    status: String(row.tls_status) as TlsStatus,
    error: asString(row.tls_error),
    errorKind: asString(row.tls_error_kind) as TlsProbeErrorKind | null,
    checkedAt: asDate(row.tls_checked_at) ?? now,
    certExpiresAt: asDate(row.cert_expires_at),
    actionRequired: tlsActionRequiredForRow(row, now),
    nextRetryAt: asDate(row.tls_next_retry_at),
  }
}

/** Probe one hostname row and persist the verdict. Shared by the sweep, the
 * on-demand endpoints and post-deploy audits so all write exactly the same
 * state shape and pass through the same per-host issuance lock. Contention
 * returns `busy` without waiting; a verdict younger than the minimum probe
 * interval returns `cached` without a handshake. A probe slot is taken from
 * the process-wide limiter before any database work, so a full limiter returns
 * `throttled` with the row untouched. */
export async function probeAndPersistTlsState(
  deps: TlsProbeDeps,
  row: HostnameTlsRow,
  options: TlsProbeRunOptions = {}
): Promise<TlsProbeRunState> {
  const limiter = deps.limiter ?? defaultTlsProbeLimiter
  const lease = await limiter.acquire({
    teamId: row.team_id ?? null,
    ...(options.maxProbesPerTeam === undefined ? {} : { maxPerTeam: options.maxProbesPerTeam }),
    wait: options.waitForSlot ?? true,
  })
  if (!lease) {
    return {
      outcome: 'throttled',
      hostname: row.hostname,
      error: `probe capacity is busy: ${limiter.maxConcurrent} TLS handshakes are already in flight on this control plane`,
      checkedAt: new Date(),
    }
  }
  try {
    return await probeAndPersistTlsStateLocked(deps, row)
  } finally {
    lease.release()
  }
}

async function probeAndPersistTlsStateLocked(
  deps: TlsProbeDeps,
  row: HostnameTlsRow
): Promise<TlsProbeRunState> {
  const minIntervalMs = Math.max(0, deps.minProbeIntervalMs ?? TLS_PROBE_MIN_INTERVAL_MS)
  const locked = await withTlsHostnameLock(
    deps.pool,
    row.hostname,
    async (client): Promise<TlsProbeRunState> => {
      const now = new Date()
      // Callers read their target before taking the lock. Re-read inside the
      // critical section so the probe classifies against the latest verdict,
      // honours the minimum interval against the latest check time, and never
      // probes a route disabled or unverified meanwhile.
      const current = await client.query<LockedHostnameRow>(
        `select id, hostname, verified_at, tls_status, status, kind, route_enabled,
                tls_error, tls_error_kind, tls_checked_at, cert_expires_at,
                tls_action_required, tls_next_retry_at
           from plane_hostnames where id=$1`,
        [row.id]
      )
      const currentRow = current.rows[0]
      if (!currentRow) {
        return {
          outcome: 'unknown',
          hostname: row.hostname,
          error: 'hostname disappeared before the probe acquired its lock',
          checkedAt: now,
        }
      }
      if (
        currentRow.kind !== 'CUSTOM' ||
        currentRow.status !== 'VERIFIED' ||
        currentRow.route_enabled !== true
      ) {
        return {
          outcome: 'unknown',
          hostname: row.hostname,
          error: 'hostname is no longer a verified route-enabled custom hostname',
          checkedAt: now,
        }
      }
      const lastCheckedAt = asDate(currentRow.tls_checked_at)
      if (
        currentRow.tls_status &&
        lastCheckedAt &&
        now.getTime() - lastCheckedAt.getTime() < minIntervalMs
      ) {
        return storedTlsState(currentRow, now)
      }
      let result: TlsProbeResult
      try {
        result = await deps.probe(currentRow.hostname, deps.probeConfig)
      } catch (error) {
        // The probe contract is total — it classifies instead of throwing — but
        // a substituted implementation can still fail. Treat it like any other
        // inconclusive observation.
        return {
          outcome: 'unknown',
          hostname: row.hostname,
          error: conciseProbeError(error),
          checkedAt: now,
        }
      }
      if (!result.ok && result.inconclusive) {
        // A local resolver or network fault says nothing about the hostname.
        // UNKNOWN is deliberately not persisted: the previous observed truth
        // remains the best available state, with its own timestamp proving
        // its age.
        return { outcome: 'unknown', hostname: row.hostname, error: result.error, checkedAt: now }
      }
      const verdict = classifyProbeOutcome({
        result,
        verifiedAt: currentRow.verified_at ? new Date(currentRow.verified_at) : null,
        priorStatus: currentRow.tls_status,
        now,
        pendingWindowMs: deps.pendingWindowMs,
      })
      const renewalOverdue =
        verdict.status === 'ACTIVE' &&
        verdict.certExpiresAt !== null &&
        verdict.certExpiresAt.getTime() - now.getTime() < TLS_RENEWAL_OVERDUE_MS
      const actionRequired = verdict.status === 'FAILED' || renewalOverdue
      const nextRetryAt =
        (verdict.status === 'ACTIVE' && !renewalOverdue) || !deps.intervalMs || deps.intervalMs <= 0
          ? null
          : new Date(now.getTime() + deps.intervalMs)
      const updated = await client.query<{ team_id: string | null; owner_name: string | null }>(
        `with updated as (
           update plane_hostnames h set
             tls_status=$2, tls_error=$3, tls_error_kind=$4, tls_checked_at=$5,
             cert_expires_at=$6, tls_action_required=$7, tls_next_retry_at=$8
           where h.id=$1
           returning h.worker_id, h.container_id
         )
         select coalesce(w.team_id, ct.team_id) as team_id,
                coalesce(w.name, ct.name) as owner_name
           from updated u
           left join plane_workers w on w.id=u.worker_id
           left join plane_containers ct on ct.container_id=u.container_id`,
        [
          row.id,
          verdict.status,
          verdict.error,
          verdict.errorKind,
          now,
          verdict.certExpiresAt,
          actionRequired,
          nextRetryAt,
        ]
      )
      // Notify on the transition into FAILED only — a hostname that stays
      // broken is re-probed every sweep and must not page on every pass.
      const teamId = updated.rows[0]?.team_id
      if (verdict.status === 'FAILED' && currentRow.tls_status !== 'FAILED' && teamId) {
        await enqueueNotification(client, {
          type: 'cert.failed',
          teamId,
          title: `TLS check failing for ${row.hostname}`,
          summary: `Custom hostname ${row.hostname} failed TLS verification: ${verdict.error ?? 'unknown error'}`,
          data: {
            hostname: row.hostname,
            owner: updated.rows[0]?.owner_name ?? null,
            errorKind: verdict.errorKind,
            error: verdict.error,
            previousStatus: currentRow.tls_status,
          },
        })
      }
      return {
        outcome: result.ok ? 'ok' : 'failed',
        hostname: row.hostname,
        status: verdict.status,
        error: verdict.error,
        errorKind: verdict.errorKind,
        checkedAt: now,
        certExpiresAt: verdict.certExpiresAt,
        actionRequired,
        nextRetryAt,
      }
    }
  )
  if (!locked.acquired) {
    return { outcome: 'busy', hostname: row.hostname, checkedAt: new Date() }
  }
  return locked.value
}

export interface TlsSweepReport {
  scanned: number
  active: number
  pending: number
  failed: number
  unknown: number
  /** Rows another probe held the lock for, or probed inside the minimum
   * interval; their stored verdict is already current. */
  skipped: number
  /** Rows the pass could not even start because the process-wide probe
   * limiter stayed full. They remain due for the next pass. */
  throttled: number
  /** Due rows selected when the pass started. `candidates - scanned` is the
   * part of that snapshot the pass left for the next one — because its budget
   * expired or probe capacity stayed saturated. */
  candidates: number
  /** True when the pass did not start a probe for every candidate. */
  truncated: boolean
}

export interface TlsVerificationSweepOptions {
  /** Explicit compatibility cap for tests and one-off maintenance runs. The
   * automatic sweep leaves this unset: backlog size, not a fixed row count,
   * determines how much work one pass claims. */
  batchSize?: number
  concurrency?: number
  /** Wall-clock budget for starting probes in one pass; 0 means unbounded.
   * The default is 80% of the effective revisit interval so a healthy pass
   * finishes before the next timer tick. In-flight probes always finish. */
  budgetMs?: number
  /** Clock seam for tests; defaults to Date.now. */
  now?: () => number
}

/** Fraction of the sweep interval one pass may occupy by default. The headroom
 * absorbs probe-timeout overrun, leader-lock handoff and scheduler jitter so
 * a healthy pass does not routinely overrun the next tick. */
const TLS_SWEEP_BUDGET_INTERVAL_RATIO = 0.8

/**
 * One sweep pass: re-probe verified custom hostnames whose stored state is
 * due under the sweep cadence, oldest first. Verified-but-untested rows sort
 * first, so a newly verified hostname gets its first observation within one
 * cadence even when the operator never clicks "check". There is deliberately
 * no fixed row-count ceiling: at scale a ceiling lower than the backlog makes
 * the oldest rows rotate outside the console's staleness window. The pass is
 * instead bounded by wall clock; rows it cannot start remain oldest-first for
 * the next pass and are reported through `truncated`.
 */
export async function runTlsVerificationSweep(
  deps: TlsProbeDeps,
  options: TlsVerificationSweepOptions = {}
): Promise<TlsSweepReport> {
  const batchSize = options.batchSize ?? null
  if (batchSize !== null && (!Number.isSafeInteger(batchSize) || batchSize <= 0)) {
    throw new Error('tls sweep batchSize must be a positive integer')
  }
  const concurrency = Math.max(1, Math.min(options.concurrency ?? 4, 16))
  const minProbeIntervalMs = Math.max(0, deps.minProbeIntervalMs ?? TLS_PROBE_MIN_INTERVAL_MS)
  const configuredIntervalMs =
    deps.intervalMs && deps.intervalMs > 0 ? deps.intervalMs : DEFAULT_TLS_PROBE_INTERVAL_MS
  // A cadence shorter than the per-host issuance floor cannot actually revisit
  // a host that often: every probe implementation path enforces the floor.
  const revisitMs = Math.max(configuredIntervalMs, minProbeIntervalMs)
  const budgetMs =
    options.budgetMs ?? Math.max(1, Math.floor(revisitMs * TLS_SWEEP_BUDGET_INTERVAL_RATIO))
  if (!Number.isSafeInteger(budgetMs) || budgetMs < 0) {
    throw new Error('tls sweep budgetMs must be a non-negative integer')
  }
  const now = options.now ?? Date.now
  const startedMs = now()
  const deadline = budgetMs > 0 ? startedMs + budgetMs : Number.POSITIVE_INFINITY
  const dueBefore = new Date(startedMs - revisitMs)
  // Null (never probed) rows sort before every timestamp. Selecting them in
  // their own shape and then reading the timestamp-ordered prefix lets the
  // stale half use the partial sweep index directly; one ORed query can make
  // the planner bitmap the two ranges and sort the whole backlog again.
  const { rows: neverProbed } = await deps.pool.query<HostnameTlsRow>(
    `select id, hostname, verified_at, tls_status, team_id
       from plane_hostnames
      where kind='CUSTOM' and status='VERIFIED' and route_enabled
        and tls_checked_at is null
      limit $1`,
    [batchSize]
  )
  const remaining = batchSize === null ? null : batchSize - neverProbed.length
  const rows = [...neverProbed]
  if (remaining === null || remaining > 0) {
    const { rows: stale } = await deps.pool.query<HostnameTlsRow>(
      `select id, hostname, verified_at, tls_status, team_id
         from plane_hostnames
        where kind='CUSTOM' and status='VERIFIED' and route_enabled
          and tls_checked_at is not null and tls_checked_at < $2
        order by tls_checked_at asc nulls first
        limit $1`,
      [remaining, dueBefore]
    )
    rows.push(...stale)
  }
  const report = {
    scanned: 0,
    active: 0,
    pending: 0,
    failed: 0,
    unknown: 0,
    skipped: 0,
    throttled: 0,
    candidates: rows.length,
    truncated: false,
  }
  // The sweep is background work: a full probe limiter is a reason to wait for
  // the next slot, not to abandon the pass. The per-team cap is deliberately
  // disabled so a single-team fleet drains its whole backlog in one pass; the
  // process-wide cap still bounds how many handshakes run at once.
  const sweepProbeOptions: TlsProbeRunOptions = {
    waitForSlot: true,
    maxProbesPerTeam: Number.POSITIVE_INFINITY,
  }
  let nextIndex = 0
  const workers = Array.from({ length: Math.min(concurrency, rows.length) }, async () => {
    for (;;) {
      if (now() >= deadline) return
      const row = rows[nextIndex]
      nextIndex += 1
      if (!row) return
      try {
        const state = await probeAndPersistTlsState(deps, row, sweepProbeOptions)
        if (state.outcome === 'throttled') {
          // Only reachable when the limiter's bounded wait queue is full.
          // Leave this row and the rest due for the next pass instead of
          // spinning through the whole backlog.
          report.throttled += 1
          return
        }
        report.scanned += 1
        if (state.outcome === 'unknown') report.unknown += 1
        else if (state.outcome === 'busy' || state.outcome === 'cached') report.skipped += 1
        else if (state.status === 'ACTIVE') report.active += 1
        else if (state.status === 'PENDING') report.pending += 1
        else report.failed += 1
      } catch (error) {
        // A database hiccup on one row must not cancel the rest of the batch.
        report.unknown += 1
        report.scanned += 1
        console.error(
          `[openflare-plane] tls probe persist failed for ${row.hostname}:`,
          error instanceof Error ? error.message : error
        )
      }
    }
  })
  await Promise.all(workers)
  report.truncated = report.scanned < rows.length
  return report
}

/** Production probe binding — the sweep composes this with the operator
 * configuration; tests substitute scripted probes at the TlsProbeDeps seam. */
export const defaultTlsProbe: TlsProbeFn = probeHostnameTls

/** Loose row shape — management-API query rows are Record<string, unknown>;
 * the mapper normalizes defensively at the boundary. */
export interface TlsStateRow {
  tls_status?: unknown
  tls_error?: unknown
  tls_error_kind?: unknown
  tls_checked_at?: unknown
  cert_expires_at?: unknown
  tls_action_required?: unknown
  tls_next_retry_at?: unknown
}

const asDate = (value: unknown): Date | null => {
  if (value === null || value === undefined) return null
  const date = value instanceof Date ? value : new Date(String(value))
  return Number.isNaN(date.getTime()) ? null : date
}

const asString = (value: unknown): string | null =>
  value === null || value === undefined ? null : String(value)

/** Operator-attention derivation shared by the wire mapper and manual retry
 * endpoints. Rows written before the marker column existed still count FAILED
 * (and renewal-overdue ACTIVE) verdicts as actionable. */
export function tlsActionRequiredForRow(row: TlsStateRow, now: Date = new Date()): boolean {
  const certExpiresAt = asDate(row.cert_expires_at)
  return (
    row.tls_action_required === true ||
    asString(row.tls_status) === 'FAILED' ||
    (asString(row.tls_status) === 'ACTIVE' &&
      certExpiresAt !== null &&
      certExpiresAt.getTime() - now.getTime() < TLS_RENEWAL_OVERDUE_MS)
  )
}

/**
 * Wire shape of a hostname's TLS verdict for management-API responses.
 * Never-probed rows serialize nothing — the absence of the keys IS the
 * untested state, mirroring how verification fields behave. `tlsStale` is
 * only emitted when the background sweep is enabled: it means "the sweep
 * should have refreshed this verdict by now", which is meaningless when the
 * operator disabled periodic probing. The raw timestamps always travel so
 * clients can judge freshness themselves.
 */
export function mapTlsWireFields(
  row: TlsStateRow,
  intervalMs: number | undefined,
  now: Date = new Date()
): Record<string, unknown> {
  if (!row.tls_status && !row.tls_checked_at) return {}
  const checkedAt = asDate(row.tls_checked_at)
  const certExpiresAt = asDate(row.cert_expires_at)
  const nextRetryAt = asDate(row.tls_next_retry_at)
  const out: Record<string, unknown> = {
    tlsStatus: asString(row.tls_status),
    tlsError: asString(row.tls_error),
    tlsErrorKind: asString(row.tls_error_kind),
    tlsCheckedAt: checkedAt?.toISOString() ?? null,
    certExpiresAt: certExpiresAt?.toISOString() ?? null,
    // Rows written before the action marker existed still expose the honest
    // derivation: a FAILED verdict always needs remediation.
    tlsActionRequired: tlsActionRequiredForRow(row, now),
    tlsNextRetryAt: nextRetryAt?.toISOString() ?? null,
  }
  if (intervalMs !== undefined && intervalMs > 0 && checkedAt) {
    out.tlsStale = now.getTime() - checkedAt.getTime() > 3 * intervalMs
  }
  return out
}

/**
 * Manual "retry now" for one hostname row, shared by the worker and container
 * endpoints. The caller has already checked ownership and route eligibility.
 * A stored verdict is served without a handshake when it is younger than the
 * per-host minimum probe interval, or younger than TLS_CHECK_FRESH_MS and not
 * actionable. Contention with another probe answers 409
 * OF_TLS_CHECK_IN_PROGRESS; an inconclusive probe answers 503
 * OF_TLS_CHECK_UNKNOWN; a saturated probe limiter answers 429
 * OF_TLS_CHECK_THROTTLED. None of them writes anything.
 */
export async function runManualTlsCheck(
  deps: TlsProbeDeps,
  row: Record<string, unknown>,
  now: Date = new Date()
): Promise<Record<string, unknown>> {
  const hostname = String(row.hostname)
  const checkedAt = asDate(row.tls_checked_at)
  const minIntervalMs = Math.max(0, deps.minProbeIntervalMs ?? TLS_PROBE_MIN_INTERVAL_MS)
  const freshForMs = Math.max(
    minIntervalMs,
    tlsActionRequiredForRow(row, now) ? 0 : TLS_CHECK_FRESH_MS
  )
  if (row.tls_status && checkedAt && now.getTime() - checkedAt.getTime() < freshForMs) {
    return { hostname, cached: true, ...mapTlsWireFields(row, deps.intervalMs, now) }
  }
  // An on-demand check is tenant-triggerable, so it refuses instead of joining
  // the background wait queue when probe capacity is full. The slot is checked
  // before any probe connection is taken; the row is not touched either way.
  const state = await probeAndPersistTlsState(
    deps,
    {
      id: String(row.id),
      hostname,
      verified_at: asDate(row.verified_at),
      tls_status: asString(row.tls_status),
      team_id: asString(row.team_id),
    },
    { waitForSlot: false }
  )
  if (state.outcome === 'busy') {
    throw new OfControlError(
      409,
      'A TLS check for this hostname is already running; its result will be stored shortly',
      'OF_TLS_CHECK_IN_PROGRESS'
    )
  }
  if (state.outcome === 'throttled') {
    throw new OfControlError(
      429,
      'Too many TLS checks are running on this control plane; retry shortly',
      'OF_TLS_CHECK_THROTTLED'
    )
  }
  if (state.outcome === 'unknown') {
    throw new OfControlError(
      503,
      `TLS check inconclusive; stored state left unchanged: ${state.error}`,
      'OF_TLS_CHECK_UNKNOWN'
    )
  }
  return {
    hostname,
    cached: state.outcome === 'cached',
    tlsStatus: state.status,
    tlsError: state.error,
    tlsErrorKind: state.errorKind,
    tlsCheckedAt: state.checkedAt.toISOString(),
    certExpiresAt: state.certExpiresAt?.toISOString() ?? null,
    tlsActionRequired: state.actionRequired,
    tlsNextRetryAt: state.nextRetryAt?.toISOString() ?? null,
    tlsStale: false,
  }
}
