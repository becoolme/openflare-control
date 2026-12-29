/** Short-lived object store for compressed container build contexts.
 *
 * Upload bytes are plane-private operational state, deliberately separate
 * from static assets and runtime bundles: asset retention must never collect
 * a build context, and a user-controlled path segment must never become an
 * object key. Keys are exactly the server-minted upload id.
 */
import { createHash, randomUUID } from 'node:crypto'
import { createReadStream, createWriteStream } from 'node:fs'
import { link, mkdir, readdir, readFile, rm, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import type { Pool, PoolClient } from 'pg'

export const CONTAINER_UPLOAD_ID_SHAPE = /^upl_[0-9a-f]{24}$/
export const DEFAULT_CONTAINER_UPLOAD_MAX_BYTES = 100 * 1024 * 1024
export const DEFAULT_CONTAINER_UPLOAD_TTL_MS = 24 * 60 * 60 * 1000
export const DEFAULT_CONTAINER_UPLOAD_STORAGE_BYTES = 5 * 1024 * 1024 * 1024
export const CONTAINER_UPLOAD_BUILD_GRACE_MS = 15 * 60 * 1000

export class ContainerUploadTooLargeError extends Error {
  constructor() {
    super('container upload exceeds the byte cap')
    this.name = 'ContainerUploadTooLargeError'
  }
}

/** One stored upload; `createdAtMs` is its write time (null if unreadable). */
export interface ContainerUploadObject {
  uploadId: string
  createdAtMs: number | null
}

export interface ContainerUploadStore {
  putStream(
    uploadId: string,
    source: Readable,
    maxBytes: number
  ): Promise<{ sha256: string; bytes: number }>
  get(uploadId: string): Promise<Uint8Array | null>
  /** Open one stored object as a stream so callers can inspect a context
   * without loading the whole compressed upload into memory. */
  open(uploadId: string): Promise<Readable | null>
  delete(uploadId: string): Promise<void>
  list(): Promise<ContainerUploadObject[]>
}

const validUploadId = (uploadId: string): boolean => CONTAINER_UPLOAD_ID_SHAPE.test(uploadId)

const isMissing = (error: unknown): boolean =>
  (error as NodeJS.ErrnoException | null)?.code === 'ENOENT'

/** Bounded local upload store. The temporary file is written inside the same
 * directory and renamed atomically, so readers never observe a partial object. */
export class DirContainerUploadStore implements ContainerUploadStore {
  constructor(private readonly root: string) {}

  private path(uploadId: string): string {
    if (!validUploadId(uploadId)) throw new Error('invalid container upload id')
    return join(this.root, uploadId)
  }

  async putStream(
    uploadId: string,
    source: Readable,
    maxBytes: number
  ): Promise<{ sha256: string; bytes: number }> {
    const path = this.path(uploadId)
    await mkdir(this.root, { recursive: true, mode: 0o700 })
    const tmp = `${path}.${randomUUID()}.tmp`
    const hash = createHash('sha256')
    let bytes = 0
    const counting = async function* (): AsyncGenerator<Uint8Array> {
      for await (const chunk of source) {
        const buf = chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk)
        bytes += buf.byteLength
        if (bytes > maxBytes) throw new ContainerUploadTooLargeError()
        hash.update(buf)
        yield buf
      }
    }
    try {
      await pipeline(counting(), createWriteStream(tmp, { mode: 0o600 }))
    } catch (error) {
      await rm(tmp, { force: true }).catch(() => undefined)
      throw error
    }
    // Hard-link creation is atomic and refuses an existing key. A random-key
    // collision (however unlikely) must never replace bytes another row uses.
    try {
      await link(tmp, path)
    } catch (error) {
      await rm(tmp, { force: true }).catch(() => undefined)
      throw error
    }
    await rm(tmp, { force: true })
    return { sha256: hash.digest('hex'), bytes }
  }

  async get(uploadId: string): Promise<Uint8Array | null> {
    if (!validUploadId(uploadId)) return null
    try {
      return new Uint8Array(await readFile(this.path(uploadId)))
    } catch (error) {
      // Only an absent object reads as "no upload"; permission or I/O faults
      // must surface instead of masquerading as an expired build context.
      if (isMissing(error)) return null
      throw error
    }
  }

  async open(uploadId: string): Promise<Readable | null> {
    if (!validUploadId(uploadId)) return null
    const path = this.path(uploadId)
    try {
      if (!(await stat(path)).isFile()) return null
    } catch (error) {
      if (isMissing(error)) return null
      throw error
    }
    return createReadStream(path)
  }

  async delete(uploadId: string): Promise<void> {
    if (!validUploadId(uploadId)) return
    await rm(this.path(uploadId), { force: true }).catch(() => undefined)
  }

  async list(): Promise<{ uploadId: string; createdAtMs: number | null }[]> {
    let files: string[]
    try {
      if (!(await stat(this.root)).isDirectory()) return []
      files = await readdir(this.root)
    } catch (error) {
      if (isMissing(error)) return []
      throw error
    }
    const objects: { uploadId: string; createdAtMs: number | null }[] = []
    for (const file of files) {
      if (!validUploadId(file)) continue
      try {
        objects.push({ uploadId: file, createdAtMs: (await stat(join(this.root, file))).mtimeMs })
      } catch {
        // ignore: the object vanished between readdir and stat (concurrent delete); a null age lets the orphan pass retry the idempotent delete
        objects.push({ uploadId: file, createdAtMs: null })
      }
    }
    return objects
  }
}

/** In-memory store for route and retention tests. */
export class MemoryContainerUploadStore implements ContainerUploadStore {
  readonly objects = new Map<string, Uint8Array>()
  readonly createdAt = new Map<string, number>()

