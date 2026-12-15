import type { Hono } from 'hono'
import type { PoolClient } from 'pg'
import { OfControlError, bundleKeyFor, verifyRuntimeBundle } from 'openflare-control'
import { type AdminDeps, digest, parse, readBody, sha256 } from './context.js'
import { deleteFailedDeployBytes } from '../bundleRetention.js'

/**
 * Verify and store one bundle object. Management uploads retain the legacy
 * raw-body digest form for old fixtures/clients; scoped artifact uploads pass
 * `requireRuntimeBundle` so only the canonical self-verifying runtime stored
 * document is accepted.
 */
export async function uploadPlaneBundle(
  deps: AdminDeps,
  d: string,
  bytes: Uint8Array,
  options: { requireRuntimeBundle?: boolean } = {}
): Promise<void> {
  const legacy = !options.requireRuntimeBundle && sha256(bytes) === d
  if (!legacy && !verifyRuntimeBundle(d, bytes)) {
    throw new OfControlError(400, 'Digest does not match the runtime bundle or body')
  }
  const key = bundleKeyFor(d)
  // Bytes first, registration second: a failed byte write must never leave a
  // live registry row pointing at missing content. The byte write is outside
  // the database transaction, so a concurrent failed-deploy cleanup can still
  // reclaim this identical digest before registration. Re-probe and repair it
  // under the bundle mutation lock, which serializes that cleanup, version
  // admission and retention, then commit the row only after the bytes are
  // known to exist. A crash before commit leaves unreferenced bytes rather than a
  // phantom registry row; ordinary registration failures are cleaned up below.
  try {
    await deps.bundleStore.put(key, bytes)
    const client = await deps.pool.connect()
    try {
      await client.query('begin')
      await client.query('select pg_advisory_xact_lock(hashtextextended($1,0))', ['plane-bundles'])
      const present = deps.bundleStore.has ? await deps.bundleStore.has(key) : false
      if (!present) await deps.bundleStore.put(key, bytes)
      await (
        deps.store as unknown as {
          registerBundleObject(
            input: { digest: string; bytes: number; createdById?: string | null },
            client?: PoolClient
          ): Promise<void>
        }
      ).registerBundleObject(
        {
          digest: d,
          bytes: bytes.byteLength,
          createdById: 'plane-api',
        },
        client
      )
      await client.query('commit')
    } catch (error) {
      await client.query('rollback').catch(() => undefined)
      throw error
    } finally {
      client.release()
    }
  } catch (error) {
    // The registry transaction rolls back for ordinary failures; for an
    // uncertain commit failure this recheck is exactly what keeps bytes owned
    // by a row that did commit. Unreferenced bytes are not useful without the
    // registry row, so reclaim them rather than shifting the leak to the
    // object store. The transaction client is always released before this
    // second pool connection is requested, so a size-one pool cannot deadlock.
    await deleteFailedDeployBytes(deps.pool, deps.bundleStore, d).catch(() => false)
    throw error
  }
}

export function registerBundles(app: Hono, deps: AdminDeps): void {
  app.put('/api/v1/cells/:cellId/bundles/:digest', async (c) => {
    const d = c.req.param('digest')
    parse(digest, d)
    const max = deps.maxBundleBytes ?? 128 * 1024 * 1024
    const bytes = new Uint8Array(await readBody(c, max))
    await uploadPlaneBundle(deps, d, bytes)
    return c.json({ data: { digest: d, bytes: bytes.byteLength } }, 201)
  })

  app.get('/api/v1/cells/:cellId/bundles/:digest', async (c) => {
    const d = c.req.param('digest')
    parse(digest, d)
    const object = await deps.bundleStore.get(bundleKeyFor(d))
    if (!object) throw new OfControlError(404, 'Bundle not found')
    const bytes = new Uint8Array(await new Response(object.stream).arrayBuffer())
    return c.body(bytes, 200, { 'Content-Type': 'application/octet-stream' })
  })
}
