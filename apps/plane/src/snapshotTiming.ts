/**
 * Lifetime of signed cell snapshots and the cadence of the renewal sweep.
 *
 * A cell keeps serving its last accepted snapshot while the plane is
 * unreachable, until that snapshot expires. A publication is renewed once a
 * third of its TTL has elapsed (`ofPublicationNeedsRenewal`), and the sweep
 * runs every `heartbeatMs`, so the outage a cell rides out is between
 * `2/3 * ttl - heartbeat` and `2/3 * ttl` after the last successful renewal.
 * The heartbeat must therefore stay below `2/3 * ttl`, or renewals miss
 * their window and snapshots expire while the plane is healthy.
 */
import {
  SNAPSHOT_DEFAULT_TTL_MS,
  SNAPSHOT_MAX_TTL_MS,
  SNAPSHOT_MIN_TTL_MS,
} from 'openflare-control'

/** Default renewal sweep interval for the default TTL. */
export const DEFAULT_PUBLISH_HEARTBEAT_MS = 15 * 60_000

export interface SnapshotTiming {
  /** Lifetime of each signed compute.desired envelope. */
  readonly ttlMs: number
  /** Renewal sweep interval; 0 disables the sweep. */
  readonly heartbeatMs: number
}

type Env = Readonly<Record<string, string | undefined>>

function readInt(env: Env, name: string): number | undefined {
  const raw = env[name]
  if (raw === undefined || raw.trim() === '') return undefined
  const value = Number(raw)
  if (!Number.isSafeInteger(value)) throw new Error(`${name} must be an integer`)
  return value
}

/** Resolve `PLANE_SNAPSHOT_TTL_MS` alone (used where no sweep runs, e.g. seeding). */
export function resolveSnapshotTtlMs(env: Env = process.env): number {
  const ttlMs = readInt(env, 'PLANE_SNAPSHOT_TTL_MS') ?? SNAPSHOT_DEFAULT_TTL_MS
  if (ttlMs < SNAPSHOT_MIN_TTL_MS || ttlMs > SNAPSHOT_MAX_TTL_MS) {
    throw new Error(
      `PLANE_SNAPSHOT_TTL_MS must be an integer between ${SNAPSHOT_MIN_TTL_MS} and ${SNAPSHOT_MAX_TTL_MS}`
    )
  }
  return ttlMs
}

/**
 * Resolve `PLANE_SNAPSHOT_TTL_MS` and `PLANE_PUBLISH_HEARTBEAT_MS`.
 *
 * An unset heartbeat defaults to 15 minutes, shortened to a quarter of the
 * TTL when the TTL is under an hour, so a short TTL works without also
 * tuning the sweep. An explicit heartbeat at or above two thirds of the TTL
 * is refused at boot.
 */
export function resolveSnapshotTiming(env: Env = process.env): SnapshotTiming {
  const ttlMs = resolveSnapshotTtlMs(env)
  const explicit = readInt(env, 'PLANE_PUBLISH_HEARTBEAT_MS')
  if (explicit === undefined) {
    return { ttlMs, heartbeatMs: Math.min(DEFAULT_PUBLISH_HEARTBEAT_MS, Math.floor(ttlMs / 4)) }
  }
  if (explicit < 0) throw new Error('PLANE_PUBLISH_HEARTBEAT_MS must be 0 or a positive integer')
  if (explicit > 0 && explicit * 3 >= ttlMs * 2) {
    throw new Error(
      `PLANE_PUBLISH_HEARTBEAT_MS (${explicit}) must be below two thirds of PLANE_SNAPSHOT_TTL_MS (${ttlMs}); ` +
        'renewals would miss their window and snapshots would expire on cells'
    )
  }
  return { ttlMs, heartbeatMs: explicit }
}
