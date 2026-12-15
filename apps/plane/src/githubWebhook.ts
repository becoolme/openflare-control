/** Public-shape git provider webhook ingress. Traefik exposes only the fixed paths. */
import type { Context, Hono } from 'hono'
import type { Pool } from 'pg'
import { OfControlError } from 'openflare-control'
import { readBody } from './admin/context.js'
import { requestIp } from './audit.js'
import { envSecret } from './envSecret.js'
import { processGitWebhook, type GitWebhookPreviewHandler } from './gitDeployments.js'
import { getGitProvider, type GitProvider, type GitWebhookEvent } from './gitProviders/index.js'
import { resolveGitHubWebhookSecret as resolveStoredGitHubWebhookSecret } from './githubAppCredentials.js'
import { secretContexts } from './secretContexts.js'
import { resolvePushChangedFiles, type PushCompareDeps } from './gitPushChangedFiles.js'
import {
  createIngressLimit,
  type IngressLimit,
  WEBHOOK_GLOBAL_RATE_LIMIT,
  WEBHOOK_RATE_LIMIT,
} from './ingressRateLimit.js'
import type { SecretsCipher } from './secretsCipher.js'

export { isValidGitHubSignature } from './gitProviders/github.js'

const MAX_WEBHOOK_BODY = 4 * 1024 * 1024

/** Shared by every provider route unless a caller supplies its own, so the
 * process-wide cap covers all of them. */
const defaultWebhookLimit = createIngressLimit(WEBHOOK_RATE_LIMIT, WEBHOOK_GLOBAL_RATE_LIMIT)

const webhookRateLimited = (c: Context, retryAfter: number): Response =>
  c.json(
    {
      data: null,
      error: {
        code: 'OF_WEBHOOK_RATE_LIMITED',
        message: 'Too many webhook deliveries; try again later',
      },
    },
    429,
    { 'Retry-After': String(retryAfter) }
  )

/** Pull request previews: the in-transaction handler plus post-commit teardown. */
export interface GitWebhookPreviewDeps {
  handler: GitWebhookPreviewHandler
  /** Best effort; the preview sweeper retries anything left pending. */
  teardown: (previewIds: string[]) => Promise<unknown>
  /** Best effort; the next push also activates the new deployment. */
  wake?: (previewIds: string[]) => Promise<unknown>
}

export interface GitHubWebhookDeps {
  pool: Pool
  webhookSecret?: string
  /** Installer-configured App id paired with the legacy webhook secret. */
  legacyAppId?: string
  /** Sealed console-managed App webhook secrets. */
  secrets?: SecretsCipher
  previews?: GitWebhookPreviewDeps
  /** Compare-API fallback for truncated or forced push payloads. */
  compare?: PushCompareDeps
  /**
   * Verify that a fork label event's sender may approve a preview. Called
   * outside the receipt transaction; a rejection ignores the label.
   */
  authorizePreviewLabel?: (event: GitWebhookEvent) => Promise<boolean>
  /** Honor X-Forwarded-For for the rate-limit key (PLANE_TRUST_PROXY). */
  trustProxy?: boolean
  /** Shared ingress limiter; defaults to the module-wide one. */
  limit?: IngressLimit
}

/** A verified webhook secret plus the application identity it authenticates. */
export interface GitWebhookSecretResolution {
  secret: string
  /** GitHub App id when the secret belongs to one App; absent for connection secrets. */
  appId?: string
}

export interface GitProviderWebhookDeps {
  pool: Pool
  /** Reseals bound build environments copied onto new deployment rows. */
  secrets?: SecretsCipher
  /**
   * Resolve the shared secret for one delivery. Undefined means the provider
   * is not configured and the delivery is refused with 503 before any parsing.
   */
  resolveSecret: (
    c: Context
  ) =>
    | Promise<string | GitWebhookSecretResolution | undefined>
    | string
    | GitWebhookSecretResolution
    | undefined
  /** Optional route path override (providers with per-connection paths). */
  path?: string
  /**
   * Provider-specific authorization of a verified, parsed event against the
   * authenticated secret resolution. Runs before any repository lookup,
   * compare-API call, preview handling or receipt write; implementations fail
   * closed by throwing.
   */
  validateEvent?: (
    c: Context,
    event: GitWebhookEvent,
    resolution: GitWebhookSecretResolution
  ) => void | Promise<void>
  /**
   * Bind a verified, parsed event to the scope the route resolved (for
   * example the connection id). Runs after verification, before processing.
   */
  scopeEvent?: (c: Context, event: GitWebhookEvent) => GitWebhookEvent
  previews?: GitWebhookPreviewDeps
  /** Compare-API fallback for truncated or forced push payloads. */
  compare?: PushCompareDeps
  /**
   * Verify that a fork label event's sender may approve a preview. Called
   * outside the receipt transaction; a rejection ignores the label.
   */
  authorizePreviewLabel?: (event: GitWebhookEvent) => Promise<boolean>
  /** Honor X-Forwarded-For for the rate-limit key (PLANE_TRUST_PROXY). */
  trustProxy?: boolean
  /** Shared ingress limiter; defaults to the module-wide one. */
  limit?: IngressLimit
}

