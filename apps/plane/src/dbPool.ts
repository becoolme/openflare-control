/**
 * Postgres pool sizing and wait bounds for the plane.
 *
 * Every plane request shares one pool. Without bounds, a request that waits
 * for a connection (or for a lock while holding one) waits forever, so a few
 * slow lock holders can tie up every connection and stall unrelated requests.
 * These settings make callers fail fast with a retryable error instead.
 */
import type { Pool, PoolConfig } from 'pg'
import { DbFailoverEviction } from './dbFailover.js'

/** Matches the `pg` default, so an unconfigured plane keeps its pool size. */
export const DEFAULT_DB_POOL_MAX = 10
export const DEFAULT_DB_CONNECTION_TIMEOUT_MS = 10_000
/** Matches the `pg` default idle eviction. */
export const DEFAULT_DB_IDLE_TIMEOUT_MS = 10_000
/** How long `withAdvisoryLocks` waits for a contended lock before giving up. */
export const DEFAULT_ADVISORY_LOCK_TIMEOUT_MS = 30_000

const MAX_POOL_SIZE = 1_000
const MAX_TIMEOUT_MS = 24 * 60 * 60 * 1000

export interface DbPoolConfig {
  /** Maximum pooled connections (PLANE_DB_POOL_MAX). */
  max: number
  /** Wait for a free pooled connection; 0 waits forever (PLANE_DB_CONNECTION_TIMEOUT_MS). */
  connectionTimeoutMs: number
  /** Close connections idle this long; 0 keeps them (PLANE_DB_IDLE_TIMEOUT_MS). */
  idleTimeoutMs: number
  /** Server-side `statement_timeout` per connection; 0 leaves it off (PLANE_DB_STATEMENT_TIMEOUT_MS). */
  statementTimeoutMs: number
  /** Server-side `lock_timeout` per connection; 0 leaves it off (PLANE_DB_LOCK_TIMEOUT_MS). */
  lockTimeoutMs: number
  /** Bound on contended `withAdvisoryLocks` waits; 0 waits forever (PLANE_DB_ADVISORY_LOCK_TIMEOUT_MS). */
  advisoryLockTimeoutMs: number
}

function integer(
  env: NodeJS.ProcessEnv,
  name: string,
  fallback: number,
  min: number,
  max: number
): number {
  const raw = env[name]?.trim()
  if (raw === undefined || raw === '') return fallback
  const value = Number(raw)
  if (!/^\d+$/.test(raw) || !Number.isSafeInteger(value) || value < min || value > max) {
    throw new Error(`${name} must be an integer between ${min} and ${max}`)
  }
  return value
}

export function dbPoolConfigFromEnv(env: NodeJS.ProcessEnv = process.env): DbPoolConfig {
  const timeout = (name: string, fallback: number) =>
    integer(env, name, fallback, 0, MAX_TIMEOUT_MS)
  return {
    max: integer(env, 'PLANE_DB_POOL_MAX', DEFAULT_DB_POOL_MAX, 1, MAX_POOL_SIZE),
    connectionTimeoutMs: timeout(
      'PLANE_DB_CONNECTION_TIMEOUT_MS',
      DEFAULT_DB_CONNECTION_TIMEOUT_MS
    ),
    idleTimeoutMs: timeout('PLANE_DB_IDLE_TIMEOUT_MS', DEFAULT_DB_IDLE_TIMEOUT_MS),
    statementTimeoutMs: timeout('PLANE_DB_STATEMENT_TIMEOUT_MS', 0),
    lockTimeoutMs: timeout('PLANE_DB_LOCK_TIMEOUT_MS', 0),
    advisoryLockTimeoutMs: timeout(
      'PLANE_DB_ADVISORY_LOCK_TIMEOUT_MS',
      DEFAULT_ADVISORY_LOCK_TIMEOUT_MS
    ),
  }
}

/** Attach the pool-level `error` handler pg-pool requires.
 *
 *  pg-pool emits `error` on the pool itself when an IDLE client fails (for
 *  example the database connection drops while every client is idle, as
 *  happens when Postgres is recreated or network endpoints churn during an
 *  upgrade). An `error` event with no listener is thrown by Node and kills
 *  the process, so a transient database restart used to crash-loop the
 *  plane (issue #805). With a listener the errored client is discarded by
 *  the pool and fresh connections are opened on demand; the failure is
 *  reported through `onError` and the next query surfaces its own error if
 *  the database is still down. The reporter is guarded: reporting must
 *  never crash the plane through the error path itself. */
export function attachPoolErrorHandler(
  pool: Pick<Pool, 'on'>,
  onError: (error: Error) => void
): void {
  pool.on('error', (error: Error) => {
    // Raised on purpose to discard a connection after a primary switch.
    if (error instanceof DbFailoverEviction) return
    try {
      onError(error)
    } catch (reportError) {
      console.error(
        '[openflare-plane] postgres pool error reporter failed:',
        reportError instanceof Error ? reportError.message : String(reportError)
      )
    }
  })
}

/** `pg` Pool options for a config. Zero server-side timeouts are omitted so
 *  the database default applies. */
export function dbPoolOptions(connectionString: string, config: DbPoolConfig): PoolConfig {
  return {
    connectionString,
    max: config.max,
    connectionTimeoutMillis: config.connectionTimeoutMs,
    idleTimeoutMillis: config.idleTimeoutMs,
    ...(config.statementTimeoutMs > 0 ? { statement_timeout: config.statementTimeoutMs } : {}),
    ...(config.lockTimeoutMs > 0 ? { lock_timeout: config.lockTimeoutMs } : {}),
  }
}

/**
 * True for errors that mean the database was too busy to serve the request in
 * time: no pooled connection became free, a lock wait hit `lock_timeout`, or a
 * statement hit `statement_timeout`. These are safe for the client to retry.
 */
export function isDatabaseBusyError(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false
  const { code, message } = error as { code?: unknown; message?: unknown }
  if (code === '55P03') return true // lock_not_available
  if (code === '57014') {
    return typeof message === 'string' && message.includes('statement timeout')
  }
  // pg-pool rejects `connect()` with one of these once connectionTimeoutMillis
  // passes: no pooled connection freed up, or opening a new one took too long.
  return code === undefined && typeof message === 'string' && POOL_TIMEOUT_MESSAGES.has(message)
}

const POOL_TIMEOUT_MESSAGES = new Set([
  'timeout exceeded when trying to connect',
  'Connection terminated due to connection timeout',
])
