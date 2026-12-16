import { describe, expect, it } from 'vitest'
import type { PoolClient } from 'pg'
import {
  claimTeamBundle,
  consumeTeamBundleClaimProof,
  effectiveStagedBundleQuotaBytes,
  effectiveTeamBundleQuotaBytes,
  invalidateTeamBundleBackfill,
  PLANE_STAGED_BUNDLE_QUOTA,
  lockTeamBundleQuota,
  PLANE_TEAM_BUNDLE_QUOTA,
  TEAM_BUNDLE_QUOTA_CODE,
} from './teamBundleQuotas.js'

/** In-memory stand-in for the claim queries, keyed exactly like the table. */
class FakeClaims {
  readonly claims = new Map<string, number>()
  readonly locks: string[] = []
  readonly legacy: Map<string, Map<string, number>>
  readonly backfilled = new Set<string>()
  backfillQueries = 0
  usageQueries = 0

  constructor(legacy: Record<string, Record<string, number>> = {}) {
    this.legacy = new Map(
      Object.entries(legacy).map(([team, digests]) => [team, new Map(Object.entries(digests))])
    )
  }

  client(): PoolClient {
    const query = async (sql: string, params: unknown[] = []) => {
      if (sql.includes('pg_advisory_xact_lock')) {
        this.locks.push(String(params[0]))
        return { rows: [], rowCount: 1 }
      }
      if (sql.includes('delete from plane_team_bundle_backfills where team_id=$1')) {
        this.backfilled.delete(String(params[0]))
        return { rows: [], rowCount: 1 }
      }
      if (sql.includes('from plane_team_bundle_backfills where team_id=$1')) {
        const done = this.backfilled.has(String(params[0]))
        return { rows: done ? [{}] : [], rowCount: done ? 1 : 0 }
      }
      if (sql.includes('insert into plane_team_bundle_backfills')) {
        const team = String(params[0])
        this.backfillQueries++
        for (const [digest, bytes] of this.legacy.get(team) ?? []) {
          if (!this.claims.has(`${team}:${digest}`)) this.claims.set(`${team}:${digest}`, bytes)
        }
        this.backfilled.add(team)
        return { rows: [], rowCount: 1 }
      }
      if (sql.includes('select 1 from plane_team_bundles where team_id=$1 and digest=$2')) {
        const held = this.claims.has(`${params[0]}:${params[1]}`)
        return { rows: held ? [{}] : [], rowCount: held ? 1 : 0 }
      }
      if (sql.includes('with usage as')) {
        this.usageQueries++
        const team = String(params[0])
        const digest = String(params[1])
        const bytes = Number(params[2])
        const quota = Number(params[3])
        let used = 0
        for (const [key, claimedBytes] of this.claims) {
          if (key.startsWith(`${team}:`)) used += claimedBytes
        }
        const inserted = used + bytes <= quota
        if (inserted) this.claims.set(`${team}:${digest}`, bytes)
        return { rows: [{ used: String(used), claimed: inserted }], rowCount: 1 }
      }
      throw new Error(`unexpected query: ${sql}`)
    }
    return { query } as unknown as PoolClient
  }
}

describe('effectiveTeamBundleQuotaBytes', () => {
  it('uses the platform default when unconfigured and treats zero as disabled', () => {
    expect(effectiveTeamBundleQuotaBytes(undefined)).toBe(PLANE_TEAM_BUNDLE_QUOTA)
    expect(effectiveTeamBundleQuotaBytes(0)).toBeNull()
    expect(effectiveTeamBundleQuotaBytes(1024)).toBe(1024)
  })

  it('falls back to the platform default for invalid configured values', () => {
    expect(effectiveTeamBundleQuotaBytes(-1)).toBe(PLANE_TEAM_BUNDLE_QUOTA)
    expect(effectiveTeamBundleQuotaBytes(Number.NaN)).toBe(PLANE_TEAM_BUNDLE_QUOTA)
    expect(effectiveTeamBundleQuotaBytes(1.5)).toBe(PLANE_TEAM_BUNDLE_QUOTA)
  })
})

describe('effectiveStagedBundleQuotaBytes', () => {
  it('is its own setting with its own, larger default than the per-team quota', () => {
    expect(effectiveStagedBundleQuotaBytes(undefined)).toBe(PLANE_STAGED_BUNDLE_QUOTA)
    expect(PLANE_STAGED_BUNDLE_QUOTA).not.toBe(PLANE_TEAM_BUNDLE_QUOTA)
    expect(PLANE_STAGED_BUNDLE_QUOTA).toBeGreaterThan(PLANE_TEAM_BUNDLE_QUOTA)
    expect(effectiveStagedBundleQuotaBytes(0)).toBeNull()
    expect(effectiveStagedBundleQuotaBytes(2048)).toBe(2048)
    expect(effectiveStagedBundleQuotaBytes(-1)).toBe(PLANE_STAGED_BUNDLE_QUOTA)
    expect(effectiveStagedBundleQuotaBytes(1.5)).toBe(PLANE_STAGED_BUNDLE_QUOTA)
  })
})

