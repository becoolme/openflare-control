/**
 * Deployment-configured GitHub App defaults for git-deploy registrations.
 *
 * The all-in-one deployment mounts exactly one GitHub App credential pair
 * (one app private key file for the trusted runner, one webhook secret file
 * for the plane), so every ACTIVE `plane_github_installations` row must share
 * that one `(app_id, private_key_secret_ref, webhook_secret_ref)` tuple. The
 * deployment knows the tuple at boot; the console form should not ask the
 * operator to re-type it.
 *
 * This module only ever carries references (`file:/...` paths or
 * `env-file:VAR_NAME` names of the two secret-reference shapes) and the
 * numeric app id — never secret values. Deriving a reference from a
 * `*_FILE` environment variable turns the variable's *path string* into a
 * `file:` reference; the file's contents are never read here.
 */
import { OfControlError } from 'openflare-control'
import { isValidSecretReference } from './gitDeploymentModel.js'

export interface GitHubAppDeploymentConfig {
  appId: string | null
  privateKeySecretRef: string | null
  webhookSecretRef: string | null
  /** True only when the full tuple is configured and individually valid. */
  enabled: boolean
}

export interface GitHubAppDeploymentConfigInput {
  appId?: string | null
  privateKeySecretRef?: string | null
  webhookSecretRef?: string | null
}

const numericId = /^[0-9]{1,39}$/

function validAppId(value: string | null | undefined): string | null {
  const trimmed = value?.trim() ?? ''
  return numericId.test(trimmed) ? trimmed : null
}

function validSecretRef(value: string | null | undefined): string | null {
  const trimmed = value?.trim() ?? ''
  return trimmed && isValidSecretReference(trimmed) ? trimmed : null
}

/** `file:<path>` for an absolute path value, or null for anything else. */
function fileRefFromPath(value: string | undefined): string | null {
  const trimmed = value?.trim() ?? ''
  if (!trimmed.startsWith('/')) return null
  const ref = `file:${trimmed}`
  return isValidSecretReference(ref) ? ref : null
}

function firstEnv(
  env: Record<string, string | undefined>,
  names: readonly string[]
): string | undefined {
  for (const name of names) {
    const value = env[name]?.trim()
    if (value) return value
  }
  return undefined
}

/**
 * Validate a possibly-partial deployment tuple. Invalid or missing pieces
 * become null and disable the default: a half-configured deployment must
 * leave the registration form manual instead of locking the operator into
 * values the runtime cannot actually use.
 */
export function normalizeGitHubAppDeploymentConfig(
  input: GitHubAppDeploymentConfigInput | undefined
): GitHubAppDeploymentConfig {
  const appId = validAppId(input?.appId)
  const privateKeySecretRef = validSecretRef(input?.privateKeySecretRef)
  const webhookSecretRef = validSecretRef(input?.webhookSecretRef)
  return {
    appId,
    privateKeySecretRef,
    webhookSecretRef,
    enabled: appId !== null && privateKeySecretRef !== null && webhookSecretRef !== null,
  }
}

/**
 * Derive the deployment tuple from process environment.
 *
 * - App id: `GITHUB_APP_ID`, falling back to the installer-level
 *   `OPENFLARE_GITHUB_APP_ID`.
 * - Secret references: an explicit `PLANE_GITHUB_APP_PRIVATE_KEY_SECRET_REF`
 *   / `PLANE_GITHUB_APP_WEBHOOK_SECRET_REF` wins; otherwise the reference is
 *   `file:<path>` built from the `GITHUB_APP_PRIVATE_KEY_FILE` /
 *   `GITHUB_WEBHOOK_SECRET_FILE` path variables the deployment already sets.
 *   The explicit form exists for deployments (such as all-in-one) that
 *   advertise the shared private-key mount path even while the plane's own
 *   `GITHUB_APP_PRIVATE_KEY_FILE` is left empty (disabled).
 */
export function gitHubAppConfigFromEnv(
  env: Record<string, string | undefined> = process.env
): GitHubAppDeploymentConfig {
  return normalizeGitHubAppDeploymentConfig({
    appId: firstEnv(env, ['GITHUB_APP_ID', 'OPENFLARE_GITHUB_APP_ID']),
    privateKeySecretRef:
      firstEnv(env, ['PLANE_GITHUB_APP_PRIVATE_KEY_SECRET_REF']) ??
      fileRefFromPath(env.GITHUB_APP_PRIVATE_KEY_FILE),
    webhookSecretRef:
      firstEnv(env, ['PLANE_GITHUB_APP_WEBHOOK_SECRET_REF']) ??
      fileRefFromPath(env.GITHUB_WEBHOOK_SECRET_FILE),
  })
}

export interface GitHubAppTuple {
  appId: string
  privateKeySecretRef: string
  webhookSecretRef: string
}

/**
 * Reject an ACTIVE registration whose tuple differs from a complete
 * deployment default. The error names the mismatching field but never echoes
 * either value. Callers apply this to ACTIVE upserts only: SUSPENDED/REMOVED
 * rows may keep historical tuples, and suspending a row must stay possible
 * even after the deployment credential rotates.
 */
export function assertGitHubAppMatchesDeployment(
  config: GitHubAppDeploymentConfig,
  input: GitHubAppTuple
): void {
  if (!config.enabled) return
  const fields: Array<[field: string, actual: string, expected: string | null]> = [
    ['appId', input.appId, config.appId],
    ['privateKeySecretRef', input.privateKeySecretRef, config.privateKeySecretRef],
    ['webhookSecretRef', input.webhookSecretRef, config.webhookSecretRef],
  ]
  const mismatch = fields.find(([, actual, expected]) => actual !== expected)
  if (!mismatch) return
  const labels: Record<string, string> = {
    appId: 'GitHub App id',
    privateKeySecretRef: 'private key secret reference',
    webhookSecretRef: 'webhook secret reference',
  }
  throw new OfControlError(
    409,
    `${labels[mismatch[0]]} does not match the GitHub App configured for this deployment`,
    'OF_GITHUB_APP_DEPLOYMENT_MISMATCH'
  )
}
