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
