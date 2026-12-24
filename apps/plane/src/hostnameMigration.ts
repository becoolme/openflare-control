/**
 * Explicit, non-destructive hostname uniqueness migration.
 *
 * Older plane schemas constrained only `(hostname, worker_id)`. This module
 * audits the table in canonical form, rewrites safe representation-only
 * differences (case, trailing root dot, Unicode -> punycode) inside the
 * operator-invoked transaction, and refuses to install the global unique
 * index while duplicate or invalid rows remain. It never deletes user data.
 */
import type { Pool } from 'pg'
import { normalizeHostname } from './hostnames.js'
import { sqlFragment } from './sqlFragment.js'

export const PLANE_HOSTNAME_UNIQUE_INDEX = 'plane_hostnames_hostname_unique'

type Queryable = {
  query(text: string, values?: unknown[]): Promise<{ rows: Record<string, unknown>[] }>
}

export interface HostnameAuditRow {
  readonly id: string
  readonly workerId: string
  readonly hostname: string
  readonly normalizedHostname: string | null
  readonly error: string | null
}

export interface HostnameDuplicateGroup {
  readonly hostname: string
  readonly rows: readonly HostnameAuditRow[]
}

export interface HostnameMigrationPlan {
  readonly totalRows: number
  readonly indexPresent: boolean
  readonly duplicates: readonly HostnameDuplicateGroup[]
  readonly invalidRows: readonly HostnameAuditRow[]
  readonly updates: readonly {
    readonly id: string
    readonly workerId: string
    readonly from: string
    readonly to: string
  }[]
  /** True when the migration can normalize rows and install the index. */
  readonly ready: boolean
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

export function analyzeHostnameRows(
  rows: readonly { id: string; workerId: string; hostname: string }[]
): Omit<HostnameMigrationPlan, 'indexPresent'> {
  const audited: HostnameAuditRow[] = rows.map((row) => {
    try {
      return {
        id: row.id,
        workerId: row.workerId,
        hostname: row.hostname,
        normalizedHostname: normalizeHostname(row.hostname),
        error: null,
      }
    } catch (error) {
      return {
        id: row.id,
        workerId: row.workerId,
        hostname: row.hostname,
        normalizedHostname: null,
        error: errorMessage(error),
      }
    }
  })

  // Valid rows are compared in canonical form. Invalid rows cannot be
  // canonicalized, so exact duplicates of the same invalid spelling still
  // block the exact-column unique index and are grouped by their raw value.
  const groups = new Map<string, HostnameAuditRow[]>()
  for (const row of audited) {
    const key = row.normalizedHostname ?? row.hostname
    const group = groups.get(key) ?? []
    group.push(row)
    groups.set(key, group)
  }
  const duplicates = [...groups.entries()]
    .filter(([, group]) => group.length > 1)
    .map(([hostname, group]) => ({ hostname, rows: Object.freeze([...group]) }))
    .sort((a, b) => a.hostname.localeCompare(b.hostname))

  const invalidRows = audited.filter((row) => row.normalizedHostname === null)
  const updates = audited
    .filter(
      (row): row is HostnameAuditRow & { normalizedHostname: string } =>
        row.normalizedHostname !== null && row.normalizedHostname !== row.hostname
    )
    .map((row) => ({
      id: row.id,
      workerId: row.workerId,
      from: row.hostname,
      to: row.normalizedHostname,
    }))
    .sort((a, b) => a.id.localeCompare(b.id))

  return {
    totalRows: rows.length,
    duplicates: Object.freeze(duplicates),
    invalidRows: Object.freeze(invalidRows),
    updates: Object.freeze(updates),
    ready: duplicates.length === 0 && invalidRows.length === 0,
  }
}

export async function hostnameUniqueIndexPresent(db: Queryable): Promise<boolean> {
  const { rows } = await db.query(`select to_regclass($1) is not null as present`, [
    PLANE_HOSTNAME_UNIQUE_INDEX,
  ])
  return rows[0]?.present === true
}

export async function inspectHostnameMigration(db: Queryable): Promise<HostnameMigrationPlan> {
  const { rows } = await db.query(
    `select id, hostname, coalesce(worker_id, 'container:' || container_id) as worker_id
       from plane_hostnames order by hostname, id`
  )
  const audit = analyzeHostnameRows(
    rows.map((row) => ({
      id: String(row.id),
      hostname: String(row.hostname),
      workerId: String(row.worker_id),
    }))
  )
  return {
    ...audit,
    indexPresent: await hostnameUniqueIndexPresent(db),
  }
}

/** Compact diagnostic suitable for a plane boot warning or operator CLI. */
export function formatHostnameMigrationIssues(plan: HostnameMigrationPlan, limit = 10): string {
  const parts: string[] = []
  for (const duplicate of plan.duplicates.slice(0, limit)) {
    parts.push(
      `duplicate hostname ${JSON.stringify(duplicate.hostname)} on ${duplicate.rows
        .map((row) => `${row.id} (worker ${row.workerId})`)
        .join(', ')}`
    )
  }
  for (const row of plan.invalidRows.slice(0, limit)) {
    parts.push(
      `invalid hostname row ${row.id} (worker ${row.workerId}) ${JSON.stringify(row.hostname)}: ${row.error}`
    )
  }
  for (const update of plan.updates.slice(0, limit)) {
    parts.push(
      `non-canonical hostname row ${update.id} (worker ${update.workerId}) ${JSON.stringify(update.from)} -> ${JSON.stringify(update.to)}`
    )
  }
  const shown =
    Math.min(limit, plan.duplicates.length) +
    Math.min(limit, plan.invalidRows.length) +
    Math.min(limit, plan.updates.length)
  const total = plan.duplicates.length + plan.invalidRows.length + plan.updates.length
  if (total > shown) parts.push(`and ${total - shown} more issue(s)`)
  return parts.length === 0 ? 'no blocking hostname issues' : parts.join('; ')
}

export interface HostnameMigrationResult {
  readonly status: 'applied' | 'unchanged' | 'blocked'
  readonly before: HostnameMigrationPlan
  readonly after: HostnameMigrationPlan
}

/**
 * Operator-run migration. SHARE locking blocks row writers while the audit,
 * representation normalization and index build occur in one transaction. A
 * blocked migration performs no writes; an applied migration can be reversed
 * structurally by dropping only the new index (no rows are deleted).
 */
export async function migrateHostnameUniqueness(pool: Pool): Promise<HostnameMigrationResult> {
  const client = await pool.connect()
  try {
    await client.query('begin')
    // Coordinate with applySchema before taking the table lock, in the same
    // lock order as plane boot, so schema application and the operator
    // migration cannot deadlock each other.
    await client.query('select pg_advisory_xact_lock(hashtext($1))', ['openflare-plane-schema'])
    await client.query('lock table plane_hostnames in share mode')
    const before = await inspectHostnameMigration(client)
    if (!before.ready) {
      await client.query('rollback')
      return { status: 'blocked', before, after: before }
    }

    for (const update of before.updates) {
      const result = await client.query(
        `update plane_hostnames
            set hostname=$2
          where id=$1 and hostname=$3`,
        [update.id, update.to, update.from]
      )
      if ((result.rowCount ?? 0) !== 1) {
        throw new Error(`hostname row changed during migration: ${update.id}`)
      }
    }
    await client.query(
      `create unique index if not exists ${sqlFragment(PLANE_HOSTNAME_UNIQUE_INDEX)} on plane_hostnames(hostname)`
    )
    const after = await inspectHostnameMigration(client)
    await client.query('commit')
    return {
      status: before.indexPresent && before.updates.length === 0 ? 'unchanged' : 'applied',
      before,
      after,
    }
  } catch (error) {
    await client.query('rollback').catch(() => {})
    throw error
  } finally {
    client.release()
  }
}
