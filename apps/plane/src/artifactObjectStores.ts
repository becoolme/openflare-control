/**
 * S3-compatible backends for the plane's operational artifacts (#2540):
 * Browser Run outputs, D1 transfer scripts/dumps and container build
 * contexts. Selected together with bundles and assets by
 * `PLANE_OBJECT_STORE=s3` (see objectStore.ts), so every plane replica that
 * shares the database also shares these bytes: an artifact a cell uploads
 * through one replica is downloadable through any other.
 *
 * Key layout mirrors the directory stores under the configured prefix, so an
 * existing install migrates by copying its directories into the bucket:
 *
 *   <prefix>/browser-artifacts/<cell>/<op>.<digest>   ← PLANE_BROWSER_ARTIFACT_DIR/<cell>/…
 *   <prefix>/d1-transfer-artifacts/<cell>/<id>        ← PLANE_D1_TRANSFER_ARTIFACT_DIR/<cell>/<id>
 *   <prefix>/container-uploads/<upload id>            ← PLANE_CONTAINER_UPLOAD_DIR/<upload id>
 *
 * Retention stays database-driven: the prune passes delete an object only
 * when no metadata row references it, and only once it is older than the
 * orphan grace period, so a replica sweeping the shared bucket can never
 * collect bytes another replica wrote a moment before committing their row.
 */
import { createHash } from 'node:crypto'
import { Readable } from 'node:stream'
import type { ReadableStream as WebReadableStream } from 'node:stream/web'
import {
  MAX_BROWSER_RUN_ARTIFACT_BYTES,
  type BrowserRunArtifactObject,
  type BrowserRunArtifactStore,
} from './browserRunArtifacts.js'
import {
  CONTAINER_UPLOAD_ID_SHAPE,
  ContainerUploadTooLargeError,
  type ContainerUploadObject,
  type ContainerUploadStore,
} from './containerUploadStore.js'
import {
  D1_TRANSFER_ARTIFACT_ID_SHAPE,
  D1TransferArtifactTooLargeError,
  type D1TransferArtifactObject,
  type D1TransferArtifactStore,
} from './d1TransferArtifacts.js'
import {
  abortMultipartUpload,
  completeMultipartUpload,
  createMultipartUpload,
  deleteObject,
  getObjectBytes,
  getObjectStream,
  listObjectsV2,
  prefixedKey,
  putObject,
  statObject,
  uploadPart,
  type S3Destination,
  type S3ListedObject,
  type S3Part,
  type S3TransportOptions,
} from './s3Client.js'

const cellShape = /^[a-z0-9][a-z0-9-]{0,62}$/
const opShape = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
const digestShape = /^[0-9a-f]{64}$/

/** Multipart part size for streamed uploads: above S3's 5 MiB minimum, and
 * the most a single in-flight upload ever holds in memory. */
export const OBJECT_STORE_PART_BYTES = 8 * 1024 * 1024
/** A single PUT of up to one part; generous for slow links. */
const SINGLE_PUT_TIMEOUT_MS = 5 * 60_000

const toBytes = (chunk: unknown): Uint8Array =>
  chunk instanceof Uint8Array
    ? chunk
    : typeof chunk === 'string'
      ? Buffer.from(chunk)
      : new Uint8Array(chunk as ArrayBuffer)

function concat(chunks: Uint8Array[], total: number): Uint8Array {
  if (chunks.length === 1) return chunks[0]!
  const out = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    out.set(chunk, offset)
    offset += chunk.byteLength
  }
  return out
}

/**
 * Stream `source` into one object without buffering it whole. Bodies that
 * fit in one part go up as a single PUT; larger ones become a multipart
 * upload whose parts are sent as they fill, so memory stays bounded by
 * `partBytes`. Either way the object appears atomically: S3 exposes a
 * multipart object only once the upload completes, and every failure —
 * including the byte cap — aborts the upload so no partial object or
 * dangling part remains.
 */
