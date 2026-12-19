import { describe, expect, it } from 'vitest'
import type { Pool } from 'pg'
import {
  PlanUnavailableError,
  explainJson,
  nestedSeqScans,
  planNodeCount,
  seqScans,
  totalCost,
  walkPlan,
  type PlanNode,
} from './plans.js'

describe('query plan inspection helpers', () => {
  it('walks nested plans in preorder and extracts sequential scans', () => {
    const leaf = { 'Node Type': 'Seq Scan', 'Relation Name': 'plane_workers' }
    const unnamed = { 'Node Type': 'Seq Scan' }
    const plan: PlanNode = {
      'Node Type': 'Nested Loop',
      Plans: [
        { 'Node Type': 'Index Scan', 'Relation Name': 'plane_cells' },
        { 'Node Type': 'Materialize', Plans: [leaf, unnamed] },
      ],
    }
    const seen: string[] = []
    walkPlan(plan, (node) => seen.push(node['Node Type']))
    expect(seen).toEqual(['Nested Loop', 'Index Scan', 'Materialize', 'Seq Scan', 'Seq Scan'])
    expect(seqScans(plan)).toEqual([{ relation: 'plane_workers', node: leaf }])
  })

  it('finds only wanted sequential scans on the inner side of nested loops', () => {
    const wantedScan = { 'Node Type': 'Seq Scan', 'Relation Name': 'plane_hostnames' }
    const otherScan = { 'Node Type': 'Seq Scan', 'Relation Name': 'plane_audit_events' }
    const plan: PlanNode = {
      'Node Type': 'Nested Loop',
      Plans: [
        { 'Node Type': 'Index Scan', 'Relation Name': 'plane_workers' },
        { 'Node Type': 'Materialize', Plans: [wantedScan, otherScan] },
      ],
    }
    expect(nestedSeqScans(plan, ['plane_hostnames'])).toEqual([
      { relation: 'plane_hostnames', node: wantedScan },
    ])
    expect(nestedSeqScans({ 'Node Type': 'Seq Scan' }, ['plane_hostnames'])).toEqual([])
    expect(
      nestedSeqScans({ 'Node Type': 'Nested Loop', Plans: [{ 'Node Type': 'Seq Scan' }] }, [
        'plane_hostnames',
      ])
    ).toEqual([])
  })

  it('counts node types and reads the total cost defensively', () => {
    const plan: PlanNode = {
      'Node Type': 'Aggregate',
      'Total Cost': 42.5,
      Plans: [
        { 'Node Type': 'Sort', Plans: [{ 'Node Type': 'Seq Scan' }] },
        { 'Node Type': 'Sort' },
      ],
    }
    expect(planNodeCount(plan, 'Sort')).toBe(2)
    expect(planNodeCount(plan, 'Index Scan')).toBe(0)
    expect(totalCost(plan)).toBe(42.5)
    expect(totalCost({ 'Node Type': 'Aggregate' })).toBe(0)
  })

  it('runs EXPLAIN without executing the statement and rejects non-JSON answers', async () => {
    const plan = { 'Node Type': 'Seq Scan', 'Relation Name': 'plane_workers' }
    const calls: unknown[][] = []
    const pool = {
      query: async (...args: unknown[]) => {
        calls.push(args)
        return { rows: [{ 'QUERY PLAN': [{ Plan: plan }] }] }
      },
    } as unknown as Pool
    await expect(
      explainJson(pool, 'select * from plane_workers where id=$1', ['w1'])
    ).resolves.toBe(plan)
    expect(calls).toEqual([
      ['explain (format json) select * from plane_workers where id=$1', ['w1']],
    ])

    for (const rows of [
      [],
      [{ 'QUERY PLAN': 'not json' }],
      [{ 'QUERY PLAN': [] }],
      [{ 'QUERY PLAN': [{}] }],
    ]) {
      const badPool = { query: async () => ({ rows }) } as unknown as Pool
      await expect(explainJson(badPool, 'select 1')).rejects.toBeInstanceOf(PlanUnavailableError)
    }
  })
})
