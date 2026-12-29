/**
 * Postgres primary switch handling for the plane's pool (issue #2539).
 *
 * After a primary switch, `DATABASE_URL` resolves to the new primary but
 * pooled connections opened earlier still talk to the old server. A server
 * that was shut down closes them, and pg-pool already drops a client whose
 * connection broke. A server that was demoted to a standby, or one that is
 * shutting down, stays reachable: writes fail with `25006
 * read_only_sql_transaction` (or `57P0x`), and a client that is released
 * without an error goes back to the idle list and fails the next request
 * too.
 *
 * `attachDbFailoverHandling` watches every query on every pooled client. The
 * first error of a failover class marks every client opened so far as
 * stale:
 * - idle clients are discarded at once;
 * - checked-out clients are discarded when they are released, so the
 *   transaction holding them can still roll back.
 * New connections then resolve the host again and reach the new primary.
 */
import type { Pool, PoolClient } from 'pg'

/** SQLSTATEs that mean "this connection's server is no longer the primary". */
const FAILOVER_SQLSTATES = new Set([
  '25006', // read_only_sql_transaction: the server is in recovery (a standby)
  '57P01', // admin_shutdown
  '57P02', // crash_shutdown
  '57P03', // cannot_connect_now: starting up, shutting down or in recovery
])

/** True for an error that means the pooled connection's server stopped being
 *  a writable primary, or the connection to it broke. */
export function isDatabaseFailoverError(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false
  const code = (error as { code?: unknown }).code
  if (typeof code !== 'string') return false
  // Class 08: connection exception.
  return FAILOVER_SQLSTATES.has(code) || code.startsWith('08')
}

/** Error emitted on an idle client to make pg-pool discard it. The pool's
 *  `error` reporter ignores it (see `attachPoolErrorHandler`). */
export class DbFailoverEviction extends Error {
  constructor() {
    super('discarded a pooled connection opened before a database primary switch')
    this.name = 'DbFailoverEviction'
  }
}

export interface DbFailoverHandling {
  /** Clients evicted so far (idle at once, or at release). */
  readonly evicted: () => number
  /** Primary switches detected so far. */
  readonly switches: () => number
}

type QueryFn = (...args: unknown[]) => unknown
type TrackedClient = Omit<PoolClient, 'query'> & { query: QueryFn; _queryable?: boolean }

export function attachDbFailoverHandling(
  pool: Pick<Pool, 'on'>,
  onSwitch: (error: unknown) => void = () => {}
): DbFailoverHandling {
  const all = new Set<TrackedClient>()
  const busy = new Set<TrackedClient>()
  const stale = new WeakSet<TrackedClient>()
  let evicted = 0
  let switches = 0

  const observe = (error: unknown): void => {
    if (!isDatabaseFailoverError(error)) return
    // Only the first failure counts as a switch; clients opened after it
    // are fresh and are not stale.
    let fresh = 0
    for (const client of all) if (!stale.has(client)) fresh++
    if (fresh === 0) return
    switches++
    for (const client of all) stale.add(client)
    for (const client of [...all]) {
      if (busy.has(client)) continue
      // An idle client has pg-pool's idle listener: an `error` makes the
      // pool remove and close it.
      evicted++
      all.delete(client)
      client.emit('error', new DbFailoverEviction())
    }
    try {
      onSwitch(error)
    } catch {
      // ignore: reporting must never break the query path
    }
  }

  const wrap = (client: TrackedClient): void => {
    const original = client.query.bind(client) as QueryFn
    client.query = (...args: unknown[]): unknown => {
      const last = args.length > 0 ? args[args.length - 1] : undefined
      if (typeof last === 'function') {
        const callback = last as (error: unknown, ...rest: unknown[]) => void
        args[args.length - 1] = (error: unknown, ...rest: unknown[]) => {
          if (error) observe(error)
          callback(error, ...rest)
        }
        return original(...args)
      }
      const result = original(...args)
      if (result && typeof (result as Promise<unknown>).then === 'function') {
        // A derived promise: the caller still sees the original rejection.
        ;(result as Promise<unknown>).then(undefined, observe)
      }
      return result
    }
  }

  pool.on('connect', (client: PoolClient) => {
    const tracked = client as unknown as TrackedClient
    all.add(tracked)
    wrap(tracked)
  })
  pool.on('acquire', (client: PoolClient) => {
    busy.add(client as unknown as TrackedClient)
  })
  pool.on('release', (error: Error | undefined, client: PoolClient) => {
    const tracked = client as unknown as TrackedClient
    busy.delete(tracked)
    if (error || tracked._queryable === false) {
      // pg-pool removes this client itself.
      all.delete(tracked)
      return
    }
    if (stale.has(tracked) && all.has(tracked)) {
      // pg-pool checks `_queryable` right after emitting `release` and
      // removes a client that is not queryable, closing its socket.
      evicted++
      all.delete(tracked)
      tracked._queryable = false
    }
  })
  pool.on('remove', (client: PoolClient) => {
    all.delete(client as unknown as TrackedClient)
    busy.delete(client as unknown as TrackedClient)
  })

  return { evicted: () => evicted, switches: () => switches }
}

export type DatabaseReadiness =
  | { ready: true }
  | { ready: false; reason: 'database_in_recovery' | 'database_unreachable' | 'database_timeout' }

/** Readiness of the plane's database: a writable primary answering within
 *  `timeoutMs`. Used by `GET /readyz`. */
export async function checkDatabaseReadiness(
  pool: Pick<Pool, 'query'>,
  timeoutMs = 2_000
): Promise<DatabaseReadiness> {
  let timer: NodeJS.Timeout | undefined
  const timeout = new Promise<'timeout'>((resolve) => {
    timer = setTimeout(() => resolve('timeout'), timeoutMs)
    timer.unref?.()
  })
  try {
    const query = pool
      .query<{ in_recovery: boolean }>('select pg_is_in_recovery() as in_recovery')
      .then((result) => result.rows[0]?.in_recovery === false)
    // A late result after the timeout must not become an unhandled rejection.
    query.catch(() => {})
    const outcome = await Promise.race([query, timeout])
    if (outcome === 'timeout') return { ready: false, reason: 'database_timeout' }
    return outcome ? { ready: true } : { ready: false, reason: 'database_in_recovery' }
  } catch {
    // ignore: any query failure is reported to the caller as database_unreachable
    return { ready: false, reason: 'database_unreachable' }
  } finally {
    clearTimeout(timer)
  }
}
