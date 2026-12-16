import { createHash } from 'node:crypto'
import type { Context, Hono } from 'hono'
import { z } from 'zod'
import { OfControlError } from 'openflare-control'
import { type AdminDeps, parse, readBody, teamId, validationIssueDetail } from './context.js'

const digest = z.string().regex(/^[0-9a-f]{64}$/)
export { digest as assetDigest }
export const PLANE_ASSET_OBJECT_MAX = 8 * 1024 * 1024
export const PLANE_ASSET_FILES_MAX = 8192
export const PLANE_TEAM_ASSET_QUOTA = 512 * 1024 * 1024
const assetPath = z
  .string()
  .min(1)
  .max(2048)
  .refine((value) => {
    if (!value.startsWith('/')) return false
    let decoded: string
    try {
      decoded = decodeURIComponent(value)
    } catch {
      return false
    }
    if (decoded.includes('\\') || decoded.includes('\0')) return false
    const segments = decoded.split('/')
    return segments[0] === '' && segments.slice(1).every((s) => s && s !== '.' && s !== '..')
  })
const htmlHandling = z.enum([
  'auto-trailing-slash',
  'force-trailing-slash',
  'drop-trailing-slash',
  'none',
])
const notFoundHandling = z.enum(['none', '404-page', 'single-page-application'])
export const assetManifestDocument = z
  .object({
    schemaVersion: z.literal(1),
    htmlHandling: htmlHandling.optional(),
    notFoundHandling: notFoundHandling.optional(),
    files: z
      .array(
        z
          .object({
            path: assetPath,
            sha256: digest,
            size: z.number().int().min(0).max(PLANE_ASSET_OBJECT_MAX),
            mime: z.string().regex(/^[\x20-\x7E]{1,128}$/),
          })
          .strict()
      )
      .max(PLANE_ASSET_FILES_MAX),
  })
  .strict()

export type PlaneAssetManifest = z.output<typeof assetManifestDocument>

const sha = (bytes: Uint8Array): string => createHash('sha256').update(bytes).digest('hex')

/** Parse and schema-validate an asset manifest at the plane boundary. */
export function parsePlaneAssetManifest(bytes: Uint8Array): PlaneAssetManifest {
  let parsed: unknown
  try {
    parsed = JSON.parse(Buffer.from(bytes).toString('utf8'))
  } catch {
    throw new OfControlError(400, 'Invalid asset manifest JSON')
  }
  const body = assetManifestDocument.safeParse(parsed)
  if (!body.success) {
    throw new OfControlError(
      400,
      `Invalid asset manifest: ${validationIssueDetail(body.error.issues[0])}`
    )
  }
  return body.data
}

async function withTeamAssetSessionLock<T>(
  deps: AdminDeps,
  team: string,
  fn: (client: {
    query: (text: string, values?: unknown[]) => Promise<{ rowCount: number | null }>
  }) => Promise<T>
): Promise<T> {
  const client = await deps.pool.connect()
  const key = `plane-assets:${team}`
  try {
    await client.query('select pg_advisory_lock(hashtext($1))', [key])
    return await fn(client)
  } finally {
    await client.query('select pg_advisory_unlock(hashtext($1))', [key]).catch(() => undefined)
    client.release()
  }
}

/** Delete object bytes only while no committed metadata row claims them. The
 * team lock makes the row recheck atomic with competing upload/claim commits;
 * a competitor that is still uploading rewrites the content-addressed bytes
 * inside its own locked section if this cleanup wins the race. */
export async function deleteUnclaimedPlaneAssetObject(
  deps: AdminDeps,
  team: string,
  digest: string
): Promise<void> {
  const store = deps.assetStore
  if (!store) return
  await withTeamAssetSessionLock(deps, team, async (client) => {
    const claimed = await client.query(
      'select 1 from plane_asset_objects where team_id=$1 and digest=$2',
      [team, digest]
    )
    if (!claimed.rowCount) await store.deleteObject(team, digest)
  })
}

/** Manifest-byte cleanup counterpart to deleteUnclaimedPlaneAssetObject. */
export async function deleteUnclaimedPlaneAssetManifest(
  deps: AdminDeps,
  team: string,
  digest: string
): Promise<void> {
  const store = deps.assetStore
  if (!store) return
  await withTeamAssetSessionLock(deps, team, async (client) => {
    const claimed = await client.query(
      'select 1 from plane_asset_manifests where team_id=$1 and digest=$2',
      [team, digest]
    )
    if (!claimed.rowCount) await store.deleteManifest(team, digest)
  })
}

