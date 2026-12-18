import type { Pool, PoolClient } from 'pg'
import type { MfaPrincipalKind } from './store.js'

/**
 * Second-factor attempt limiting, persisted in `plane_mfa_attempts` so it
 * holds across concurrent requests, restarts and plane instances.
 *
 * Every check is *reserved* before it is evaluated: one atomic
 * `insert … on conflict do update … where <open> returning` counts it, and a
 * bucket that is locked or already holds its maximum refuses it. A wrong
 * answer may then lock the bucket; a right one clears the address bucket and
 * gives the attempt back to the principal's ceiling, clearing its strikes.
 *
 * Two buckets per principal:
 *  - `addr:<address>` (the client address the session was opened from,
 *    IPv6 grouped by /64; a session with no recorded address gets a bucket of
 *    its own): five attempts in five minutes, then a lock of one minute
 *    doubling to an hour. Failures from one address do not lock out another.
 *  - `*`: fifty attempts an hour across all addresses, then a fifteen-minute
 *    lock doubling to a day. Its strikes survive window resets; only a
 *    successful second-factor check or a reset of the principal's factor
 *    clears them. Someone holding the password can trip this ceiling and lock
 *    the owner out too, so the caller notifies when it locks.
 */
type Db = Pool | PoolClient

export interface AttemptPolicy {
  max: number
  windowSeconds: number
  baseLockSeconds: number
  maxLockSeconds: number
  /** Idle seconds after which strikes are forgotten; null: never. */
  strikeResetSeconds: number | null
}

export const ADDRESS_ATTEMPTS: AttemptPolicy = {
  max: 5,
  windowSeconds: 5 * 60,
  baseLockSeconds: 60,
  maxLockSeconds: 3600,
  strikeResetSeconds: 3600,
}

export const PRINCIPAL_ATTEMPTS: AttemptPolicy = {
  max: 50,
  windowSeconds: 3600,
  baseLockSeconds: 15 * 60,
  maxLockSeconds: 24 * 3600,
  strikeResetSeconds: null,
}

export interface AttemptKey {
  kind: MfaPrincipalKind
  login: string
  /** Limiter address of the client, or null when unknown. */
  address: string | null
  /** Stable id of the calling session: the address bucket when the address
   * is unknown, so such sessions do not share one bucket. */
  sessionId: string
}

const PRINCIPAL_BUCKET = '*'

function buckets(key: AttemptKey): Array<[bucket: string, policy: AttemptPolicy]> {
  return [
    [key.address ? `addr:${key.address}` : `session:${key.sessionId}`, ADDRESS_ATTEMPTS],
    [PRINCIPAL_BUCKET, PRINCIPAL_ATTEMPTS],
  ]
}

async function reserveBucket(
  db: Db,
  key: AttemptKey,
  bucket: string,
  policy: AttemptPolicy
): Promise<number> {
  const params = [key.kind, key.login, bucket, policy.max, policy.windowSeconds]
  const reserved = await db.query(
    `insert into plane_mfa_attempts as a
       (principal_kind, login, bucket, failures, window_started_at, last_failure_at)
     values ($1, $2, $3, 1, now(), now())
     on conflict (principal_kind, login, bucket) do update set
       failures = case when a.window_started_at <= now() - make_interval(secs => $5::double precision)
                       then 1 else a.failures + 1 end,
       window_started_at = case when a.window_started_at <= now() - make_interval(secs => $5::double precision)
                                then now() else a.window_started_at end,
       strikes = case when $6::double precision is not null
                       and a.last_failure_at < now() - make_interval(secs => $6::double precision)
                      then 0 else a.strikes end,
       last_failure_at = now()
     where (a.locked_until is null or a.locked_until <= now())
       and (a.window_started_at <= now() - make_interval(secs => $5::double precision)
            or a.failures < $4)
     returning failures`,
    [...params, policy.strikeResetSeconds]
  )
  if (reserved.rowCount) return 0
  const { rows } = await db.query(
    `select greatest(1, ceil(extract(epoch from
              (case when locked_until > now() then locked_until
                    else window_started_at + make_interval(secs => $4::double precision) end)
              - now())))::int as wait
       from plane_mfa_attempts where principal_kind=$1 and login=$2 and bucket=$3`,
    [key.kind, key.login, bucket, policy.windowSeconds]
  )
  return Number(rows[0]?.wait ?? 1)
}

