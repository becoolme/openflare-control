import type { StepUpCatalogEntry } from './catalogCommon.js'

/** Extension registry governance (#2347). Credential administration is the
 * owner surface named in the extension design; deregistration is separate
 * because it revokes every credential of the extension at once. */
export const EXTENSION_INSTALLATION_ENTRIES: readonly StepUpCatalogEntry[] = [
  [
    'system.extensions.credentials',
    'high',
    'Create or revoke extension credentials',
    [
      'POST /api/v1/system/extensions/:id/credentials',
      'DELETE /api/v1/system/extensions/:id/credentials/:credentialId',
    ],
  ],
  [
    'system.extensions.deregister',
    'high',
    'Deregister an extension and revoke its credentials',
    ['DELETE /api/v1/system/extensions/:id'],
  ],
]

/** Extension configuration values (#2350): writing one is a secret write, so
 * it sits with the secrets-store entries in the secrets category. */
export const EXTENSION_CONFIG_ENTRIES: readonly StepUpCatalogEntry[] = [
  [
    'extension_config.set',
    'high',
    'Set an extension configuration value',
    ['PUT /api/v1/system/extensions/:id/config/:key'],
  ],
  [
    'extension_config.delete',
    'medium',
    'Delete an extension configuration value',
    ['DELETE /api/v1/system/extensions/:id/config/:key'],
  ],
]
