/** D1 transfer (EXPORT/IMPORT) artifact side channel.
 *
 * Scripts and dumps are control-plane artifacts, never cell-op JSON. Every
 * byte path streams: artifacts are bounded by the 256 MiB transfer cap, far
 * beyond anything that may be buffered wholesale. Files are content-addressed
 * per artifact id so a failed retry can never corrupt bytes an earlier
 * metadata row points at, and every consumer — the cell, the signed download
 * route, the ack verifier — checks the sha256 attestation in
 * plane_d1_transfer_artifacts before trusting a byte.
 */
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { createReadStream, createWriteStream } from 'node:fs'
import { mkdir, readdir, rename, rm, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'

export const D1_TRANSFER_ARTIFACT_KIND = 'plane-d1-transfer-artifact'
export const D1_TRANSFER_SHA256_HEADER = 'x-openflare-d1-transfer-sha256'
export const D1_TRANSFER_BYTES_HEADER = 'x-openflare-d1-transfer-bytes'
/** Default both-directions cap, matched by of-sql's transferMaxBytes. */
export const DEFAULT_D1_TRANSFER_MAX_BYTES = 256 * 1024 * 1024
/** Per-team aggregate byte ceiling across every live transfer artifact
 * (import + export share one disk) plus in-flight upload reservations:
 * four times the single-artifact cap, so one team's imports can never fill
 * the plane-local store and stop transfers for everyone. */
export const DEFAULT_D1_TRANSFER_TEAM_QUOTA_BYTES = 4 * DEFAULT_D1_TRANSFER_MAX_BYTES
/** Per-team live-artifact count ceiling: row+file overhead is bounded even
 * when every artifact is tiny. */
export const DEFAULT_D1_TRANSFER_TEAM_MAX_ARTIFACTS = 64

type D1TransferQuotaRunner = {
  query(text: string, values: unknown[]): Promise<{ rows: Record<string, unknown>[] }>
}

/** Process-local reservation ledger for the shared transfer artifact quota.
 * Durable bytes are counted from `plane_d1_transfer_artifacts`; this ledger
 * covers the window between the admission check and the metadata row insert.
 * The map mutation is synchronous after the usage query resolves, so requests
 * in one plane process cannot interleave between check and reservation. */
export class D1TransferQuota {
  private readonly inflight = new Map<string, { bytes: number; artifacts: number }>()

  constructor(
    private readonly byteCap: number = DEFAULT_D1_TRANSFER_TEAM_QUOTA_BYTES,
    private readonly countCap: number = DEFAULT_D1_TRANSFER_TEAM_MAX_ARTIFACTS
  ) {}

  /** Reserve one in-flight artifact and `reservation` bytes, or return null
   * when the team has no room left. The release callback is idempotent. */
  async reserve(
    runner: D1TransferQuotaRunner,
    team: string,
    reservation: number
  ): Promise<(() => void) | null> {
    const { rows } = await runner.query(
      `select coalesce(sum(bytes),0)::bigint as bytes, count(*)::int as n
         from plane_d1_transfer_artifacts where team_id=$1`,
      [team]
    )
    const usage = rows[0]
    const current = this.inflight.get(team) ?? { bytes: 0, artifacts: 0 }
    if (Number(usage?.n ?? 0) + current.artifacts >= this.countCap) return null
    if (Number(usage?.bytes ?? 0) + current.bytes + reservation > this.byteCap) return null
    this.inflight.set(team, {
      bytes: current.bytes + reservation,
      artifacts: current.artifacts + 1,
    })
    let released = false
    return () => {
      if (released) return
      released = true
      const now = this.inflight.get(team)
      if (!now) return
      const bytes = now.bytes - reservation
      const artifacts = now.artifacts - 1
      if (bytes > 0 && artifacts > 0) this.inflight.set(team, { bytes, artifacts })
      else this.inflight.delete(team)
    }
  }
}

const cellShape = /^[a-z0-9][a-z0-9-]{0,62}$/
export const D1_TRANSFER_ARTIFACT_ID_SHAPE = /^[0-9a-z]{26}$/
const digestShape = /^[0-9a-f]{64}$/

export function mintD1TransferArtifactId(): string {
  return randomBytes(13).toString('hex')
}

export function d1TransferArtifactSha256Hex(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex')
}

/** Parse the exact export result reference shape minted by the cell.
 * Anything else is malformed and must fail the ack — the artifact digest is
 * what makes the compact reference trustworthy. */
export function d1TransferExportRef(
  result: unknown,
  expectedOpId: string,
  maxBytes: number
): { bytes: number; sha256: string; tables: number; mode: string } | 'invalid' {
  if (!result || typeof result !== 'object' || Array.isArray(result)) return 'invalid'
  const r = result as Record<string, unknown>
  const ref = r.artifactRef as Record<string, unknown> | undefined
  if (
    !Number.isSafeInteger(r.bytes) ||
    Number(r.bytes) <= 0 ||
    Number(r.bytes) > maxBytes ||
    typeof r.sha256 !== 'string' ||
    !digestShape.test(r.sha256) ||
    typeof r.mode !== 'string' ||
    !['full', 'schema', 'data'].includes(r.mode) ||
    (r.tables !== undefined && (!Number.isSafeInteger(r.tables) || Number(r.tables) < 0)) ||
    !ref ||
    ref.kind !== D1_TRANSFER_ARTIFACT_KIND ||
    ref.opId !== expectedOpId ||
    Object.keys(ref).some((key) => key !== 'kind' && key !== 'opId')
  ) {
    return 'invalid'
  }
  return {
    bytes: Number(r.bytes),
    sha256: r.sha256,
    tables: Number.isSafeInteger(r.tables) ? Number(r.tables) : 0,
    mode: r.mode,
  }
}

/** One stored artifact. `modifiedAtMs` is the object's write time (file
 * mtime, S3 LastModified); null when it could not be read. */
export interface D1TransferArtifactObject {
  cellId: string
  artifactId: string
  modifiedAtMs: number | null
}

export interface D1TransferArtifactStore {
  /** Stream bytes into the content-addressed object, returning the observed
   * digest and byte count. Fails closed past maxBytes with
   * D1TransferArtifactTooLargeError. */
  putStream(
    cellId: string,
    artifactId: string,
    source: Readable,
    maxBytes: number
  ): Promise<{ sha256: string; bytes: number }>
  /** Open the object for streaming; null when it does not exist. */
  createReadStream(cellId: string, artifactId: string): Promise<Readable | null>
  stat(cellId: string, artifactId: string): Promise<{ bytes: number } | null>
  delete(cellId: string, artifactId: string): Promise<void>
  list(): Promise<D1TransferArtifactObject[]>
}

/** The stream exceeded the caller's byte cap. Distinguished from storage
 * failures so the upload route can answer 413 for oversized bytes without
 * masking a disk/backend outage as a client error. */
export class D1TransferArtifactTooLargeError extends Error {
  constructor() {
    super('d1 transfer artifact exceeds the byte cap')
    this.name = 'D1TransferArtifactTooLargeError'
  }
}

function validKey(cellId: string, artifactId: string): boolean {
  return cellShape.test(cellId) && D1_TRANSFER_ARTIFACT_ID_SHAPE.test(artifactId)
}

/** Bounded local artifact store, plane-private operational state deliberately
 * separate from browser-run artifacts so either side's prune scan can never
 * collect the other's bytes. */
export class DirD1TransferArtifactStore implements D1TransferArtifactStore {
  constructor(private readonly root: string) {}

  private path(cellId: string, artifactId: string): string {
    if (!validKey(cellId, artifactId)) throw new Error('invalid d1 transfer artifact key')
    return join(this.root, cellId, artifactId)
  }

  async putStream(
    cellId: string,
    artifactId: string,
    source: Readable,
    maxBytes: number
  ): Promise<{ sha256: string; bytes: number }> {
    const path = this.path(cellId, artifactId)
    await mkdir(join(this.root, cellId), { recursive: true, mode: 0o700 })
    const tmp = `${path}.${randomUUID()}.tmp`
    const hash = createHash('sha256')
    let bytes = 0
    let overflow = false
    const counting = async function* (): AsyncGenerator<Uint8Array> {
      for await (const chunk of source) {
        const buf = chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk)
        bytes += buf.byteLength
        if (bytes > maxBytes) {
          overflow = true
          throw new D1TransferArtifactTooLargeError()
        }
        hash.update(buf)
        yield buf
      }
    }
    const out = createWriteStream(tmp, { mode: 0o600 })
    try {
      await pipeline(counting(), out)
    } catch (error) {
      await rm(tmp, { force: true }).catch(() => undefined)
      throw error
    }
    if (overflow) {
      await rm(tmp, { force: true }).catch(() => undefined)
      throw new D1TransferArtifactTooLargeError()
    }
    await rename(tmp, path)
    return { sha256: hash.digest('hex'), bytes }
  }

  async createReadStream(cellId: string, artifactId: string): Promise<Readable | null> {
    if (!validKey(cellId, artifactId)) return null
    try {
      return createReadStream(this.path(cellId, artifactId))
    } catch {
      return null
    }
  }

  async stat(cellId: string, artifactId: string): Promise<{ bytes: number } | null> {
    if (!validKey(cellId, artifactId)) return null
    try {
      const s = await stat(this.path(cellId, artifactId))
      return { bytes: s.size }
    } catch {
      return null
    }
  }

  async delete(cellId: string, artifactId: string): Promise<void> {
    if (!validKey(cellId, artifactId)) return
    await rm(this.path(cellId, artifactId), { force: true }).catch(() => undefined)
  }

  async list(): Promise<D1TransferArtifactObject[]> {
    const out: D1TransferArtifactObject[] = []
    let cells: string[]
    try {
      cells = await readdir(this.root)
    } catch {
      return out
    }
    for (const cellId of cells) {
      if (!cellShape.test(cellId)) continue
      const dir = join(this.root, cellId)
      let files: string[]
      try {
        if (!(await stat(dir)).isDirectory()) continue
        files = await readdir(dir)
      } catch {
        continue
      }
      for (const file of files) {
        if (!D1_TRANSFER_ARTIFACT_ID_SHAPE.test(file)) continue
        let modifiedAtMs: number | null = null
        try {
          modifiedAtMs = (await stat(join(dir, file))).mtimeMs
        } catch {
          // ignore: the file vanished between readdir and stat (concurrent delete); a null age lets the prune pass retry the idempotent delete
        }
        out.push({ cellId, artifactId: file, modifiedAtMs })
      }
    }
    return out
  }
}