async function giveBack(db: Db, key: AttemptKey, bucket: string): Promise<void> {
  await db.query(
    `update plane_mfa_attempts set failures = greatest(failures - 1, 0)
      where principal_kind=$1 and login=$2 and bucket=$3`,
    [key.kind, key.login, bucket]
  )
}

/**
 * Count one attempt on every bucket before it is evaluated. Returns 0 when
 * the attempt may go ahead, or the seconds to wait (nothing is counted then).
 */
export async function reserveAttempt(db: Db, key: AttemptKey): Promise<number> {
  const taken: string[] = []
  for (const [bucket, policy] of buckets(key)) {
    const wait = await reserveBucket(db, key, bucket, policy)
    if (wait > 0) {
      for (const done of taken) await giveBack(db, key, done)
      return wait
    }
    taken.push(bucket)
  }
  return 0
}

export interface AttemptFailure {
  /** Longest lock this failure started (seconds), or 0. */
  lockedForSeconds: number
  /** Set when this failure locked the principal-wide bucket. Exactly one
   * failure sees it per lock (the update is conditional on the bucket being
   * unlocked), so it is safe to notify on. */
  principalLock: { seconds: number; strikes: number } | null
}

/**
 * A reserved attempt failed: lock every bucket that has reached its maximum.
 */
export async function recordAttemptFailure(db: Db, key: AttemptKey): Promise<AttemptFailure> {
  let locked = 0
  let principalLock: AttemptFailure['principalLock'] = null
  for (const [bucket, policy] of buckets(key)) {
    const { rows } = await db.query(
      `update plane_mfa_attempts
          set strikes = strikes + 1,
              locked_until = now() + make_interval(secs =>
                least($5::double precision, $4::double precision * power(2, strikes))),
              failures = 0,
              window_started_at = now()
        where principal_kind=$1 and login=$2 and bucket=$3 and failures >= $6
          and (locked_until is null or locked_until <= now())
        returning ceil(extract(epoch from locked_until - now()))::int as locked, strikes`,
      [key.kind, key.login, bucket, policy.baseLockSeconds, policy.maxLockSeconds, policy.max]
    )
    if (!rows[0]) continue
    const seconds = Number(rows[0].locked)
    locked = Math.max(locked, seconds)
    if (bucket === PRINCIPAL_BUCKET) principalLock = { seconds, strikes: Number(rows[0].strikes) }
  }
  return { lockedForSeconds: locked, principalLock }
}

/** A reserved attempt succeeded: clear the address bucket, give the attempt
 * back to the principal's ceiling and clear that ceiling's strikes. */
export async function recordAttemptSuccess(db: Db, key: AttemptKey): Promise<void> {
  const [address] = buckets(key)[0]!
  await db.query(
    'delete from plane_mfa_attempts where principal_kind=$1 and login=$2 and bucket=$3',
    [key.kind, key.login, address]
  )
  await db.query(
    `update plane_mfa_attempts set failures = greatest(failures - 1, 0), strikes = 0
      where principal_kind=$1 and login=$2 and bucket=$3`,
    [key.kind, key.login, PRINCIPAL_BUCKET]
  )
}

/** Forget every counter, lock and strike of a principal (its factor was
 * reset or removed). */
export async function clearAttempts(db: Db, kind: MfaPrincipalKind, login: string): Promise<void> {
  await db.query('delete from plane_mfa_attempts where principal_kind=$1 and login=$2', [
    kind,
    login,
  ])
}

/** A reserved attempt that proved nothing about the code (a correct
 * password): give it back without clearing any lock or strikes. */
export async function releaseAttempt(db: Db, key: AttemptKey): Promise<void> {
  for (const [bucket] of buckets(key)) await giveBack(db, key, bucket)
}
