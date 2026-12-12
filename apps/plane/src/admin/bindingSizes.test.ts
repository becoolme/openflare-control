import { describe, expect, it, vi } from 'vitest'
import { resolveBindingSizes, type SizeQueryable } from './bindingSizes.js'

const CELL = 'cell-1'
const TEAM = 'team-1'
const OWNER = `${TEAM}:api`
const DB = '01jqqm3b4y6zq8f0v2w5x7k9ae'
const SNAPSHOT_MS = Date.parse('2026-12-12T10:00:00.000Z')
const DO_MS = Date.parse('2026-12-12T10:00:05.000Z')
const R2_MS = Date.parse('2026-12-12T10:01:00.000Z')
const WF_MS = Date.parse('2026-12-12T10:00:10.000Z')

function snapshot(): Record<string, unknown> {
  return {
    sampledAtMs: SNAPSHOT_MS,
    d1: {
      [DB]: {
        sizeBytes: 1536,
        pageCount: 1,
        pageSize: 4096,
        tableCount: 1,
        tables: ['t'],
        indexCount: 0,
        userVersion: 0,
      },
    },
    queues: {},
    workflows: {
      [OWNER]: {
        Flow: {
          declared: true,
          instances: [],
          instanceCount: 1,
          storageBytes: 4096,
          truncated: false,
          sampledAtMs: WF_MS,
        },
      },
    },
    durableObjects: {
      [OWNER]: {
        Counter: {
          declared: true,
          instances: [{ id: 'i', bytes: 100 }],
          instanceCount: 1,
          storageBytes: 2048,
          truncated: false,
          sampledAtMs: DO_MS,
        },
      },
    },
    errors: [],
  }
}

function fakeDb(
  overrides: Partial<Record<'snapshot' | 'd1' | 'workers' | 'workflows' | 'r2', () => unknown>> = {}
): SizeQueryable {
  return {
    async query(sql, params = []) {
      if (sql.includes('from plane_cell_resources')) {
        if (overrides.snapshot) return { rows: overrides.snapshot() as never }
        return { rows: [{ payload: snapshot(), sampled_at: new Date(SNAPSHOT_MS) }] }
      }
      if (sql.includes('from plane_d1_databases')) {
        if (overrides.d1) return { rows: overrides.d1() as never }
        const ids = new Set(params[2] as string[])
        return { rows: ids.has(DB) ? [{ database_id: DB }] : [] }
      }
      if (sql.includes('from plane_workers')) {
        if (overrides.workers) return { rows: overrides.workers() as never }
        return { rows: [{ id: OWNER }] }
      }
      if (sql.includes('from plane_workflows')) {
        if (overrides.workflows) return { rows: overrides.workflows() as never }
        return {
          rows: [
            {
              worker_id: OWNER,
              service_worker_id: OWNER,
              name: 'Flow',
              binding: 'FLOW',
            },
          ],
        }
      }
      if (sql.includes('from plane_r2_buckets')) {
        if (overrides.r2) return { rows: overrides.r2() as never }
        return {
          rows: [
            {
              bucket_name: 'owned-bucket',
              result: {
                objects: 2,
                sizeBytes: 1048576,
                truncated: false,
                sampledAtMs: R2_MS,
              },
              created_at: new Date(R2_MS),
            },
            {
              bucket_name: 'unobserved-bucket',
              result: null,
              created_at: null,
            },
          ],
        }
      }
      throw new Error(`unexpected query: ${sql}`)
    },
  }
}

describe('resolveBindingSizes', () => {
  it('maps owned D1, DO, workflow and R2 observations by binding name', async () => {
    const sizes = await resolveBindingSizes(fakeDb(), {
      cell: CELL,
      team: TEAM,
      workerId: OWNER,
      bindings: [
        { name: 'DB', type: 'D1', resourceId: DB },
        { name: 'DOB', type: 'DO', resourceId: `${OWNER}:Counter` },
        { name: 'FLOW_BINDING', type: 'WORKFLOW', resourceId: 'FLOW' },
        { name: 'BUCKET', type: 'R2', resourceId: 'owned-bucket' },
        { name: 'KV', type: 'KV', resourceId: 'namespace' },
        { name: 'Q', type: 'QUEUE', resourceId: 'queue' },
      ],
    })

    expect(sizes).toEqual({
      DB: { bytes: 1536, sampledAtMs: SNAPSHOT_MS },
      DOB: { bytes: 2048, sampledAtMs: DO_MS },
      FLOW_BINDING: { bytes: 4096, sampledAtMs: WF_MS },
      BUCKET: { bytes: 1048576, sampledAtMs: R2_MS },
    })
  })

  it('omits resources owned by another team and resources without an observation', async () => {
    const sizes = await resolveBindingSizes(fakeDb(), {
      cell: CELL,
      team: TEAM,
      workerId: OWNER,
      bindings: [
        { name: 'OTHER_DB', type: 'D1', resourceId: '01jqqm3b4y6zq8f0v2w5x7k9af' },
        { name: 'OTHER_DO', type: 'DO', resourceId: `another-team:api:Counter` },
        { name: 'EMPTY_R2', type: 'R2', resourceId: 'unobserved-bucket' },
        { name: 'MISSING_R2', type: 'R2', resourceId: 'missing-bucket' },
      ],
    })

    expect(sizes).toEqual({})
  })

  it('keeps a malformed resource snapshot from breaking R2 resolution', async () => {
    const sizes = await resolveBindingSizes(
      fakeDb({
        snapshot: () => [{ payload: {}, sampled_at: null }],
      }),
      {
        cell: CELL,
        team: TEAM,
        workerId: OWNER,
        bindings: [
          { name: 'DB', type: 'D1', resourceId: DB },
          { name: 'BUCKET', type: 'R2', resourceId: 'owned-bucket' },
        ],
      }
    )

    expect(sizes).toEqual({ BUCKET: { bytes: 1048576, sampledAtMs: R2_MS } })
  })

  it('degrades one failed lookup without blanking the other kinds', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const sizes = await resolveBindingSizes(
      fakeDb({
        d1: () => {
          throw new Error('D1 catalog unavailable')
        },
      }),
      {
        cell: CELL,
        team: TEAM,
        workerId: OWNER,
        bindings: [
          { name: 'DB', type: 'D1', resourceId: DB },
          { name: 'DOB', type: 'DO', resourceId: `${OWNER}:Counter` },
        ],
      }
    )

    expect(sizes).toEqual({ DOB: { bytes: 2048, sampledAtMs: DO_MS } })
    expect(warn).toHaveBeenCalledWith(
      '[openflare-plane] binding sizes: D1 lookup failed',
      expect.objectContaining({ cell: CELL, worker: OWNER, error: 'D1 catalog unavailable' })
    )
    warn.mockRestore()
  })

  it('returns nothing without a binding to look up', async () => {
    let queried = false
    const sizes = await resolveBindingSizes(
      {
        async query() {
          queried = true
          return { rows: [] }
        },
      },
      { cell: CELL, team: TEAM, workerId: OWNER, bindings: [] }
    )
    expect(sizes).toEqual({})
    expect(queried).toBe(false)
  })
})
