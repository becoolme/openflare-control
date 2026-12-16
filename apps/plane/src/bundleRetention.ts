/**
 * Retention for version history and the content-addressed bundle store.
 *
 *   PLANE_VERSION_KEEP=20             # newest non-active rows per worker
 *   PLANE_BUNDLE_RETENTION_DAYS=7     # unreferenced bundle registry rows/bytes
 *
 * A bundle digest is live while any retained version or publication envelope
 * references it. Publications are part of the live set because the cell bundle
 * route (internal/cellRoutes.ts) authorizes a fetch against every retained
 * publication; dropping bytes that a still-retained envelope names would turn a
 * valid serve into a 404. The JSONB probe below is deliberately the same shape
 * as that route and as `bundleDigestsInEnvelope` (packages/control).
 */
import type { Pool } from 'pg'
import { type BundleStore, bundleKeyFor } from 'openflare-control'
import {
  deleteBatched,
  resolveBatchedDeleteOptions,
  type BatchedDeleteOptions,
  type BatchedDeleteResult,
} from './retentionBatch.js'

/** A bundle byte delete may be a remote request; keep the per-lock batch small. */
const BUNDLE_OBJECT_BATCH = 200

export const BUNDLE_MUTATION_LOCK = 'plane-bundles'

export interface BundleRetentionReport {
  versionsDeleted: number
  bundleObjectsDeleted: number
  versionsTruncated: boolean
  bundleObjectsTruncated: boolean
}

/** Registry rows older than the grace window whose digest no surviving version
 * or publication still names. `daysParam` is the caller's placeholder index. */
function unreferencedBundlePredicate(daysParam: string): string {
  return `
      b.last_referenced_at < now() - (${daysParam}::int * interval '1 day')
  and not exists (
        select 1 from plane_versions v where v.bundle_sha256 = b.digest
      )
  and not exists (
        select 1
          from plane_publications p
         where exists (
           select 1
             from jsonb_array_elements(
               case
                 when jsonb_typeof(p.envelope -> 'payload' -> 'tenants') = 'array'
                   then p.envelope -> 'payload' -> 'tenants'
                 else '[]'::jsonb
               end
             ) as tenant
            where exists (
              select 1
                from jsonb_array_elements(
                  case
                    when jsonb_typeof(tenant -> 'workers') = 'array'
                      then tenant -> 'workers'
                    else '[]'::jsonb
                  end
                ) as worker
               where worker -> 'activeVersion' ->> 'artifactDigest' = b.digest
            )
         )
      )`
}

/**
 * Keep each worker's active version plus its newest `keepPerWorker` non-active
 * rows. A version targeted by a publication that has not reached a terminal
 * ack is never deleted even when it falls outside the window, so an in-flight
 * cell apply can still resolve it. Protected rows are excluded from the ranking
 * itself: otherwise a worker with more protected versions than the batch size
 * would fill every pass and starve older deletable rows. The DELETE repeats the
 * checks because activation and retention can race; the row lock makes the
 * survivor the transaction that commits first.
 */
export async function pruneVersions(
  pool: Pool,
  keepPerWorker: number,
  opts: BatchedDeleteOptions = {}
): Promise<BatchedDeleteResult> {
  if (keepPerWorker <= 0) return { deleted: 0, truncated: false }
  return deleteBatched(
    pool,
    (limit) => ({
      text: `delete from plane_versions v
        where v.version_id in (
          select version_id from (
            select v.version_id,
                   row_number() over (
                     partition by v.worker_id
                     order by v.created_at desc, v.version_id desc
                   ) as rn
              from plane_versions v
             where not exists (
                 select 1 from plane_workers w
                  where w.id = v.worker_id and w.active_version_id = v.version_id
               )
               and not exists (
                 select 1 from plane_publications p
                  where p.version_id = v.version_id
                    and p.ack_status not in ('APPLIED','REJECTED')
               )
          ) ranked
           where ranked.rn > $1
           order by ranked.version_id
           limit $2
        )
          and not exists (
            select 1 from plane_workers w
             where w.id = v.worker_id and w.active_version_id = v.version_id
          )
          and not exists (
            select 1 from plane_publications p
             where p.version_id = v.version_id
               and p.ack_status not in ('APPLIED','REJECTED')
          )`,
      values: [keepPerWorker, limit],
    }),
    opts
  )
}