export async function putObjectStream(
  destination: S3Destination,
  key: string,
  source: AsyncIterable<unknown>,
  maxBytes: number,
  tooLarge: () => Error,
  transport: S3TransportOptions,
  partBytes = OBJECT_STORE_PART_BYTES
): Promise<{ sha256: string; bytes: number }> {
  const hash = createHash('sha256')
  let bytes = 0
  let pending: Uint8Array[] = []
  let pendingBytes = 0
  let uploadId: string | null = null
  const parts: S3Part[] = []
  const flushPart = async (id: string) => {
    const body = concat(pending, pendingBytes)
    pending = []
    pendingBytes = 0
    parts.push(await uploadPart(destination, key, id, parts.length + 1, body, transport))
  }
  try {
    for await (const chunk of source) {
      const buf = toBytes(chunk)
      bytes += buf.byteLength
      if (bytes > maxBytes) throw tooLarge()
      hash.update(buf)
      pending.push(buf)
      pendingBytes += buf.byteLength
      if (pendingBytes >= partBytes) {
        uploadId ??= await createMultipartUpload(destination, key, transport)
        await flushPart(uploadId)
      }
    }
    if (uploadId === null) {
      await putObject(
        destination,
        key,
        concat(pending, pendingBytes),
        'application/octet-stream',
        transport,
        SINGLE_PUT_TIMEOUT_MS
      )
    } else {
      if (pendingBytes > 0) await flushPart(uploadId)
      await completeMultipartUpload(destination, key, uploadId, parts, transport)
    }
  } catch (error) {
    if (uploadId !== null) {
      const id = uploadId
      // ignore: a failed abort leaves only invisible parts, which the bucket's incomplete-upload lifecycle collects; the original error is what the caller must see
      await abortMultipartUpload(destination, key, id, transport).catch(() => undefined)
    }
    throw error
  }
  return { sha256: hash.digest('hex'), bytes }
}

/** Every object under `root`, across ListObjectsV2 pages. */
async function listAll(
  destination: S3Destination,
  root: string,
  transport: S3TransportOptions
): Promise<S3ListedObject[]> {
  const out: S3ListedObject[] = []
  let token: string | null = null
  do {
    const page = await listObjectsV2(destination, root, token, transport)
    for (const object of page.objects) if (object.key.startsWith(root)) out.push(object)
    token = page.nextContinuationToken
  } while (token)
  return out
}

/** Best-effort delete, the directory stores' contract: a failure leaves an
 * orphan the next prune pass collects, and never fails the caller's request
 * or retention pass. */
async function deleteQuietly(
  destination: S3Destination,
  key: string,
  transport: S3TransportOptions
): Promise<void> {
  try {
    await deleteObject(destination, key, transport)
  } catch {
    // ignore: byte deletion is best effort; the orphan prune pass retries it.
  }
}

/** Browser Run artifacts: `<prefix>/browser-artifacts/<cell>/<op>.<digest>`. */
export class S3BrowserRunArtifactStore implements BrowserRunArtifactStore {
  constructor(
    private readonly destination: S3Destination,
    private readonly transport: S3TransportOptions
  ) {}

  private root(): string {
    return prefixedKey(this.destination, 'browser-artifacts/')
  }

  private key(cellId: string, opId: string, digest: string): string | null {
    if (!cellShape.test(cellId) || !opShape.test(opId) || !digestShape.test(digest)) return null
    return `${this.root()}${cellId}/${opId}.${digest}`
  }

  async put(cellId: string, opId: string, digest: string, bytes: Uint8Array): Promise<void> {
    const key = this.key(cellId, opId, digest)
    if (!key) throw new Error('invalid browser artifact key')
    await putObject(this.destination, key, bytes, 'application/octet-stream', this.transport)
  }

  async get(cellId: string, opId: string, digest: string): Promise<Uint8Array | null> {
    const key = this.key(cellId, opId, digest)
    if (!key) return null
    return getObjectBytes(this.destination, key, MAX_BROWSER_RUN_ARTIFACT_BYTES, this.transport)
  }

  async delete(cellId: string, opId: string, digest: string): Promise<void> {
    const key = this.key(cellId, opId, digest)
    if (key) await deleteQuietly(this.destination, key, this.transport)
  }

  async list(): Promise<BrowserRunArtifactObject[]> {
    const root = this.root()
    const out: BrowserRunArtifactObject[] = []
    for (const object of await listAll(this.destination, root, this.transport)) {
      const match = /^([a-z0-9][a-z0-9-]{0,62})\/([0-9a-f-]{36})\.([0-9a-f]{64})$/.exec(
        object.key.slice(root.length)
      )
      if (!match || !opShape.test(match[2]!)) continue
      out.push({
        cellId: match[1]!,
        opId: match[2]!,
        digest: match[3]!,
        modifiedAtMs: object.lastModified.getTime(),
      })
    }
    return out
  }
}

/** D1 transfer artifacts: `<prefix>/d1-transfer-artifacts/<cell>/<id>`. */
export class S3D1TransferArtifactStore implements D1TransferArtifactStore {
  constructor(
    private readonly destination: S3Destination,
    private readonly transport: S3TransportOptions,
    private readonly partBytes = OBJECT_STORE_PART_BYTES
  ) {}

