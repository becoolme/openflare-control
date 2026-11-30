import type { Hono } from 'hono'
import { VrtControlError, bundleKeyFor, verifyRuntimeBundle } from 'openflare-control'
import { type AdminDeps, digest, parse, readBody, sha256 } from './context.js'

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
    throw new VrtControlError(400, 'Digest does not match the runtime bundle or body')
  }
  await deps.store.registerBundleObject({
    digest: d,
    bytes: bytes.byteLength,
    createdById: 'plane-api',
  })
  await deps.bundleStore.put(bundleKeyFor(d), bytes)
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
    if (!object) throw new VrtControlError(404, 'Bundle not found')
    const bytes = new Uint8Array(await new Response(object.stream).arrayBuffer())
    return c.body(bytes, 200, { 'Content-Type': 'application/octet-stream' })
  })
}
