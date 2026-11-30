/** GC for uploaded asset manifests/objects. A manifest is live while any
 * retained publication or retained version references it; objects are live
 * while any remaining manifest for the same team lists them. Both wait for
 * the retention window. Deletion rechecks references under the same team
 * advisory lock used by uploads, version creation and activation. */
import type { Pool, PoolClient } from 'pg'
import type { AssetStore } from './assetStore.js'

export interface AssetRetentionReport {
  manifestsDeleted: number
  objectsDeleted: number
}

const BATCH = 500

const refKey = (team: string, digest: string): string => `${team}\n${digest}`

function manifestReferenceRows(
  includeteamId?: string,
  includeDigest?: string
): {
  text: string
  values: string[]
} {
  const filter = includeteamId !== undefined && includeDigest !== undefined
  return {
    text: `select distinct team_id, digest from (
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
         where binding->>'type'='assets' and binding->>'manifestDigest' is not null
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
    values: filter ? [includeteamId!, includeDigest!] : [],
  }
}

async function referencedManifests(pool: Pool): Promise<Set<string>> {
  const query = manifestReferenceRows()
  const { rows } = await pool.query(query.text, query.values)
  return new Set(
    (rows as { team_id?: string; digest?: string }[]).flatMap((row) =>
      row.team_id && row.digest ? [refKey(row.team_id, row.digest)] : []
    )
  )
}

async function manifestIsReferenced(
  client: PoolClient,
  team: string,
  digest: string
): Promise<boolean> {
  const query = manifestReferenceRows(team, digest)
  const { rowCount } = await client.query(`${query.text} limit 1`, query.values)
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
      row.team_id && row.digest ? [refKey(row.team_id, row.digest)] : []
    )
  )
}

async function objectIsReferenced(
  client: PoolClient,
  team: string,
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
    [team, digest]
  )
  return (rowCount ?? 0) > 0
}

async function withTeamAssetLock<T>(
  pool: Pool,
  team: string,
  fn: (client: PoolClient) => Promise<T>
): Promise<T> {
  const client = await pool.connect()
  const key = `plane-assets:${team}`
  try {
    await client.query('select pg_advisory_lock(hashtextextended($1, 0))', [key])
    return await fn(client)
  } finally {
    await client
      .query('select pg_advisory_unlock(hashtextextended($1, 0))', [key])
      .catch(() => undefined)
    client.release()
  }
}

export async function pruneAssets(
  pool: Pool,
  assets: AssetStore,
  retentionDays: number
): Promise<AssetRetentionReport> {
  if (retentionDays <= 0) return { manifestsDeleted: 0, objectsDeleted: 0 }
  const liveManifests = await referencedManifests(pool)
  let manifestsDeleted = 0
  for (;;) {
    const { rows } = await pool.query(
      `select team_id, digest, objects from plane_asset_manifests
        where created_at < now() - ($1::int * interval '1 day')
        order by created_at limit $2`,
      [retentionDays, BATCH]
    )
    const expired = (rows as { team_id: string; digest: string; objects: unknown }[]).filter(
      (row) => !liveManifests.has(refKey(row.team_id, row.digest))
    )
    if (expired.length === 0) break
    for (const row of expired) {
      await withTeamAssetLock(pool, row.team_id, async (client) => {
        if (await manifestIsReferenced(client, row.team_id, row.digest)) return
        // A corrupt stored digest can't name a file — drop only the row, and
        // never let assertDigest abort the whole sweep.
        if (/^[0-9a-f]{64}$/.test(row.digest)) {
          await assets.deleteManifest(row.team_id, row.digest)
        }
        await client.query('delete from plane_asset_manifests where team_id=$1 and digest=$2', [
          row.team_id,
          row.digest,
        ])
        manifestsDeleted++
      })
    }
    if (rows.length < BATCH) break
  }

  const liveObjects = await referencedObjects(pool)
  let objectsDeleted = 0
  for (;;) {
    const { rows } = await pool.query(
      `select team_id, digest from plane_asset_objects
        where created_at < now() - ($1::int * interval '1 day')
        order by created_at limit $2`,
      [retentionDays, BATCH]
    )
    const expired = (rows as { team_id: string; digest: string }[]).filter(
      (row) => !liveObjects.has(refKey(row.team_id, row.digest))
    )
    if (expired.length === 0) break
    for (const row of expired) {
      await withTeamAssetLock(pool, row.team_id, async (client) => {
        if (await objectIsReferenced(client, row.team_id, row.digest)) return
        if (/^[0-9a-f]{64}$/.test(row.digest)) {
          await assets.deleteObject(row.team_id, row.digest)
        }
        await client.query('delete from plane_asset_objects where team_id=$1 and digest=$2', [
          row.team_id,
          row.digest,
        ])
        objectsDeleted++
      })
    }
    if (rows.length < BATCH) break
  }
  return { manifestsDeleted, objectsDeleted }
}
