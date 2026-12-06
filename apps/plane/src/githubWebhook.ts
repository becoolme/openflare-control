/** Public-shape git provider webhook ingress. Traefik exposes only the fixed paths. */
import type { Context, Hono } from 'hono'
import type { Pool } from 'pg'
import { VrtControlError } from 'openflare-control'
import { readBody } from './admin/context.js'
import { envSecret } from './envSecret.js'
import { processGitWebhook } from './gitDeployments.js'
import { getGitProvider, type GitProvider } from './gitProviders/index.js'

export { isValidGitHubSignature } from './gitProviders/github.js'

const MAX_WEBHOOK_BODY = 4 * 1024 * 1024

export interface GitHubWebhookDeps {
  pool: Pool
  webhookSecret?: string
}

export interface GitProviderWebhookDeps {
  pool: Pool
  /**
   * Resolve the shared secret for one delivery. Undefined means the provider
   * is not configured and the delivery is refused with 503 before any parsing.
   */
  resolveSecret: (c: Context) => Promise<string | undefined> | string | undefined
  /** Optional route path override (providers with per-connection paths). */
  path?: string
}

/** Resolve the optional integration secret through the plane's file-first convention. */
export function resolveGitHubWebhookSecret(configured?: string): string | undefined {
  if (configured !== undefined) return configured === '' ? undefined : configured
  return envSecret('GITHUB_WEBHOOK_SECRET')
}

const codePrefix = (provider: GitProvider): string => `VRT_${provider.id.toUpperCase()}`

/**
 * Register one provider's webhook route. Order is security-relevant: the
 * body is size-bounded, then authenticated against the exact raw bytes, and
 * only then decoded and parsed into the provider-neutral event.
 */
export function registerGitProviderWebhook(
  app: Hono,
  provider: GitProvider,
  deps: GitProviderWebhookDeps
): void {
  app.post(deps.path ?? provider.webhookPath, async (c) => {
    const secret = await deps.resolveSecret(c)
    if (!secret) {
      throw new VrtControlError(
        503,
        `${provider.displayName} webhook secret is not configured`,
        `${codePrefix(provider)}_WEBHOOK_NOT_CONFIGURED`
      )
    }
    const rawBody = await readBody(c, MAX_WEBHOOK_BODY)
    const delivery = { rawBody, header: (name: string) => c.req.header(name) }
    if (!provider.verifyWebhookSignature(secret, delivery)) {
      throw new VrtControlError(
        401,
        `Invalid ${provider.displayName} webhook signature`,
        `${codePrefix(provider)}_SIGNATURE_INVALID`
      )
    }
    const event = provider.parseWebhookEvent(delivery)
    const result = await processGitWebhook(deps.pool, { ...event, provider: provider.id })
    const accepted = result.outcome === 'ENQUEUED' || result.outcome === 'DEDUPLICATED'
    return c.json(
      {
        data: {
          accepted,
          duplicate: result.duplicate,
          outcome: result.outcome,
          bindingId: result.bindingId,
          deploymentId: result.deploymentId,
          deploymentIds: result.deploymentIds,
          supersededDeploymentIds: result.supersededDeploymentIds,
        },
      },
      result.duplicate ? 200 : 202
    )
  })
}

export function registerGitHubWebhook(app: Hono, deps: GitHubWebhookDeps): void {
  registerGitProviderWebhook(app, getGitProvider('github'), {
    pool: deps.pool,
    resolveSecret: () => deps.webhookSecret,
  })
}
