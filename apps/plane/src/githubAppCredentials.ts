/**
 * Resolve GitHub App credentials for plane-side calls.
 *
 * Console-created Apps keep the private key and webhook secret sealed in
 * `plane_github_apps`. Installations registered by the legacy installer flow
 * keep pointing at externally mounted secret files, so reads fall back to
 * `private_key_secret_ref`/`webhook_secret_ref` until the one-time import has
 * sealed them. Secret material is returned only to the caller that is about to
 * sign a GitHub request; it is never placed in an API response or a log.
 */
import type { Pool } from 'pg'
import { OfControlError } from 'openflare-control'
import { readSecretReference } from './secretReference.js'
import type { SecretEncryptionContext, SecretsCipher } from './secretsCipher.js'
import { secretContexts } from './secretContexts.js'

export interface GitHubCredentialOptions {
  /** Required to decrypt sealed App credentials. */
  secrets?: SecretsCipher
  /** Test hook for `file:` and `env-file:` references. */
  readSecretReference?: (reference: string) => string
}

export interface GitHubAppRow {
  app_id: string
  slug: string | null
  owner_login: string | null
  owner_type: string | null
  credential_source: string
  status: string
  private_key_enc: string | null
  webhook_secret_enc: string | null
  client_id: string | null
  client_secret_enc: string | null
}

interface SqlRow {
  [key: string]: unknown
}

const text = (value: unknown): string => (value == null ? '' : String(value))
const nullable = (value: unknown): string | null => (value == null ? null : String(value))

export function mapGitHubApp(row: SqlRow): {
  appId: string
  slug: string | null
  ownerLogin: string | null
  ownerType: string | null
  credentialSource: string
  status: string
  hasPrivateKey: boolean
  hasWebhookSecret: boolean
  hasClientSecret: boolean
  clientId: string | null
  createdAt: string | null
  updatedAt: string | null
} {
  return {
    appId: text(row.app_id),
    slug: nullable(row.slug),
    ownerLogin: nullable(row.owner_login),
    ownerType: nullable(row.owner_type),
    credentialSource: text(row.credential_source),
    status: text(row.status),
    hasPrivateKey: row.private_key_enc != null,
    hasWebhookSecret: row.webhook_secret_enc != null,
    hasClientSecret: row.client_secret_enc != null,
    clientId: nullable(row.client_id),
    createdAt: row.created_at == null ? null : new Date(String(row.created_at)).toISOString(),
    updatedAt: row.updated_at == null ? null : new Date(String(row.updated_at)).toISOString(),
  }
}

export function decryptSealedCredential(
  value: unknown,
  options: GitHubCredentialOptions,
  context: SecretEncryptionContext
): string | null {
  if (value == null) return null
  if (!options.secrets) return null
  try {
    return options.secrets.decrypt(String(value), context)
  } catch {
    // ignore: callers convert missing App credentials into a stable 503 and never echo the value
    return null
  }
}

function readReference(value: unknown, options: GitHubCredentialOptions): string | null {
  const reference = nullable(value)
  if (!reference) return null
  try {
    return (options.readSecretReference ?? readSecretReference)(reference).trim() || null
  } catch {
    // ignore: the legacy reference is resolved at use time and failure becomes OF_GITHUB_APP_CREDENTIALS_UNAVAILABLE without printing the path
    return null
  }
}

/**
 * Resolve the private key for one installation. The joined App row is checked
 * first; the installation's legacy secret reference is the fallback.
 */
export async function resolveInstallationPrivateKey(
  pool: Pick<Pool, 'query'>,
  input: {
    installationId: string
    appId: string
    privateKeySecretRef?: string | null
  },
  options: GitHubCredentialOptions
): Promise<string> {
  const result = await pool.query(
    `select i.private_key_secret_ref, a.private_key_enc
       from plane_github_installations i
       left join plane_github_apps a on a.app_id=i.app_id
      where i.installation_id=$1 and i.app_id=$2`,
    [input.installationId, input.appId]
  )
  const row = result.rows[0] as SqlRow | undefined
  const sealed = decryptSealedCredential(
    row?.private_key_enc,
    options,
    secretContexts.githubAppPrivateKey(input.appId)
  )
  const key = sealed ?? readReference(row?.private_key_secret_ref, options)
  if (!key) {
    throw new OfControlError(
      503,
      'GitHub App credentials are unavailable',
      'OF_GITHUB_APP_CREDENTIALS_UNAVAILABLE'
    )
  }
  return key
}

export async function loadGitHubApp(
  pool: Pick<Pool, 'query'>,
  appId: string
): Promise<GitHubAppRow | null> {
  const result = await pool.query('select * from plane_github_apps where app_id=$1', [appId])
  return (result.rows[0] as GitHubAppRow | undefined) ?? null
}

export async function resolveAppPrivateKey(
  pool: Pick<Pool, 'query'>,
  appId: string,
  options: GitHubCredentialOptions
): Promise<string> {
  const app = await loadGitHubApp(pool, appId)
  const key = decryptSealedCredential(
    app?.private_key_enc,
    options,
    secretContexts.githubAppPrivateKey(appId)
  )
  if (!key) {
    throw new OfControlError(
      503,
      'GitHub App credentials are unavailable',
      'OF_GITHUB_APP_CREDENTIALS_UNAVAILABLE'
    )
  }
  return key
}

export async function resolveAppWebhookSecret(
  pool: Pick<Pool, 'query'>,
  appId: string,
  options: GitHubCredentialOptions
): Promise<string | null> {
  const app = await loadGitHubApp(pool, appId)
  if (app?.status !== 'ACTIVE') return null
  return decryptSealedCredential(
    app.webhook_secret_enc,
    options,
    secretContexts.githubAppWebhookSecret(appId)
  )
}

/** Webhook secret plus the GitHub App identity it authenticates. */
export interface GitHubWebhookSecretResolution {
  secret: string
  appId: string
}

/**
 * Webhook verification secret for one delivery.
 *
 * GitHub sends `X-GitHub-Hook-Installation-Target-ID` on App webhook
 * deliveries. Prefer that App's sealed secret, then the installer-provided
 * secret (an upgrade fallback, bound to the configured legacy App id), then
 * the only active App when the header is absent (older GitHub deliveries or
 * tests). The returned App id is part of authentication: ingress compares it
 * with the payload installation before the event may match a binding.
 */
export async function resolveGitHubWebhookSecret(
  pool: Pick<Pool, 'query'>,
  targetAppId: string | undefined,
  legacySecret: string | undefined,
  options: GitHubCredentialOptions,
  legacyAppId?: string
): Promise<GitHubWebhookSecretResolution | undefined> {
  if (targetAppId && /^[0-9]{1,39}$/.test(targetAppId)) {
    const secret = await resolveAppWebhookSecret(pool, targetAppId, options)
    if (secret) return { secret, appId: targetAppId }
  }
  if (legacySecret && legacyAppId && /^[0-9]{1,39}$/.test(legacyAppId)) {
    if (!targetAppId || targetAppId === legacyAppId) {
      return { secret: legacySecret, appId: legacyAppId }
    }
    return undefined
  }
  if (!targetAppId) {
    const result = await pool.query(
      `select app_id from plane_github_apps
        where status='ACTIVE' and webhook_secret_enc is not null
        order by created_at asc limit 2`
    )
    if (result.rowCount === 1) {
      const appId = text((result.rows[0] as SqlRow).app_id)
      const secret = await resolveAppWebhookSecret(pool, appId, options)
      if (secret) return { secret, appId }
    }
  }
  return undefined
}
