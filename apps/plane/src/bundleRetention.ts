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
import type { Pool, PoolClient } from 'pg'
import { type BundleStore, bundleKeyFor } from 'openflare-control'
import {
  deleteBatched,
  resolveBatchedDeleteOptions,
  type BatchedDeleteOptions,
  type BatchedDeleteResult,
} from './retentionBatch.js'
import { logPlaneEvent } from './observability.js'
import { sqlFragment } from './sqlFragment.js'

/** A bundle byte delete may be a remote request; keep the per-lock batch small. */
const BUNDLE_OBJECT_BATCH = 200

export const BUNDLE_MUTATION_LOCK = 'plane-bundles'

export interface BundleRetentionReport {
  versionsDeleted: number
  bundleObjectsDeleted: number
  versionsTruncated: boolean
  bundleObjectsTruncated: boolean
}

/** True while any retained version or publication envelope names the digest.
 * `digestExpression` is interpolated only with fixed SQL fragments (`b.digest`
 * or one parameter placeholder), never with request data. */
function bundleDigestReferencePredicate(digestExpression: string): string {
  return `
    (
      exists (
        select 1 from plane_versions v where v.bundle_sha256 = ${digestExpression}
      )
      or exists (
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
               where worker -> 'activeVersion' ->> 'artifactDigest' = ${digestExpression}
                  or exists (
                    select 1
                      from jsonb_array_elements(
                        case
                          when jsonb_typeof(worker -> 'trafficSplit') = 'array'
                            then worker -> 'trafficSplit'
                          else '[]'::jsonb
                        end
                      ) as split_member
                     where split_member ->> 'artifactDigest' = ${digestExpression}
                  )
            )
         )
      )
    )`
}

/** Registry rows older than the grace window whose digest no surviving version
 * or publication still names. `daysParam` is the caller's placeholder index. */
