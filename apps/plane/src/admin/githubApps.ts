/**
 * Console setup flow for GitHub Apps.
 *
 * Creating an App uses GitHub's App Manifest flow: the console posts the
 * manifest straight to github.com, GitHub redirects back with a one-hour code,
 * and the plane exchanges it server-side. Connecting an existing App accepts
 * an uploaded private key, verifies it with `GET /app` and seals it. Installing
 * starts GitHub's installation screen and verifies the returned installation
 * with the App JWT before storing it.
 *
 * Secret material (private key, webhook secret, client secret) is encrypted
 * with the plane secrets cipher. No response, error or audit entry contains it.
 */
import type { Context, Hono } from 'hono'
import { z } from 'zod'
import { OfControlError } from 'openflare-control'
import { type AdminDeps, parse, readJson, requireMasterToken, rows } from './context.js'
import { secretContexts } from '../secretContexts.js'
import { upsertGitInstallation } from '../gitDeployments.js'
import { loadGitHubApp, mapGitHubApp, resolveAppPrivateKey } from '../githubAppCredentials.js'
import {
  consumeGitHubAppState,
  githubAppManifestTarget,
  githubAppStateBinding,
  issueGitHubAppState,
} from '../githubAppSetup.js'
import {
  convertManifestCode,
  fetchAuthenticatedApp,
  fetchInstallation,
  type GitHubAppIdentity,
} from '../gitProviders/githubAppApi.js'

const appId = z.string().regex(/^[0-9]{1,39}$/)
// Equivalent to `isValidGitHubOwner` (1-39 chars, alphanumeric start, hyphens
// only inside, never a trailing hyphen) as a pattern so the OpenAPI surface
// carries the rule instead of an opaque refinement.
const organization = z
  .string()
  .min(1)
  .max(39)
  .regex(/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?$/)
const privateKeyPem = z
  .string()
  .min(64)
  .max(32 * 1024)
  .refine((value) => value.includes('PRIVATE KEY'), 'invalid PEM private key')
const webhookSecret = z.string().min(16).max(512)
const optionalClientValue = z.string().min(1).max(255).optional()

export const manifestStartBody = z
  .object({
    ownerType: z.enum(['User', 'Organization']).default('User'),
    organization: organization.nullable().optional(),
  })
  .strict()

export const connectBody = z
  .object({
    appId,
    privateKeyPem,
    webhookSecret,
    clientId: optionalClientValue,
    clientSecret: optionalClientValue,
  })
  .strict()

export const rotateKeyBody = z.object({ privateKeyPem }).strict()
export const installStartBody = z.object({ appId }).strict()
export const manifestCallbackQuery = z
  .object({ code: z.string().min(1).max(4096), state: z.string().min(1).max(256) })
  .strict()
export const installCallbackQuery = z
  .object({
    installation_id: z
      .string()
      .regex(/^[0-9]{1,39}$/)
      .optional(),
    setup_action: z.enum(['install', 'update', 'request']),
    state: z.string().min(1).max(256),
  })
  .strict()

function requireMaster(c: Context, deps: AdminDeps): void {
  requireMasterToken(
    c,
    deps,
    'OF_GIT_APP_MASTER_ONLY',
    'Creating, connecting and installing GitHub Apps requires the master admin token'
  )
}

function requireConsoleOrigin(deps: AdminDeps): string {
  if (!deps.consolePublicOrigin) {
    throw new OfControlError(
      409,
      'CONSOLE_PUBLIC_ORIGIN is required for the GitHub App setup flow',
      'OF_CONSOLE_ORIGIN_NOT_CONFIGURED'
    )
  }
  return deps.consolePublicOrigin
}

