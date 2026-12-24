/** Canonical storage coordinates for every SecretsCipher-protected value.
 * Keeping them in one module makes call sites and the boot migration derive
 * identical AAD and makes a missing table/column inventory entry visible in
 * one place. */
import { secretRowKey, type SecretEncryptionContext } from './secretsCipher.js'

const context = (table: string, row: string, column: string): SecretEncryptionContext => ({
  table,
  row,
  column,
})
const key = secretRowKey

export const secretContexts = {
  backupDestinationSecretKey: (id: string) =>
    context('plane_backup_destinations', key({ id }), 'secret_key'),
  mfaTotpSecret: (principalKind: string, login: string) =>
    context('plane_mfa_totp', key({ login, principal_kind: principalKind }), 'secret_sealed'),
  hyperdriveCredentialPassword: (hyperdriveId: string) =>
    context('plane_hyperdrives', key({ hyperdrive_id: hyperdriveId }), 'credential_password'),
  pgTenantCredentialToken: (pgId: string) =>
    context('plane_pg_tenants', key({ pg_id: pgId }), 'credential_token'),
  workerSecret: (workerId: string, secretKey: string) =>
    context('plane_secrets', key({ key: secretKey, worker_id: workerId }), 'value'),
  certificatePrivateKey: (fingerprint: string) =>
    context('plane_certificates', key({ fingerprint }), 'private_key_enc'),
  mtlsCertificatePrivateKey: (certificateId: string) =>
    context('plane_mtls_certificates', key({ certificate_id: certificateId }), 'private_key_enc'),
  gitRepositoryBuildEnvironment: (bindingId: string) =>
    context('plane_git_repositories', key({ binding_id: bindingId }), 'build_environment'),
  gitDeploymentBuildEnvironment: (deploymentId: string) =>
    context('plane_git_deployments', key({ deployment_id: deploymentId }), 'build_environment'),
  gitConnectionAccessToken: (connectionId: string) =>
    context('plane_git_connections', key({ connection_id: connectionId }), 'access_token'),
  gitConnectionWebhookSecret: (connectionId: string) =>
    context('plane_git_connections', key({ connection_id: connectionId }), 'webhook_secret'),
  secretsStoreValue: (teamId: string, storeId: string, secretName: string) =>
    context(
      'plane_secrets_store',
      key({ secret_name: secretName, store_id: storeId, team_id: teamId }),
      'value'
    ),
  r2MountCredentials: (bucketId: string) =>
    context('plane_r2_mounts', key({ bucket_id: bucketId }), 'credentials'),
  r2MountNextCredentials: (bucketId: string) =>
    context('plane_r2_mounts', key({ bucket_id: bucketId }), 'next_credentials'),
  r2S3TokenSecret: (id: string) => context('plane_r2_s3_tokens', key({ id }), 'secret_enc'),
  containerEnvSnapshot: (snapshotId: string) =>
    context('plane_container_env_snapshots', key({ snapshot_id: snapshotId }), 'ciphertext'),
  containerBuildEnvironment: (containerId: string) =>
    context('plane_containers', key({ container_id: containerId }), 'build_environment'),
  containerSecret: (containerId: string, secretKey: string) =>
    context('plane_container_secrets', key({ container_id: containerId, key: secretKey }), 'value'),
  containerStackValueTemplate: (valueId: string, containerId: string, kind: string, key: string) =>
    context(
      'plane_container_stack_value_refs',
      secretRowKey({ value_id: valueId, container_id: containerId, kind, key }),
      'template_sealed'
    ),
  cloudflareToken: (team: string, id: string) =>
    context('plane_cloudflare_tokens', key({ team_id: team, id }), 'sealed'),
  registryCredentialPassword: (credentialRef: string) =>
    context('plane_registry_credentials', key({ credential_ref: credentialRef }), 'password'),
  gitPreviewSettingsEnvironment: (bindingId: string) =>
    context('plane_git_preview_settings', key({ binding_id: bindingId }), 'environment'),
  gitPreviewAccessToken: (previewId: string) =>
    context('plane_git_previews', key({ preview_id: previewId }), 'access_token'),
  versionPreviewAccessToken: (previewId: string) =>
    context('plane_version_previews', key({ preview_id: previewId }), 'access_token'),
  notificationChannelUrl: (channelId: string) =>
    context('plane_notification_channels', key({ channel_id: channelId }), 'url_sealed'),
  notificationChannelSecret: (channelId: string) =>
    context('plane_notification_channels', key({ channel_id: channelId }), 'secret_sealed'),
  logExportDestination: (exportId: string) =>
    context('plane_log_exports', key({ export_id: exportId }), 'destination_sealed'),
  githubAppPrivateKey: (appId: string) =>
    context('plane_github_apps', key({ app_id: appId }), 'private_key_enc'),
  githubAppWebhookSecret: (appId: string) =>
    context('plane_github_apps', key({ app_id: appId }), 'webhook_secret_enc'),
  githubAppClientSecret: (appId: string) =>
    context('plane_github_apps', key({ app_id: appId }), 'client_secret_enc'),
  runtimeSettingsPayload: (name: string) =>
    context('plane_runtime_settings', key({ name }), 'payload'),
  extensionConfigValue: (extensionId: string, configKey: string) =>
    context('plane_extension_configs', key({ extension_id: extensionId, key: configKey }), 'value'),
  postgresTlsCaPrivateKey: (id: string) =>
    context('plane_postgres_tls_ca', key({ id }), 'private_key'),
  oauthAuthorizationCodePrincipalCredential: (codeHash: string) =>
    context(
      'plane_oauth_authorization_codes',
      key({ code_hash: codeHash }),
      'principal_credential'
    ),
  oauthTokenPrincipalCredential: (accessTokenHash: string) =>
    context(
      'plane_oauth_tokens',
      key({ access_token_hash: accessTokenHash }),
      'principal_credential'
    ),
  mcpDelegatedCredentialTransient: (credentialFingerprint: string) =>
    context(
      'mcp_delegated_credential_transient',
      key({ credential_fingerprint: credentialFingerprint }),
      'credential'
    ),
  browserRunToken: (opId: string) => context('plane_cell_ops', key({ id: opId }), 'payload'),
}
