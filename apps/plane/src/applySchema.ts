/** Apply the idempotent reference-plane schema under a cross-replica lock. */
import { readFile } from 'node:fs/promises'
import type { Pool } from 'pg'
import { formatHostnameMigrationIssues, inspectHostnameMigration } from './hostnameMigration.js'

/**
 * `create ... if not exists` is not concurrency-safe in Postgres: two
 * replicas booting together can race on catalog rows even when both statements
 * are idempotent. A transaction-scoped advisory lock serializes the whole
 * apply, and the transaction makes a partial failure roll back atomically.
 */
const SCHEMA_LOCK = 'openflare-plane-schema'

export async function applySchema(pool: Pool): Promise<void> {
  const sql = await readFile(new URL('./schema.sql', import.meta.url), 'utf8')
  const client = await pool.connect()
  let inTransaction = false
  try {
    await client.query('begin')
    inTransaction = true
    await client.query('select pg_advisory_xact_lock(hashtext($1))', [SCHEMA_LOCK])
    await client.query(sql)
    await client.query('commit')
    inTransaction = false

    // PostgreSQL warnings do not reliably reach operators through the pg
    // driver. Audit through the real TypeScript canonicalizer on every boot:
    // an exact-value unique index left behind by an older deployment does not
    // prove that legacy mixed-case/root-dot/Unicode rows are canonical, so
    // index presence alone must not suppress the operator migration warning.
    // This diagnostic scan deliberately runs after COMMIT so it does not
    // extend the schema transaction's transaction-scoped hostname table lock.
    const plan = await inspectHostnameMigration(client)
    if (!plan.indexPresent || !plan.ready || plan.updates.length > 0) {
      const state = plan.indexPresent
        ? 'hostname canonicalization migration required'
        : 'global hostname unique index deferred'
      console.warn(
        `[openflare-plane] ${state}: ${formatHostnameMigrationIssues(plan)}; ` +
          'hostname writes are refused (VRT_HOSTNAME_MIGRATION_REQUIRED) until the migration completes; ' +
          'run `node dist/migrateHostnames.js --apply` after resolving duplicates/invalid rows'
      )
    }
  } catch (error) {
    if (inTransaction) await client.query('rollback').catch(() => {})
    throw error
  } finally {
    client.release()
  }
}
