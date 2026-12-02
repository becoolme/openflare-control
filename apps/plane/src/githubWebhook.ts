/** Public-shape GitHub webhook ingress. Traefik will expose only this fixed path. */
import { createHmac, timingSafeEqual } from 'node:crypto'
import type { Hono } from 'hono'
import type { Pool } from 'pg'
import { z } from 'zod'
import { VrtControlError } from 'openflare-control'
import { readBody } from './admin/context.js'
import { envSecret } from './envSecret.js'
import {
  isValidGitBranch,
  isValidGitHubOwner,
  isValidGitHubRepositoryName,
  processGitHubWebhook,
  type GitHubWebhookInput,
} from './gitDeployments.js'

const MAX_WEBHOOK_BODY = 4 * 1024 * 1024
const shaHex = /^[0-9a-f]{40}$/
const installationIdValue = z.union([
  z.string().regex(/^[0-9]{1,39}$/),
  z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
])

const pushPayloadSchema = z
  .object({
    ref: z.string().min(1).max(512),
    before: z.string().regex(shaHex).nullable().optional(),
    after: z.string().regex(shaHex),
    repository: z
      .object({
        name: z.string().min(1).max(100),
        full_name: z.string().min(3).max(202),
        owner: z
          .object({
            login: z.string().min(1).max(100).optional(),
            name: z.string().min(1).max(100).optional(),
          })
          .passthrough()
          .optional(),
      })
      .passthrough(),
    installation: z.object({ id: installationIdValue }).passthrough(),
    sender: z
      .object({ login: z.string().min(1).max(100) })
      .passthrough()
      .nullable()
      .optional(),
    head_commit: z
      .object({ id: z.string().regex(shaHex) })
      .passthrough()
      .nullable()
      .optional(),
  })
  .passthrough()

export interface GitHubWebhookDeps {
  pool: Pool
  webhookSecret?: string
}

/** Resolve the optional integration secret through the plane's file-first convention. */
export function resolveGitHubWebhookSecret(configured?: string): string | undefined {
  if (configured !== undefined) return configured === '' ? undefined : configured
  return envSecret('GITHUB_WEBHOOK_SECRET')
}

/** Constant-time comparison of GitHub's hex HMAC with the exact raw body bytes. */
export function isValidGitHubSignature(
  secret: string,
  rawBody: Uint8Array,
  signatureHeader: string | undefined
): boolean {
  if (!signatureHeader || !/^sha256=[0-9a-f]{64}$/.test(signatureHeader)) return false
  const expected = createHmac('sha256', secret).update(rawBody).digest()
  const actual = Buffer.from(signatureHeader.slice('sha256:'.length), 'hex')
  return actual.length === expected.length && timingSafeEqual(actual, expected)
}

function printableHeader(value: string | undefined, max: number): string | null {
  if (!value || value.length > max || !/^[!-~]+$/.test(value)) return null
  return value
}

function invalidPushPayload(): VrtControlError {
  return new VrtControlError(400, 'Invalid GitHub push webhook payload')
}

function objectOrNull(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

function parseRepository(fullName: string): { owner: string; name: string } {
  const parts = fullName.split('/')
  if (parts.length !== 2) throw invalidPushPayload()
  const [owner, name] = parts as [string, string]
  if (!isValidGitHubOwner(owner) || !isValidGitHubRepositoryName(name)) {
    throw invalidPushPayload()
  }
  return { owner, name }
}

function lenientWebhookInput(
  deliveryId: string,
  eventType: string,
  payload: Record<string, unknown>
): GitHubWebhookInput {
  const repository = objectOrNull(payload.repository)
  const fullName = typeof repository?.full_name === 'string' ? repository.full_name : ''
  const parts = fullName.split('/')
  const installation = objectOrNull(payload.installation)
  const rawInstallationId = installation?.id
  const installationId =
    typeof rawInstallationId === 'number' && Number.isSafeInteger(rawInstallationId)
      ? String(rawInstallationId)
      : typeof rawInstallationId === 'string' && /^[0-9]{1,39}$/.test(rawInstallationId)
        ? rawInstallationId
        : null
  return {
    deliveryId,
    eventType,
    installationId,
    repositoryOwner: parts.length === 2 ? (parts[0] ?? null) : null,
    repositoryName: parts.length === 2 ? (parts[1] ?? null) : null,
    ref: typeof payload.ref === 'string' ? payload.ref.slice(0, 512) : null,
    branch: null,
    commitSha: typeof payload.after === 'string' ? payload.after.slice(0, 40) : null,
  }
}

function parsePushWebhookInput(deliveryId: string, payload: unknown): GitHubWebhookInput {
  const parsed = pushPayloadSchema.safeParse(payload)
  if (!parsed.success) throw invalidPushPayload()
  const body = parsed.data
  const repository = parseRepository(body.repository.full_name)
  if (body.repository.name.toLowerCase() !== repository.name.toLowerCase()) {
    throw invalidPushPayload()
  }
  const ownerLogin = body.repository.owner?.login ?? body.repository.owner?.name
  if (ownerLogin !== undefined && ownerLogin.toLowerCase() !== repository.owner.toLowerCase()) {
    throw invalidPushPayload()
  }
  if (body.head_commit?.id !== undefined && body.head_commit.id !== body.after) {
    throw invalidPushPayload()
  }
  const branch = body.ref.startsWith('refs/heads/') ? body.ref.slice('refs/heads/'.length) : null
  return {
    deliveryId,
    eventType: 'push',
    installationId: String(body.installation.id),
    repositoryOwner: repository.owner,
    repositoryName: repository.name,
    ref: body.ref,
    branch: branch && isValidGitBranch(branch) ? branch : null,
    commitSha: body.after,
    beforeCommitSha: body.before ?? null,
    actorLogin: body.sender?.login ?? null,
    // Webhook-controlled free-form content is deliberately not copied into the
    // job. Audit metadata can be added here later after an explicit allowlist.
    metadata: {},
  }
}

export function registerGitHubWebhook(app: Hono, deps: GitHubWebhookDeps): void {
  app.post('/api/integrations/github/webhook', async (c) => {
    const secret = deps.webhookSecret
    if (!secret) {
      throw new VrtControlError(
        503,
        'GitHub webhook secret is not configured',
        'VRT_GITHUB_WEBHOOK_NOT_CONFIGURED'
      )
    }
    const raw = await readBody(c, MAX_WEBHOOK_BODY)
    if (!isValidGitHubSignature(secret, raw, c.req.header('x-hub-signature-256'))) {
      throw new VrtControlError(
        401,
        'Invalid GitHub webhook signature',
        'VRT_GITHUB_SIGNATURE_INVALID'
      )
    }
    const deliveryId = printableHeader(c.req.header('x-github-delivery'), 255)
    const eventType = printableHeader(c.req.header('x-github-event'), 100)
    if (!deliveryId || !eventType) {
      throw new VrtControlError(400, 'Missing or invalid GitHub webhook headers')
    }

    let payload: unknown
    try {
      payload = JSON.parse(raw.toString('utf8'))
    } catch {
      throw new VrtControlError(400, 'Invalid JSON')
    }
    const object = objectOrNull(payload)
    if (!object) throw new VrtControlError(400, 'Invalid JSON')

    const input =
      eventType === 'push'
        ? parsePushWebhookInput(deliveryId, object)
        : lenientWebhookInput(deliveryId, eventType, object)
    const result = await processGitHubWebhook(deps.pool, input)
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
