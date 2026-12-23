import type { Pool } from 'pg'
import { sqlFragment } from '../sqlFragment.js'

/** JSON-shaped subset of PostgreSQL's EXPLAIN output that the suite inspects. */
export interface PlanNode {
  'Node Type': string
  'Relation Name'?: string
  'Total Cost'?: number
  'Plan Rows'?: number
  'Actual Total Time'?: number
  Plans?: PlanNode[]
  [key: string]: unknown
}

interface ExplainRow {
  'QUERY PLAN': Array<{ Plan: PlanNode }> | string
}

export class PlanUnavailableError extends Error {}

/**
 * Run `EXPLAIN (FORMAT JSON)` for one statement. The statement is never
 * executed, so delete/update plans cannot mutate the fixture.
 */
export async function explainJson(
  pool: Pool,
  sql: string,
  params: unknown[] = []
): Promise<PlanNode> {
  const { rows } = await pool.query<ExplainRow>(`explain (format json) ${sqlFragment(sql)}`, params)
  const value = rows[0]?.['QUERY PLAN']
  if (!Array.isArray(value) || !value[0]?.Plan) {
    throw new PlanUnavailableError('EXPLAIN returned no JSON plan')
  }
  return value[0].Plan
}

export function walkPlan(node: PlanNode, visit: (node: PlanNode) => void): void {
  visit(node)
  for (const child of node.Plans ?? []) walkPlan(child, visit)
}

export interface SeqScan {
  relation: string
  node: PlanNode
}

export function seqScans(plan: PlanNode): SeqScan[] {
  const out: SeqScan[] = []
  walkPlan(plan, (node) => {
    if (node['Node Type'] === 'Seq Scan' && node['Relation Name']) {
      out.push({ relation: node['Relation Name'], node })
    }
  })
  return out
}

/**
 * Nested loops whose inner side is a sequential scan of one of `relations`.
 * This is the shape a per-row lookup takes after an index is dropped or a
 * query turns into an N+1: the outer rows drive a fresh full scan each time.
 */
export function nestedSeqScans(plan: PlanNode, relations: readonly string[]): SeqScan[] {
  const wanted = new Set(relations)
  const out: SeqScan[] = []
  walkPlan(plan, (node) => {
    if (node['Node Type'] !== 'Nested Loop' || !node.Plans || node.Plans.length < 2) return
    const inner = node.Plans[node.Plans.length - 1]!
    walkPlan(inner, (child) => {
      const relation = child['Relation Name']
      if (child['Node Type'] === 'Seq Scan' && relation && wanted.has(relation)) {
        out.push({ relation, node: child })
      }
    })
  })
  return out
}

export function planNodeCount(plan: PlanNode, type: string): number {
  let count = 0
  walkPlan(plan, (node) => {
    if (node['Node Type'] === type) count += 1
  })
  return count
}

export function totalCost(plan: PlanNode): number {
  return Number(plan['Total Cost'] ?? 0)
}
