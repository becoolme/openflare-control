/**
 * PG binding resource/credential namespaces — server-minted prefixes
 * shared by the deploy adapter, compute.desired and render-inputs, so the
 * three never disagree on a namespace.
 */
/** `ofpg:<databaseTenantId>` — binding `resourceId` namespace. */
export const OF_PG_RESOURCE_PREFIX = 'ofpg:'
/** `ofpgcred:<databaseTenantId>` — versionless render-inputs key. */
export const OF_PG_CREDENTIAL_PREFIX = 'ofpgcred:'
