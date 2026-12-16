import type { PoolClient } from 'pg'
import { OfControlError } from 'openflare-control'

/**
 * Per-team ceiling on distinct bundle bytes charged to the team.
 *
 * A claim row (`plane_team_bundles`) records one distinct digest per team
 * from the moment the plane stores the bytes for that team until bundle
 * retention actually deletes the registry row and bytes. Counting claims
 * rather than live versions is what makes the quota stick through version
 * pruning: pruned versions free the version rows at once, but their bytes
 * stay in the shared store until the bundle grace window expires, so a
 * caller churning distinct bundles cannot refill the quota faster than the
 * store actually shrinks. Retention deletes a team's claims together with
 * the bundle row, and team deletion deletes its claims outright.
 */
export const PLANE_TEAM_BUNDLE_QUOTA = 4 * 1024 * 1024 * 1024

export const TEAM_BUNDLE_QUOTA_CODE = 'TEAM_BUNDLE_QUOTA_EXCEEDED'

/**
 * Plane-wide ceiling on staged bundle bytes that no version references yet.
 *
 * A direct management bundle PUT has no owning team at upload time (its
 * bytes are charged to a team only when a version admits the digest), so it
 * cannot be budgeted per team. It is bounded instead by this global cap on
 * unreferenced bytes, which is deliberately its own setting: tying it to the
 * per-team quota would let one team's staged uploads exhaust a budget every
 * other team shares, and a small per-team override would make the PUT path
 * unusable for everyone.
 */
export const PLANE_STAGED_BUNDLE_QUOTA = 16 * 1024 * 1024 * 1024

export const STAGED_BUNDLE_QUOTA_CODE = 'STAGED_BUNDLE_QUOTA_EXCEEDED'

/**
 * Resolve the configured quota to an enforceable limit: `undefined` uses
 * the platform default, `0` disables the check, any positive value is the
 * limit in bytes. Returns `null` when disabled.
 */
export function effectiveTeamBundleQuotaBytes(configured: number | undefined): number | null {
  if (configured === undefined) return PLANE_TEAM_BUNDLE_QUOTA
  if (!Number.isSafeInteger(configured) || configured < 0) return PLANE_TEAM_BUNDLE_QUOTA
  return configured === 0 ? null : configured
}

/**
 * Resolve the configured global staged-bundle cap the same way as the team
 * quota: `undefined` (or an invalid value) uses the platform default, `0`
 * disables the check, any positive value is the limit in bytes.
 */
export function effectiveStagedBundleQuotaBytes(configured: number | undefined): number | null {
  if (configured === undefined) return PLANE_STAGED_BUNDLE_QUOTA
  if (!Number.isSafeInteger(configured) || configured < 0) return PLANE_STAGED_BUNDLE_QUOTA
  return configured === 0 ? null : configured
}

/**
 * Serialize every bundle claim for one team on the same transaction-scoped
 * advisory lock, so concurrent deploys for the team cannot both observe the
 * same unused headroom. The caller must already be inside a transaction.
 * Lock order is canonical: the global `plane-bundles` lock first (version
 * admission already holds it through its admission keys; the standalone
 * upload transaction takes it explicitly), then this per-team lock — the
 * reverse order would deadlock against a concurrent admission.
 */
export async function lockTeamBundleQuota(client: PoolClient, teamId: string): Promise<void> {
  await client.query('select pg_advisory_xact_lock(hashtextextended($1, 0))', [
    `plane-team-bundles:${teamId}`,
  ])
}

export interface TeamBundleClaim {
  /** True when this call inserted the team's first claim for the digest. */
  claimed: boolean
  /** Charged bytes for the team after this call (existing claims included). */
  used: number
}

/**
 * Charge one distinct bundle digest against the team's quota inside the
 * caller's transaction. Already-claimed digests are free (the bytes are
 * already counted), which keeps same-source redeploys and config-only
 * version clones working at the quota boundary. A digest this team already
 * references through a surviving version is recorded without refusing the
 * deploy: those bytes are on disk regardless of the quota, and recording
 * them keeps later accounting honest.
 *
 * Legacy accounting is backfilled under the team lock from the team's
 * surviving versions, so bundles stored before claims existed are charged
 * from the team's first post-upgrade deploy instead of appearing free.
 *
 * Throws 409 `TEAM_BUNDLE_QUOTA_EXCEEDED` before the caller stores any
 * bytes when a new digest would exceed the limit. A `null` quota disables
 * enforcement entirely (no lock, no claim rows).
 */
export async function claimTeamBundle(
  client: PoolClient,
  teamId: string,
  digest: string,
  bytes: number,
  quotaBytes: number | null
): Promise<TeamBundleClaim> {
  if (quotaBytes === null) return { claimed: false, used: 0 }
  await lockTeamBundleQuota(client, teamId)
  await client.query(
    `insert into plane_team_bundles (team_id, digest, bytes)
     select w.team_id, v.bundle_sha256, b.bytes
       from plane_versions v
       join plane_workers w on w.id = v.worker_id
       join plane_bundle_objects b on b.digest = v.bundle_sha256
      where w.team_id = $1
     on conflict (team_id, digest) do nothing`,
    [teamId]
  )
  const existing = await client.query(
    'select 1 from plane_team_bundles where team_id=$1 and digest=$2',
    [teamId, digest]
  )
  if (existing.rowCount) {
    const used = await client.query(
      'select coalesce(sum(bytes),0)::bigint as n from plane_team_bundles where team_id=$1',
      [teamId]
    )
    return { claimed: false, used: Number(used.rows[0]?.n ?? 0) }
  }
  const usedRows = await client.query(
    'select coalesce(sum(bytes),0)::bigint as n from plane_team_bundles where team_id=$1',
    [teamId]
  )
  const used = Number(usedRows.rows[0]?.n ?? 0)
  if (used + bytes > quotaBytes) {
    throw new OfControlError(
      409,
      `Team bundle quota exceeded (${used + bytes}/${quotaBytes} bytes)`,
      TEAM_BUNDLE_QUOTA_CODE
    )
  }
  await client.query('insert into plane_team_bundles (team_id, digest, bytes) values ($1,$2,$3)', [
    teamId,
    digest,
    bytes,
  ])
  return { claimed: true, used: used + bytes }
}
