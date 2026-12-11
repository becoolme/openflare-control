/**
 * Console GitHub App install configuration.
 *
 * The plane never holds the App private key: the trusted git runner derives the
 * public App slug and verifies installations through the HMAC-authenticated
 * catalog. The plane only needs the App id and the secret references it stores
 * on a registered installation. Both references default to the paths the
 * one-click compose deployment mounts into the runner, so an operator who
 * configured `GITHUB_APP_ID` can install and register without typing ids or
 * references.
 */
export interface GitHubAppInstallConfig {
  appId: string
  privateKeySecretRef: string
  webhookSecretRef: string
}

export const DEFAULT_GITHUB_APP_PRIVATE_KEY_REF = 'file:/run/secrets/github_app_private_key'
export const DEFAULT_GITHUB_WEBHOOK_SECRET_REF = 'file:/run/secrets/github_webhook_secret'
/** A setup state is single-use and short lived; the operator finishes the
 *  GitHub installation prompt in one sitting. */
export const GITHUB_APP_INSTALL_STATE_TTL_MS = 10 * 60_000

const numericId = /^[0-9]{1,39}$/

function fileReference(value: string | undefined): string | undefined {
  const path = value?.trim()
  return path ? `file:${path}` : undefined
}

/**
 * Build the install-flow configuration from the environment. Undefined when
 * the operator has not configured the App id, which keeps the console's
 * install button unavailable instead of offering a flow that cannot register.
 * A malformed id is a startup error: silently disabling an explicitly
 * configured integration would hide a typo until the first use.
 */
export function githubAppInstallConfigFromEnv(
  env: Record<string, string | undefined>
): GitHubAppInstallConfig | undefined {
  const appId = env.GITHUB_APP_ID?.trim()
  if (!appId) return undefined
  if (!numericId.test(appId)) throw new Error('GITHUB_APP_ID must be a numeric GitHub App id')
  return {
    appId,
    privateKeySecretRef:
      fileReference(env.GITHUB_APP_PRIVATE_KEY_FILE) ?? DEFAULT_GITHUB_APP_PRIVATE_KEY_REF,
    webhookSecretRef:
      fileReference(env.GITHUB_WEBHOOK_SECRET_FILE) ?? DEFAULT_GITHUB_WEBHOOK_SECRET_REF,
  }
}
