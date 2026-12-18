/** Filesystem BundleStore for the reference plane (`PLANE_BUNDLE_DIR`). */
import { mkdir, readFile, rename, stat, unlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import type { BundleStore } from 'openflare-control'

export class DirBundleStore implements BundleStore {
  constructor(private readonly dir: string) {}

  async put(key: string, body: Uint8Array): Promise<{ key: string; sha256: string }> {
    // The key segment is the BUNDLE digest (sha256 of the canonical runtime
    // manifest for real artifacts), not necessarily sha256(body): the stored
    // document carries the manifest digest inside it. The route verifies the
    // body; this store only owns the content-addressed file.
    const digest = key.split('/').pop() ?? ''
    if (!/^[0-9a-f]{64}$/.test(digest)) throw new Error('bundle key must end in a 64-hex digest')
    // Group-readable (fixed state group 10002 on the shared volume) so the
    // unprivileged backup-runner can archive bundles without running as root.
    await mkdir(this.dir, { recursive: true, mode: 0o750 })
    // Crash mid-write must never leave a partial bundle at the digest path —
    // readers treat the file as the content-addressed truth.
    const tmp = join(this.dir, `${digest}.${randomUUID()}.tmp`)
    await writeFile(tmp, body, { mode: 0o640 })
    await rename(tmp, join(this.dir, digest))
    return { key, sha256: digest }
  }

  async get(key: string) {
    const name = key.split('/').pop() ?? ''
    if (!/^[0-9a-f]{64}$/.test(name)) return null
    try {
      const body = await readFile(join(this.dir, name))
      return {
        stream: new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(body)
            controller.close()
          },
        }),
        bytes: body.byteLength,
      }
    } catch {
      return null
    }
  }

  async has(key: string): Promise<boolean> {
    const name = key.split('/').pop() ?? ''
    if (!/^[0-9a-f]{64}$/.test(name)) return false
    try {
      return (await stat(join(this.dir, name))).isFile()
    } catch {
      return false
    }
  }

  /** Retention GC: drop the content-addressed file. Missing bytes are already
   * the desired state, so ENOENT is not an error (an interrupted previous
   * delete must not fail every later sweep). */
  async delete(key: string, opts: { signal?: AbortSignal } = {}): Promise<void> {
    opts.signal?.throwIfAborted()
    const name = key.split('/').pop() ?? ''
    if (!/^[0-9a-f]{64}$/.test(name)) throw new Error('bundle key must end in a 64-hex digest')
    try {
      await unlink(join(this.dir, name))
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
  }
}
