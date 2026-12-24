/**
 * Internal extension configuration channel. Authentication is an API key
 * whose `extension_id` binds it to exactly one extension; the route derives
 * the owner from the credential and never accepts an extension id as proof.
 */
import type { Hono } from 'hono'
import { createHash } from 'node:crypto'
import type { Pool } from 'pg'
import { z } from 'zod'
import { OfControlError } from 'openflare-control'
import { API_KEY_TOUCH_INTERVAL_MS, shouldTouchApiKeyLastUsed } from '../admin/apiKeys.js'
import { extensionConfigId } from '../admin/extensionConfigs.js'
import { secretContexts } from '../secretContexts.js'
import type { SecretsCipher } from '../secretsCipher.js'

export interface InternalExtensionConfigDeps {
  pool: Pool
  secrets: SecretsCipher
}

const tokenHash = (token: string) => createHash('sha256').update(token).digest('hex')
const configQuery = z.object({ extensionId: extensionConfigId.optional() }).strict()

declare module 'hono' {
  interface ContextVariableMap {
    extensionPrincipal?: { id: string; keyId: string }
  }
}

export function registerInternalExtensionConfigRoutes(
  app: Hono,
  deps: InternalExtensionConfigDeps
): void {
  app.use('/api/internal/extensions/*', async (c, next) => {
    c.header('Cache-Control', 'no-store')
    const header = c.req.header('authorization') ?? ''
    const token = header.startsWith('Bearer ') ? header.slice(7).trim() : ''
    if (!token) {
      throw new OfControlError(401, 'Invalid extension credential', 'OF_EXTENSION_UNAUTHORIZED')
    }
    const {
      rows: [key],
    } = await deps.pool.query(
      `select id, extension_id, last_used_at from plane_api_keys
        where token_hash=$1 and revoked_at is null and (expires_at is null or expires_at>now())`,
      [tokenHash(token)]
    )
    if (!key) {
      throw new OfControlError(401, 'Invalid extension credential', 'OF_EXTENSION_UNAUTHORIZED')
    }
    if (typeof key.extension_id !== 'string' || key.extension_id.length === 0) {
      throw new OfControlError(
        403,
        'This credential is not bound to an extension',
        'OF_EXTENSION_CREDENTIAL_REQUIRED'
      )
    }
    if (shouldTouchApiKeyLastUsed(key.last_used_at)) {
      deps.pool
        .query(
          `update plane_api_keys set last_used_at=now()
            where id=$1 and (last_used_at is null or last_used_at < now() - make_interval(secs => $2::double precision))`,
          [key.id, API_KEY_TOUCH_INTERVAL_MS / 1000]
        )
        .catch(() => {})
    }
    c.set('extensionPrincipal', { id: key.extension_id, keyId: String(key.id) })
    c.set('auditActor', { kind: 'api_key', id: String(key.id) })
    await next()
  })

  app.get('/api/internal/extensions/config', async (c) => {
    const principal = c.get('extensionPrincipal')!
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