/** Resolve the optional integration secret through the plane's file-first convention. */
export function resolveGitHubWebhookSecret(configured?: string): string | undefined {
  if (configured !== undefined) return configured === '' ? undefined : configured
  return envSecret('GITHUB_WEBHOOK_SECRET')
}

const codePrefix = (provider: GitProvider): string => `OF_${provider.id.toUpperCase()}`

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
    // Before the secret lookup and the body buffer: a flood of invalid
    // deliveries must not reach either. The answer is a plain 429 so a
    // retrying provider backs off instead of reading a credential error.
    const wait = (deps.limit ?? defaultWebhookLimit).take(requestIp(c, deps.trustProxy === true))
    if (wait > 0) return webhookRateLimited(c, wait)
    const resolved = await deps.resolveSecret(c)
    const resolution = typeof resolved === 'string' ? { secret: resolved } : resolved
    if (!resolution?.secret) {
      throw new OfControlError(
        503,
        `${provider.displayName} webhook secret is not configured`,
        `${codePrefix(provider)}_WEBHOOK_NOT_CONFIGURED`
      )
    }
    const secret = resolution.secret
    const rawBody = await readBody(c, MAX_WEBHOOK_BODY)
    const delivery = { rawBody, header: (name: string) => c.req.header(name) }
    if (!provider.verifyWebhookSignature(secret, delivery)) {
      throw new OfControlError(
        401,
        `Invalid ${provider.displayName} webhook signature`,
        `${codePrefix(provider)}_SIGNATURE_INVALID`
      )
    }
    const parsed = { ...provider.parseWebhookEvent(delivery), provider: provider.id }
    if (deps.validateEvent) {
      await deps.validateEvent(c, parsed, resolution)
    }
    const scoped = deps.scopeEvent ? deps.scopeEvent(c, parsed) : parsed
    // Compare-API fallback happens before the receipt transaction: an outbound
    // HTTP call must not hold database row locks. A failure clears the set, so
    // the conservative route deploys every service.
    let event = await resolvePushChangedFiles(deps.pool, scoped, deps.compare ?? {})
    // A label is an approval only after the sender's repository permission is
    // verified. The check also runs outside the receipt transaction; an
    // unknown or read-only actor leaves the preview awaiting approval.
    if (deps.previews && event.pullRequest?.kind === 'label' && event.pullRequest.isFork) {
      const authorized = deps.authorizePreviewLabel
        ? await deps.authorizePreviewLabel(event).catch(() => false)
        : false
      event = { ...event, labelApprovalAuthorized: authorized }
    }
    const result = await processGitWebhook(deps.pool, event, {
      ...(deps.previews ? { previews: deps.previews.handler } : {}),
      ...(deps.secrets ? { secrets: deps.secrets } : {}),
    })
    if (deps.previews && result.previewTeardownIds?.length) {
      // After commit, outside the receipt transaction: a failure leaves the
      // previews TEARDOWN_PENDING for the sweeper instead of failing delivery.
      await deps.previews.teardown(result.previewTeardownIds).catch(() => {})
    }
    if (deps.previews?.wake && result.previewWakeIds?.length) {
      // A stopped preview has no publication of its own on push; start the
      // retained deployment now. A failure still lets the new build activate.
      await deps.previews.wake(result.previewWakeIds).catch(() => {})
    }
    const accepted =
      result.outcome === 'ENQUEUED' ||
      result.outcome === 'DEDUPLICATED' ||
      result.outcome === 'SKIPPED' ||
      result.outcome === 'PREVIEW_ENQUEUED' ||
      result.outcome === 'PREVIEW_DEDUPLICATED' ||
      result.outcome === 'PREVIEW_CLOSED'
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

const invalidGitHubWebhookSignature = () =>
  new OfControlError(401, 'Invalid GitHub webhook signature', 'OF_GITHUB_SIGNATURE_INVALID')

