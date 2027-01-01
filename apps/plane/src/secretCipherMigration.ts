/** One-shot v1/plaintext to v2 sealed-secret migration.
 *
 * The migration is deliberately explicit rather than a read-path fallback: it
 * runs at boot before the plane serves traffic, reseals every inventoried
 * secret column under that row's v2 AAD, validates any v2 rows left by an
 * interrupted earlier attempt, and records completion. A plaintext row that
 * appears after completion is therefore never trusted as a secret value.
 */
import type { Pool, PoolClient } from 'pg'
import {
  sealedSecretFormat,
  type SecretEncryptionContext,
  type SecretsCipher,
} from './secretsCipher.js'
import { secretContexts } from './secretContexts.js'
import { sqlFragment } from './sqlFragment.js'

const MIGRATION_LOCK = 'openflare-plane-secrets-cipher-v2'
const MIGRATION_VERSION = 2
const BATCH_SIZE = 200

interface ColumnMigration {
  column: string
  context: (row: Record<string, unknown>) => SecretEncryptionContext
}

interface TableMigration {
  table: string
  primaryKey: string[]
  columns: ColumnMigration[]
}

const value = (row: Record<string, unknown>, column: string): string => String(row[column])

const TABLE_MIGRATIONS: TableMigration[] = [
  {
    table: 'plane_backup_destinations',
    primaryKey: ['id'],
    columns: [
      {
        column: 'secret_key',
        context: (row) => secretContexts.backupDestinationSecretKey(value(row, 'id')),
      },
    ],
  },
  {
    table: 'plane_mfa_totp',
    primaryKey: ['principal_kind', 'login'],
    columns: [
      {
        column: 'secret_sealed',
        context: (row) =>
          secretContexts.mfaTotpSecret(value(row, 'principal_kind'), value(row, 'login')),
      },
    ],
  },
  {
    table: 'plane_hyperdrives',
    primaryKey: ['hyperdrive_id'],
    columns: [
      {
        column: 'credential_password',
        context: (row) => secretContexts.hyperdriveCredentialPassword(value(row, 'hyperdrive_id')),
      },
    ],
  },
  {
    table: 'plane_pg_tenants',
    primaryKey: ['pg_id'],
    columns: [
      {
        column: 'credential_token',
        context: (row) => secretContexts.pgTenantCredentialToken(value(row, 'pg_id')),
      },
    ],
  },
  {
    table: 'plane_secrets',
    primaryKey: ['worker_id', 'key'],
    columns: [
      {
        column: 'value',
        context: (row) => secretContexts.workerSecret(value(row, 'worker_id'), value(row, 'key')),
      },
    ],
  },
  {
    table: 'plane_certificates',
    primaryKey: ['fingerprint'],
    columns: [
      {
        column: 'private_key_enc',
        context: (row) => secretContexts.certificatePrivateKey(value(row, 'fingerprint')),
      },
    ],
  },
  {
    table: 'plane_mtls_certificates',
    primaryKey: ['certificate_id'],
    columns: [
      {
        column: 'private_key_enc',
        context: (row) => secretContexts.mtlsCertificatePrivateKey(value(row, 'certificate_id')),
      },
    ],
  },
  {
    table: 'plane_git_repositories',
    primaryKey: ['binding_id'],
    columns: [
      {
        column: 'build_environment',
        context: (row) => secretContexts.gitRepositoryBuildEnvironment(value(row, 'binding_id')),
      },
    ],
  },
  {
    table: 'plane_git_deployments',
    primaryKey: ['deployment_id'],
    columns: [
      {
        column: 'build_environment',
        context: (row) => secretContexts.gitDeploymentBuildEnvironment(value(row, 'deployment_id')),
      },
    ],
  },
  {
    table: 'plane_git_connections',
    primaryKey: ['connection_id'],
    columns: [
      {
        column: 'access_token',
        context: (row) => secretContexts.gitConnectionAccessToken(value(row, 'connection_id')),
      },
      {
        column: 'webhook_secret',
        context: (row) => secretContexts.gitConnectionWebhookSecret(value(row, 'connection_id')),
      },
    ],
  },
  {
    table: 'plane_secrets_store',
    primaryKey: ['team_id', 'store_id', 'secret_name'],
    columns: [
      {
        column: 'value',
        context: (row) =>
          secretContexts.secretsStoreValue(
            value(row, 'team_id'),
            value(row, 'store_id'),
            value(row, 'secret_name')
          ),
      },
    ],
  },
  {
    table: 'plane_r2_mounts',
    primaryKey: ['bucket_id'],
    columns: [
      {
        column: 'credentials',
        context: (row) => secretContexts.r2MountCredentials(value(row, 'bucket_id')),
      },
      {
        column: 'next_credentials',
        context: (row) => secretContexts.r2MountNextCredentials(value(row, 'bucket_id')),
      },
    ],
  },
  {
    table: 'plane_r2_s3_tokens',
    primaryKey: ['id'],
    columns: [
      {
        column: 'secret_enc',
        context: (row) => secretContexts.r2S3TokenSecret(value(row, 'id')),
      },
    ],
  },
  {
    table: 'plane_container_env_snapshots',
    primaryKey: ['snapshot_id'],
    columns: [
      {
        column: 'ciphertext',
        context: (row) => secretContexts.containerEnvSnapshot(value(row, 'snapshot_id')),
      },
    ],
  },
  {
    table: 'plane_containers',
    primaryKey: ['container_id'],
    columns: [
      {
        column: 'build_environment',
        context: (row) => secretContexts.containerBuildEnvironment(value(row, 'container_id')),
      },
    ],
  },
  {
    table: 'plane_container_secrets',
    primaryKey: ['container_id', 'key'],
    columns: [
      {
        column: 'value',
        context: (row) =>
          secretContexts.containerSecret(value(row, 'container_id'), value(row, 'key')),
      },
    ],
  },
  {
    table: 'plane_container_stack_value_refs',
    primaryKey: ['value_id', 'container_id', 'kind', 'key'],
    columns: [
      {
        column: 'template_sealed',
        context: (row) =>
          secretContexts.containerStackValueTemplate(
            value(row, 'value_id'),
            value(row, 'container_id'),
            value(row, 'kind'),
            value(row, 'key')
          ),
      },
    ],
  },
  {
    table: 'plane_cloudflare_tokens',
    primaryKey: ['team_id', 'id'],
    columns: [
      {
        column: 'sealed',
        context: (row) => secretContexts.cloudflareToken(value(row, 'team_id'), value(row, 'id')),
      },
    ],
  },
  {
    table: 'plane_registry_credentials',
    primaryKey: ['credential_ref'],
    columns: [
      {
        column: 'password',
        context: (row) => secretContexts.registryCredentialPassword(value(row, 'credential_ref')),
      },
    ],
  },
  {
    table: 'plane_git_preview_settings',
    primaryKey: ['binding_id'],
    columns: [
      {
        column: 'environment',
        context: (row) => secretContexts.gitPreviewSettingsEnvironment(value(row, 'binding_id')),
      },
    ],
  },
  {
    table: 'plane_git_previews',
    primaryKey: ['preview_id'],
    columns: [
      {
        column: 'access_token',
        context: (row) => secretContexts.gitPreviewAccessToken(value(row, 'preview_id')),
      },
    ],
  },
  {
    table: 'plane_version_previews',
    primaryKey: ['preview_id'],
    columns: [
      {
        column: 'access_token',
        context: (row) => secretContexts.versionPreviewAccessToken(value(row, 'preview_id')),
      },
    ],
  },
  {
    table: 'plane_notification_channels',
    primaryKey: ['channel_id'],
    columns: [
      {
        column: 'url_sealed',
        context: (row) => secretContexts.notificationChannelUrl(value(row, 'channel_id')),
      },
      {
        column: 'secret_sealed',
        context: (row) => secretContexts.notificationChannelSecret(value(row, 'channel_id')),
      },
    ],
  },
  {
    table: 'plane_log_exports',
    primaryKey: ['export_id'],
    columns: [
      {
        column: 'destination_sealed',
        context: (row) => secretContexts.logExportDestination(value(row, 'export_id')),
      },
    ],
  },
  {
    table: 'plane_github_apps',
    primaryKey: ['app_id'],
    columns: [
      {
        column: 'private_key_enc',
        context: (row) => secretContexts.githubAppPrivateKey(value(row, 'app_id')),
      },
      {
        column: 'webhook_secret_enc',
        context: (row) => secretContexts.githubAppWebhookSecret(value(row, 'app_id')),
      },
      {
        column: 'client_secret_enc',
        context: (row) => secretContexts.githubAppClientSecret(value(row, 'app_id')),
      },
    ],
  },
  {
    table: 'plane_runtime_settings',
    primaryKey: ['name'],
    columns: [
      {
        column: 'payload',
        context: (row) => secretContexts.runtimeSettingsPayload(value(row, 'name')),
      },
    ],
  },
  {
    table: 'plane_postgres_tls_ca',
    primaryKey: ['id'],
    columns: [
      {
        column: 'private_key',
        context: (row) => secretContexts.postgresTlsCaPrivateKey(value(row, 'id')),
      },
    ],
  },
  {
    table: 'plane_oauth_authorization_codes',
    primaryKey: ['code_hash'],
    columns: [
      {
        column: 'principal_credential',
        context: (row) =>
          secretContexts.oauthAuthorizationCodePrincipalCredential(value(row, 'code_hash')),
      },
    ],
  },
  {
    table: 'plane_oauth_tokens',
    primaryKey: ['access_token_hash'],
    columns: [
      {
        column: 'principal_credential',
        context: (row) =>
          secretContexts.oauthTokenPrincipalCredential(value(row, 'access_token_hash')),
      },
    ],
  },
]

