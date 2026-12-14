/** Apply the idempotent reference-plane schema under a cross-replica lock. */
import { readFile } from 'node:fs/promises'
import type { Pool } from 'pg'
import { formatHostnameMigrationIssues, inspectHostnameMigration } from './hostnameMigration.js'
import { backfillPublicationAssets } from './publicationAssetBackfill.js'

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

    // Index asset references of publications written before
    // plane_publication_assets existed. Batched and time-bounded after COMMIT
    // so an upgrade never expands every envelope under the schema locks; the
    // retention sweep finishes whatever this pass leaves, and asset retention
    // reads unindexed rows' envelopes meanwhile, so a failure here is not fatal.
    try {
      const backfill = await backfillPublicationAssets(client)
      if (!backfill.done) {
        console.warn(
          `[openflare-plane] indexed asset references of ${backfill.indexed} publications at boot; ` +
            'the retention sweep continues the backfill'
        )
      }
    } catch (error) {
      console.warn(
        '[openflare-plane] publication asset backfill failed; retention will retry',
        error
      )
    }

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
          'hostname writes are refused (OF_HOSTNAME_MIGRATION_REQUIRED) until the migration completes; ' +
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