/** In-memory store for tests — same contract, no filesystem. */
export class MemoryD1TransferArtifactStore implements D1TransferArtifactStore {
  private readonly files = new Map<string, Uint8Array>()
  private readonly modifiedAt = new Map<string, number>()

  async putStream(
    cellId: string,
    artifactId: string,
    source: Readable,
    maxBytes: number
  ): Promise<{ sha256: string; bytes: number }> {
    const chunks: Uint8Array[] = []
    let bytes = 0
    const hash = createHash('sha256')
    for await (const chunk of source) {
      const buf = chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk)
      bytes += buf.byteLength
      if (bytes > maxBytes) throw new D1TransferArtifactTooLargeError()
      hash.update(buf)
      chunks.push(buf)
    }
    this.files.set(`${cellId}/${artifactId}`, concatBytes(chunks, bytes))
    this.modifiedAt.set(`${cellId}/${artifactId}`, Date.now())
    return { sha256: hash.digest('hex'), bytes }
  }

  async createReadStream(cellId: string, artifactId: string): Promise<Readable | null> {
    const bytes = this.files.get(`${cellId}/${artifactId}`)
    if (!bytes) return null
    return Readable.from([bytes])
  }

  async stat(cellId: string, artifactId: string): Promise<{ bytes: number } | null> {
    const bytes = this.files.get(`${cellId}/${artifactId}`)
    return bytes ? { bytes: bytes.byteLength } : null
  }

  async delete(cellId: string, artifactId: string): Promise<void> {
    this.files.delete(`${cellId}/${artifactId}`)
    this.modifiedAt.delete(`${cellId}/${artifactId}`)
  }

  async list(): Promise<D1TransferArtifactObject[]> {
    const out: D1TransferArtifactObject[] = []
    for (const key of this.files.keys()) {
      const idx = key.indexOf('/')
      if (idx > 0) {
        out.push({
          cellId: key.slice(0, idx),
          artifactId: key.slice(idx + 1),
          modifiedAtMs: this.modifiedAt.get(key) ?? null,
        })
      }
    }
    return out
  }
}