export interface SecretCipherMigrationReport {
  alreadyCompleted: boolean
  resealed: number
  validated: number
}

async function migrateTable(
  client: PoolClient,
  cipher: SecretsCipher,
  migration: TableMigration
): Promise<{ resealed: number; validated: number }> {
  let resealed = 0
  let validated = 0
  const secretColumns = migration.columns.map((column) => column.column)
  const selectColumns = [...migration.primaryKey, ...secretColumns].join(',')
  const nonNullPredicate = secretColumns.map((column) => `${column} is not null`).join(' or ')
  await client.query(
    `declare secret_cipher_migration_cursor no scroll cursor for select ${sqlFragment(selectColumns)} from ${sqlFragment(migration.table)} where ${sqlFragment(nonNullPredicate)}`
  )
  try {
    for (;;) {
      const batch = await client.query(
        `fetch forward ${sqlFragment(BATCH_SIZE)} from secret_cipher_migration_cursor`
      )
      if (!batch.rows.length) break
      for (const row of batch.rows as Record<string, unknown>[]) {
        const pending: { column: ColumnMigration; sealed: string; stored: string }[] = []
        for (const column of migration.columns) {
          if (row[column.column] == null) continue
          const stored = String(row[column.column])
          const context = column.context(row)
          if (sealedSecretFormat(stored) === 'v2') {
            try {
              cipher.decrypt(stored, context)
            } catch {
              throw new Error(
                `invalid bound secret in ${migration.table}.${column.column}; refusing to complete the secrets cipher migration`
              )
            }
            validated += 1
            continue
          }
          pending.push({
            column,
            sealed: cipher.encrypt(cipher.decryptLegacyForMigration(stored), context),
            stored,
          })
        }
        if (!pending.length) continue

        // Multi-column secret rows must be updated in one statement: a NOT
        // VALID v2 check still constrains every updated row, so migrating one
        // column at a time would transiently leave its sibling as v1 and the
        // database would reject the migration itself.
        const params: string[] = []
        const assignments = pending.map(({ column, sealed }) => {
          params.push(sealed)
          return `${column.column}=$${params.length}`
        })
        const keyPredicates = migration.primaryKey.map((columnName) => {
          params.push(String(row[columnName]))
          return `${columnName}=$${params.length}`
        })
        const oldValuePredicates = pending.map(({ column, stored }) => {
          params.push(stored)
          return `${column.column}=$${params.length}`
        })
        const updated = await client.query(
          `update ${sqlFragment(migration.table)} set ${sqlFragment(assignments.join(','))}
            where ${sqlFragment([...keyPredicates, ...oldValuePredicates].join(' and '))}`,
          params
        )
        if (updated.rowCount !== 1) {
          throw new Error(`secret cipher migration lost a row in ${migration.table}`)
        }
        resealed += pending.length
      }
    }
  } finally {
    await client.query('close secret_cipher_migration_cursor').catch(() => {})
  }
  return { resealed, validated }
}