export function registerGitHubWebhook(app: Hono, deps: GitHubWebhookDeps): void {
  registerGitProviderWebhook(app, getGitProvider('github'), {
    pool: deps.pool,
    ...(deps.secrets ? { secrets: deps.secrets } : {}),
    resolveSecret: (c) =>
      resolveStoredGitHubWebhookSecret(
        deps.pool,
        c.req.header('x-github-hook-installation-target-id'),
        deps.webhookSecret,
        { secrets: deps.secrets },
        deps.legacyAppId
      ),
    validateEvent: async (_c, event, resolution) => {
      // Events without an installation cannot match a GitHub binding and are
      // still only recorded or ignored. When an installation is present it
      // must belong to the same App whose secret verified the raw body; the
      // installation id itself is attacker-controlled JSON and is not proof.
      if (!event.installationId) return
      if (!resolution.appId) throw invalidGitHubWebhookSignature()
      const installation = await deps.pool.query(
        'select app_id from plane_github_installations where installation_id=$1',
        [event.installationId]
      )
      const row = installation.rows[0] as { app_id: string } | undefined
      if (row?.app_id !== resolution.appId) throw invalidGitHubWebhookSignature()
    },
    ...(deps.previews ? { previews: deps.previews } : {}),
    ...(deps.compare ? { compare: deps.compare } : {}),
    ...(deps.authorizePreviewLabel ? { authorizePreviewLabel: deps.authorizePreviewLabel } : {}),
    ...(deps.trustProxy !== undefined ? { trustProxy: deps.trustProxy } : {}),
    ...(deps.limit ? { limit: deps.limit } : {}),
  })
}

const CONNECTION_ID = /^gc[a-z0-9]{24}$/

export interface GitConnectionWebhookDeps {
  pool: Pool
  secrets: SecretsCipher
  previews?: GitWebhookPreviewDeps
  /** Compare-API fallback for truncated or forced push payloads. */
  compare?: PushCompareDeps
  /**
   * Verify that a fork label event's sender may approve a preview. Called
   * outside the receipt transaction; a rejection ignores the label.
   */
  authorizePreviewLabel?: (event: GitWebhookEvent) => Promise<boolean>
  /** Honor X-Forwarded-For for the rate-limit key (PLANE_TRUST_PROXY). */
  trustProxy?: boolean
  /** Shared ingress limiter; defaults to the module-wide one. */
  limit?: IngressLimit
}

/**
 * Register a connection-based provider's webhook (`.../webhook/:connectionId`).
 * The connection id in the path selects which encrypted webhook secret to
 * verify against; the verified event is then scoped to that connection, and
 * its delivery id is namespaced so two forges can never collide with each
 * other or with GitHub delivery ids. Unknown or removed connections are
 * refused with 401 before the body is read. Suspended connections still verify and record a
 * receipt, but match no ACTIVE binding.
 */
export function registerGitConnectionWebhook(
  app: Hono,
  provider: GitProvider,
  deps: GitConnectionWebhookDeps
): void {
  if (!provider.connectionBased) {
    throw new Error(`${provider.id} is not a connection-based git provider`)
  }
  // Unknown, malformed and removed connections get the same 401 as a bad
  // signature so the public endpoint cannot enumerate connection ids.
  const unauthorized = () =>
    new OfControlError(
      401,
      `Invalid ${provider.displayName} webhook signature`,
      `${codePrefix(provider)}_SIGNATURE_INVALID`
    )
  const connectionIdOf = (c: Context): string => {
    const id = c.req.param('connectionId') ?? ''
    if (!CONNECTION_ID.test(id)) throw unauthorized()
    return id
  }
  registerGitProviderWebhook(app, provider, {
    pool: deps.pool,
    secrets: deps.secrets,
    ...(deps.previews ? { previews: deps.previews } : {}),
    compare: { ...(deps.compare ?? {}), secrets: deps.secrets },
    ...(deps.authorizePreviewLabel ? { authorizePreviewLabel: deps.authorizePreviewLabel } : {}),
    ...(deps.trustProxy !== undefined ? { trustProxy: deps.trustProxy } : {}),
    ...(deps.limit ? { limit: deps.limit } : {}),
    resolveSecret: async (c) => {
      const result = await deps.pool.query(
        `select webhook_secret from plane_git_connections
          where connection_id=$1 and provider=$2 and status <> 'REMOVED'`,
        [connectionIdOf(c), provider.id]
      )
      const row = result.rows[0] as { webhook_secret: string } | undefined
      if (!row) throw unauthorized()
      return deps.secrets.decrypt(
        row.webhook_secret,
        secretContexts.gitConnectionWebhookSecret(connectionIdOf(c))
      )
    },
    scopeEvent: (c, event) => {
      const connectionId = connectionIdOf(c)
      return {
        ...event,
        installationId: null,
        connectionId,
        deliveryId: `${provider.id}:${connectionId}:${event.deliveryId}`,
      }
    },
  })
}