  async putStream(
    uploadId: string,
    source: Readable,
    maxBytes: number
  ): Promise<{ sha256: string; bytes: number }> {
    if (!validUploadId(uploadId)) throw new Error('invalid container upload id')
    const chunks: Uint8Array[] = []
    const hash = createHash('sha256')
    let bytes = 0
    for await (const chunk of source) {
      const buf = chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk)
      bytes += buf.byteLength
      if (bytes > maxBytes) throw new ContainerUploadTooLargeError()
      hash.update(buf)
      chunks.push(buf)
    }
    const out = new Uint8Array(bytes)
    let offset = 0
    for (const chunk of chunks) {
      out.set(chunk, offset)
      offset += chunk.byteLength
    }
    if (this.objects.has(uploadId)) throw new Error('container upload object already exists')
    this.objects.set(uploadId, out)
    this.createdAt.set(uploadId, Date.now())
    return { sha256: hash.digest('hex'), bytes }
  }

  async get(uploadId: string): Promise<Uint8Array | null> {
    return this.objects.get(uploadId) ?? null
  }

  async open(uploadId: string): Promise<Readable | null> {
    const body = this.objects.get(uploadId)
    if (!body) return null
    return Readable.from([Buffer.from(body)])
  }

  async delete(uploadId: string): Promise<void> {
    this.objects.delete(uploadId)
    this.createdAt.delete(uploadId)
  }

  async list(): Promise<{ uploadId: string; createdAtMs: number | null }[]> {
    return [...this.objects.keys()].map((uploadId) => ({
      uploadId,
      createdAtMs: this.createdAt.get(uploadId) ?? null,
    }))
  }
}

async function deleteObjects(
  store: ContainerUploadStore,
  uploadIds: readonly string[]
): Promise<number> {
  let deleted = 0
  for (const uploadId of uploadIds) {
    await store.delete(uploadId)
    deleted++
  }
  return deleted
}

async function expireBatch(
  client: PoolClient,
  batchSize: number
): Promise<{ upload_id: string; storage_key: string; cell_id: string }[]> {
  await client.query('begin')
  try {
    await client.query(
      `update plane_container_uploads u
          set expires_at = now() + ($1::bigint * interval '1 millisecond')
        where u.status = 'READY' and u.expires_at <= now()
          and exists (
            select 1
              from plane_image_builds b
              join plane_containers c on c.container_id = b.container_id
             where b.team_id = u.team_id
               and b.cell_id = u.cell_id
               and c.name = u.container_name
               and b.source_ref = u.sha256
               and b.status in ('QUEUED','PREPARING','BUILDING','PUSHING')
          )`,
      [CONTAINER_UPLOAD_BUILD_GRACE_MS]
    )
    const selected = await client.query<{
      upload_id: string
      storage_key: string
      cell_id: string
    }>(
      `select upload_id, storage_key, cell_id from plane_container_uploads
        where status = 'READY' and expires_at <= now()
        order by expires_at, upload_id
        limit $1
        for update skip locked`,
      [batchSize]
    )
    if (selected.rows.length === 0) {
      await client.query('commit')
      return []
    }
    await client.query('delete from plane_container_uploads where upload_id = any($1::text[])', [
      selected.rows.map((row) => row.upload_id),
    ])
    await client.query('commit')
    return selected.rows
  } catch (error) {
    await client.query('rollback').catch(() => undefined)
    throw error
  }
}

export const CONTAINER_UPLOAD_ORPHAN_GRACE_MS = 60 * 60 * 1000

export interface ContainerUploadRetentionReport {
  expiredUploads: number
  objectsDeleted: number
  /** Expired metadata rows by cell, for the expired-upload metric. */
  expiredByCell: Record<string, number>
}

/** Delete expired upload metadata in bounded batches, then delete byte objects whose
 * metadata is gone. Object deletion follows the metadata commit; orphaned
 * bytes are collected by the second pass rather than making a live row point
 * at missing bytes. */
export async function pruneContainerUploads(
  pool: Pool,
  store: ContainerUploadStore,
  batchSize = 500
): Promise<ContainerUploadRetentionReport> {
  let expiredUploads = 0
  let objectsDeleted = 0
  const expiredByCell: Record<string, number> = {}
  for (let round = 0; round < 20; round++) {
    const client = await pool.connect()
    let expired: { upload_id: string; storage_key: string; cell_id: string }[]
    try {
      expired = await expireBatch(client, batchSize)
    } finally {
      client.release()
    }
    if (expired.length === 0) break
    expiredUploads += expired.length
    for (const row of expired) expiredByCell[row.cell_id] = (expiredByCell[row.cell_id] ?? 0) + 1
    objectsDeleted += await deleteObjects(
      store,
      expired.map((row) => row.storage_key)
    )
    if (expired.length < batchSize) break
  }

  const objects = await store.list()
  if (objects.length > 0) {
    const live = await pool.query<{ storage_key: string }>(
      'select storage_key from plane_container_uploads where storage_key = any($1::text[])',
      [objects.map((object) => object.uploadId)]
    )
    const liveKeys = new Set(live.rows.map((row) => row.storage_key))
    // An object is written before its metadata transaction commits. Only
    // collect unreferenced keys after a wide grace period so a sweep cannot
    // race a slow upload stream and delete bytes a row is about to reference.
    const orphanBefore = Date.now() - CONTAINER_UPLOAD_ORPHAN_GRACE_MS
    objectsDeleted += await deleteObjects(
      store,
      objects
        .filter((object) => object.createdAtMs == null || object.createdAtMs <= orphanBefore)
        .map((object) => object.uploadId)
        .filter((uploadId) => !liveKeys.has(uploadId))
    )
  }
  return { expiredUploads, objectsDeleted, expiredByCell }
}
