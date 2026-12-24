import { z } from 'zod'
import { extensionManifestInput } from '../admin/extensions.js'
import { named, timestamp } from './schemaSupport.js'

export const Extension = named(
  'Extension',
  z.looseObject({
    id: z.string(),
    displayName: z.string(),
    version: z.string(),
    extensionApi: z.number().int(),
    manifest: extensionManifestInput,
    status: z.enum(['healthy', 'degraded', 'unhealthy', 'offline']),
    statusReason: z.string().nullable(),
    registeredAt: timestamp,
    lastSeenAt: timestamp,
  }),
  'Registered out-of-process plane extension metadata and derived health. ' +
    '`status` becomes `offline` in reads when no heartbeat arrived for 90 seconds.'
)

export const ExtensionCredential = named(
  'ExtensionCredential',
  z.looseObject({
    id: z.string(),
    extensionId: z.string(),
    label: z.string(),
    scopes: z.array(z.string()),
    createdAt: timestamp,
    expiresAt: timestamp,
    revoked: z.boolean(),
    revokedAt: timestamp,
    lastUsedAt: timestamp,
  }),
  'Extension credential metadata. The plaintext token is returned once at creation; only its hash is stored.'
)
