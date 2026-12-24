import type { Hono } from 'hono'
import { rows, type AdminDeps } from './context.js'
import { parseExtensionManifest, publicExtensionManifest } from '../extensionManifest.js'

/** Public navigation manifests for registered console extensions. Routing
 *  facts (notably the internal base URL) and identity minting stay on the
 *  plane-internal extension channel; this authenticated read carries only
 *  what a browser needs to render navigation. */
export function registerExtensions(app: Hono, deps: AdminDeps): void {
  app.get('/api/v1/extensions', async (c) => {
    const extensionRows = await rows(
      deps,
      'select manifest from plane_extensions order by extension_id'
    )
    const extensions = extensionRows.map((row) => {
      const raw = row.manifest
      return publicExtensionManifest(
        parseExtensionManifest(typeof raw === 'string' ? JSON.parse(raw) : raw)
      )
    })
    return c.json({ data: { extensions } })
  })
}