async function deleteBundleObject(
  pool: Pool,
  store: BundleStore,
  digest: string,
  retentionDays: number
): Promise<boolean> {
  const client = await pool.connect()
  try {
    // Serializes with version admission and bundle registration, which take
    // the same key (see store.registerBundleObject and workerVersionLocks.ts).
    await client.query('select pg_advisory_lock(hashtextextended($1,0))', [BUNDLE_MUTATION_LOCK])
    const res = await client.query(
      `delete from plane_bundle_objects b
        where b.digest = $1 and ${unreferencedBundlePredicate('$2')}`,
      [digest, retentionDays]
    )
    if ((res.rowCount ?? 0) !== 1) return false
    // The bytes are going away, so every team's claim on them is released in
    // the same locked section: quota accounting tracks bytes still stored,
    // not digests a team once deployed.
    await client.query('delete from plane_team_bundles where digest=$1', [digest])
    // Registry first, bytes second: an interrupted byte delete can leave an
    // orphan file, but a surviving registry row can never point at missing
    // bytes. A backend without delete keeps orphan bytes (the port permits
    // that); a corrupt digest cannot name a file, so only the row is dropped.
    if (store.delete && /^[0-9a-f]{64}$/.test(digest)) {
      await store.delete(bundleKeyFor(digest))
    }
    return true
  } finally {
    await client
      .query('select pg_advisory_unlock(hashtextextended($1,0))', [BUNDLE_MUTATION_LOCK])
      .catch(() => undefined)
    client.release()
  }
}

/**
 * Best-effort byte cleanup for a deploy that stored bundle bytes and then
 * failed before its transaction committed. The registry row rolls back with
 * that transaction, so the digest is collectable exactly while no committed
 * registry row or version names it. Publications need no separate probe:
 * every publication that names a digest keeps the registry row alive under
 * the sweep's live-set rule, so the row exists whenever a publication does.
 * The plane-bundles lock serializes the check+delete with in-flight
 * same-digest deploys. Registration-first deploys either hold the lock here
 * (their row is committed before cleanup re-checks) or rewrite the bytes with
 * their own unconditional put afterwards; byte-first uploads re-probe and
 * repair the bytes under the same lock before committing registration.
 */
export async function deleteFailedDeployBytes(
  pool: Pool,
  store: BundleStore,
  digest: string
): Promise<boolean> {
  if (!store.delete || !/^[0-9a-f]{64}$/.test(digest)) return false
  const client = await pool.connect()
  try {
    // Serializes with bundle registration, version admission and the
    // retention sweep, which all take the same key.
    await client.query('select pg_advisory_lock(hashtextextended($1,0))', [BUNDLE_MUTATION_LOCK])
    const { rows } = await client.query(
      `select exists(select 1 from plane_bundle_objects b where b.digest=$1)
           or exists(select 1 from plane_versions v where v.bundle_sha256=$1)
         as referenced`,
      [digest]
    )
    if ((rows[0] as { referenced?: unknown } | undefined)?.referenced !== false) return false
    await store.delete(bundleKeyFor(digest))
    return true
  } finally {
    await client
      .query('select pg_advisory_unlock(hashtextextended($1,0))', [BUNDLE_MUTATION_LOCK])
      .catch(() => undefined)
    client.release()
  }
}

/**
 * GC registry rows and backing bytes whose last reference disappeared. The
 * grace window keeps a just-uploaded-but-not-yet-deployed bundle (failed
 * deploy, retry) from being reclaimed in the same pass.
 */
export async function pruneBundleObjects(
  pool: Pool,
  store: BundleStore,
  retentionDays: number,
  opts: BatchedDeleteOptions = {}
): Promise<BatchedDeleteResult> {
  if (retentionDays <= 0) return { deleted: 0, truncated: false }
  const { deadline, now } = resolveBatchedDeleteOptions(opts)
  let deleted = 0
  for (;;) {
    const { rows } = await pool.query<{ digest: string }>(
      `select b.digest from plane_bundle_objects b
        where ${unreferencedBundlePredicate('$1')}
        order by b.last_referenced_at, b.digest
        limit $2`,
      [retentionDays, BUNDLE_OBJECT_BATCH]
    )
    if (rows.length === 0) break
    for (const row of rows) {
      if (await deleteBundleObject(pool, store, row.digest, retentionDays)) deleted++
      // A single large batch can already exceed the budget; check per object so
      // a slow backend cannot make one sweep unbounded.
      if (now() >= deadline) return { deleted, truncated: true }
    }
    if (rows.length < BUNDLE_OBJECT_BATCH) break
    if (now() >= deadline) return { deleted, truncated: true }
  }
  return { deleted, truncated: false }
}

export async function pruneVersionHistory(
  pool: Pool,
  store: BundleStore | undefined,
  cfg: { keepPerWorker: number; retentionDays: number },
  opts: BatchedDeleteOptions = {}
): Promise<BundleRetentionReport> {
  const versions = await pruneVersions(pool, cfg.keepPerWorker, opts)
  // Without a BundleStore the sweep can still drop dead version rows, but it
  // must not delete registry rows it cannot also remove bytes for.
  const objects = store
    ? await pruneBundleObjects(pool, store, cfg.retentionDays, opts)
    : { deleted: 0, truncated: false }
  return {
    versionsDeleted: versions.deleted,
    bundleObjectsDeleted: objects.deleted,
    versionsTruncated: versions.truncated,
    bundleObjectsTruncated: objects.truncated,
  }
}