async function storeGitHubApp(
  deps: AdminDeps,
  input: {
    identity: GitHubAppIdentity
    privateKey: string
    webhookSecret: string
    source: 'MANIFEST' | 'CONNECTED' | 'LEGACY'
    clientId?: string | null
    clientSecret?: string | null
  }
): Promise<ReturnType<typeof mapGitHubApp>> {
  const result = await deps.pool.query(
    `insert into plane_github_apps
       (app_id, slug, owner_login, owner_type, credential_source, status,
        private_key_enc, webhook_secret_enc, client_id, client_secret_enc)
     values ($1,$2,$3,$4,$5,'ACTIVE',$6,$7,$8,$9)
     on conflict (app_id) do update set
       slug=excluded.slug,
       owner_login=excluded.owner_login,
       owner_type=excluded.owner_type,
       credential_source=excluded.credential_source,
       status='ACTIVE',
       private_key_enc=excluded.private_key_enc,
       webhook_secret_enc=excluded.webhook_secret_enc,
       client_id=coalesce(excluded.client_id, plane_github_apps.client_id),
       client_secret_enc=coalesce(excluded.client_secret_enc, plane_github_apps.client_secret_enc),
       updated_at=now()
     returning *`,
    [
      input.identity.appId,
      input.identity.slug,
      input.identity.ownerLogin,
      input.identity.ownerType,
      input.source,
      deps.secrets.encrypt(
        input.privateKey,
        secretContexts.githubAppPrivateKey(input.identity.appId)
      ),
      deps.secrets.encrypt(
        input.webhookSecret,
        secretContexts.githubAppWebhookSecret(input.identity.appId)
      ),
      input.clientId ?? null,
      input.clientSecret
        ? deps.secrets.encrypt(
            input.clientSecret,
            secretContexts.githubAppClientSecret(input.identity.appId)
          )
        : null,
    ]
  )
  return mapGitHubApp(result.rows[0] as Record<string, unknown>)
}

function redirectToSettings(c: Context, deps: AdminDeps, marker: string): Response {
  const origin = requireConsoleOrigin(deps)
  return c.redirect(`${origin}/settings?githubApp=${encodeURIComponent(marker)}`, 302)
}

async function activeApp(deps: AdminDeps, id: string) {
  const app = await loadGitHubApp(deps.pool, id)
  if (!app || app.status !== 'ACTIVE') {
    throw new OfControlError(404, 'GitHub App not found', 'OF_GIT_APP_NOT_FOUND')
  }
  return app
}