function unreferencedBundlePredicate(daysParam: string): string {
  return `
      b.last_referenced_at < now() - (${daysParam}::int * interval '1 day')
  and not ${bundleDigestReferencePredicate('b.digest')}`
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
                 select 1 from plane_workers w
                  where w.id = v.worker_id
                    and w.traffic_split @> jsonb_build_array(jsonb_build_object('versionId', v.version_id))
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
            select 1 from plane_workers w
             where w.id = v.worker_id
               and w.traffic_split @> jsonb_build_array(jsonb_build_object('versionId', v.version_id))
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

/** Take the session form of the bundle mutation lock for one pooled client.
 * Uploads and version admission use the transaction-scoped form of the same
 * key, so this lock serializes retention with them. Keeping the session lock
 * after the database DELETE commits is deliberate: a same-digest reupload
 * cannot interleave with the physical byte delete that follows the commit. */
async function withBundleMutationLock<T>(
  pool: Pool,
  fn: (client: PoolClient) => Promise<T>
): Promise<T> {
  const client = await pool.connect()
  try {
    await client.query('select pg_advisory_lock(hashtextextended($1,0))', [BUNDLE_MUTATION_LOCK])
    return await fn(client)
  } finally {
    let broken: Error | undefined
    try {
      const unlocked = await client.query<{ unlocked: boolean }>(
        'select pg_advisory_unlock(hashtextextended($1,0)) as unlocked',
        [BUNDLE_MUTATION_LOCK]
      )
      if (unlocked.rows[0]?.unlocked !== true) {
        broken = new Error('bundle mutation advisory lock was not held at unlock time')
      }
    } catch (error) {
      // ignore: not swallowed; the unlock error is handed to client.release
      // below, which destroys the connection instead of pooling it.
      broken = error as Error
    }
    // A failed unlock leaves the connection's lock state unknown; discard it
    // rather than returning a session that may still serialize every bundle
    // mutation to the pool.
    client.release(broken)
  }
}

async function bundleDigestState(
  client: PoolClient,
  digest: string
): Promise<{ registered: boolean; referenced: boolean }> {
  const { rows } = await client.query<{ registered: boolean; referenced: boolean }>(
    `select exists(select 1 from plane_bundle_objects b where b.digest=$1) as registered,
            ${sqlFragment(bundleDigestReferencePredicate('$1'))} as referenced`,
    [digest]
  )
  return rows[0] ?? { registered: false, referenced: false }
}

const canDeleteBundleBytes = (store: BundleStore, digest: string): boolean =>
  Boolean(store.delete) && /^[0-9a-f]{64}$/.test(digest)

/** Delete queued bytes before their queue row. A crash between the two leaves
 * the row behind, and the idempotent byte delete simply runs again; reversing
 * the order would lose the only retry record. */
async function deleteQueuedBundleBytes(
  client: PoolClient,
  store: BundleStore,
  digest: string
): Promise<void> {
  if (canDeleteBundleBytes(store, digest)) await store.delete!(bundleKeyFor(digest))
  await client.query('delete from plane_bundle_object_deletions where digest=$1', [digest])
}

/** Byte-delete failures collected across one sweep. A digest the store keeps
 * refusing must not stop the rest of the sweep: every phase restarts at the
 * lowest digest, so aborting on it would starve every later queued delete,
 * orphan reconciliation and retention decision on every pass. The failing
 * digest keeps its queue row as the retry record, and the sweep still fails
 * loudly with the first error once the remaining work is done. */
interface ByteDeleteFailures {
  first: unknown
}

async function deleteQueuedBundleBytesOrRecord(
  client: PoolClient,
  store: BundleStore,
  digest: string,
  failures: ByteDeleteFailures
): Promise<void> {
  try {
    await deleteQueuedBundleBytes(client, store, digest)
  } catch (error) {
    logPlaneEvent('error', 'bundle byte delete failed; kept queued for retry', {
      details: { digest, error: error instanceof Error ? error.message : String(error) },
    })
    failures.first ??= error
  }
}

async function deleteBundleObject(
  pool: Pool,
  store: BundleStore,
  digest: string,
  retentionDays: number,
  failures: ByteDeleteFailures
): Promise<boolean> {
  return withBundleMutationLock(pool, async (client) => {
    let queuedBytes: boolean
    let inTransaction = false
    try {
      await client.query('begin')
      inTransaction = true
      const res = await client.query(
        `delete from plane_bundle_objects b
          where b.digest = $1 and ${sqlFragment(unreferencedBundlePredicate('$2'))}`,
        [digest, retentionDays]
      )
      if ((res.rowCount ?? 0) !== 1) {
        await client.query('rollback')
        inTransaction = false
        return false
      }
      // The registry row and every team's quota claim are one atomic
      // transaction. A failure in either DELETE therefore leaves the old,
      // retryable state intact instead of orphaning a claim the sweep can
      // never find again. The queue row is part of the same commit because
      // the physical byte delete below cannot be rolled back.
      await client.query('delete from plane_team_bundles where digest=$1', [digest])
      queuedBytes = canDeleteBundleBytes(store, digest)
      if (queuedBytes) {
        await client.query(
          `insert into plane_bundle_object_deletions (digest) values ($1)
           on conflict (digest) do nothing`,
          [digest]
        )
      }
      await client.query('commit')
      inTransaction = false
    } catch (error) {
      if (inTransaction) await client.query('rollback').catch(() => undefined)
      throw error
    }
    // Bytes are deleted only after the registry commit: an interrupted byte
    // delete can leave an orphan file, but a surviving registry row can never
    // point at missing bytes. The mutation lock remains held across this
    // external delete, so a concurrent same-digest upload waits and then
    // rewrites/registers the content instead of losing it underneath its
    // committed row. A failure leaves the queued row for a later sweep.
    if (queuedBytes) await deleteQueuedBundleBytesOrRecord(client, store, digest, failures)
    return true
  })
}

/**
 * Best-effort byte cleanup for a deploy that stored bundle bytes and then
 * failed before its transaction committed. The registry row rolls back with
 * that transaction, so the digest is collectable exactly while no committed
 * registry row, version or publication names it. The publication check is
 * deliberate: the inconsistent registry-missing states this module repairs
 * must not make cleanup delete bytes underneath a retained envelope. The
 * plane-bundles lock serializes the check+delete with in-flight same-digest
 * deploys. Registration-first deploys either hold the lock here (their row is
 * committed before cleanup re-checks) or rewrite the bytes with their own
 * unconditional put afterwards; byte-first uploads re-probe and repair the
 * bytes under the same lock before committing registration.
 */
export async function deleteFailedDeployBytes(
  pool: Pool,
  store: BundleStore,
  digest: string
): Promise<boolean> {
  if (!store.delete || !/^[0-9a-f]{64}$/.test(digest)) return false
  const deleteBytes = store.delete.bind(store)
  return withBundleMutationLock(pool, async (client) => {
    // Use the full live-set probe, not only version rows: a pre-atomicity
    // failure can leave the registry missing while a retained publication
    // still authorizes a cell fetch for this digest.
    const { rows } = await client.query(
      `select (
           exists(select 1 from plane_bundle_objects b where b.digest=$1)
           or ${sqlFragment(bundleDigestReferencePredicate('$1'))}
         ) as referenced`,
      [digest]
    )
    if ((rows[0] as { referenced?: unknown } | undefined)?.referenced !== false) return false
    await deleteBytes(bundleKeyFor(digest))
    return true
  })
}

/** Retry byte deletes whose registry/claim rows have already committed their
 * removal. The scan is keyset-ordered by immutable digest: rows protected by a
 * live reference stay in place without starving later queued digests. */
async function retryQueuedBundleObjectDeletes(
  pool: Pool,
  store: BundleStore,
  deadline: number,
  now: () => number,
  failures: ByteDeleteFailures
): Promise<boolean> {
  let after: string | null = null
  for (;;) {
    const values: unknown[] = [BUNDLE_OBJECT_BATCH]
    if (after !== null) values.push(after)
    const result = await pool.query<{ digest: string }>(
      `select d.digest from plane_bundle_object_deletions d
        ${sqlFragment(after === null ? '' : 'where d.digest > $2')}
        order by d.digest
        limit $1`,
      values
    )
    const rows: { digest: string }[] = result.rows
    if (rows.length === 0) break
    for (const row of rows) {
      after = row.digest
      await withBundleMutationLock(pool, async (client) => {
        const state = await bundleDigestState(client, row.digest)
        if (state.registered) {
          // A same-digest upload committed after the failed byte delete. The
          // content-addressed bytes at this key now belong to that registry
          // row, so the stale delete request must be cancelled rather than
          // retried. Ordinary retention can collect the row later if it
          // expires again.
          await client.query('delete from plane_bundle_object_deletions where digest=$1', [
            row.digest,
          ])
          return
        }
        // A live version/publication reference without a registry row is an
        // inconsistent state this sweep cannot repair, but it must never make
        // the bytes disappear underneath that reference. Keep the queue row:
        // once the reference disappears the same entry becomes the retry for
        // the now-unreferenced object.
        if (state.referenced) return
        await deleteQueuedBundleBytesOrRecord(client, store, row.digest, failures)
      })
      if (now() >= deadline) return true
    }
    if (rows.length < BUNDLE_OBJECT_BATCH) break
  }
  return false
}

/** Reconcile claim rows left behind by the pre-atomic retention failure
 * mode: their registry row is already gone, so the ordinary candidate scan
 * can never discover them. Every digest is rechecked under the mutation lock
 * before any claim is released, and a live reference keeps both the claims
 * and the bytes protected. */
async function reconcileOrphanedBundleClaims(
  pool: Pool,
  store: BundleStore,
  deadline: number,
  now: () => number,
  failures: ByteDeleteFailures
): Promise<boolean> {
  let after: string | null = null
  for (;;) {
    const values: unknown[] = [BUNDLE_OBJECT_BATCH]
    if (after !== null) values.push(after)
    const result = await pool.query<{ digest: string }>(
      `select distinct t.digest from plane_team_bundles t
        where not exists (select 1 from plane_bundle_objects b where b.digest = t.digest)
          ${sqlFragment(after === null ? '' : 'and t.digest > $2')}
        order by t.digest
        limit $1`,
      values
    )
    const rows: { digest: string }[] = result.rows
    if (rows.length === 0) break
    for (const row of rows) {
      after = row.digest
      await withBundleMutationLock(pool, async (client) => {
        const state = await bundleDigestState(client, row.digest)
        if (state.registered || state.referenced) return
        let queuedBytes: boolean
        let inTransaction = false
        try {
          await client.query('begin')
          inTransaction = true
          // All teams sharing this digest release their claims in the same
          // transaction that records the byte delete retry. The enqueue is
          // unconditional (not dependent on the DELETE row count): a team
          // deletion racing this reconciliation can remove the claims first,
          // while the unreachable bytes still need their cleanup record.
          await client.query('delete from plane_team_bundles where digest=$1', [row.digest])
          queuedBytes = canDeleteBundleBytes(store, row.digest)
          if (queuedBytes) {
            await client.query(
              `insert into plane_bundle_object_deletions (digest) values ($1)
               on conflict (digest) do nothing`,
              [row.digest]
            )
          }
          await client.query('commit')
          inTransaction = false
        } catch (error) {
          if (inTransaction) await client.query('rollback').catch(() => undefined)
          throw error
        }
        if (queuedBytes) await deleteQueuedBundleBytesOrRecord(client, store, row.digest, failures)
      })
      if (now() >= deadline) return true
    }
    if (rows.length < BUNDLE_OBJECT_BATCH) break
  }
  return false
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
  const failures: ByteDeleteFailures = { first: undefined }
  const result = await sweepBundleObjects(pool, store, retentionDays, opts, failures)
  if (failures.first !== undefined) throw failures.first
  return result
}

async function sweepBundleObjects(
  pool: Pool,
  store: BundleStore,
  retentionDays: number,
  opts: BatchedDeleteOptions,
  failures: ByteDeleteFailures
): Promise<BatchedDeleteResult> {
  const { deadline, now } = resolveBatchedDeleteOptions(opts)
  // Queued byte deletes and claims whose registry row is already gone are
  // repair work, not new retention decisions: the digest is unreachable
  // either way, so they run even when the policy window is disabled.
  let truncated = await retryQueuedBundleObjectDeletes(pool, store, deadline, now, failures)
  // Each phase only starts while the sweep still has budget. Otherwise one
  // backlogged repair queue could make every later phase overrun the caller's
  // deadline on every pass.
  if (!truncated) {
    truncated =
      (await reconcileOrphanedBundleClaims(pool, store, deadline, now, failures)) || truncated
  }
  if (retentionDays <= 0) return { deleted: 0, truncated }
  if (truncated) return { deleted: 0, truncated }
  let deleted = 0
  for (;;) {
    const { rows } = await pool.query<{ digest: string }>(
      `select b.digest from plane_bundle_objects b
        where ${sqlFragment(unreferencedBundlePredicate('$1'))}
        order by b.last_referenced_at, b.digest
        limit $2`,
      [retentionDays, BUNDLE_OBJECT_BATCH]
    )
    if (rows.length === 0) break
    for (const row of rows) {
      if (await deleteBundleObject(pool, store, row.digest, retentionDays, failures)) deleted++
      // A single large batch can already exceed the budget; check per object so
      // a slow backend cannot make one sweep unbounded.
      if (now() >= deadline) return { deleted, truncated: true }
    }
    if (rows.length < BUNDLE_OBJECT_BATCH) break
    if (now() >= deadline) return { deleted, truncated: true }
  }
  return { deleted, truncated }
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
