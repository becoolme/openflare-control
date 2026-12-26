import { z } from 'zod'
import { ofExtensionManifestInput } from 'openflare-control'
import { named, timestamp } from './schemaSupport.js'

export const Extension = named(
  'Extension',
  z.looseObject({
    id: z.string(),
    displayName: z.string(),
    version: z.string(),
    extensionApi: z.number().int(),
    identityKeyId: z
      .string()
      .nullable()
      .describe('Id of the extension credential key whose request last registered or heartbeated.'),
    manifest: ofExtensionManifestInput,
    status: z.enum(['healthy', 'degraded', 'unhealthy', 'offline']),
    statusReason: z.string().nullable(),
    registeredAt: timestamp,
    lastSeenAt: timestamp,
    lastHeartbeatAt: timestamp,
  }),
  'Registered out-of-process plane extension metadata and derived health. ' +
    '`status` becomes `offline` in reads when no heartbeat arrived for 90 seconds; ' +
    '`lastHeartbeatAt` is null until the first heartbeat and does not advance on registration.'
)

export const ExtensionNav = named(
  'ExtensionNav',
  z.strictObject({
    id: z.string(),
    displayName: z.string(),
    navItems: z.array(
      z.strictObject({
        id: z.string(),
        label: z.string(),
        path: z.string(),
        icon: z.string().optional(),
      })
    ),
  }),
  'Console navigation entries of one online extension with a console UI. Internal routing facts such as `ui.baseUrl` are never included.'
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
