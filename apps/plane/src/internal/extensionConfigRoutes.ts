/**
 * Internal extension configuration channel. Authentication is the extension
 * credential the registry middleware (`registerExtensions`) has already
 * verified: the route derives the owner from that credential and never
 * accepts an extension id as proof. Register it after `registerExtensions`.
 */
import type { Context, Hono } from 'hono'
import type { Pool } from 'pg'
import { z } from 'zod'
import { OfControlError } from 'openflare-control'
import { extensionConfigId } from '../admin/extensionConfigs.js'
import { secretContexts } from '../secretContexts.js'
import type { SecretsCipher } from '../secretsCipher.js'

export interface InternalExtensionConfigDeps {
  pool: Pool
  secrets: SecretsCipher
}

const configQuery = z.object({ extensionId: extensionConfigId.optional() }).strict()

function extensionPrincipal(c: Context): { id: string } {
  const id = c.get('apiKey')?.extensionId
  // Defence in depth: the registry middleware rejects any other credential.
  if (!id) throw new OfControlError(401, 'Invalid extension credential')
  return { id }
}

export function registerInternalExtensionConfigRoutes(
  app: Hono,
  deps: InternalExtensionConfigDeps
): void {
  app.get('/api/internal/extensions/config', async (c) => {
    c.header('Cache-Control', 'no-store')
    const principal = extensionPrincipal(c)
    const query = configQuery.parse(c.req.query())
    if (query.extensionId !== undefined && query.extensionId !== principal.id) {
      throw new OfControlError(
        403,
        'An extension can read only its own configuration',
        'OF_EXTENSION_CONFIG_FORBIDDEN'
      )
    }
    const { rows: configs } = await deps.pool.query(
      `select key,value,size_bytes,sha256,content_type,revision,updated_at
         from plane_extension_configs where extension_id=$1 order by key`,
      [principal.id]
    )
    const values = []
    for (const row of configs) {
      let plaintext: Buffer
      try {
        plaintext = deps.secrets.decryptBytes(
          row.value as Uint8Array,
          secretContexts.extensionConfigValue(principal.id, String(row.key))
        )
      } catch {
        throw new OfControlError(
          503,
          'Extension configuration cannot be decrypted',
          'OF_EXTENSION_CONFIG_UNAVAILABLE'
        )
      }
      values.push({
        key: String(row.key),
        valueBase64: plaintext.toString('base64'),
        contentType: String(row.content_type),
        sizeBytes: Number(row.size_bytes),
        sha256: String(row.sha256),
        revision: Number(row.revision),
        updatedAt: new Date(row.updated_at as string | Date).toISOString(),
      })
    }
    return c.json({ data: { extensionId: principal.id, configs: values } })
  })
}
