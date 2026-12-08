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
 * probe is serialized by a per-host PostgreSQL advisory lock because the first
 * handshake against a new exact-host route is also what triggers Traefik's
 * ACME issuance; the sweep, the manual retry endpoint and post-deploy audits
 * therefore share one issuance-trigger critical section per hostname.
 */
import type { Pool } from 'pg'
import { enqueueNotification } from './notifications/outbox.js'
import {
  probeHostnameTls,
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
 * expired or untrusted certificate is already broken for real clients. */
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
  /** Automatic retry cadence, used only to expose the next retry time. */
  intervalMs?: number
}

export interface HostnameTlsRow {
  id: string
  hostname: string
  verified_at: Date | null
  tls_status: string | null
  /** Optional route eligibility columns re-read inside the advisory lock. */
  status?: string | null
  kind?: string | null
  route_enabled?: boolean | null
}

export interface PersistedTlsState {
  /** `ok`/`failed` describe the completed probe observation, not the stored
   * lifecycle state: an issuance-consistent failure can still persist PENDING. */
  outcome: 'ok' | 'failed'
  hostname: string
  status: TlsStatus
  error: string | null
  errorKind: TlsProbeErrorKind | null
  checkedAt: Date
  certExpiresAt: Date | null
  actionRequired: boolean
  nextRetryAt: Date | null
}

export interface UnknownTlsState {
  outcome: 'unknown'
  hostname: string
  error: string
  checkedAt: Date
}

export type TlsProbeRunState = PersistedTlsState | UnknownTlsState

/**
 * Serialize all probe/issuance triggers for one hostname. PostgreSQL advisory
 * locks are session-scoped rather than transaction-scoped here because the
 * critical section deliberately spans slow network I/O but no transaction.
 * The lock is keyed by a 64-bit extended hash; collisions only over-serialize,
 * they never weaken correctness.
 */
export async function withTlsHostnameLock<T>(
  pool: Pool,
  hostname: string,
  fn: () => Promise<T>
): Promise<T> {
  const client = await pool.connect()
  const key = `openflare/tls-probe/${hostname}`
  let locked = false
  try {
    await client.query('select pg_advisory_lock(hashtextextended($1, 0))', [key])
    locked = true
    return await fn()
  } finally {
    let releaseError: unknown = null
    if (locked) {
      try {
        await client.query('select pg_advisory_unlock(hashtextextended($1, 0))', [key])
      } catch (error) {
        releaseError = error
      }
    }
    // If unlocking itself failed the connection is not reusable; destroying it
    // is also what makes PostgreSQL drop the session-level lock.
    client.release(
      releaseError instanceof Error
        ? releaseError
        : releaseError
          ? new Error('TLS hostname lock release failed')
          : undefined
    )
  }
}

function conciseProbeError(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error)
  return `probe runner error: ${message.replace(/\s+/g, ' ').trim().slice(0, 120) || 'unknown'}`
}

/** Probe one hostname row and persist the verdict. Shared by the sweep, the
 * on-demand endpoints and post-deploy audits so all write exactly the same
 * state shape and pass through the same per-host issuance lock. */
export async function probeAndPersistTlsState(
  deps: TlsProbeDeps,
  row: HostnameTlsRow
): Promise<TlsProbeRunState> {
  return withTlsHostnameLock(deps.pool, row.hostname, async () => {
    const now = new Date()
    // Callers necessarily read their target before waiting on the advisory
    // lock. Re-read inside the critical section so a queued retry classifies
    // against the verdict written by the probe that just held the lock, and so
    // a route disabled or unverified meanwhile is never probed.
    const current = await deps.pool.query<HostnameTlsRow>(
      `select id, hostname, verified_at, tls_status, status, kind, route_enabled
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
    let result: TlsProbeResult
    try {
      result = await deps.probe(currentRow.hostname, deps.probeConfig)
    } catch (error) {
      // The probe contract is total — it classifies instead of throwing — but a
      // substituted or future implementation can fail inconclusively. UNKNOWN is
      // deliberately not persisted: the previous observed truth remains the best
      // available state, with its original timestamp proving its age.
      return {
        outcome: 'unknown',
        hostname: row.hostname,
        error: conciseProbeError(error),
        checkedAt: now,
      }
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
    const updated = await deps.pool.query<{ team_id: string | null; owner_name: string | null }>(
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
    // Notify on the transition into FAILED only — a hostname that stays broken
    // is re-probed every sweep and must not page on every pass.
    const teamId = updated.rows[0]?.team_id
    if (verdict.status === 'FAILED' && currentRow.tls_status !== 'FAILED' && teamId) {
      await enqueueNotification(deps.pool, {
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
  })
}

export interface TlsSweepReport {
  scanned: number
  active: number
  pending: number
  failed: number
  unknown: number
}

/**
 * One sweep pass: re-probe the batch of verified custom hostnames whose
 * stored state is stalest. Verified-but-untested rows sort first, so a newly
 * verified hostname gets its first observation within one cadence even when
 * the operator never clicks "check". Batch-capped so a large installation
 * cannot turn one pass into minutes of continuous handshaking; oldest-first
 * ordering rotates the backlog fairly across passes.
 */
export async function runTlsVerificationSweep(
  deps: TlsProbeDeps,
  options: { batchSize?: number; concurrency?: number } = {}
): Promise<TlsSweepReport> {
  const batchSize = options.batchSize ?? 200
  const concurrency = Math.max(1, Math.min(options.concurrency ?? 4, 16))
  const { rows } = await deps.pool.query<HostnameTlsRow>(
    `select id, hostname, verified_at, tls_status
       from plane_hostnames
      where kind='CUSTOM' and status='VERIFIED' and route_enabled
      order by tls_checked_at asc nulls first
      limit $1`,
    [batchSize]
  )
  const report = { scanned: 0, active: 0, pending: 0, failed: 0, unknown: 0 }
  const queue = [...rows]
  const workers = Array.from({ length: Math.min(concurrency, queue.length) }, async () => {
    for (;;) {
      const row = queue.shift()
      if (!row) return
      try {
        const state = await probeAndPersistTlsState(deps, row)
        if (state.outcome === 'unknown') report.unknown += 1
        else if (state.status === 'ACTIVE') report.active += 1
        else if (state.status === 'PENDING') report.pending += 1
        else report.failed += 1
      } catch (error) {
        // A database hiccup on one row must not cancel the rest of the batch.
        report.unknown += 1
        console.error(
          `[openflare-plane] tls probe persist failed for ${row.hostname}:`,
          error instanceof Error ? error.message : error
        )
      }
      report.scanned += 1
    }
  })
  await Promise.all(workers)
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
