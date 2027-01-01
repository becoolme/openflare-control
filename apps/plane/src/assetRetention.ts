/** GC for uploaded asset manifests/objects. A manifest is live while any
 * retained publication or retained version references it; objects are live
 * while any remaining manifest for the same team lists them. Both wait for
 * the retention window unless a fresher upload, manifest claim, or
 * publication use has pinned the row through `last_referenced_at`. Deletion
 * rechecks references under the same team advisory lock used by uploads,
 * version creation and activation, and the row delete itself carries the
 * pin timestamp in its predicate so even a non-cooperating publication race
 * is fail-closed. */
import type { Pool, PoolClient } from 'pg'
import type { AssetStore, AssetStoreFile } from './assetStore.js'
import { sqlFragment } from './sqlFragment.js'

export interface AssetRetentionReport {
  manifestsDeleted: number
  objectsDeleted: number
  /** Store files with no metadata row, including bytes orphaned by an
   * upload crash/rollback and stale temporary write files. */
  orphanedManifestFilesDeleted: number
  orphanedObjectFilesDeleted: number
}

const BATCH = 500

const assetRefKey = (teamId: string, digest: string): string => `${teamId}\0${digest}`

function manifestReferenceRows(
  includeTeamId?: string,
  includeDigest?: string
): {
  text: string
  values: string[]
} {
  const filter = includeTeamId !== undefined && includeDigest !== undefined
  // Retained publications record their asset references at publish time, so
  // the live set no longer costs one envelope expansion per row. Rows written
  // before that index existed (`assets_indexed=false`) still fall back to the
  // stored envelope; the publish path and the schema backfill both flip the
  // flag, so this branch is empty on a current plane.
  const bySideTable = filter ? 'where pa.team_id=$1 and pa.digest=$2' : ''
  const byEnvelope = filter ? "and tenant->>'tenantId'=$1 and binding->>'manifestDigest'=$2" : ''
  return {
    text: `select distinct team_id, digest from (
        select pa.team_id, pa.digest
          from plane_publication_assets pa
          ${bySideTable}
        union all
        select tenant->>'tenantId' as team_id, binding->>'manifestDigest' as digest
          from plane_publications p,
               jsonb_array_elements(
                 case when jsonb_typeof(p.envelope->'payload'->'tenants')='array'
                   then p.envelope->'payload'->'tenants' else '[]'::jsonb end
               ) tenant,
               jsonb_array_elements(
                 case when jsonb_typeof(tenant->'workers')='array'
                   then tenant->'workers' else '[]'::jsonb end
               ) worker,
               jsonb_array_elements(
                 case when jsonb_typeof(worker->'bindings')='array'
                   then worker->'bindings' else '[]'::jsonb end
               ) binding
         where not p.assets_indexed
           and binding->>'type'='assets' and binding->>'manifestDigest' is not null
           ${byEnvelope}
        union all
        select w.team_id as team_id, binding->>'resourceId' as digest
          from plane_workers w
          join plane_versions v on v.worker_id=w.id,
               jsonb_array_elements(
                 case when jsonb_typeof(v.row->'bindings')='array'
                   then v.row->'bindings' else '[]'::jsonb end
               ) binding
         where binding->>'type'='ASSETS' and binding->>'resourceId' is not null
      ) referenced
      ${filter ? 'where team_id=$1 and digest=$2' : ''}`,
    values: filter ? [includeTeamId!, includeDigest!] : [],
  }
}

async function referencedManifests(pool: Pool): Promise<Set<string>> {
  const query = manifestReferenceRows()
  const { rows } = await pool.query(query.text, query.values)
  return new Set(
    (rows as { team_id?: string; digest?: string }[]).flatMap((row) =>
      row.team_id && row.digest ? [assetRefKey(row.team_id, row.digest)] : []
    )
  )
}

