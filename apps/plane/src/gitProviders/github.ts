/** GitHub implementation of the plane-side git provider contract. */
import { createHmac, timingSafeEqual } from 'node:crypto'
import { z } from 'zod'
import { OfControlError } from 'openflare-control'
import {
  isValidGitBranch,
  isValidGitHubOwner,
  isValidGitHubRepositoryName,
} from '../gitDeployments.js'
import {
  collectPushChangedFiles,
  isRedeployAllCommit,
  objectOrNull,
  parseJsonObject,
  printableHeader,
  shaHex,
  summarizePullRequest,
} from './shared.js'
import { boundedLogin } from './forge.js'
import type {
  GitProvider,
  GitWebhookDelivery,
  GitWebhookEvent,
  GitPullRequestSummary,
} from './types.js'

const installationIdValue = z.union([
  z.string().regex(/^[0-9]{1,39}$/),
  z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
])

const pushCommitSchema = z
  .object({
    id: z.string().max(64).optional(),
    message: z.string().max(100_000).optional(),
    added: z.array(z.string()).optional(),
    modified: z.array(z.string()).optional(),
    removed: z.array(z.string()).optional(),
  })
  .passthrough()

const pushPayloadSchema = z
  .object({
    ref: z.string().min(1).max(512),
    before: z.string().regex(shaHex).nullable().optional(),
    after: z.string().regex(shaHex),
    forced: z.boolean().optional(),
    size: z.number().int().nonnegative().optional(),
    commits: z.array(pushCommitSchema).max(2048).optional(),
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
      .object({
        id: z.string().regex(shaHex),
        message: z.string().max(100_000).optional(),
        author: z
          .object({ username: z.string().min(1).max(100).optional() })
          .passthrough()
          .optional(),
      })
      .passthrough()
      .nullable()
      .optional(),
  })
  .passthrough()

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

function invalidPushPayload(): OfControlError {
  return new OfControlError(400, 'Invalid GitHub push webhook payload')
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

function pullRequestSummary(payload: Record<string, unknown>): GitPullRequestSummary | undefined {
  const pr = objectOrNull(payload.pull_request)
  if (!pr) return undefined
  const head = objectOrNull(pr.head)
  const base = objectOrNull(pr.base)
  const action = typeof payload.action === 'string' ? payload.action : null
  const headRepo = objectOrNull(head?.repo)?.full_name
  const baseRepo = objectOrNull(base?.repo)?.full_name
  const label = objectOrNull(payload.label)
  return summarizePullRequest({
    number: payload.number ?? pr.number,
    action,
    kind:
      action === 'opened' || action === 'reopened' || action === 'synchronize'
        ? 'upsert'
        : action === 'closed'
          ? 'close'
          : action === 'labeled'
            ? 'label'
            : 'other',
    headBranch: head?.ref,
    headCommitSha: head?.sha,
    baseBranch: base?.ref,
    merged: pr.merged,
    // A deleted head repository (`head.repo: null`) is a fork by definition.
    isFork:
      typeof headRepo !== 'string' ||
      typeof baseRepo !== 'string' ||
      headRepo.toLowerCase() !== baseRepo.toLowerCase(),
    labels: pr.labels,
    addedLabels: action === 'labeled' && label ? [label] : [],
  })
}

/**
 * Non-push events are recorded as receipts and ignored. Their fields are read
 * leniently (best effort, bounded) because nothing is enqueued from them.
 */
function lenientWebhookEvent(
  deliveryId: string,
  eventType: string,
  payload: Record<string, unknown>
): GitWebhookEvent {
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
  const pullRequest = eventType === 'pull_request' ? pullRequestSummary(payload) : undefined
  const sender = objectOrNull(payload.sender)
  return {
    provider: 'github',
    deliveryId,
    eventType,
    installationId,
    repositoryOwner: parts.length === 2 ? (parts[0] ?? null) : null,
    repositoryName: parts.length === 2 ? (parts[1] ?? null) : null,
    ref: typeof payload.ref === 'string' ? payload.ref.slice(0, 512) : null,
    branch: null,
    commitSha: typeof payload.after === 'string' ? payload.after.slice(0, 40) : null,
    actorLogin: boundedLogin(sender?.login),
    ...(pullRequest ? { pullRequest } : {}),
  }
}

function parsePushWebhookEvent(deliveryId: string, payload: unknown): GitWebhookEvent {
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
  const changedFiles = collectPushChangedFiles(body.commits, {
    totalCommits: body.size,
    forced: body.forced,
  })
  return {
    provider: 'github',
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
    commitMessage: body.head_commit?.message ?? null,
    commitAuthorLogin: body.head_commit?.author?.username ?? null,
    ...(changedFiles ? { changedFiles } : {}),
    ...(isRedeployAllCommit(body.head_commit?.message) ? { redeployAll: true } : {}),
    // Webhook-controlled free-form content is deliberately not copied into the
    // job. Audit metadata can be added here later after an explicit allowlist.
    metadata: {},
  }
}

export const gitHubProvider: GitProvider = {
  id: 'github',
  displayName: 'GitHub',
  webhookPath: '/api/integrations/github/webhook',
  connectionBased: false,
  isValidRepositoryOwner: isValidGitHubOwner,
  isValidRepositoryName: isValidGitHubRepositoryName,
  verifyWebhookSignature(secret: string, delivery: GitWebhookDelivery): boolean {
    return isValidGitHubSignature(secret, delivery.rawBody, delivery.header('x-hub-signature-256'))
  },
  parseWebhookEvent(delivery: GitWebhookDelivery): GitWebhookEvent {
    const deliveryId = printableHeader(delivery.header('x-github-delivery'), 255)
    const eventType = printableHeader(delivery.header('x-github-event'), 100)
    if (!deliveryId || !eventType) {
      throw new OfControlError(400, 'Missing or invalid GitHub webhook headers')
    }
    const payload = parseJsonObject(delivery.rawBody)
    return eventType === 'push'
      ? parsePushWebhookEvent(deliveryId, payload)
      : lenientWebhookEvent(deliveryId, eventType, payload)
  },
}
