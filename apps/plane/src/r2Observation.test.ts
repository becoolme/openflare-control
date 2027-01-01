import { describe, expect, it } from 'vitest'
import {
  observeR2StatsOnce,
  shouldObserveR2Stats,
  type ObservationQueryable,
} from './r2Observation.js'

const NOW = 1_800_000_000_000
const PHYSICAL_A = `of-${'a'.repeat(26)}`
const PHYSICAL_B = `of-${'b'.repeat(26)}`

function candidate(overrides: Record<string, unknown> = {}) {
  return {
    cell_id: 'cell-a',
    bucket_id: PHYSICAL_A,
    team_id: 'team-a',
    mounted: false,
    mount_checked_at: null,
    last_status: null,
    last_error: null,
    last_created_at: null,
    ...overrides,
  }
}

function fakeDb(candidates: Record<string, unknown>[]): {
  db: ObservationQueryable
  inserts: { sql: string; params: unknown[] }[]
} {
  const inserts: { sql: string; params: unknown[] }[] = []
  return {
    inserts,
    db: {
      async query(sql, params = []) {
        if (sql.includes('from plane_r2_buckets')) return { rows: candidates }
        if (sql.includes('insert into plane_cell_ops')) {
          inserts.push({ sql, params })
          return { rows: [], rowCount: 1 } as never
        }
        throw new Error(`unexpected query: ${sql}`)
      },
    },
  }
}

describe('observeR2StatsOnce', () => {
  it('enqueues one bounded stats op per stale bucket with system attribution', async () => {
    const { db, inserts } = fakeDb([
      candidate(),
      candidate({ cell_id: 'cell-b', bucket_id: PHYSICAL_B, team_id: 'team-b' }),
    ])
    const report = await observeR2StatsOnce(db, { staleMs: 60_000, now: NOW })
    expect(report).toEqual({ scanned: 2, enqueued: 2, unsupported: 0, suppressed: 0 })
    expect(inserts).toHaveLength(2)
    expect(inserts[0]!.params.slice(1, 3)).toEqual(['cell-a', PHYSICAL_A])
    expect(inserts[0]!.params[3]).toEqual({ tenantId: 'team-a', bucketId: PHYSICAL_A })
    expect(inserts[0]!.params[4]).toBe('team-a')
    expect(inserts[0]!.sql).toContain("'system','r2-stats-observation'")
    expect(inserts[1]!.params.slice(1, 3)).toEqual(['cell-b', PHYSICAL_B])
  })

  it('does nothing when every bucket has a fresh or pending observation', async () => {
    const { db, inserts } = fakeDb([])
    expect(await observeR2StatsOnce(db, { staleMs: 60_000 })).toEqual({
      scanned: 0,
      enqueued: 0,
      unsupported: 0,
      suppressed: 0,
    })
    expect(inserts).toHaveLength(0)
  })

  it('skips a pre-rename bucket identity the cell cannot address', async () => {
    const { db, inserts } = fakeDb([
      candidate({ bucket_id: `vrt-${'c'.repeat(26)}` }),
      candidate({ bucket_id: 'of-', team_id: 'team-a' }),
    ])
    expect(await observeR2StatsOnce(db, { staleMs: 60_000, now: NOW })).toEqual({
      scanned: 2,
      enqueued: 0,
      unsupported: 2,
      suppressed: 0,
    })
    expect(inserts).toHaveLength(0)
  })

  it('holds a permanent failure until the configuration changes', async () => {
    const failedAt = NOW - 60 * 60_000
    const authFailure = candidate({
      last_status: 'FAILED',
      last_error: 'R2_PROVIDER_AUTH: upstream 401 Unauthorized',
      last_created_at: new Date(failedAt),
    })
    const { db, inserts } = fakeDb([authFailure])

    expect(
      await observeR2StatsOnce(db, {
        staleMs: 15 * 60_000,
        now: NOW,
        processStartedAtMs: failedAt - 1,
      })
    ).toEqual({ scanned: 1, enqueued: 0, unsupported: 0, suppressed: 1 })
    expect(inserts).toHaveLength(0)

    expect(
      await observeR2StatsOnce(db, {
        staleMs: 15 * 60_000,
        now: NOW,
        processStartedAtMs: failedAt + 1,
      })
    ).toEqual({ scanned: 1, enqueued: 1, unsupported: 0, suppressed: 0 })
  })

  it('retries a mounted auth failure after a newer mount probe', async () => {
    const failedAt = NOW - 60 * 60_000
    const base = {
      last_status: 'FAILED',
      last_error: 'R2_PROVIDER_AUTH: upstream 401 Unauthorized',
      last_created_at: new Date(failedAt),
      mounted: true,
    }
    const beforeProbe = fakeDb([candidate({ ...base, mount_checked_at: new Date(failedAt - 1) })])
    expect(
      await observeR2StatsOnce(beforeProbe.db, { staleMs: 15 * 60_000, now: NOW })
    ).toMatchObject({ enqueued: 0, suppressed: 1 })
    expect(beforeProbe.inserts).toHaveLength(0)

    const afterProbe = fakeDb([candidate({ ...base, mount_checked_at: new Date(failedAt + 1) })])
    expect(
      await observeR2StatsOnce(afterProbe.db, { staleMs: 15 * 60_000, now: NOW })
    ).toMatchObject({ enqueued: 1, suppressed: 0 })
    expect(afterProbe.inserts).toHaveLength(1)
  })

  it('retries a transient provider outage after the interval', async () => {
    const state = {
      status: 'FAILED',
      error: 'R2_PROVIDER_UNAVAILABLE: upstream timeout',
      createdAtMs: NOW - 10 * 60_000,
      mounted: false,
      mountCheckedAtMs: null,
    }
    expect(
      shouldObserveR2Stats(state, {
        now: NOW,
        staleMs: 15 * 60_000,
        processStartedAtMs: NOW,
      })
    ).toBe(false)
    expect(
      shouldObserveR2Stats(
        { ...state, createdAtMs: NOW - 20 * 60_000 },
        { now: NOW, staleMs: 15 * 60_000, processStartedAtMs: NOW }
      )
    ).toBe(true)
  })
})