async function manifestIsReferenced(
  client: PoolClient,
  teamId: string,
  digest: string
): Promise<boolean> {
  const query = manifestReferenceRows(teamId, digest)
  const { rowCount } = await client.query(`${sqlFragment(query.text)} limit 1`, query.values)
  return (rowCount ?? 0) > 0
}

async function referencedObjects(pool: Pool): Promise<Set<string>> {
  const { rows } = await pool.query(
    `select distinct m.team_id, object->>'digest' as digest
       from plane_asset_manifests m,
            jsonb_array_elements(
              case when jsonb_typeof(m.objects)='array' then m.objects else '[]'::jsonb end
            ) object
      where object->>'digest' is not null`
  )
  return new Set(
    (rows as { team_id?: string; digest?: string }[]).flatMap((row) =>
      row.team_id && row.digest ? [assetRefKey(row.team_id, row.digest)] : []
    )
  )
}

async function objectIsReferenced(
  client: PoolClient,
  teamId: string,
  digest: string
): Promise<boolean> {
  const { rowCount } = await client.query(
    `select 1
       from plane_asset_manifests m,
            jsonb_array_elements(
              case when jsonb_typeof(m.objects)='array' then m.objects else '[]'::jsonb end
            ) object
      where m.team_id=$1 and object->>'digest'=$2
      limit 1`,
    [teamId, digest]
  )
  return (rowCount ?? 0) > 0
}

/** Asset uploads and claims use the transaction-scoped `hashtext` lock key
 * `plane-assets:<team>` (see admin/assets.ts and store.ts). Retention uses
 * the session-scoped form of exactly that lock while it rechecks and deletes. */
async function withTeamAssetLock<T>(
  pool: Pool,
  teamId: string,
  fn: (client: PoolClient) => Promise<T>
): Promise<T> {
  const client = await pool.connect()
  const key = `plane-assets:${teamId}`
  try {
    await client.query('select pg_advisory_lock(hashtext($1))', [key])
    return await fn(client)
  } finally {
    await client.query('select pg_advisory_unlock(hashtext($1))', [key]).catch(() => undefined)
    client.release()
  }
}

/**
 * Delete one expired metadata row first, then remove its bytes. The pin
 * timestamp is part of the DELETE predicate: when a concurrent publication or
 * manifest claim updates that timestamp, PostgreSQL blocks this DELETE on the
 * row lock and then re-evaluates the predicate against the newest row version.
 * A concurrent first use therefore either wins before deletion (rowCount 0) or
 * loses after the row is already gone (its pin update affects no row and the
 * publication rolls back). Bytes are deleted only after the metadata commit;
 * an interrupted byte delete can orphan a file, but can never make a live row
 * point at missing bytes.
 */
async function deleteExpiredRow(
  client: PoolClient,
  table: 'plane_asset_manifests' | 'plane_asset_objects',
  teamId: string,
  digest: string,
  retentionDays: number
): Promise<boolean> {
  try {
    await client.query('begin')
    const result = await client.query(
      `delete from ${sqlFragment(table)}
        where team_id=$1 and digest=$2
          and created_at < now() - ($3::int * interval '1 day')
          and (last_referenced_at is null
            or last_referenced_at < now() - ($3::int * interval '1 day'))`,
      [teamId, digest, retentionDays]
    )
    await client.query('commit')
    return (result.rowCount ?? 0) === 1
  } catch (error) {
    await client.query('rollback').catch(() => {})
    throw error
  }
}

const ORPHAN_FILE_QUERY_BATCH = 500
const ORPHAN_FILE_DELETE_CONCURRENCY = 16
/** Orphan bytes are not live data, so they use a fixed grace window even
 * when row retention is disabled or configured much longer. One day is far
 * beyond any sane upload transaction while still bounding rollback/crash
 * leaks and stale temporary write files. */
const ORPHANED_ASSET_FILE_GRACE_MS = 24 * 60 * 60 * 1000

