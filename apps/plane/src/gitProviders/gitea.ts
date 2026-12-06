/**
 * Gitea (and Forgejo, which keeps the Gitea headers) implementation of the
 * plane-side git provider contract. Gitea signs the raw body with
 * HMAC-SHA256 and sends the lowercase hex digest in `X-Gitea-Signature`.
 */
import { createHmac, timingSafeEqual } from 'node:crypto'
import { z } from 'zod'
import { VrtControlError } from 'openflare-control'
import { boundedLogin, branchFromRef, isValidForgePathSegment, optionalSha } from './forge.js'
import {
  objectOrNull,
  parseJsonObject,
  printableHeader,
  shaHex,
  summarizePullRequest,
} from './shared.js'
import type { GitProvider, GitWebhookDelivery, GitWebhookEvent } from './types.js'

export function isValidGiteaOwner(owner: string): boolean {
  return isValidForgePathSegment(owner, 40)
}

export function isValidGiteaRepositoryName(name: string): boolean {
  return isValidForgePathSegment(name, 100)
}

/** Constant-time comparison of Gitea's bare hex HMAC with the exact raw body. */
export function isValidGiteaSignature(
  secret: string,
  rawBody: Uint8Array,
  signatureHeader: string | undefined
): boolean {
  if (!secret || !signatureHeader || !/^[0-9a-f]{64}$/.test(signatureHeader)) return false
  const expected = createHmac('sha256', secret).update(rawBody).digest()
  const actual = Buffer.from(signatureHeader, 'hex')
  return actual.length === expected.length && timingSafeEqual(actual, expected)
}

const userSchema = z
  .object({
    login: z.string().min(1).max(255).optional(),
    username: z.string().min(1).max(255).optional(),
  })
  .passthrough()

const pushPayloadSchema = z
  .object({
    ref: z.string().min(1).max(512),
    before: z.string().regex(shaHex).nullable().optional(),
    after: z.string().regex(shaHex),
    repository: z
      .object({
        name: z.string().min(1).max(100),
        full_name: z.string().min(3).max(141),
        owner: userSchema.optional(),
      })
      .passthrough(),
    pusher: userSchema.nullable().optional(),
    sender: userSchema.nullable().optional(),
  })
  .passthrough()

function invalidPushPayload(): VrtControlError {
  return new VrtControlError(400, 'Invalid Gitea push webhook payload')
}

function splitFullName(fullName: string): { owner: string; name: string } | null {
  const parts = fullName.split('/')
  if (parts.length !== 2) return null
  const [owner, name] = parts as [string, string]
  return isValidGiteaOwner(owner) && isValidGiteaRepositoryName(name) ? { owner, name } : null
}

function parsePush(deliveryId: string, payload: unknown): GitWebhookEvent {
  const parsed = pushPayloadSchema.safeParse(payload)
  if (!parsed.success) throw invalidPushPayload()
  const body = parsed.data
  const repository = splitFullName(body.repository.full_name)
  if (!repository || body.repository.name.toLowerCase() !== repository.name.toLowerCase()) {
    throw invalidPushPayload()
  }
  const ownerLogin = body.repository.owner?.login ?? body.repository.owner?.username
  if (ownerLogin !== undefined && ownerLogin.toLowerCase() !== repository.owner.toLowerCase()) {
    throw invalidPushPayload()
  }
  const actor = body.pusher ?? body.sender
  return {
    provider: 'gitea',
    deliveryId,
    eventType: 'push',
    installationId: null,
    repositoryOwner: repository.owner,
    repositoryName: repository.name,
    ref: body.ref,
    branch: branchFromRef(body.ref),
    commitSha: body.after,
    beforeCommitSha: body.before ?? null,
    actorLogin: boundedLogin(actor?.login ?? actor?.username),
    metadata: {},
  }
}

function parseLenient(
  deliveryId: string,
  eventType: string,
  payload: Record<string, unknown>
): GitWebhookEvent {
  const repository = objectOrNull(payload.repository)
  const split = splitFullName(typeof repository?.full_name === 'string' ? repository.full_name : '')
  const pr = objectOrNull(payload.pull_request)
  const pullRequest =
    eventType === 'pull_request' && pr
      ? summarizePullRequest({
          number: payload.number ?? pr.number,
          action: payload.action,
          headBranch: objectOrNull(pr.head)?.ref,
          headCommitSha: objectOrNull(pr.head)?.sha,
          baseBranch: objectOrNull(pr.base)?.ref,
        })
      : undefined
  const sender = objectOrNull(payload.sender)
  return {
    provider: 'gitea',
    deliveryId,
    eventType,
    installationId: null,
    repositoryOwner: split?.owner ?? null,
    repositoryName: split?.name ?? null,
    ref: typeof payload.ref === 'string' ? payload.ref.slice(0, 512) : null,
    branch: null,
    commitSha: optionalSha(payload.after),
    actorLogin: boundedLogin(sender?.login ?? sender?.username),
    ...(pullRequest ? { pullRequest } : {}),
  }
}

export const giteaProvider: GitProvider = {
  id: 'gitea',
  displayName: 'Gitea',
  webhookPath: '/api/integrations/gitea/webhook/:connectionId',
  connectionBased: true,
  isValidRepositoryOwner: isValidGiteaOwner,
  isValidRepositoryName: isValidGiteaRepositoryName,
  verifyWebhookSignature(secret: string, delivery: GitWebhookDelivery): boolean {
    return isValidGiteaSignature(secret, delivery.rawBody, delivery.header('x-gitea-signature'))
  },
  parseWebhookEvent(delivery: GitWebhookDelivery): GitWebhookEvent {
    const deliveryId = printableHeader(delivery.header('x-gitea-delivery'), 200)
    const eventType = printableHeader(delivery.header('x-gitea-event'), 100)
    if (!deliveryId || !eventType) {
      throw new VrtControlError(400, 'Missing or invalid Gitea webhook headers')
    }
    const payload = parseJsonObject(delivery.rawBody)
    return eventType === 'push'
      ? parsePush(deliveryId, payload)
      : parseLenient(deliveryId, eventType, payload)
  },
}
