/** Browser Run quick-action artifact side channel.
 *
 * Large outputs are control-plane artifacts, not cell-op JSON. The cell uploads
 * decoded bytes once, the op result carries only a digest-checked reference,
 * and the management API resolves that reference explicitly. Files are
 * content-addressed per op so a failed retry can never corrupt the bytes an
 * earlier metadata row points at.
 */
import { createHash, randomUUID } from 'node:crypto'
import { mkdir, open, readFile, readdir, rename, rm, stat } from 'node:fs/promises'
import { join } from 'node:path'
import type { Pool } from 'pg'

export const BROWSER_RUN_ARTIFACT_KIND = 'plane-browser-run-artifact'
export const BROWSER_RUN_ARTIFACT_SHA256_HEADER = 'x-openflare-browser-artifact-sha256'
export const BROWSER_RUN_ARTIFACT_BYTES_HEADER = 'x-openflare-browser-artifact-bytes'
export const BROWSER_RUN_ARTIFACT_CONTENT_TYPE_HEADER = 'x-openflare-browser-artifact-content-type'
export const DEFAULT_BROWSER_RUN_ARTIFACT_MAX_BYTES = 8 * 1024 * 1024
export const MAX_BROWSER_RUN_ARTIFACT_BYTES = 16 * 1024 * 1024

const cellShape = /^[a-z0-9][a-z0-9-]{0,62}$/
const opShape = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
const digestShape = /^[0-9a-f]{64}$/

export interface BrowserRunArtifactRef {
  opId: string
  bytes: number
  sha256: string
  contentType: string
}

/** Parse the exact reference result shape minted by the cell bridge. Absent
 * bodyRef means the legacy/small inline form, not malformed input. */
export function browserRunArtifactRef(
  result: unknown,
  expectedOpId: string,
  expectedAction: unknown,
  maxBytes: number
): BrowserRunArtifactRef | 'none' | 'invalid' {
  if (!result || typeof result !== 'object' || Array.isArray(result)) return 'invalid'
  const r = result as Record<string, unknown>
  if (r.bodyRef === undefined && r.encoding !== 'artifact') return 'none'
  const ref = r.bodyRef as Record<string, unknown> | undefined
  if (
    r.ok !== true ||
    r.action !== expectedAction ||
    r.encoding !== 'artifact' ||
    r.body !== undefined ||
    typeof r.contentType !== 'string' ||
    !contentTypeMatchesAction(String(expectedAction), r.contentType) ||
    !Number.isSafeInteger(r.bodyBytes) ||
    Number(r.bodyBytes) < 0 ||
    Number(r.bodyBytes) > maxBytes ||
    typeof r.bodySha256 !== 'string' ||
    !digestShape.test(r.bodySha256) ||
    !ref ||
    ref.kind !== BROWSER_RUN_ARTIFACT_KIND ||
    ref.opId !== expectedOpId ||
    Object.keys(ref).some((key) => key !== 'kind' && key !== 'opId')
  ) {
    return 'invalid'
  }
  return {
    opId: expectedOpId,
    bytes: Number(r.bodyBytes),
    sha256: r.bodySha256,
    contentType: r.contentType,
  }
}

export function contentTypeMatchesAction(action: string, contentType: string): boolean {
  if (!/^[\x20-\x7e]{1,128}$/.test(contentType)) return false
  if (action === 'content') return contentType === 'text/html'
  if (action === 'screenshot') return contentType === 'image/png' || contentType === 'image/jpeg'
  if (action === 'pdf') return contentType === 'application/pdf'
  return false
}

/** One stored artifact. `modifiedAtMs` is the object's write time (file
 * mtime, S3 LastModified); null when it could not be read. */
export interface BrowserRunArtifactObject {
  cellId: string
  opId: string
  digest: string
  modifiedAtMs: number | null
}

export interface BrowserRunArtifactStore {
  put(cellId: string, opId: string, digest: string, bytes: Uint8Array): Promise<void>
  get(cellId: string, opId: string, digest: string): Promise<Uint8Array | null>
  delete(cellId: string, opId: string, digest: string): Promise<void>
  list(): Promise<BrowserRunArtifactObject[]>
}

function validKey(cellId: string, opId: string, digest: string): boolean {
  return cellShape.test(cellId) && opShape.test(opId) && digestShape.test(digest)
}

function fileName(opId: string, digest: string): string {
  return `${opId}.${digest}`
}

/** Bounded local artifact store. The root is plane-private operational state,
 * deliberately separate from static site assets so asset GC can never collect
 * quick-action output. */
export class DirBrowserRunArtifactStore implements BrowserRunArtifactStore {
  constructor(private readonly root: string) {}

