/**
 * Upgrade backfill for `plane_publication_assets`.
 *
 * Publications written before the side table existed carry their asset
 * references only inside `envelope` (`assets_indexed=false`). Extracting them
 * expands every stored envelope, which on a large plane is hundreds of MB of
 * TOAST. Doing that inside the schema transaction would hold its
 * plane_publications locks (and block publishes, acks and old replicas) for the
 * whole scan, so it runs after COMMIT instead: small batches, each its own
 * short transaction, bounded by a wall-clock budget. Rows a pass does not reach
 * stay unindexed; asset retention falls back to their envelope until a later
 * pass (next boot or retention sweep) indexes them.
 */
import type { Pool, PoolClient } from 'pg'

export const PUBLICATION_ASSET_BACKFILL_BATCH = 200
export const PUBLICATION_ASSET_BACKFILL_BOOT_BUDGET_MS = 10_000

export interface PublicationAssetBackfillOptions {
  batchSize?: number
  /** Wall-clock budget; 0 = run until no unindexed row remains. */
  budgetMs?: number
  now?: () => number
}

export interface PublicationAssetBackfillResult {
  indexed: number
  /** False when the pass stopped on its budget with rows possibly left. */
  done: boolean
}

// One statement per batch keeps extraction and marking on the same snapshot.
// `for update skip locked` lets concurrent replicas split the work instead of
// queueing on each other's rows. Rows with no asset bindings flip the flag too.
const BACKFILL_BATCH_SQL = `with batch as (
    select id, envelope
      from plane_publications
     where not assets_indexed
     order by id
     limit $1
     for update skip locked
  ),
  extracted as (
    select b.id as publication_id,
           tenant->>'tenantId' as team_id,
           binding->>'manifestDigest' as digest
      from batch b
     cross join lateral jsonb_array_elements(
       case when jsonb_typeof(b.envelope->'payload'->'tenants')='array'
         then b.envelope->'payload'->'tenants' else '[]'::jsonb end
     ) tenant
     cross join lateral jsonb_array_elements(
       case when jsonb_typeof(tenant->'workers')='array'
         then tenant->'workers' else '[]'::jsonb end
     ) worker
     cross join lateral jsonb_array_elements(
       case when jsonb_typeof(worker->'bindings')='array'
         then worker->'bindings' else '[]'::jsonb end
     ) binding
     where binding->>'type'='assets'
       and binding->>'manifestDigest' ~ '^[0-9a-f]{64}$'
  ),
  indexed as (
    insert into plane_publication_assets (publication_id, team_id, digest)
    select distinct publication_id, team_id, digest
      from extracted
     where team_id is not null
    on conflict do nothing
  ),
  marked as (
    update plane_publications p
       set assets_indexed=true
      from batch b
     where p.id=b.id
     returning p.id
  )
  select count(*)::int as n from marked`

export async function backfillPublicationAssets(
  db: Pool | PoolClient,
  opts: PublicationAssetBackfillOptions = {}
): Promise<PublicationAssetBackfillResult> {
  const batchSize = opts.batchSize ?? PUBLICATION_ASSET_BACKFILL_BATCH
  if (!Number.isSafeInteger(batchSize) || batchSize < 1) {
    throw new Error('publication asset backfill batchSize must be a positive integer')
  }
  const now = opts.now ?? Date.now
  const budgetMs = opts.budgetMs ?? PUBLICATION_ASSET_BACKFILL_BOOT_BUDGET_MS
  const deadline = budgetMs > 0 ? now() + budgetMs : Number.POSITIVE_INFINITY
  let indexed = 0
  for (;;) {
    const res = await db.query<{ n: number }>(BACKFILL_BATCH_SQL, [batchSize])
    const n = res.rows[0]?.n ?? 0
    indexed += n
    // A short batch means nothing unlocked was left; rows another replica
    // held are its to finish.
    if (n < batchSize) return { indexed, done: true }
    if (now() >= deadline) return { indexed, done: false }
  }
}