/**
 * Store one content-addressed asset object under the team's quota. This is the
 * admin upload path's exact implementation, exported so the scoped git-runner
 * artifact endpoint cannot drift into a second validation policy.
 */
export async function uploadPlaneAssetObject(
  deps: AdminDeps,
  team: string,
  d: string,
  bytes: Uint8Array
): Promise<void> {
  const store = deps.assetStore
  if (!store) throw new OfControlError(501, 'Asset store is not configured')
  if (sha(bytes) !== d) throw new OfControlError(400, 'Object digest mismatch')
  // Bytes are content-addressed and the write is idempotent, so write them
  // before opening the row transaction or holding a pooled connection. A crash
  // can orphan them, which the retention file sweep reclaims. Once the team
  // lock is held, re-probe and rewrite if retention or a failed competitor
  // cleanup removed the bytes in the gap.
  try {
    await store.putObject(team, d, bytes)
  } catch (error) {
    try {
      await deleteUnclaimedPlaneAssetObject(deps, team, d)
    } catch (cleanupError) {
      console.warn('asset object cleanup failed', cleanupError)
    }
    throw error
  }
  try {
    const client = await deps.pool.connect()
    try {
      await client.query('begin')
      await client.query('select pg_advisory_xact_lock(hashtext($1))', [`plane-assets:${team}`])
      const used = await client.query(
        `select coalesce(sum(bytes),0)::bigint as n
           from plane_asset_objects where team_id=$1 and digest<>$2`,
        [team, d]
      )
      if (Number(used.rows[0]?.n ?? 0) + bytes.byteLength > PLANE_TEAM_ASSET_QUOTA) {
        throw new OfControlError(409, 'Asset quota exceeded')
      }
      await client.query(
        `insert into plane_asset_objects (team_id, digest, bytes, last_referenced_at)
         values ($1,$2,$3,now())
         on conflict (team_id, digest) do update set
           bytes=excluded.bytes,
           last_referenced_at=now()`,
        [team, d, bytes.byteLength]
      )
      if (!(await store.hasObject(team, d))) await store.putObject(team, d, bytes)
      await client.query('commit')
    } catch (error) {
      await client.query('rollback').catch(() => undefined)
      throw error
    } finally {
      client.release()
    }
  } catch (error) {
    // The row client is already back in the pool here. The guarded recheck
    // needs a second connection, and taking it while the first is still
    // checked out can deadlock a size-one (or saturated) pool.
    try {
      await deleteUnclaimedPlaneAssetObject(deps, team, d)
    } catch (cleanupError) {
      console.warn('asset object cleanup failed', cleanupError)
    }
    throw error
  }
}

/**
 * Validate/store a manifest and claim its object set against the team quota.
 * The caller supplies the worker on whose behalf the upload occurs; the store
 * interface keeps that attribution even though objects remain team-scoped.
 */
export async function uploadPlaneAssetManifest(
  deps: AdminDeps,
  team: string,
  workerId: string,
  d: string,
  bytes: Uint8Array
): Promise<{ files: number }> {
  const store = deps.assetStore
  if (!store) throw new OfControlError(501, 'Asset store is not configured')
  if (sha(bytes) !== d) throw new OfControlError(400, 'Manifest digest mismatch')
  const body = parsePlaneAssetManifest(bytes)
  // Validate the closure before entering the per-team claim lock. Deletion is
  // still safe in the gap: object retention removes the metadata row before
  // the bytes, and the batched pin update inside the claim fails when that row
  // is gone (or pins it first and makes retention re-evaluate). The batch
  // store probe keeps a maximum-size manifest off the lock instead of doing
  // thousands of sequential round-trips inside it.
  const expectedSizes = new Map<string, number>()
  for (const file of body.files) {
    const previous = expectedSizes.get(file.sha256)
    if (previous !== undefined && previous !== file.size) {
      throw new OfControlError(400, `Asset object size mismatch: ${file.sha256}`)
    }
    expectedSizes.set(file.sha256, file.size)
  }
  const storedSizes = await store.statObjects(team, [...expectedSizes.keys()])
  for (const [objectDigest, expectedSize] of expectedSizes) {
    const stored = storedSizes.get(objectDigest)
    if (stored === null || stored === undefined) {
      throw new OfControlError(400, `Asset object is not uploaded: ${objectDigest}`)
    }
    if (stored !== expectedSize) {
      throw new OfControlError(400, `Asset object size mismatch: ${objectDigest}`)
    }
  }
  await store.putManifest(team, d, bytes)
  try {
    await deps.store.claimAssetsManifest({
      digest: d,
      teamId: team,
      workerId,
      objects: body.files.map((file) => ({ digest: file.sha256, bytes: file.size })),
      totalBytes: body.files.reduce((sum, file) => sum + file.size, 0),
      quotaBytes: PLANE_TEAM_ASSET_QUOTA,
      persistManifest: () => store.putManifest(team, d, bytes),
    })
  } catch (error) {
    try {
      await deleteUnclaimedPlaneAssetManifest(deps, team, d)
    } catch (cleanupError) {
      console.warn('asset manifest cleanup failed', cleanupError)
    }
    throw error
  }
  return { files: body.files.length }
}

