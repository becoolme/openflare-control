/**
 * TLS verification lifecycle for custom hostnames — state machine, probe
 * persistence and the background sweep.
 *
 * Persisted columns on plane_hostnames (all nullable — a row that was never
 * probed has no honest state to backfill):
 *
 * - tls_status:      ACTIVE | PENDING | FAILED, or NULL when untested
 * - tls_error_kind:  coarse machine class of the last failure (see tlsProbe)
 * - tls_error:       concise operator-safe description of the last failure
 * - tls_checked_at:  when the last probe ran — freshness is data, not a claim
 * - cert_expires_at: expiry of the certificate the last probe observed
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
 * The sweep re-probes every verified custom hostname on a fixed cadence,
 * oldest-first. Rows are written per-probe in short transactions — a probe
 * is slow network I/O and must never hold a database transaction open.
 * Concurrent plane replicas may duplicate a probe; both write the same
 * observed truth, so the sweep deliberately takes no advisory lock.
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
}

export interface HostnameTlsRow {
  id: string
  hostname: string
  verified_at: Date | null
  tls_status: string | null
}

export interface PersistedTlsState {
  hostname: string
  status: TlsStatus
  error: string | null
  errorKind: TlsProbeErrorKind | null
  checkedAt: Date
  certExpiresAt: Date | null
}

/** Probe one hostname row and persist the verdict. Shared by the sweep and
 * the on-demand endpoint so both write exactly the same state shape. */
export async function probeAndPersistTlsState(
  deps: TlsProbeDeps,
  row: HostnameTlsRow
): Promise<PersistedTlsState> {
  const now = new Date()
  let result: TlsProbeResult
  try {
    result = await deps.probe(row.hostname, deps.probeConfig)
  } catch (error) {
    // The probe contract is total — it classifies instead of throwing — but a
    // substituted or future implementation must never take the sweep down.
    result = {
      ok: false,
      kind: 'other',
      error: `probe error: ${error instanceof Error ? error.message.slice(0, 120) : 'unknown'}`,
      certExpiresAt: null,
    }
  }
  const verdict = classifyProbeOutcome({
    result,
    verifiedAt: row.verified_at ? new Date(row.verified_at) : null,
    priorStatus: row.tls_status,
    now,
    pendingWindowMs: deps.pendingWindowMs,
  })
  const updated = await deps.pool.query<{ team_id: string | null; worker_name: string | null }>(
    `update plane_hostnames h set
       tls_status=$2, tls_error=$3, tls_error_kind=$4, tls_checked_at=$5, cert_expires_at=$6
     from plane_workers w
     where h.id=$1 and w.id=h.worker_id
     returning w.team_id, w.name as worker_name`,
    [row.id, verdict.status, verdict.error, verdict.errorKind, now, verdict.certExpiresAt]
  )
  // Notify on the transition into FAILED only — a hostname that stays broken
  // is re-probed every sweep and must not page on every pass.
  const teamId = updated.rows[0]?.team_id
  if (verdict.status === 'FAILED' && row.tls_status !== 'FAILED' && teamId) {
    await enqueueNotification(deps.pool, {
      type: 'cert.failed',
      teamId,
      title: `TLS check failing for ${row.hostname}`,
      summary: `Custom hostname ${row.hostname} failed TLS verification: ${verdict.error ?? 'unknown error'}`,
      data: {
        hostname: row.hostname,
        worker: updated.rows[0]?.worker_name ?? null,
        errorKind: verdict.errorKind,
        error: verdict.error,
        previousStatus: row.tls_status,
      },
    })
  }
  return {
    hostname: row.hostname,
    status: verdict.status,
    error: verdict.error,
    errorKind: verdict.errorKind,
    checkedAt: now,
    certExpiresAt: verdict.certExpiresAt,
  }
}

export interface TlsSweepReport {
  scanned: number
  active: number
  pending: number
  failed: number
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
  const report = { scanned: 0, active: 0, pending: 0, failed: 0 }
  const queue = [...rows]
  const workers = Array.from({ length: Math.min(concurrency, queue.length) }, async () => {
    for (;;) {
      const row = queue.shift()
      if (!row) return
      try {
        const state = await probeAndPersistTlsState(deps, row)
        if (state.status === 'ACTIVE') report.active += 1
        else if (state.status === 'PENDING') report.pending += 1
        else report.failed += 1
      } catch (error) {
        // A database hiccup on one row must not cancel the rest of the batch.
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
}

const asDate = (value: unknown): Date | null => {
  if (value === null || value === undefined) return null
  const date = value instanceof Date ? value : new Date(String(value))
  return Number.isNaN(date.getTime()) ? null : date
}

const asString = (value: unknown): string | null =>
  value === null || value === undefined ? null : String(value)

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
  const out: Record<string, unknown> = {
    tlsStatus: asString(row.tls_status),
    tlsError: asString(row.tls_error),
    tlsErrorKind: asString(row.tls_error_kind),
    tlsCheckedAt: checkedAt?.toISOString() ?? null,
    certExpiresAt: certExpiresAt?.toISOString() ?? null,
  }
  if (intervalMs !== undefined && intervalMs > 0 && checkedAt) {
    out.tlsStale = now.getTime() - checkedAt.getTime() > 3 * intervalMs
  }
  return out
}
