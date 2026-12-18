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
import { secretContexts } from './secretContexts.js'

export async function importLegacyGitHubApp(
  pool: Pick<Pool, 'query'>,
  options: { secrets: SecretsCipher; api?: GitHubAppApiDeps; log?: (message: string) => void }
): Promise<void> {
  // The import is optional: an unreadable or empty credential file (for
  // example a root-owned 0600 key on an install that predates the plane
  // reading it as uid 1000) must not crash-loop the plane during an upgrade.
  // The legacy secret reference fallback keeps git deploy working meanwhile.
  let appId: string | undefined
  let privateKey: string | undefined
  try {
    appId = envSecret('GITHUB_APP_ID')
    if (!appId) return
    if (!/^[0-9]{1,39}$/.test(appId)) {
      options.log?.('[openflare-plane] GITHUB_APP_ID is invalid; legacy App import skipped')
      return
    }
    privateKey = envSecret('GITHUB_APP_PRIVATE_KEY')
  } catch {
    options.log?.(
      '[openflare-plane] legacy GitHub App credentials are unreadable by the plane; import skipped (make the mounted key readable by uid 1000 to import it)'
    )
    return
  }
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
        options.secrets.encrypt(privateKey, secretContexts.githubAppPrivateKey(identity.appId)),
        webhookSecret
          ? options.secrets.encrypt(
              webhookSecret,
              secretContexts.githubAppWebhookSecret(identity.appId)
            )
          : null,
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
