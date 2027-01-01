/** Content-addressed asset store for the reference plane. Layout matches
 * openflare `of-provider` (`<root>/<segment(team)>/{manifests,objects}`), so
 * the cell can read the same directory/S3 mount. */
import { createHash, randomUUID } from 'node:crypto'
import { mkdir, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

export interface AssetStoreFile {
  teamId: string
  kind: 'manifests' | 'objects'
  /** Exact file name inside the kind directory. */
  key: string
  /** Digest when `key` has the exact content-addressed canonical shape;
   * null for temporary or otherwise non-canonical files. */
  digest: string | null
  modifiedAt: Date
}

export interface AssetStore {
  putManifest(teamId: string, digest: string, bytes: Uint8Array): Promise<void>
  hasManifest(teamId: string, digest: string): Promise<boolean>
  putObject(teamId: string, digest: string, bytes: Uint8Array): Promise<void>
  hasObject(teamId: string, digest: string): Promise<boolean>
  getManifest(teamId: string, digest: string): Promise<Uint8Array | null>
  getObject(teamId: string, digest: string): Promise<Uint8Array | null>
  statObject(teamId: string, digest: string): Promise<number | null>
  /** Batch existence/size probe. Missing digests are present in the map with
   * null so callers make one store-level call even for a maximum-size asset
   * manifest instead of thousands of sequential round-trips. */
  statObjects(
    teamId: string,
    digests: readonly string[]
  ): Promise<ReadonlyMap<string, number | null>>
  /** All files under the asset root, including stale temporary files, with
   * enough metadata for retention to reclaim bytes that have no database row. */
  listFiles(): Promise<AssetStoreFile[]>
  /** Delete one exact file previously returned by listFiles. */
  deleteFile(teamId: string, kind: 'manifests' | 'objects', key: string): Promise<void>
  deleteManifest(teamId: string, digest: string): Promise<void>
  deleteObject(teamId: string, digest: string): Promise<void>
}

export const segmentEncode = (value: string): string => {
  let out = ''
  for (const byte of Buffer.from(value, 'utf8')) {
    if (
      (byte >= 0x41 && byte <= 0x5a) ||
      (byte >= 0x61 && byte <= 0x7a) ||
      (byte >= 0x30 && byte <= 0x39) ||
      byte === 0x5f ||
      byte === 0x2d
    ) {
      out += String.fromCharCode(byte)
    } else {
      out += `%${byte.toString(16).toUpperCase().padStart(2, '0')}`
    }
  }
  return out
}

export const hex = (bytes: Uint8Array): string => createHash('sha256').update(bytes).digest('hex')

export const segmentDecode = (value: string): string | null => {
  try {
    return decodeURIComponent(value)
  } catch {
    // ignore: malformed percent-encoding cannot be a team segment written by segmentEncode.
    return null
  }
}

export const canonicalFileDigest = (kind: 'manifests' | 'objects', key: string): string | null => {
  if (kind === 'objects') return /^[0-9a-f]{64}$/.test(key) ? key : null
  const match = /^([0-9a-f]{64})\.json$/.exec(key)
  return match?.[1] ?? null
}

export const validFileKey = (key: string): boolean =>
  key.length > 0 && key !== '.' && key !== '..' && !key.includes('/') && !key.includes('\0')

const isEnoent = (error: unknown): boolean =>
  (error as NodeJS.ErrnoException | null)?.code === 'ENOENT'

export async function mapBounded<T, R>(
  values: readonly T[],
  concurrency: number,
  fn: (value: T) => Promise<R>
): Promise<R[]> {
  const results = new Array<R>(values.length)
  let next = 0
  await Promise.all(
    Array.from({ length: Math.min(concurrency, values.length) }, async () => {
      for (;;) {
        const index = next++
        if (index >= values.length) return
        results[index] = await fn(values[index]!)
      }
    })
  )
  return results
}
export const assertDigest = (digest: string): void => {
  if (!/^[0-9a-f]{64}$/.test(digest)) throw new Error('asset digest must be 64 lowercase hex')
}

export class DirAssetStore implements AssetStore {
  constructor(private readonly root: string) {}

  private dir(teamId: string, kind: 'manifests' | 'objects'): string {
    return join(this.root, segmentEncode(teamId), kind)
  }

  private async write(path: string, bytes: Uint8Array): Promise<void> {
    // Group-readable so the unprivileged backup-runner (fixed state group
    // 10002 on the shared volume) can archive assets without running as root.
    await mkdir(join(path, '..'), { recursive: true, mode: 0o750 })
    const tmp = `${path}.${randomUUID()}.tmp`
    await writeFile(tmp, bytes, { mode: 0o640 })
    await rename(tmp, path)
  }

  async putManifest(teamId: string, digest: string, bytes: Uint8Array): Promise<void> {
    assertDigest(digest)
    if (hex(bytes) !== digest) throw new Error('manifest digest mismatch')
    await this.write(join(this.dir(teamId, 'manifests'), `${digest}.json`), bytes)
  }

  async hasManifest(teamId: string, digest: string): Promise<boolean> {
    assertDigest(digest)
    try {
      return (await stat(join(this.dir(teamId, 'manifests'), `${digest}.json`))).isFile()
    } catch {
      // ignore: an unreadable or missing object is treated as absent by the content-addressed probe.
      return false
    }
  }

  async putObject(teamId: string, digest: string, bytes: Uint8Array): Promise<void> {
    assertDigest(digest)
    if (hex(bytes) !== digest) throw new Error('object digest mismatch')
    await this.write(join(this.dir(teamId, 'objects'), digest), bytes)
  }

  async hasObject(teamId: string, digest: string): Promise<boolean> {
    assertDigest(digest)
    try {
      return (await stat(join(this.dir(teamId, 'objects'), digest))).isFile()
    } catch {
      // ignore: an unreadable or missing object is treated as absent by the content-addressed probe.
      return false
    }
  }

  async getManifest(teamId: string, digest: string): Promise<Uint8Array | null> {
    assertDigest(digest)
    try {
      return new Uint8Array(await readFile(join(this.dir(teamId, 'manifests'), `${digest}.json`)))
    } catch {
      // ignore: the store contract represents unreadable or missing bytes as null.
      return null
    }
  }

  async getObject(teamId: string, digest: string): Promise<Uint8Array | null> {
    assertDigest(digest)
    try {
      return new Uint8Array(await readFile(join(this.dir(teamId, 'objects'), digest)))
    } catch {
      // ignore: the store contract represents unreadable or missing bytes as null.
      return null
    }
  }

  async statObject(teamId: string, digest: string): Promise<number | null> {
    assertDigest(digest)
    try {
      const info = await stat(join(this.dir(teamId, 'objects'), digest))
      return info.isFile() ? info.size : null
    } catch {
      // ignore: the batch probe contract represents unreadable or missing bytes as null.
      return null
    }
  }

  async statObjects(
    teamId: string,
    digests: readonly string[]
  ): Promise<ReadonlyMap<string, number | null>> {
    const unique = [...new Set(digests)]
    const sizes = await mapBounded(unique, 32, (objectDigest) =>
      this.statObject(teamId, objectDigest)
    )
    return new Map(unique.map((objectDigest, index) => [objectDigest, sizes[index] ?? null]))
  }

  async listFiles(): Promise<AssetStoreFile[]> {
    const out: AssetStoreFile[] = []
    let teams
    try {
      teams = await readdir(this.root, { withFileTypes: true })
    } catch (error) {
      if (isEnoent(error)) return out
      throw error
    }
    for (const teamDir of teams) {
      if (!teamDir.isDirectory()) continue
      const teamId = segmentDecode(teamDir.name)
      if (teamId === null) continue
      for (const kind of ['manifests', 'objects'] as const) {
        const dir = join(this.root, teamDir.name, kind)
        let files
        try {
          files = await readdir(dir, { withFileTypes: true })
        } catch (error) {
          if (isEnoent(error)) continue
          throw error
        }
        const regular = files.filter((file) => file.isFile()).map((file) => file.name)
        const stats = await mapBounded(regular, 32, async (key) => {
          try {
            return await stat(join(dir, key))
          } catch (error) {
            if (isEnoent(error)) return null
            throw error
          }
        })
        for (const [index, key] of regular.entries()) {
          const info = stats[index]
          if (!info?.isFile()) continue
          out.push({
            teamId,
            kind,
            key,
            digest: canonicalFileDigest(kind, key),
            modifiedAt: info.mtime,
          })
        }
      }
    }
    return out
  }

  async deleteFile(teamId: string, kind: 'manifests' | 'objects', key: string): Promise<void> {
    if (!validFileKey(key)) throw new Error('invalid asset file key')
    await rm(join(this.dir(teamId, kind), key), { force: true })
  }

  async deleteManifest(teamId: string, digest: string): Promise<void> {
    assertDigest(digest)
    try {
      await rm(join(this.dir(teamId, 'manifests'), `${digest}.json`), { force: true })
    } catch {
      // ignore: byte deletion is best effort; retention or the orphan sweep can retry it.
    }
  }

  async deleteObject(teamId: string, digest: string): Promise<void> {
    assertDigest(digest)
    try {
      await rm(join(this.dir(teamId, 'objects'), digest), { force: true })
    } catch {
      // ignore: byte deletion is best effort; retention or the orphan sweep can retry it.
    }
  }
}

/** Test-only in-memory store. */
export class MemoryAssetStore implements AssetStore {
  readonly manifests = new Map<string, Uint8Array>()
  readonly objects = new Map<string, Uint8Array>()
  private readonly writeTimes = new Map<string, number>()
  private key(teamId: string, digest: string): string {
    return `${teamId}:${digest}`
  }
  async putManifest(teamId: string, digest: string, bytes: Uint8Array): Promise<void> {
    assertDigest(digest)
    if (hex(bytes) !== digest) throw new Error('manifest digest mismatch')
    this.manifests.set(this.key(teamId, digest), bytes)
    this.writeTimes.set(`manifests:${this.key(teamId, digest)}`, Date.now())
  }
  async hasManifest(teamId: string, digest: string): Promise<boolean> {
    assertDigest(digest)
    return this.manifests.has(this.key(teamId, digest))
  }
  async putObject(teamId: string, digest: string, bytes: Uint8Array): Promise<void> {
    assertDigest(digest)
    if (hex(bytes) !== digest) throw new Error('object digest mismatch')
    this.objects.set(this.key(teamId, digest), bytes)
    this.writeTimes.set(`objects:${this.key(teamId, digest)}`, Date.now())
  }
  async hasObject(teamId: string, digest: string): Promise<boolean> {
    assertDigest(digest)
    return this.objects.has(this.key(teamId, digest))
  }
  async getManifest(teamId: string, digest: string): Promise<Uint8Array | null> {
    assertDigest(digest)
    return this.manifests.get(this.key(teamId, digest)) ?? null
  }
  async getObject(teamId: string, digest: string): Promise<Uint8Array | null> {
    assertDigest(digest)
    return this.objects.get(this.key(teamId, digest)) ?? null
  }
  async statObject(teamId: string, digest: string): Promise<number | null> {
    assertDigest(digest)
    const bytes = this.objects.get(this.key(teamId, digest))
    return bytes ? bytes.byteLength : null
  }
  async statObjects(
    teamId: string,
    digests: readonly string[]
  ): Promise<ReadonlyMap<string, number | null>> {
    return new Map(
      [...new Set(digests)].map((objectDigest) => [
        objectDigest,
        this.objects.has(this.key(teamId, objectDigest))
          ? this.objects.get(this.key(teamId, objectDigest))!.byteLength
          : null,
      ])
    )
  }

  async listFiles(): Promise<AssetStoreFile[]> {
    const out: AssetStoreFile[] = []
    for (const [key] of this.manifests) {
      const separator = key.indexOf(':')
      const teamId = key.slice(0, separator)
      const digest = key.slice(separator + 1)
      out.push({
        teamId,
        kind: 'manifests',
        key: `${digest}.json`,
        digest,
        modifiedAt: new Date(this.writeTimes.get(`manifests:${key}`) ?? Date.now()),
      })
    }
    for (const [key] of this.objects) {
      const separator = key.indexOf(':')
      const teamId = key.slice(0, separator)
      const digest = key.slice(separator + 1)
      out.push({
        teamId,
        kind: 'objects',
        key: digest,
        digest,
        modifiedAt: new Date(this.writeTimes.get(`objects:${key}`) ?? Date.now()),
      })
    }
    return out
  }

  async deleteFile(teamId: string, kind: 'manifests' | 'objects', key: string): Promise<void> {
    const digest = canonicalFileDigest(kind, key)
    if (!digest) return
    if (kind === 'manifests') this.manifests.delete(this.key(teamId, digest))
    else this.objects.delete(this.key(teamId, digest))
  }
  async deleteManifest(teamId: string, digest: string): Promise<void> {
    assertDigest(digest)
    this.manifests.delete(this.key(teamId, digest))
  }
  async deleteObject(teamId: string, digest: string): Promise<void> {
    assertDigest(digest)
    this.objects.delete(this.key(teamId, digest))
  }
}