  private root(): string {
    return prefixedKey(this.destination, 'd1-transfer-artifacts/')
  }

  private key(cellId: string, artifactId: string): string | null {
    if (!cellShape.test(cellId) || !D1_TRANSFER_ARTIFACT_ID_SHAPE.test(artifactId)) return null
    return `${this.root()}${cellId}/${artifactId}`
  }

  async putStream(
    cellId: string,
    artifactId: string,
    source: Readable,
    maxBytes: number
  ): Promise<{ sha256: string; bytes: number }> {
    const key = this.key(cellId, artifactId)
    if (!key) throw new Error('invalid d1 transfer artifact key')
    return putObjectStream(
      this.destination,
      key,
      source,
      maxBytes,
      () => new D1TransferArtifactTooLargeError(),
      this.transport,
      this.partBytes
    )
  }

  async createReadStream(cellId: string, artifactId: string): Promise<Readable | null> {
    const key = this.key(cellId, artifactId)
    if (!key) return null
    const object = await getObjectStream(this.destination, key, this.transport)
    return object ? Readable.fromWeb(object.body as WebReadableStream<Uint8Array>) : null
  }

  async stat(cellId: string, artifactId: string): Promise<{ bytes: number } | null> {
    const key = this.key(cellId, artifactId)
    if (!key) return null
    const head = await statObject(this.destination, key, this.transport)
    return head ? { bytes: head.contentLength } : null
  }

  async delete(cellId: string, artifactId: string): Promise<void> {
    const key = this.key(cellId, artifactId)
    if (key) await deleteQuietly(this.destination, key, this.transport)
  }

  async list(): Promise<D1TransferArtifactObject[]> {
    const root = this.root()
    const out: D1TransferArtifactObject[] = []
    for (const object of await listAll(this.destination, root, this.transport)) {
      const parts = object.key.slice(root.length).split('/')
      if (parts.length !== 2) continue
      const [cellId, artifactId] = parts as [string, string]
      if (!cellShape.test(cellId) || !D1_TRANSFER_ARTIFACT_ID_SHAPE.test(artifactId)) continue
      out.push({ cellId, artifactId, modifiedAtMs: object.lastModified.getTime() })
    }
    return out
  }
}

/** Container build contexts: `<prefix>/container-uploads/<upload id>`. */
export class S3ContainerUploadStore implements ContainerUploadStore {
  constructor(
    private readonly destination: S3Destination,
    private readonly transport: S3TransportOptions,
    private readonly partBytes = OBJECT_STORE_PART_BYTES
  ) {}

  private root(): string {
    return prefixedKey(this.destination, 'container-uploads/')
  }

  private key(uploadId: string): string | null {
    return CONTAINER_UPLOAD_ID_SHAPE.test(uploadId) ? `${this.root()}${uploadId}` : null
  }

  async putStream(
    uploadId: string,
    source: Readable,
    maxBytes: number
  ): Promise<{ sha256: string; bytes: number }> {
    const key = this.key(uploadId)
    if (!key) throw new Error('invalid container upload id')
    // Upload ids are 96 random server-minted bits, so a collision is not a
    // practical event; the probe still refuses to replace bytes a row
    // already references, matching the directory store's hard-link refusal.
    if ((await statObject(this.destination, key, this.transport)) !== null) {
      throw new Error('container upload object already exists')
    }
    return putObjectStream(
      this.destination,
      key,
      source,
      maxBytes,
      () => new ContainerUploadTooLargeError(),
      this.transport,
      this.partBytes
    )
  }

  async get(uploadId: string): Promise<Uint8Array | null> {
    const key = this.key(uploadId)
    if (!key) return null
    return getObjectBytes(this.destination, key, Number.MAX_SAFE_INTEGER, this.transport)
  }

  async open(uploadId: string): Promise<Readable | null> {
    const key = this.key(uploadId)
    if (!key) return null
    const object = await getObjectStream(this.destination, key, this.transport)
    return object ? Readable.fromWeb(object.body as WebReadableStream<Uint8Array>) : null
  }

  async delete(uploadId: string): Promise<void> {
    const key = this.key(uploadId)
    if (key) await deleteQuietly(this.destination, key, this.transport)
  }

  async list(): Promise<ContainerUploadObject[]> {
    const root = this.root()
    const out: ContainerUploadObject[] = []
    for (const object of await listAll(this.destination, root, this.transport)) {
      const uploadId = object.key.slice(root.length)
      if (!CONTAINER_UPLOAD_ID_SHAPE.test(uploadId)) continue
      out.push({ uploadId, createdAtMs: object.lastModified.getTime() })
    }
    return out
  }
}
