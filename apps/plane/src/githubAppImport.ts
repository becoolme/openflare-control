/**
 * One-time import of the installer-provided GitHub App credentials.
 *
 * Deployments that already configured `GITHUB_APP_ID` and the mounted private
 * key keep working after the console-managed App model lands. On boot, before
 * the HTTP surface starts, those credentials are verified with `GET /app` and
 * sealed into `plane_github_apps` with `credential_source=LEGACY`. Existing
 * installations already carry the matching `app_id`; the import deliberately
 * leaves their external secret references in place because a pre-upgrade
 * runner may still mint its own tokens from the mounted file.
 *
 * A failure (for example GitHub is unreachable during the upgrade) is logged
 * without secret material and retried on the next boot. The legacy secret
 * reference fallback keeps those deployments working in the meantime.
 */
import type { Pool } from 'pg'
import { envSecret } from './envSecret.js'
import { fetchAuthenticatedApp, type GitHubAppApiDeps } from './gitProviders/githubAppApi.js'
import type { SecretsCipher } from './secretsCipher.js'

export async function importLegacyGitHubApp(
  pool: Pick<Pool, 'query'>,
  options: { secrets: SecretsCipher; api?: GitHubAppApiDeps; log?: (message: string) => void }
): Promise<void> {
  const appId = envSecret('GITHUB_APP_ID')
  if (!appId) return
  if (!/^[0-9]{1,39}$/.test(appId)) {
    options.log?.('[openflare-plane] GITHUB_APP_ID is invalid; legacy App import skipped')
    return
  }
  const privateKey = envSecret('GITHUB_APP_PRIVATE_KEY')
  if (!privateKey) return
  const existing = await pool.query('select 1 from plane_github_apps where app_id=$1', [appId])
  if ((existing.rowCount ?? 0) > 0) return
  try {
    const identity = await fetchAuthenticatedApp(appId, privateKey, options.api)
    if (identity.appId !== appId) {
      options.log?.(`[openflare-plane] legacy GitHub App ${appId} identity did not match`)
      return
    }
    const webhookSecret = envSecret('GITHUB_WEBHOOK_SECRET')
    await pool.query(
      `insert into plane_github_apps
         (app_id, slug, owner_login, owner_type, credential_source, status,
          private_key_enc, webhook_secret_enc)
       values ($1,$2,$3,$4,'LEGACY','ACTIVE',$5,$6)
       on conflict (app_id) do nothing`,
      [
        identity.appId,
        identity.slug,
        identity.ownerLogin,
        identity.ownerType,
        options.secrets.encrypt(privateKey),
        webhookSecret ? options.secrets.encrypt(webhookSecret) : null,
      ]
    )
    options.log?.(
      `[openflare-plane] imported legacy GitHub App ${identity.appId} (${identity.slug})`
    )
  } catch {
    // No body, status or credential is logged: the operator sees a stable
    // message and the next boot retries after the network or credential issue
    // is fixed.
    options.log?.('[openflare-plane] legacy GitHub App import failed; will retry on next boot')
  }
}