function chunks<T>(values: readonly T[], size: number): T[][] {
  const out: T[][] = []
  for (let index = 0; index < values.length; index += size)
    out.push(values.slice(index, index + size))
  return out
}

/**
 * Reclaim store files whose metadata row is absent. Row-based retention can
 * never see these bytes: an upload writes content-addressed bytes outside the
 * database transaction and can crash or roll back before the row commits.
 * The team advisory lock orders the existence recheck with upload/claim
 * completion, while the fixed one-day age gate keeps bytes written just before
 * their transaction starts safe. Non-canonical temporary files have no
 * possible row and are collected after the same grace window.
 */
export async function pruneOrphanedAssetFiles(
  pool: Pool,
  assets: AssetStore
): Promise<{ manifests: number; objects: number }> {
  const cutoff = Date.now() - ORPHANED_ASSET_FILE_GRACE_MS
  const expired = (await assets.listFiles()).filter((file) => file.modifiedAt.getTime() < cutoff)
  const byTeam = new Map<string, AssetStoreFile[]>()
  for (const file of expired) {
    const teamFiles = byTeam.get(file.teamId) ?? []
    teamFiles.push(file)
    byTeam.set(file.teamId, teamFiles)
  }
  let manifests = 0
  let objects = 0
  for (const [teamId, teamFiles] of byTeam) {
    // Reclaim the lock per bounded batch rather than for a team's whole
    // backlog. Each recheck+delete batch stays atomic against uploads, while
    // a slow object store cannot head-of-line block that team's uploads for
    // an unbounded number of orphaned files.
    for (const batch of chunks(teamFiles, ORPHAN_FILE_QUERY_BATCH)) {
      await withTeamAssetLock(pool, teamId, async (client) => {
        const live = new Set<string>()
        for (const kind of ['manifests', 'objects'] as const) {
          const digests = [
            ...new Set(
              batch
                .filter((file) => file.kind === kind && file.digest !== null)
                .map((file) => file.digest!)
            ),
          ]
          if (digests.length === 0) continue
          const table = kind === 'manifests' ? 'plane_asset_manifests' : 'plane_asset_objects'
          const { rows } = await client.query(
            `select digest from ${sqlFragment(table)} where team_id=$1 and digest = any($2::text[])`,
            [teamId, digests]
          )
          for (const row of rows as { digest: string }[]) live.add(`${kind}:${row.digest}`)
        }
        const unreferenced = batch.filter(
          (file) => file.digest === null || !live.has(`${file.kind}:${file.digest}`)
        )
        // Delete bounded parallel slices. Hundreds of sequential slow object
        // store calls would otherwise hold the team upload lock for minutes;
        // allSettled still waits for a started slice before an error can
        // release that lock.
        for (const slice of chunks(unreferenced, ORPHAN_FILE_DELETE_CONCURRENCY)) {
          const results = await Promise.allSettled(
            slice.map(async (file) => {
              await assets.deleteFile(file.teamId, file.kind, file.key)
              return file
            })
          )
          for (const result of results) {
            if (result.status !== 'fulfilled') continue
            if (result.value.kind === 'manifests') manifests++
            else objects++
          }
          const failed = results.find((result) => result.status === 'rejected')
          if (failed) throw (failed as PromiseRejectedResult).reason
        }
      })
    }
  }
  return { manifests, objects }
}

