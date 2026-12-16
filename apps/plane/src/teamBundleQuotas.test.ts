import { describe, expect, it } from 'vitest'
import type { PoolClient } from 'pg'
import {
  claimTeamBundle,
  effectiveStagedBundleQuotaBytes,
  effectiveTeamBundleQuotaBytes,
  PLANE_STAGED_BUNDLE_QUOTA,
  lockTeamBundleQuota,
  PLANE_TEAM_BUNDLE_QUOTA,
  TEAM_BUNDLE_QUOTA_CODE,
} from './teamBundleQuotas.js'

/** In-memory stand-in for the claim queries, keyed exactly like the table. */
class FakeClaims {
  readonly claims = new Map<string, number>()
  readonly locks: string[] = []

  client(): PoolClient {
    const query = async (sql: string, params: unknown[] = []) => {
      if (sql.includes('pg_advisory_xact_lock')) {
        this.locks.push(String(params[0]))
        return { rows: [], rowCount: 1 }
      }
      if (sql.includes('insert into plane_team_bundles') && sql.includes('select')) {
        // Legacy backfill: nothing pre-existing in this fake.
        return { rows: [], rowCount: 0 }
      }
      if (sql.includes('select 1 from plane_team_bundles where team_id=$1 and digest=$2')) {
        const held = this.claims.has(`${params[0]}:${params[1]}`)
        return { rows: held ? [{}] : [], rowCount: held ? 1 : 0 }
      }
      if (sql.includes('sum(bytes)')) {
        let used = 0
        for (const [key, bytes] of this.claims) {
          if (key.startsWith(`${params[0]}:`)) used += bytes
        }
        return { rows: [{ n: String(used) }], rowCount: 1 }
      }
      if (sql.includes('insert into plane_team_bundles')) {
        this.claims.set(`${params[0]}:${params[1]}`, Number(params[2]))
        return { rows: [], rowCount: 1 }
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

    await expect(claimTeamBundle(client, 'team-a', 'a'.repeat(64), 60, quota)).resolves.toEqual({
      claimed: true,
      used: 60,
    })
    // Same digest again: already counted, free even though headroom is gone.
    await expect(claimTeamBundle(client, 'team-a', 'a'.repeat(64), 60, quota)).resolves.toEqual({
      claimed: false,
      used: 60,
    })
    await expect(
      claimTeamBundle(client, 'team-a', 'b'.repeat(64), 41, quota)
    ).rejects.toMatchObject({ status: 409, errorCode: TEAM_BUNDLE_QUOTA_CODE })
    // The refused digest was not recorded.
    expect(fake.claims.has(`team-a:${'b'.repeat(64)}`)).toBe(false)
    await expect(claimTeamBundle(client, 'team-a', 'b'.repeat(64), 40, quota)).resolves.toEqual({
      claimed: true,
      used: 100,
    })
  })

  it('keeps quotas independent per team', async () => {
    const fake = new FakeClaims()
    const client = fake.client()
    await claimTeamBundle(client, 'team-a', 'a'.repeat(64), 100, 100)
    // The same digest is a fresh charge for another team, and that team's
    // own headroom is untouched by team-a's usage.
    await expect(claimTeamBundle(client, 'team-b', 'a'.repeat(64), 100, 100)).resolves.toEqual({
      claimed: true,
      used: 100,
    })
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
    await expect(claimTeamBundle(client, 'team-a', 'a'.repeat(64), 10, null)).resolves.toEqual({
      claimed: false,
      used: 0,
    })
  })
})