describe('claimTeamBundle', () => {
  it('locks per team so concurrent claims serialize on the team', async () => {
    const fake = new FakeClaims()
    const client = fake.client()
    await lockTeamBundleQuota(client, 'team-a')
    expect(fake.locks).toEqual(['plane-team-bundles:team-a'])
  })

  it('charges each distinct digest once and refuses new bytes past the quota', async () => {
    const fake = new FakeClaims()
    const client = fake.client()
    const quota = 100

    await expect(
      claimTeamBundle(client, 'team-a', 'a'.repeat(64), 60, quota)
    ).resolves.toMatchObject({ claimed: true, used: 60 })
    // Same digest again: already counted, free even though headroom is gone,
    // and no usage scan is repeated for it.
    const reassurances = fake.usageQueries
    await expect(
      claimTeamBundle(client, 'team-a', 'a'.repeat(64), 60, quota)
    ).resolves.toMatchObject({ claimed: false, used: null })
    expect(fake.usageQueries).toBe(reassurances)
    await expect(
      claimTeamBundle(client, 'team-a', 'b'.repeat(64), 41, quota)
    ).rejects.toMatchObject({ status: 409, errorCode: TEAM_BUNDLE_QUOTA_CODE })
    // The refused digest was not recorded.
    expect(fake.claims.has(`team-a:${'b'.repeat(64)}`)).toBe(false)
    await expect(
      claimTeamBundle(client, 'team-a', 'b'.repeat(64), 40, quota)
    ).resolves.toMatchObject({ claimed: true, used: 100 })
  })

  it('keeps quotas independent per team', async () => {
    const fake = new FakeClaims()
    const client = fake.client()
    await claimTeamBundle(client, 'team-a', 'a'.repeat(64), 100, 100)
    // The same digest is a fresh charge for another team, and that team's
    // own headroom is untouched by team-a's usage.
    await expect(
      claimTeamBundle(client, 'team-b', 'a'.repeat(64), 100, 100)
    ).resolves.toMatchObject({ claimed: true, used: 100 })
    await expect(claimTeamBundle(client, 'team-b', 'c'.repeat(64), 1, 100)).rejects.toMatchObject({
      status: 409,
      errorCode: TEAM_BUNDLE_QUOTA_CODE,
    })
  })

  it('does nothing at all when the quota is disabled', async () => {
    const client = {
      query: async () => {
        throw new Error('must not query')
      },
    } as unknown as PoolClient
    const claim = await claimTeamBundle(client, 'team-a', 'a'.repeat(64), 10, null)
    expect(claim).toMatchObject({ claimed: false, used: 0 })
    expect(claim.proof).toBeUndefined()
  })

  it('backfills legacy versions once per team, then skips the history scan', async () => {
    const fake = new FakeClaims({
      'team-a': { ['a'.repeat(64)]: 30 },
    })
    const client = fake.client()
    await expect(claimTeamBundle(client, 'team-a', 'b'.repeat(64), 20, 100)).resolves.toMatchObject(
      { claimed: true, used: 50 }
    )
    expect(fake.backfillQueries).toBe(1)
    await expect(claimTeamBundle(client, 'team-a', 'c'.repeat(64), 10, 100)).resolves.toMatchObject(
      { claimed: true, used: 60 }
    )
    expect(fake.backfillQueries).toBe(1)
    // A legacy digest already folded in is recognised as claimed.
    await expect(claimTeamBundle(client, 'team-a', 'a'.repeat(64), 30, 100)).resolves.toMatchObject(
      { claimed: false, used: null }
    )
    expect(fake.backfillQueries).toBe(1)
  })

  it('runs the legacy backfill again after invalidation (quota disabled then re-enabled)', async () => {
    const fake = new FakeClaims({ 'team-a': { ['a'.repeat(64)]: 30 } })
    const client = fake.client()
    await claimTeamBundle(client, 'team-a', 'b'.repeat(64), 20, 100)
    expect(fake.backfillQueries).toBe(1)
    await invalidateTeamBundleBackfill(client, 'team-a')
    expect(fake.backfilled.has('team-a')).toBe(false)
    // A legacy version added while disabled is folded in on the next claim.
    fake.legacy.get('team-a')!.set('c'.repeat(64), 25)
    await expect(claimTeamBundle(client, 'team-a', 'd'.repeat(64), 5, 100)).resolves.toMatchObject({
      claimed: true,
      used: 80,
    })
    expect(fake.backfillQueries).toBe(2)
  })

  it('issues a single-use proof bound to the exact transaction claim', async () => {
    const fake = new FakeClaims()
    const client = fake.client()
    const claim = await claimTeamBundle(client, 'team-a', 'a'.repeat(64), 60, 100)
    const proof = claim.proof
    expect(proof).toBeDefined()
    expect(consumeTeamBundleClaimProof(proof, client, 'team-a', 'a'.repeat(64), 60, 100)).toBe(true)
    // Single use: a second admission still claims independently.
    expect(consumeTeamBundleClaimProof(proof, client, 'team-a', 'a'.repeat(64), 60, 100)).toBe(
      false
    )

    const cases: Array<[PoolClient, string, string, number, number]> = [
      [fake.client(), 'team-a', 'a'.repeat(64), 60, 100],
      [client, 'team-b', 'a'.repeat(64), 60, 100],
      [client, 'team-a', 'b'.repeat(64), 60, 100],
      [client, 'team-a', 'a'.repeat(64), 61, 100],
      [client, 'team-a', 'a'.repeat(64), 60, 99],
    ]
    for (const [proofClient, team, digest, bytes, quota] of cases) {
      const next = await claimTeamBundle(client, 'team-a', 'c'.repeat(64), 1, 100)
      expect(consumeTeamBundleClaimProof(next.proof, proofClient, team, digest, bytes, quota)).toBe(
        false
      )
    }
  })
})
