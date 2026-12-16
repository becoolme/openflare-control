import type { PoolClient } from 'pg'
import { OfControlError } from 'openflare-control'

/**
 * Per-team ceiling on distinct bundle bytes charged to the team.
 *
 * A claim row (`plane_team_bundles`) records one distinct digest per team
 * from the moment the plane stores the bytes for that team until bundle
 * retention atomically removes the registry row and its claims. Counting
 * claims rather than live versions is what makes the quota stick through
 * version pruning: pruned versions free the version rows at once, but their
 * bytes stay in the shared store until the bundle grace window expires, so a
 * caller churning distinct bundles cannot refill the quota faster than the
 * store actually shrinks. Once retention commits the registry removal the
 * bytes are unreachable; retrying the physical object delete does not keep
 * the team charged. Team deletion deletes its claims outright.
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

/** Opaque receipt for one successful claim in one transaction. */
export interface TeamBundleClaimProof {
  readonly __teamBundleClaimProof: never
}

interface ClaimProofBinding {
  readonly client: PoolClient
  readonly teamId: string
  readonly digest: string
  readonly bytes: number
  readonly quotaBytes: number
}

const claimProofBindings = new WeakMap<TeamBundleClaimProof, ClaimProofBinding>()

function issueClaimProof(binding: ClaimProofBinding): TeamBundleClaimProof {
  const proof = Object.freeze({}) as TeamBundleClaimProof
  claimProofBindings.set(proof, binding)
  return proof
}

function attachClaimProof(claim: TeamBundleClaim, binding: ClaimProofBinding): TeamBundleClaim {
  // Keep the proof non-enumerable so the claim result retains its simple
  // `{ claimed, used }` wire shape for callers and snapshots.
  Object.defineProperty(claim, 'proof', {
    value: issueClaimProof(binding),
    enumerable: false,
  })
  return claim
}

/**
 * Consume a claim proof only if it was issued for this exact transaction
 * client, team, digest, byte count and effective quota. A mismatch leaves the
 * caller to run its independent claim, never to trust an unrelated proof.
 */
export function consumeTeamBundleClaimProof(
  proof: TeamBundleClaimProof | undefined,
  client: PoolClient,
  teamId: string,
  digest: string,
  bytes: number,
  quotaBytes: number
): boolean {
  if (!proof) return false
  const binding = claimProofBindings.get(proof)
  if (!binding) return false
  claimProofBindings.delete(proof)
  return (
    binding.client === client &&
    binding.teamId === teamId &&
    binding.digest === digest &&
    binding.bytes === bytes &&
    binding.quotaBytes === quotaBytes
  )
}

/**
 * Invalidate the durable legacy-backfill marker for a team. Version admission
 * calls this when quota enforcement is disabled and a new version is created:
 * the version has no claim row, so the next enabled admission must fold it in.
 */
export async function invalidateTeamBundleBackfill(
  client: PoolClient,
  teamId: string
): Promise<void> {
  await client.query('delete from plane_team_bundle_backfills where team_id=$1', [teamId])
}

export interface TeamBundleClaim {
  /** True when this call inserted the team's first claim for the digest. */
  claimed: boolean
  /** Charged bytes for the team after this call. `null` when the digest was
   * already claimed and no usage scan was needed; `0` when disabled. */
  used: number | null
  /** Opaque proof of a successful claim, bound to this transaction client,
   * team, digest, byte count and effective quota. Internal callers that claim
   * before version admission may pass it there to skip the duplicate claim. */
  readonly proof?: TeamBundleClaimProof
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
 * surviving versions the first time an enabled admission runs for the team,
 * then a durable per-team completion marker skips the history scan on later
 * admissions. Admission while the quota is disabled invalidates the marker,
 * so re-enabling the quota folds in the versions created while it was off.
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
  const backfilled = await client.query(
    'select 1 from plane_team_bundle_backfills where team_id=$1',
    [teamId]
  )
  if (!backfilled.rowCount) {
    await client.query(
      `with backfill as (
         insert into plane_team_bundles (team_id, digest, bytes)
         select w.team_id, v.bundle_sha256, b.bytes
           from plane_versions v
           join plane_workers w on w.id = v.worker_id
           join plane_bundle_objects b on b.digest = v.bundle_sha256
          where w.team_id = $1
         on conflict (team_id, digest) do nothing
       )
       insert into plane_team_bundle_backfills (team_id) values ($1)
       on conflict (team_id) do nothing`,
      [teamId]
    )
  }
  const existing = await client.query(
    'select 1 from plane_team_bundles where team_id=$1 and digest=$2',
    [teamId, digest]
  )
  if (existing.rowCount) {
    return attachClaimProof(
      { claimed: false, used: null },
      { client, teamId, digest, bytes, quotaBytes }
    )
  }
  const result = await client.query(
    `with usage as (
       select coalesce(sum(bytes),0)::bigint as used
         from plane_team_bundles where team_id=$1
     ), inserted as (
       insert into plane_team_bundles (team_id, digest, bytes)
       select $1::text, $2::text, $3::bigint
         from usage
        where usage.used + $3::bigint <= $4::bigint
       on conflict (team_id, digest) do nothing
       returning bytes
     )
     select (select used from usage)::bigint as used,
            exists (select 1 from inserted) as claimed`,
    [teamId, digest, bytes, quotaBytes]
  )
  const row = result.rows[0] as { used?: string | number; claimed?: boolean } | undefined
  const used = Number(row?.used ?? 0)
  if (!row?.claimed) {
    throw new OfControlError(
      409,
      `Team bundle quota exceeded (${used + bytes}/${quotaBytes} bytes)`,
      TEAM_BUNDLE_QUOTA_CODE
    )
  }
  return attachClaimProof(
    { claimed: true, used: used + bytes },
    { client, teamId, digest, bytes, quotaBytes }
  )
}