async function migrateBrowserRunTokens(
  client: PoolClient,
  cipher: SecretsCipher
): Promise<{ resealed: number; validated: number }> {
  let resealed = 0
  let validated = 0
  await client.query(
    `declare secret_cipher_migration_cursor no scroll cursor for
       select id,payload from plane_cell_ops
        where kind='BROWSER_RUN' and payload ? 'token'`
  )
  try {
    for (;;) {
      const batch = await client.query(
        `fetch forward ${sqlFragment(BATCH_SIZE)} from secret_cipher_migration_cursor`
      )
      if (!batch.rows.length) break
      for (const row of batch.rows as { id: string; payload: unknown }[]) {
        if (row.payload === null || typeof row.payload !== 'object' || Array.isArray(row.payload)) {
          throw new Error('invalid BROWSER_RUN payload during secrets cipher migration')
        }
        const payload = row.payload as Record<string, unknown>
        const stored = payload.token
        if (typeof stored !== 'string') {
          throw new Error('invalid BROWSER_RUN token during secrets cipher migration')
        }
        const context = secretContexts.browserRunToken(row.id)
        if (sealedSecretFormat(stored) === 'v2') {
          try {
            cipher.decrypt(stored, context)
          } catch {
            throw new Error(
              'invalid bound secret in plane_cell_ops.payload; refusing to complete the secrets cipher migration'
            )
          }
          validated += 1
          continue
        }
        const sealed = cipher.encrypt(cipher.decryptLegacyForMigration(stored), context)
        const updated = await client.query(
          `update plane_cell_ops set payload=$2::jsonb
            where id=$1 and payload->>'token'=$3`,
          [row.id, JSON.stringify({ ...payload, token: sealed }), stored]
        )
        if (updated.rowCount !== 1) {
          throw new Error('secret cipher migration lost a BROWSER_RUN cell op')
        }
        resealed += 1
      }
    }
  } finally {
    await client.query('close secret_cipher_migration_cursor').catch(() => {})
  }
  return { resealed, validated }
}

