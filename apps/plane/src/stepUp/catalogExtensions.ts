import type { StepUpCatalogEntry } from './catalogCommon.js'

/** Extension registry and credential management (installation category). */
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
    'Deregister an extension',
    ['DELETE /api/v1/system/extensions/:id'],
  ],
  [
    'system.extensions.config.update',
    'high',
    'Change extension configuration',
    ['PUT /api/v1/system/extensions/:id/config'],
  ],
]
