import { describe, expect, it } from 'vitest'
import { observeR2StatsOnce, type ObservationQueryable } from './r2Observation.js'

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
  it('enqueues one bounded stats op per stale bucket', async () => {
    const { db, inserts } = fakeDb([
      { cell_id: 'cell-a', bucket_id: 'physical-a', team_id: 'team-a' },
      { cell_id: 'cell-b', bucket_id: 'physical-b', team_id: 'team-b' },
    ])
    const report = await observeR2StatsOnce(db, { staleMs: 60_000, now: 1_800_000_000_000 })
    expect(report).toEqual({ scanned: 2, enqueued: 2 })
    expect(inserts).toHaveLength(2)
    expect(inserts[0]!.params.slice(1, 3)).toEqual(['cell-a', 'physical-a'])
    expect(inserts[0]!.params[3]).toEqual({ tenantId: 'team-a', bucketId: 'physical-a' })
    expect(inserts[1]!.params.slice(1, 3)).toEqual(['cell-b', 'physical-b'])
  })

  it('does nothing when every bucket has a fresh or pending observation', async () => {
    const { db, inserts } = fakeDb([])
    expect(await observeR2StatsOnce(db, { staleMs: 60_000 })).toEqual({
      scanned: 0,
      enqueued: 0,
    })
    expect(inserts).toHaveLength(0)
  })
})