/** Sweep every inventoried sealed column once. The advisory lock serializes
 * replicas; per-table locks prevent writes while that table is converted.
 * Completion is durable, so plaintext introduced later is rejected by normal
 * reads instead of being silently adopted by another migration pass. */
export async function migrateSecretsCipherToV2(
  pool: Pool,
  cipher: SecretsCipher
): Promise<SecretCipherMigrationReport> {
  const client = await pool.connect()
  let locked = false
  let inTransaction = false
  let resealed = 0
  let validated = 0
  try {
    await client.query('select pg_advisory_lock(hashtext($1))', [MIGRATION_LOCK])
    locked = true
    const completed = await client.query(
      'select 1 from plane_secret_cipher_migrations where version=$1',
      [MIGRATION_VERSION]
    )
    if (completed.rowCount) return { alreadyCompleted: true, resealed: 0, validated: 0 }

    for (const migration of TABLE_MIGRATIONS) {
      await client.query('begin')
      inTransaction = true
      await client.query(`lock table ${sqlFragment(migration.table)} in share row exclusive mode`)
      const result = await migrateTable(client, cipher, migration)
      resealed += result.resealed
      validated += result.validated
      await client.query('commit')
      inTransaction = false
    }

    await client.query('begin')
    inTransaction = true
    await client.query('lock table plane_cell_ops in share row exclusive mode')
    const browser = await migrateBrowserRunTokens(client, cipher)
    resealed += browser.resealed
    validated += browser.validated
    // The schema installs these constraints NOT VALID so an existing v1 row
    // does not make boot fail before the sweep. Now that the sweep has run,
    // validate them and make the database itself reject future legacy writes.
    for (const [table, constraint] of [
      ['plane_git_connections', 'plane_git_connections_access_token_sealed_v2'],
      ['plane_git_connections', 'plane_git_connections_webhook_secret_sealed_v2'],
      ['plane_git_preview_settings', 'plane_git_preview_settings_environment_sealed_v2'],
      ['plane_git_previews', 'plane_git_previews_access_token_sealed_v2'],
      ['plane_version_previews', 'plane_version_previews_access_token_sealed_v2'],
    ] as const) {
      await client.query(
        `alter table ${sqlFragment(table)} validate constraint ${sqlFragment(constraint)}`
      )
    }
    await client.query(
      'insert into plane_secret_cipher_migrations(version) values($1) on conflict do nothing',
      [MIGRATION_VERSION]
    )
    await client.query('commit')
    inTransaction = false
    return { alreadyCompleted: false, resealed, validated }
  } catch (error) {
    if (inTransaction) await client.query('rollback').catch(() => {})
    throw error
  } finally {
    if (locked)
      await client
        .query('select pg_advisory_unlock(hashtext($1))', [MIGRATION_LOCK])
        .catch(() => {})
    client.release()
  }
}