export function registerAssets(app: Hono, deps: AdminDeps): void {
  const base = '/api/v1/cells/:cellId/teams/:teamId/assets'

  const requireTeam = async (c: {
    req: { param: (key: string) => string }
  }): Promise<{ cell: string; team: string; workerId: string }> => {
    const cell = c.req.param('cellId')
    const team = c.req.param('teamId')
    parse(teamId, team)
    const [worker] = (
      await deps.pool.query(
        'select id from plane_workers where cluster_id=$1 and team_id=$2 order by id limit 1',
        [cell, team]
      )
    ).rows as { id: string }[]
    if (!worker) throw new OfControlError(404, 'Team has no worker on this cell')
    return { cell, team, workerId: worker.id }
  }

  // A browser may run on a plain HTTP installation without Web Crypto.
  // Hash uploaded bytes at the plane and attribute the manifest to the actual worker.
  const scoped = '/api/v1/cells/:cellId/teams/:teamId/workers/:name/assets'
  async function workerScope(c: Context) {
    const team = parse(teamId, c.req.param('teamId'))
    const id = team + ':' + c.req.param('name')
    const worker = await deps.pool.query(
      'select 1 from plane_workers where id=$1 and cluster_id=$2',
      [id, c.req.param('cellId')]
    )
    if (!worker.rowCount) throw new OfControlError(404, 'Worker not found')
    return { team, id }
  }
  app.get(`${scoped}/manifests/:digest`, async (c) => {
    const { team } = await workerScope(c)
    const hash = parse(digest, c.req.param('digest'))
    const claimed = await deps.pool.query(
      'select 1 from plane_asset_manifests where team_id=$1 and digest=$2',
      [team, hash]
    )
    if (!claimed.rowCount) throw new OfControlError(404, 'Asset manifest not found')
    if (!deps.assetStore) throw new OfControlError(409, 'Asset store is not configured')
    const bytes = await deps.assetStore.getManifest(team, hash)
    if (!bytes) throw new OfControlError(404, 'Asset manifest not found')
    if (sha(bytes) !== hash) throw new OfControlError(500, 'Stored asset manifest digest mismatch')
    return c.json({ data: parsePlaneAssetManifest(bytes) })
  })
  async function uploadForWorker(c: Context, kind: 'objects' | 'manifests') {
    const { team, id } = await workerScope(c)
    const bytes = new Uint8Array(
      await readBody(c, kind === 'objects' ? PLANE_ASSET_OBJECT_MAX : 1024 * 1024)
    )
    const digest = sha(bytes)
    if (kind === 'objects') {
      await uploadPlaneAssetObject(deps, team, digest, bytes)
      return c.json({ data: { digest, bytes: bytes.length } }, 201)
    }
    const result = await uploadPlaneAssetManifest(deps, team, id, digest, bytes)
    return c.json({ data: { digest, files: result.files } }, 201)
  }
  app.post(`${scoped}/objects`, (c) => uploadForWorker(c, 'objects'))
  app.post(`${scoped}/manifests`, (c) => uploadForWorker(c, 'manifests'))

  app.put(`${base}/objects/:digest`, async (c) => {
    const { team } = await requireTeam(c)
    const d = parse(digest, c.req.param('digest'))
    const bytes = new Uint8Array(await readBody(c, PLANE_ASSET_OBJECT_MAX))
    await uploadPlaneAssetObject(deps, team, d, bytes)
    return c.json({ data: { digest: d, bytes: bytes.byteLength } }, 201)
  })

  app.put(`${base}/manifests/:digest`, async (c) => {
    const { team, workerId } = await requireTeam(c)
    const d = parse(digest, c.req.param('digest'))
    const bytes = new Uint8Array(await readBody(c, 1024 * 1024))
    const result = await uploadPlaneAssetManifest(deps, team, workerId, d, bytes)
    return c.json({ data: { digest: d, files: result.files } }, 201)
  })
}