export async function pruneAssets(
  pool: Pool,
  assets: AssetStore,
  retentionDays: number
): Promise<AssetRetentionReport> {
  if (retentionDays <= 0) {
    // A zero row-retention window means "keep live metadata forever", not
    // "keep bytes no row can ever address". The orphan sweep has its own
    // fixed grace window and still runs.
    const orphaned = await pruneOrphanedAssetFiles(pool, assets)
    return {
      manifestsDeleted: 0,
      objectsDeleted: 0,
      orphanedManifestFilesDeleted: orphaned.manifests,
      orphanedObjectFilesDeleted: orphaned.objects,
    }
  }
  const liveManifests = await referencedManifests(pool)
  let manifestsDeleted = 0
  // Keyset-scan expiring rows once. Referenced rows stay behind forever, so
  // restarting at the oldest row after every batch would let 500 live rows
  // starve every later dead row; deletions cannot invalidate a keyset cursor
  // because the ordering columns are immutable.
  let manifestCursor: [unknown, string, string] = [null, '', '']
  for (;;) {
    const { rows } = await pool.query(
      `select team_id, digest, created_at from plane_asset_manifests
        where created_at < now() - ($1::int * interval '1 day')
          and (last_referenced_at is null
            or last_referenced_at < now() - ($1::int * interval '1 day'))
          and ($2::timestamptz is null
            or (created_at, team_id, digest) > ($2::timestamptz,$3::text,$4::text))
        order by created_at, team_id, digest limit $5`,
      [retentionDays, ...manifestCursor, BATCH]
    )
    if (rows.length === 0) break
    const typed = rows as { team_id: string; digest: string; created_at: unknown }[]
    const last = typed[typed.length - 1]!
    manifestCursor = [last.created_at, last.team_id, last.digest]
    const expired = typed.filter((row) => !liveManifests.has(assetRefKey(row.team_id, row.digest)))
    for (const row of expired) {
      await withTeamAssetLock(pool, row.team_id, async (client) => {
        if (await manifestIsReferenced(client, row.team_id, row.digest)) return
        if (
          !(await deleteExpiredRow(
            client,
            'plane_asset_manifests',
            row.team_id,
            row.digest,
            retentionDays
          ))
        ) {
          return
        }
        // A corrupt stored digest can't name a file — drop only the row, and
        // never let assertDigest abort the whole sweep.
        if (/^[0-9a-f]{64}$/.test(row.digest)) {
          await assets.deleteManifest(row.team_id, row.digest)
        }
        manifestsDeleted++
      })
    }
    if (rows.length < BATCH) break
  }

  const liveObjects = await referencedObjects(pool)
  let objectsDeleted = 0
  let objectCursor: [unknown, string, string] = [null, '', '']
  for (;;) {
    const { rows } = await pool.query(
      `select team_id, digest, created_at from plane_asset_objects
        where created_at < now() - ($1::int * interval '1 day')
          and (last_referenced_at is null
            or last_referenced_at < now() - ($1::int * interval '1 day'))
          and ($2::timestamptz is null
            or (created_at, team_id, digest) > ($2::timestamptz,$3::text,$4::text))
        order by created_at, team_id, digest limit $5`,
      [retentionDays, ...objectCursor, BATCH]
    )
    if (rows.length === 0) break
    const typed = rows as { team_id: string; digest: string; created_at: unknown }[]
    const last = typed[typed.length - 1]!
    objectCursor = [last.created_at, last.team_id, last.digest]
    const expired = typed.filter((row) => !liveObjects.has(assetRefKey(row.team_id, row.digest)))
    for (const row of expired) {
      await withTeamAssetLock(pool, row.team_id, async (client) => {
        if (await objectIsReferenced(client, row.team_id, row.digest)) return
        if (
          !(await deleteExpiredRow(
            client,
            'plane_asset_objects',
            row.team_id,
            row.digest,
            retentionDays
          ))
        ) {
          return
        }
        if (/^[0-9a-f]{64}$/.test(row.digest)) {
          await assets.deleteObject(row.team_id, row.digest)
        }
        objectsDeleted++
      })
    }
    if (rows.length < BATCH) break
  }
  const orphaned = await pruneOrphanedAssetFiles(pool, assets)
  return {
    manifestsDeleted,
    objectsDeleted,
    orphanedManifestFilesDeleted: orphaned.manifests,
    orphanedObjectFilesDeleted: orphaned.objects,
  }
}