  private path(cellId: string, opId: string, digest: string): string {
    if (!validKey(cellId, opId, digest)) throw new Error('invalid browser artifact key')
    return join(this.root, cellId, fileName(opId, digest))
  }

  async put(cellId: string, opId: string, digest: string, bytes: Uint8Array): Promise<void> {
    const path = this.path(cellId, opId, digest)
    await mkdir(join(this.root, cellId), { recursive: true, mode: 0o700 })
    const tmp = `${path}.${randomUUID()}.tmp`
    const handle = await open(tmp, 'w', 0o600)
    try {
      await handle.writeFile(bytes)
      await handle.sync()
    } finally {
      await handle.close()
    }
    await rename(tmp, path)
  }

  async get(cellId: string, opId: string, digest: string): Promise<Uint8Array | null> {
    try {
      return new Uint8Array(await readFile(this.path(cellId, opId, digest)))
    } catch {
      return null
    }
  }

  async delete(cellId: string, opId: string, digest: string): Promise<void> {
    if (!validKey(cellId, opId, digest)) return
    await rm(this.path(cellId, opId, digest), { force: true }).catch(() => undefined)
  }

  async list(): Promise<BrowserRunArtifactObject[]> {
    const out: BrowserRunArtifactObject[] = []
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
        const match = /^([0-9a-f-]{36})\.([0-9a-f]{64})$/.exec(file)
        if (!match) continue
        let modifiedAtMs: number | null = null
        try {
          modifiedAtMs = (await stat(join(dir, file))).mtimeMs
        } catch {
          // ignore: the file vanished between readdir and stat (concurrent delete); a null age lets the prune pass retry the idempotent delete
        }
        out.push({ cellId, opId: match[1]!, digest: match[2]!, modifiedAtMs })
      }
    }
    return out
  }
}

export class MemoryBrowserRunArtifactStore implements BrowserRunArtifactStore {
  readonly objects = new Map<string, Uint8Array>()
  readonly modifiedAt = new Map<string, number>()
  private key(cellId: string, opId: string, digest: string): string {
    return `${cellId}/${opId}/${digest}`
  }
  async put(cellId: string, opId: string, digest: string, bytes: Uint8Array): Promise<void> {
    if (!validKey(cellId, opId, digest)) throw new Error('invalid browser artifact key')
    this.objects.set(this.key(cellId, opId, digest), bytes)
    this.modifiedAt.set(this.key(cellId, opId, digest), Date.now())
  }
  async get(cellId: string, opId: string, digest: string): Promise<Uint8Array | null> {
    return this.objects.get(this.key(cellId, opId, digest)) ?? null
  }
  async delete(cellId: string, opId: string, digest: string): Promise<void> {
    this.objects.delete(this.key(cellId, opId, digest))
    this.modifiedAt.delete(this.key(cellId, opId, digest))
  }
  async list(): Promise<BrowserRunArtifactObject[]> {
    return [...this.objects.keys()].map((key) => {
      const [cellId, opId, digest] = key.split('/')
      return {
        cellId: cellId!,
        opId: opId!,
        digest: digest!,
        modifiedAtMs: this.modifiedAt.get(key) ?? null,
      }
    })
  }
}

export const browserArtifactSha256 = (bytes: Uint8Array): string =>
  createHash('sha256').update(bytes).digest('hex')

/** Bytes are written before their metadata row commits, so an unreferenced
 * object is only an orphan once it is older than this. With a store shared by
 * several plane replicas the sweep on one replica must not collect what
 * another replica is about to register. */
export const BROWSER_RUN_ARTIFACT_ORPHAN_GRACE_MS = 60 * 60 * 1000

/** Delete byte objects whose metadata disappeared (op retention, worker
 * deletion, or a crash between file write and metadata commit). Live metadata
 * is never used as authority for deletion; only absence is. */
export async function pruneBrowserRunArtifacts(
  pool: Pool,
  store: BrowserRunArtifactStore,
  options: { now?: number; orphanGraceMs?: number } = {}
): Promise<number> {
  const orphanBefore =
    (options.now ?? Date.now()) - (options.orphanGraceMs ?? BROWSER_RUN_ARTIFACT_ORPHAN_GRACE_MS)
  const files = (await store.list()).filter(
    (file) => file.modifiedAtMs === null || file.modifiedAtMs <= orphanBefore
  )
  if (files.length === 0) return 0
  const { rows } = await pool.query(
    'select cell_id, op_id, sha256 from plane_browser_run_artifacts'
  )
  const live = new Set(rows.map((r) => `${r.cell_id}/${r.op_id}/${r.sha256}`))
  let deleted = 0
  for (const file of files) {
    if (live.has(`${file.cellId}/${file.opId}/${file.digest}`)) continue
    await store.delete(file.cellId, file.opId, file.digest)
    deleted++
  }
  return deleted
}
