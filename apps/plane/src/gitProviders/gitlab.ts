/**
 * GitLab (gitlab.com or self-hosted) implementation of the plane-side git
 * provider contract. GitLab does not sign webhook bodies; it echoes the
 * configured secret token in `X-Gitlab-Token`, compared here in constant time.
 */
import { z } from 'zod'
import { OfControlError } from 'openflare-control'
import {
  boundedLogin,
  branchFromRef,
  constantTimeEqual,
  isValidForgePathSegment,
  optionalSha,
} from './forge.js'
import {
  collectPushChangedFiles,
  isRedeployAllCommit,
  objectOrNull,
  parseJsonObject,
  printableHeader,
  shaHex,
  labelNames,
  summarizePullRequest,
} from './shared.js'
import type { GitProvider, GitWebhookDelivery, GitWebhookEvent } from './types.js'

/** GitLab namespaces may be nested groups (`group/sub/team`), up to 20 levels. */
export function isValidGitLabNamespace(owner: string): boolean {
  if (owner.length === 0 || owner.length > 255) return false
  const segments = owner.split('/')
  return segments.length <= 20 && segments.every((s) => isValidForgePathSegment(s, 255))
}

export function isValidGitLabProjectPath(name: string): boolean {
  return isValidForgePathSegment(name, 255)
}

/** Split `path_with_namespace` into namespace (may contain `/`) and project path. */
export function splitGitLabPath(path: string): { owner: string; name: string } | null {
  const index = path.lastIndexOf('/')
  if (index <= 0) return null
  const owner = path.slice(0, index)
  const name = path.slice(index + 1)
  return isValidGitLabNamespace(owner) && isValidGitLabProjectPath(name) ? { owner, name } : null
}

const EVENT_TYPES: Readonly<Record<string, string>> = {
  'Push Hook': 'push',
  'Tag Push Hook': 'tag_push',
  'Merge Request Hook': 'merge_request',
  'System Hook': 'system',
}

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
    object_kind: z.literal('push'),
    ref: z.string().min(1).max(512),
    before: z.string().regex(shaHex).nullable().optional(),
    after: z.string().regex(shaHex),
    total_commits_count: z.number().int().nonnegative().optional(),
    message: z.string().max(100_000).nullable().optional(),
    commits: z.array(pushCommitSchema).max(10_000).optional(),
    user_username: z.string().min(1).max(255).nullable().optional(),
    project: z.object({ path_with_namespace: z.string().min(3).max(511) }).passthrough(),
  })
  .passthrough()

function invalidPushPayload(): OfControlError {
  return new OfControlError(400, 'Invalid GitLab push webhook payload')
}

function parsePush(deliveryId: string, payload: unknown): GitWebhookEvent {
  const parsed = pushPayloadSchema.safeParse(payload)
  if (!parsed.success) throw invalidPushPayload()
  const body = parsed.data
  const repository = splitGitLabPath(body.project.path_with_namespace)
  if (!repository) throw invalidPushPayload()
  const changedFiles = collectPushChangedFiles(body.commits, {
    totalCommits: body.total_commits_count,
  })
  const headMessage = body.commits?.at(-1)?.message ?? body.message
  return {
    provider: 'gitlab',
    deliveryId,
    eventType: 'push',
    installationId: null,
    repositoryOwner: repository.owner,
    repositoryName: repository.name,
    ref: body.ref,
    branch: branchFromRef(body.ref),
    commitSha: body.after,
    beforeCommitSha: body.before ?? null,
    actorLogin: boundedLogin(body.user_username),
    ...(changedFiles ? { changedFiles } : {}),
    ...(isRedeployAllCommit(headMessage) ? { redeployAll: true } : {}),
    metadata: {},
  }
}

function gitLabMergeRequest(payload: Record<string, unknown>, attributes: Record<string, unknown>) {
  const action = typeof attributes.action === 'string' ? attributes.action : null
  // An `update` carrying `oldrev` is a new push to the source branch; any
  // other update (title, labels, assignees) is not a rebuild trigger.
  const pushed = action === 'update' && typeof attributes.oldrev === 'string'
  const labelChange = objectOrNull(objectOrNull(payload.changes)?.labels)
  const previous = new Set(labelNames(labelChange?.previous))
  const current = labelNames(labelChange?.current)
  const source = attributes.source_project_id
  const target = attributes.target_project_id
  return summarizePullRequest({
    number: attributes.iid,
    action,
    kind:
      action === 'open' || action === 'reopen' || pushed
        ? 'upsert'
        : action === 'close' || action === 'merge'
          ? 'close'
          : action === 'update' && labelChange
            ? 'label'
            : 'other',
    headBranch: attributes.source_branch,
    headCommitSha: objectOrNull(attributes.last_commit)?.id,
    baseBranch: attributes.target_branch,
    merged: action === 'merge' || attributes.state === 'merged',
    isFork: !(typeof source === 'number' && typeof target === 'number' && source === target),
    labels: payload.labels ?? attributes.labels,
    addedLabels: current.filter((name) => !previous.has(name)),
  })
}

function parseLenient(
  deliveryId: string,
  eventType: string,
  payload: Record<string, unknown>
): GitWebhookEvent {
  const project = objectOrNull(payload.project)
  const path = typeof project?.path_with_namespace === 'string' ? project.path_with_namespace : ''
  const repository = splitGitLabPath(path)
  const attributes = objectOrNull(payload.object_attributes)
  const user = objectOrNull(payload.user)
  const pullRequest =
    eventType === 'merge_request' && attributes
      ? gitLabMergeRequest(payload, attributes)
      : undefined
  return {
    provider: 'gitlab',
    deliveryId,
    eventType,
    installationId: null,
    repositoryOwner: repository?.owner ?? null,
    repositoryName: repository?.name ?? null,
    ref: typeof payload.ref === 'string' ? payload.ref.slice(0, 512) : null,
    branch: null,
    commitSha: optionalSha(payload.after),
    actorLogin: boundedLogin(payload.user_username ?? user?.username),
    ...(pullRequest ? { pullRequest } : {}),
  }
}

export const gitLabProvider: GitProvider = {
  id: 'gitlab',
  displayName: 'GitLab',
  webhookPath: '/api/integrations/gitlab/webhook/:connectionId',
  connectionBased: true,
  isValidRepositoryOwner: isValidGitLabNamespace,
  isValidRepositoryName: isValidGitLabProjectPath,
  verifyWebhookSignature(secret: string, delivery: GitWebhookDelivery): boolean {
    const token = delivery.header('x-gitlab-token')
    if (!secret || typeof token !== 'string' || token.length === 0 || token.length > 1024) {
      return false
    }
    return constantTimeEqual(token, secret)
  },
  parseWebhookEvent(delivery: GitWebhookDelivery): GitWebhookEvent {
    const deliveryId = printableHeader(
      delivery.header('x-gitlab-event-uuid') ?? delivery.header('x-gitlab-webhook-uuid'),
      200
    )
    const rawEvent = delivery.header('x-gitlab-event')
    if (!deliveryId || !rawEvent || rawEvent.length > 100) {
      throw new OfControlError(400, 'Missing or invalid GitLab webhook headers')
    }
    const eventType =
      EVENT_TYPES[rawEvent] ??
      (rawEvent
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '_')
        .replace(/^_+|_+$/g, '') ||
        'unknown')
    const payload = parseJsonObject(delivery.rawBody)
    return eventType === 'push'
      ? parsePush(deliveryId, payload)
      : parseLenient(deliveryId, eventType, payload)
  },
}
