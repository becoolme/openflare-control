/**
 * Provider-neutral shapes for git auto-deploy.
 *
 * The plane owns the webhook half of a git provider (signature verification
 * and event parsing); the trusted git-runner owns the credential half (clone
 * source, short-lived clone credential, commit status, repository catalog)
 * behind the mirror interface in `apps/git-runner/lib/providers`. Everything
 * downstream of a provider — receipts, bindings, the deployment queue — only
 * ever sees the neutral {@link GitWebhookEvent}.
 */
import type { JsonObject } from '../gitDeployments.js'

/** Providers the plane can dispatch to. Stored in the `provider` columns. */
export const GIT_PROVIDER_IDS = ['github', 'gitlab', 'gitea'] as const
export type GitProviderId = (typeof GIT_PROVIDER_IDS)[number]

export const DEFAULT_GIT_PROVIDER: GitProviderId = 'github'

/**
 * Providers whose repositories are reached through an operator-registered
 * connection (self-hosted base URL plus an encrypted access token) rather
 * than a GitHub App installation.
 */
export const CONNECTION_GIT_PROVIDER_IDS = ['gitlab', 'gitea'] as const
export type ConnectionGitProviderId = (typeof CONNECTION_GIT_PROVIDER_IDS)[number]

/** Header accessor; names are matched case-insensitively by the caller. */
export type GitWebhookHeaders = (name: string) => string | undefined

/**
 * What a pull/merge request event means for a preview deployment:
 * `upsert` builds the head, `close` tears down, `label` may approve a fork
 * build, anything else is recorded and ignored.
 */
export type GitPullRequestEventKind = 'upsert' | 'close' | 'label' | 'other'

/** Provider-neutral pull/merge request summary. */
export interface GitPullRequestSummary {
  number: number
  action: string | null
  kind: GitPullRequestEventKind
  headBranch: string | null
  headCommitSha: string | null
  baseBranch: string | null
  merged: boolean
  /**
   * True when the head lives in another repository. Fails closed: an event
   * whose head repository cannot be determined is treated as a fork.
   */
  isFork: boolean
  /** Labels currently on the request (bounded). */
  labels: string[]
  /** Labels this event added (label events only; bounded). */
  addedLabels: string[]
}

/**
 * File paths one push reported. `incomplete` is true when the provider's
 * commit list was truncated or the push was forced, so the set cannot be
 * trusted for skipping services.
 */
export interface GitPushChangedFiles {
  files: string[]
  incomplete: boolean
}

/**
 * Provider-neutral webhook event. A push carries the full set of repository
 * coordinates; any other event type is recorded as a receipt and ignored.
 */
export interface GitWebhookEvent {
  /** Defaults to `github` for callers that predate the provider field. */
  provider?: GitProviderId
  deliveryId: string
  eventType: string
  /** GitHub App installation that scopes the repository (GitHub only). */
  installationId: string | null
  /** Connection that received the delivery (GitLab/Gitea only). */
  connectionId?: string | null
  repositoryOwner: string | null
  repositoryName: string | null
  ref: string | null
  branch: string | null
  commitSha: string | null
  beforeCommitSha?: string | null
  actorLogin?: string | null
  /**
   * Set by the webhook ingress after it verified that the event sender holds
   * write (or higher) permission on the repository. A fork pull request label
   * only approves a preview when this is true; an absent or unverified sender
   * fails closed.
   */
  labelApprovalAuthorized?: boolean
  /** Head-commit message provenance copied into deployment history. */
  commitMessage?: string | null
  /** Author login reported by the forge for the head commit. */
  commitAuthorLogin?: string | null
  /**
   * Changed files from a complete push payload. Absent when the provider did
   * not deliver file lists; `incomplete` asks for a compare-API fallback.
   */
  changedFiles?: GitPushChangedFiles
  /** The head commit message carries the `[redeploy-all]` tag. */
  redeployAll?: boolean
  metadata?: JsonObject
  /** Parsed pull/merge request facts; informational only. */
  pullRequest?: GitPullRequestSummary
}

/** Raw inbound delivery handed to a provider after the body is size-bounded. */
export interface GitWebhookDelivery {
  rawBody: Uint8Array
  header: GitWebhookHeaders
}

/**
 * The plane-side contract every git provider implements.
 *
 * - `verifyWebhookSignature` must be constant-time over the exact raw body and
 *   must return false (never throw) for a missing or malformed header.
 * - `parseWebhookEvent` runs only after verification and throws a 400
 *   `OfControlError` for a payload that cannot be trusted as the event it
 *   claims to be.
 */
export interface GitProvider {
  readonly id: GitProviderId
  /** Human-readable name used in operator-facing errors. */
  readonly displayName: string
  /**
   * Public ingress path for this provider's webhooks. Connection-based
   * providers carry a `:connectionId` segment that selects the secret.
   */
  readonly webhookPath: string
  /** True when repositories are reached through a registered connection. */
  readonly connectionBased: boolean
  isValidRepositoryOwner(owner: string): boolean
  isValidRepositoryName(name: string): boolean
  /**
   * Must be constant-time and must return false (never throw) for a missing
   * or malformed header.
   */
  verifyWebhookSignature(secret: string, delivery: GitWebhookDelivery): boolean
  parseWebhookEvent(delivery: GitWebhookDelivery): GitWebhookEvent
}