export function registerGitHubApps(app: Hono, deps: AdminDeps): void {
  app.get('/api/v1/git-deploy/github-app', async (c) => {
    requireMaster(c, deps)
    const list = await rows(
      deps,
      `select app_id, slug, owner_login, owner_type, credential_source, status,
              private_key_enc, webhook_secret_enc, client_id, client_secret_enc,
              created_at, updated_at
         from plane_github_apps where status='ACTIVE' order by created_at asc limit 2000`
    )
    return c.json({ data: { apps: list.map(mapGitHubApp) } })
  })

  app.post('/api/v1/git-deploy/github-app/manifest', async (c) => {
    requireMaster(c, deps)
    const body = parse(manifestStartBody, await readJson(c, 8 * 1024))
    const origin = requireConsoleOrigin(deps)
    if (body.ownerType === 'Organization' && !body.organization) {
      throw new OfControlError(
        400,
        'Invalid request: organization is required for an organization-owned App'
      )
    }
    if (!deps.githubWebhookUrl) {
      throw new OfControlError(
        409,
        'A public GitHub webhook URL is required for the App manifest',
        'OF_GITHUB_WEBHOOK_URL_NOT_CONFIGURED'
      )
    }
    const target = githubAppManifestTarget({
      consoleOrigin: origin,
      webhookUrl: deps.githubWebhookUrl,
      ownerType: body.ownerType,
      organization: body.organization ?? null,
    })
    const state = await issueGitHubAppState(deps.pool, {
      purpose: 'manifest',
      boundTo: githubAppStateBinding(c),
    })
    return c.json({ data: { ...target, fields: { ...target.fields, state } } })
  })

  app.get('/api/v1/git-deploy/github-app/manifest/callback', async (c) => {
    requireMaster(c, deps)
    const query = parse(manifestCallbackQuery, c.req.query())
    const state = await consumeGitHubAppState(deps.pool, {
      state: query.state,
      purpose: 'manifest',
      boundTo: githubAppStateBinding(c),
    })
    if (!state) {
      throw new OfControlError(
        400,
        'GitHub App manifest state is invalid, expired or already used',
        'OF_GITHUB_APP_STATE_INVALID'
      )
    }
    const converted = await convertManifestCode(query.code, deps.githubAppApi)
    await storeGitHubApp(deps, {
      identity: converted,
      privateKey: converted.privateKey,
      webhookSecret: converted.webhookSecret,
      clientId: converted.clientId || null,
      clientSecret: converted.clientSecret || null,
      source: 'MANIFEST',
    })
    return redirectToSettings(c, deps, 'created')
  })

  app.post('/api/v1/git-deploy/github-app/connect', async (c) => {
    requireMaster(c, deps)
    const body = parse(connectBody, await readJson(c, 48 * 1024))
    const identity = await fetchAuthenticatedApp(body.appId, body.privateKeyPem, deps.githubAppApi)
    const stored = await storeGitHubApp(deps, {
      identity,
      privateKey: body.privateKeyPem,
      webhookSecret: body.webhookSecret,
      clientId: body.clientId ?? null,
      clientSecret: body.clientSecret ?? null,
      source: 'CONNECTED',
    })
    return c.json({ data: { app: stored } }, 201)
  })

  app.put('/api/v1/git-deploy/github-app/:appId/key', async (c) => {
    requireMaster(c, deps)
    const id = parse(appId, c.req.param('appId'))
    const body = parse(rotateKeyBody, await readJson(c, 48 * 1024))
    const current = await activeApp(deps, id)
    const identity = await fetchAuthenticatedApp(id, body.privateKeyPem, deps.githubAppApi)
    if (
      identity.slug !== current.slug ||
      (current.owner_login !== null && identity.ownerLogin !== current.owner_login)
    ) {
      throw new OfControlError(
        409,
        'The uploaded key belongs to a different GitHub App',
        'OF_GITHUB_APP_IDENTITY_MISMATCH'
      )
    }
    const result = await deps.pool.query(
      `update plane_github_apps
          set private_key_enc=$2, status='ACTIVE', updated_at=now()
        where app_id=$1
        returning *`,
      [id, deps.secrets.encrypt(body.privateKeyPem, secretContexts.githubAppPrivateKey(id))]
    )
    return c.json({ data: { app: mapGitHubApp(result.rows[0] as Record<string, unknown>) } })
  })

  app.post('/api/v1/git-deploy/github-app/installations/start', async (c) => {
    requireMaster(c, deps)
    const body = parse(installStartBody, await readJson(c, 8 * 1024))
    const stored = await activeApp(deps, body.appId)
    const privateKey = await resolveAppPrivateKey(deps.pool, body.appId, {
      secrets: deps.secrets,
    })
    // Re-verify the App identity before every install redirect: a changed key
    // must never send the operator to another App's installation screen.
    const identity = await fetchAuthenticatedApp(body.appId, privateKey, deps.githubAppApi)
    if (
      identity.slug !== stored.slug ||
      (stored.owner_login !== null && identity.ownerLogin !== stored.owner_login)
    ) {
      throw new OfControlError(
        409,
        'GitHub App identity no longer matches the stored App',
        'OF_GITHUB_APP_IDENTITY_MISMATCH'
      )
    }
    const state = await issueGitHubAppState(deps.pool, {
      purpose: 'install',
      boundTo: githubAppStateBinding(c),
      appId: body.appId,
    })
    return c.json({
      data: {
        url: `https://github.com/apps/${encodeURIComponent(stored.slug!)}/installations/new?state=${encodeURIComponent(state)}`,
      },
    })
  })

  app.get('/api/v1/git-deploy/github-app/install/callback', async (c) => {
    requireMaster(c, deps)
    const query = parse(installCallbackQuery, c.req.query())
    const state = await consumeGitHubAppState(deps.pool, {
      state: query.state,
      purpose: 'install',
      boundTo: githubAppStateBinding(c),
    })
    if (!state?.appId) {
      throw new OfControlError(
        400,
        'GitHub App installation state is invalid, expired or already used',
        'OF_GITHUB_APP_STATE_INVALID'
      )
    }
    if (query.setup_action === 'request' || query.installation_id === undefined) {
      return redirectToSettings(c, deps, 'requested')
    }
    const stored = await activeApp(deps, state.appId)
    const privateKey = await resolveAppPrivateKey(deps.pool, state.appId, {
      secrets: deps.secrets,
    })
    const installation = await fetchInstallation(
      state.appId,
      privateKey,
      query.installation_id,
      deps.githubAppApi
    )
    if (stored.slug === null) {
      throw new OfControlError(
        409,
        'GitHub App has no slug because its identity was not verified',
        'OF_GITHUB_APP_IDENTITY_UNKNOWN'
      )
    }
    await upsertGitInstallation(deps.pool, {
      installationId: installation.installationId,
      appId: state.appId,
      accountLogin: installation.accountLogin,
      accountType: installation.accountType,
      status: installation.status,
      privateKeySecretRef: null,
      webhookSecretRef: null,
    })
    return redirectToSettings(c, deps, 'installed')
  })
}