function concatBytes(chunks: Uint8Array[], total: number): Uint8Array {
  const out = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    out.set(chunk, offset)
    offset += chunk.byteLength
  }
  return out
}

/** Retention sweep. Export artifacts and op-bound import assets piggyback the
 * op lifecycle: the ops-retention DELETE cascades the metadata row (op_id
 * references plane_cell_ops on delete cascade), after which the byte object
 * is provably orphaned and collected here. Unbound import assets — uploaded,
 * never dispatched — would otherwise leak forever, so they expire on their
 * own bounded TTL. Byte objects are deleted ONLY when no metadata row
 * references them, never the other way around. */
export const D1_TRANSFER_UNBOUND_ASSET_TTL_MS = 7 * 24 * 60 * 60 * 1000
/** Bytes land before their metadata row commits, so an unreferenced object
 * is only an orphan once it is older than this. With a store shared by
 * several plane replicas the sweep on one replica must not collect what
 * another replica is about to register. */
export const D1_TRANSFER_ARTIFACT_ORPHAN_GRACE_MS = 60 * 60 * 1000

export async function pruneD1TransferArtifacts(
  pool: {
    query: (
      text: string,
      values?: unknown[]
    ) => Promise<{ rows: Record<string, unknown>[]; rowCount?: number | null }>
  },
  store: D1TransferArtifactStore,
  options: { now?: number; orphanGraceMs?: number } = {}
): Promise<number> {
  // Expire unbound import assets first so their objects become orphans in
  // the same sweep.
  await pool.query(
    `delete from plane_d1_transfer_artifacts
       where direction='import' and op_id is null
         and created_at < now() - ($1::bigint * interval '1 millisecond')`,
    [D1_TRANSFER_UNBOUND_ASSET_TTL_MS]
  )
  const orphanBefore =
    (options.now ?? Date.now()) - (options.orphanGraceMs ?? D1_TRANSFER_ARTIFACT_ORPHAN_GRACE_MS)
  const files = (await store.list()).filter(
    (file) => file.modifiedAtMs === null || file.modifiedAtMs <= orphanBefore
  )
  if (files.length === 0) return 0
  const { rows } = await pool.query('select cell_id, artifact_id from plane_d1_transfer_artifacts')
  const live = new Set(rows.map((r) => `${r.cell_id}/${r.artifact_id}`))
  let deleted = 0
  for (const file of files) {
    if (live.has(`${file.cellId}/${file.artifactId}`)) continue
    await store.delete(file.cellId, file.artifactId)
    deleted++
  }
  return deleted
}
