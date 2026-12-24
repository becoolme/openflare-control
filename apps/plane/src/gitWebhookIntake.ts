import type { GitProviderId, GitWebhookEvent } from './gitProviders/types.js'
/**
 * Durable model and queue semantics for managed GitHub push deployments.
 *
 * The plane owns intent and ordering only. Execution (clone/build/upload) is
 * delegated to a trusted runner through the internal API; untrusted build
 * containers never see these rows or credentials.
 */
import type { Pool, PoolClient } from 'pg'
import {
  OfControlError,
  routeChangedFiles,
  type ChangedFilesRoute,
  type ChangedFilesServiceRoute,
} from 'openflare-control'

import {
  DEFAULT_GIT_DEPLOYMENT_LEASE_MS,
  GIT_DEPLOYMENT_MAX_CLAIM_ATTEMPTS,
  GIT_DEPLOYMENT_PROGRESS_STATUSES,
  GIT_DEPLOYMENT_STATUSES,
  GIT_STALE_DEPLOYMENT_SQL,
  GIT_TARGET_TYPES,
  TERMINAL_GIT_DEPLOYMENT_STATUSES,
  assertJsonMetadata,
  canTransitionGitDeployment,
  isTerminalGitDeploymentStatus,
  isValidGitBranch,
  isValidGitHubOwner,
  isValidGitHubRepositoryName,
  isValidRootDirectory,
  isValidSecretReference,
  gitTargetTypeValue,
  mapGitDeployment,
  mapGitDeploymentEvent,
  mapGitInstallation,
  mapGitRepositoryBinding,
  newGitResourceId,
  normalizeGitDeploymentLeaseMs,
  normalizeRootDirectory,
  newResourceId,
  nullableText,
  providerValue,
  text,
  type SqlRow,
  type GitDeploymentDto,
  type GitDeploymentEventDto,
  type GitTargetDto,
  type GitTargetType,
  type GitDeploymentProgressStatus,
  type GitDeploymentStatus,
  type GitInstallationDto,
  type GitRepositoryBindingDto,
  type JsonObject,
} from './gitDeploymentModel.js'

export {
  DEFAULT_GIT_DEPLOYMENT_LEASE_MS,
  GIT_DEPLOYMENT_MAX_CLAIM_ATTEMPTS,
  GIT_DEPLOYMENT_PROGRESS_STATUSES,
  GIT_DEPLOYMENT_STATUSES,
  GIT_TARGET_TYPES,
  TERMINAL_GIT_DEPLOYMENT_STATUSES,
  assertJsonMetadata,
  canTransitionGitDeployment,
  isTerminalGitDeploymentStatus,
  isValidGitBranch,
  isValidGitHubOwner,
  isValidGitHubRepositoryName,
  isValidRootDirectory,
  isValidSecretReference,
  gitTargetTypeValue,
  mapGitDeployment,
  mapGitDeploymentEvent,
  mapGitInstallation,
  mapGitRepositoryBinding,
  newGitResourceId,
  normalizeGitDeploymentLeaseMs,
  normalizeRootDirectory,
  type GitDeploymentDto,
  type GitDeploymentEventDto,
  type GitTargetDto,
  type GitTargetType,
  type GitDeploymentProgressStatus,
  type GitDeploymentStatus,
  type GitInstallationDto,
  type GitRepositoryBindingDto,
  type JsonObject,
}

import {
  appendGitDeploymentEvent,
  expireGitDeploymentLeases,
  inTransaction,
  insertDeploymentEvent,
  lockGitDeploymentForArtifactAccess,
  lockGitDeploymentQueue,
  markAppContainerBuildingForSourceJob,
  markAppContainerErrorIfIdle,
  requestAppSupersede,
  upsertGitInstallation,
  type GitDeploymentArtifactAccessOptions,
  type GitDeploymentExecutionOptions,
  type GitDeploymentLeaseExpiryResult,
  type GitInstallationUpsertInput,
  type GitInstallationUpsertResult,
} from './gitDeploymentPersistence.js'
import {
  assertGitHubInstallationOwnedByTeam,
  loadActiveGitHubInstallation,
} from './gitInstallationOwnership.js'
import { sealBuildEnvironment, type BuildVariable } from './gitBuildEnvironment.js'
import { secretContexts } from './secretContexts.js'
import type { SecretsCipher } from './secretsCipher.js'
import { sqlFragment } from './sqlFragment.js'

export {
  appendGitDeploymentEvent,
  expireGitDeploymentLeases,
  lockGitDeploymentForArtifactAccess,
  upsertGitInstallation,
  type GitDeploymentArtifactAccessOptions,
  type GitDeploymentExecutionOptions,
  type GitDeploymentLeaseExpiryResult,
  type GitInstallationUpsertInput,
  type GitInstallationUpsertResult,
}

export const GIT_WEBHOOK_OUTCOMES = [
  'ENQUEUED',
  'DEDUPLICATED',
  'SKIPPED',
  'IGNORED_EVENT',
  'IGNORED_REF',
  'IGNORED_DELETION',
  'IGNORED_REPOSITORY',
  'IGNORED_BRANCH',
  'PREVIEW_ENQUEUED',
  'PREVIEW_DEDUPLICATED',
  'PREVIEW_AWAITING_APPROVAL',
  'PREVIEW_BLOCKED',
  'PREVIEW_CLOSED',
  'PREVIEW_IGNORED',
] as const
export type GitWebhookOutcome = (typeof GIT_WEBHOOK_OUTCOMES)[number]

/** @deprecated Use the provider-neutral {@link GitWebhookEvent}. */
export type GitHubWebhookInput = GitWebhookEvent

export interface GitWebhookProcessResult {
  duplicate: boolean
  outcome: GitWebhookOutcome
  bindingId: string | null
  deploymentId: string | null
  deploymentIds: string[]
  supersededDeploymentIds: string[]
  /** Previews moved to TEARDOWN_PENDING; the caller tears them down after commit. */
  previewTeardownIds?: string[]
  /** Idle-stopped previews to wake after commit. */
  previewWakeIds?: string[]
}

/**
 * Pull/merge request handling hook. Absent means previews are not configured
 * on this plane and every pull request event is recorded as IGNORED_EVENT.
 */
export interface GitWebhookPreviewHandler {
  handlePullRequest(
    client: PoolClient,
    event: GitWebhookEvent & { provider: GitProviderId; connectionId: string | null }
  ): Promise<{
    outcome: GitWebhookOutcome
    bindingId: string | null
    deploymentIds: string[]
    supersededDeploymentIds: string[]
    teardownIds: string[]
    /** Idle-stopped app previews the caller starts after commit. */
    wakeIds: string[]
  } | null>
}

export interface GitWebhookProcessOptions {
  previews?: GitWebhookPreviewHandler
  /** Required when a binding carries a sealed build environment, so it can
   * be resealed for its immutable deployment row rather than copied. */
  secrets?: SecretsCipher
}

/** @deprecated Use {@link GitWebhookProcessResult}. */
export type GitHubWebhookProcessResult = GitWebhookProcessResult

const zeroCommit = (sha: string | null): boolean => sha !== null && /^0{40}$/.test(sha)

/**
 * Claim a delivery receipt and enqueue at most one replacement job per matching worker. Receipt,
 * supersede markers, job, and queue event commit atomically: a crash cannot
 * both acknowledge GitHub and lose the deployment intent.
 */
export async function processGitWebhook(
  pool: Pool,
  event: GitWebhookEvent,
  options: GitWebhookProcessOptions = {}
): Promise<GitWebhookProcessResult> {
  const provider = event.provider ?? 'github'
  // A delivery is scoped by exactly one of a GitHub App installation or a
  // forge connection; the other scope is forced to null so a forged payload
  // field can never widen the binding match.
  const input = {
    ...event,
    provider,
    installationId: provider === 'github' ? (event.installationId ?? null) : null,
    connectionId: provider === 'github' ? null : (event.connectionId ?? null),
  }
  const metadata = assertJsonMetadata(input.metadata)
  if (
    input.eventType === 'push' &&
    (!(provider === 'github' ? input.installationId : input.connectionId) ||
      !input.repositoryOwner ||
      !input.repositoryName ||
      !input.ref ||
      !input.commitSha)
  ) {
    throw new OfControlError(400, `Invalid ${provider} push webhook payload`)
  }

  return inTransaction(pool, async (client) => {
    const inserted = await client.query(
      `insert into plane_git_webhook_deliveries
         (delivery_id, event_type, installation_id, repo_owner, repo_name, ref, branch, commit_sha, outcome, provider, connection_id)
       values ($1,$2,$3,$4,$5,$6,$7,$8,'RECEIVED',$9,$10)
       on conflict (delivery_id) do nothing
       returning delivery_id`,
      [
        input.deliveryId,
        input.eventType,
        input.installationId ?? null,
        input.repositoryOwner ?? null,
        input.repositoryName ?? null,
        input.ref ?? null,
        input.branch ?? null,
        input.commitSha ?? null,
        input.provider,
        input.connectionId,
      ]
    )
    if ((inserted.rowCount ?? 0) === 0) {
      const existing = await client.query(
        `select outcome, binding_id, deployment_id, deployment_ids
           from plane_git_webhook_deliveries where delivery_id=$1`,
        [input.deliveryId]
      )
      const row = existing.rows[0] as SqlRow | undefined
      return {
        duplicate: true,
        outcome: text(row?.outcome) as GitWebhookOutcome,
        bindingId: nullableText(row?.binding_id),
        deploymentId: nullableText(row?.deployment_id),
        deploymentIds: Array.isArray(row?.deployment_ids)
          ? row.deployment_ids.map(String)
          : row?.deployment_id
            ? [String(row.deployment_id)]
            : [],
        supersededDeploymentIds: [],
      }
    }

    const finish = async (
      outcome: GitWebhookOutcome,
      bindingId: string | null = null,
      deploymentId: string | null = null,
      supersededDeploymentIds: string[] = [],
      deploymentIds: string[] = []
    ): Promise<GitWebhookProcessResult> => {
      await client.query(
        `update plane_git_webhook_deliveries
            set outcome=$2, binding_id=$3, deployment_id=$4, deployment_ids=$5, processed_at=now()
          where delivery_id=$1`,
        [input.deliveryId, outcome, bindingId, deploymentId, deploymentIds]
      )
      return {
        duplicate: false,
        outcome,
        bindingId,
        deploymentId,
        deploymentIds,
        supersededDeploymentIds,
      }
    }

    if (input.eventType !== 'push') {
      if (input.pullRequest && options.previews) {
        const handled = await options.previews.handlePullRequest(client, input)
        if (handled) {
          const result = await finish(
            handled.outcome,
            handled.bindingId,
            handled.deploymentIds[0] ?? null,
            handled.supersededDeploymentIds,
            handled.deploymentIds
          )
          return {
            ...result,
            previewTeardownIds: handled.teardownIds,
            previewWakeIds: handled.wakeIds,
          }
        }
      }
      return finish('IGNORED_EVENT')
    }
    if (!input.branch) {
      return finish('IGNORED_REF')
    }
    if (zeroCommit(input.commitSha)) {
      return finish('IGNORED_DELETION')
    }

    // Push payload validation earlier in this transaction guarantees the
    // repository coordinates are present for push events.
    const repositoryOwner = input.repositoryOwner as string
    const repositoryName = input.repositoryName as string
    const bindings = await client.query(
      `select b.*
         from plane_git_repositories b
         left join plane_github_installations i on i.installation_id=b.installation_id
         left join plane_git_connections gc on gc.connection_id=b.connection_id
        where b.installation_id is not distinct from $1
          and b.connection_id is not distinct from $5
          and lower(b.repo_owner)=lower($2)
          and lower(b.repo_name)=lower($3)
          and b.provider=$4
          and b.status='ACTIVE'
          and coalesce(i.status, gc.status)='ACTIVE'
        order by coalesce(b.container_id, b.worker_id) asc`,
      [input.installationId, repositoryOwner, repositoryName, input.provider, input.connectionId]
    )
    if (bindings.rows.length === 0) {
      return finish('IGNORED_REPOSITORY')
    }
    const candidates = (bindings.rows as SqlRow[]).filter(
      (row) => text(row.branch) === input.branch
    )
    if (!candidates.length) return finish('IGNORED_BRANCH')

    const jobs: PushJob[] = []
    let ignored: 'IGNORED_REPOSITORY' | 'IGNORED_BRANCH' = 'IGNORED_REPOSITORY'
    const route = routeChangedFiles(
      candidates.map((row) => ({
        id: text(row.binding_id),
        rootDirectory: text(row.root_directory),
        watchPaths: Array.isArray(row.watch_paths) ? row.watch_paths.map(String) : [],
      })),
      input.changedFiles ? input.changedFiles.files : null,
      { forceAll: input.redeployAll === true }
    )
    // The query orders all worker locks consistently across competing pushes.
    for (const row of candidates) {
      const result = await enqueueBoundPush(client, row, input, metadata, route, options.secrets)
      if (typeof result === 'string') ignored = result
      else jobs.push(result)
    }
    const first = jobs[0]
    if (!first) return finish(ignored)
    const outcome: GitWebhookOutcome = jobs.some((j) => j.outcome === 'ENQUEUED')
      ? 'ENQUEUED'
      : jobs.some((j) => j.outcome === 'SKIPPED')
        ? 'SKIPPED'
        : 'DEDUPLICATED'
    return finish(
      outcome,
      first.bindingId,
      first.deploymentId,
      jobs.flatMap((j) => j.supersededIds),
      jobs.map((j) => j.deploymentId)
    )
  })
}

/** @deprecated GitHub-era name for {@link processGitWebhook}. */
export const processGitHubWebhook = processGitWebhook

export interface GitWorkerImport {
  installationId: string
  repositoryOwner: string
  repositoryName: string
  branch: string
  commitSha: string
  rootDirectory: string
  installCommand?: string
  buildCommand?: string
}

/** Called only inside the transaction inserting a brand new Worker and its hostname. */
export async function queueWorkerImport(
  client: PoolClient,
  worker: { id: string; cell: string; team: string; name: string },
  source: GitWorkerImport,
  creationKey: string,
  importDigest: string,
  buildEnvironment: BuildVariable[],
  secrets: SecretsCipher
): Promise<string> {
  // Serialize the first-use claim of an installation with the other binding
  // paths before checking team ownership and inserting the binding.
  await client.query('select pg_advisory_xact_lock(hashtext($1))', [
    `plane-git-installation:${source.installationId}`,
  ])
  const installation = await loadActiveGitHubInstallation(client, source.installationId, true)
  await assertGitHubInstallationOwnedByTeam(client, worker.team, installation.installation_id)
  const bindingId = newResourceId('gb')
  const sealedEnvironment = sealBuildEnvironment(
    secrets,
    buildEnvironment,
    secretContexts.gitRepositoryBuildEnvironment(bindingId)
  )
  const binding = await client.query(
    `insert into plane_git_repositories
       (binding_id,installation_id,team_id,cell_id,target_type,worker_id,worker_name,repo_owner,repo_name,branch,root_directory,install_command,build_command,status,build_environment)
     values ($1,$2,$3,$4,'worker',$5,$6,$7,$8,$9,$10,$11,$12,'ACTIVE',$13)
     on conflict do nothing returning binding_id,worker_id`,
    [
      bindingId,
      source.installationId,
      worker.team,
      worker.cell,
      worker.id,
      worker.name,
      source.repositoryOwner,
      source.repositoryName,
      source.branch,
      normalizeRootDirectory(source.rootDirectory),
      source.installCommand ?? null,
      source.buildCommand ?? null,
      sealedEnvironment,
    ]
  )
  if (!binding.rows.length)
    throw new OfControlError(
      409,
      'Repository branch is already bound at this root directory',
      'OF_GIT_BINDING_CONFLICT'
    )
  const job = await enqueueBoundPush(
    client,
    binding.rows[0],
    {
      ...source,
      provider: 'github',
      deliveryId: 'worker-import:' + creationKey,
      eventType: 'worker-import',
      ref: 'refs/heads/' + source.branch,
    },
    { trigger: 'WORKER_IMPORT', importDigest },
    undefined,
    secrets
  )
  if (typeof job === 'string') throw new OfControlError(409, 'Git binding changed during import')
  return job.deploymentId
}

export interface PushJob {
  outcome: 'ENQUEUED' | 'DEDUPLICATED' | 'SKIPPED' | 'SUPERSEDED'
  bindingId: string
  deploymentId: string
  supersededIds: string[]
}

/** Audit metadata copied onto the deployment row for changed-file routing. */
function routingMetadata(
  binding: SqlRow,
  route: ChangedFilesRoute,
  service: ChangedFilesServiceRoute
): JsonObject {
  return {
    decision: route.decision,
    reason: route.reason,
    rule: service.rule,
    rootDirectory: text(binding.root_directory),
    watchPaths: Array.isArray(binding.watch_paths) ? binding.watch_paths.map(String) : [],
    ...(service.matchedFile ? { matchedFile: service.matchedFile } : {}),
    ...(route.matchedRootInput ? { matchedRootInput: route.matchedRootInput } : {}),
  }
}

/**
 * Record a skipped service in deploy history without queueing runner work. The
 * row is terminal from the start and carries the routing decision so an
 * operator can audit why a push did not rebuild this service.
 */
async function recordSkippedDeployment(
  client: PoolClient,
  binding: SqlRow,
  input: GitWebhookEvent,
  metadata: JsonObject,
  route: ChangedFilesRoute,
  service: ChangedFilesServiceRoute
): Promise<PushJob> {
  const bindingId = text(binding.binding_id)
  const targetType = gitTargetTypeValue(binding.target_type)
  const targetId = targetType === 'app' ? text(binding.container_id) : text(binding.worker_id)
  const targetName = targetType === 'app' ? text(binding.container_name) : text(binding.worker_name)
  const targetIdColumn = targetType === 'app' ? 'container_id' : 'worker_id'
  const existing = await client.query(
    `select deployment_id
       from plane_git_deployments
      where target_type=$1 and ${sqlFragment(targetIdColumn)}=$2 and commit_sha=$3
      order by created_at asc, deployment_id asc
      limit 1`,
    [targetType, targetId, text(input.commitSha)]
  )
  const existingId = (existing.rows[0] as SqlRow | undefined)?.deployment_id
  if (existingId !== undefined) {
    return {
      outcome: 'DEDUPLICATED',
      bindingId,
      deploymentId: text(existingId),
      supersededIds: [],
    }
  }

  const deploymentId = newResourceId('gd')
  const skippedMetadata = assertJsonMetadata({
    ...metadata,
    routing: routingMetadata(binding, route, service),
  })
  await client.query(
    `insert into plane_git_deployments
         (deployment_id, binding_id, delivery_id, installation_id,
          team_id, cell_id, target_type, worker_id, worker_name, container_id, container_name,
          repo_owner, repo_name, branch, ref, commit_sha, before_commit_sha, actor_login,
          commit_message, commit_author_login, root_directory, install_command, build_command,
          strategy_preference, dockerfile_path, build_target, build_args, build_overrides,
          status, metadata, build_environment, provider, connection_id)
       values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25,$26,$27,$28,'SKIPPED',$29::jsonb,$30,$31,$32)
       returning deployment_id`,
    [
      deploymentId,
      binding.binding_id,
      input.deliveryId,
      binding.installation_id,
      binding.team_id,
      binding.cell_id,
      targetType,
      targetType === 'worker' ? targetId : null,
      targetType === 'worker' ? targetName : null,
      targetType === 'app' ? targetId : null,
      targetType === 'app' ? targetName : null,
      binding.repo_owner,
      binding.repo_name,
      text(binding.branch),
      text(input.ref),
      text(input.commitSha),
      input.beforeCommitSha ?? null,
      input.actorLogin ?? null,
      input.commitMessage ?? null,
      input.commitAuthorLogin ?? null,
      binding.root_directory,
      binding.install_command,
      binding.build_command,
      binding.strategy_preference ?? null,
      binding.dockerfile_path ?? null,
      binding.build_target ?? null,
      binding.build_args ?? null,
      binding.build_overrides ?? null,
      JSON.stringify(skippedMetadata),
      null,
      providerValue(binding.provider),
      binding.connection_id ?? null,
    ]
  )
  await insertDeploymentEvent(client, deploymentId, {
    state: 'SKIPPED',
    step: 'route',
    message: 'skipped: no relevant changes',
    metadata: { routing: routingMetadata(binding, route, service) },
  })
  if (targetType === 'app') await markAppContainerErrorIfIdle(client, targetId)
  return { outcome: 'SKIPPED', bindingId, deploymentId, supersededIds: [] }
}

/** Route one binding from its own locked root and watch paths. */
function routeOneService(
  binding: SqlRow,
  input: GitWebhookEvent
): ChangedFilesServiceRoute | undefined {
  const route = routeChangedFiles(
    [
      {
        id: text(binding.binding_id),
        rootDirectory: text(binding.root_directory),
        watchPaths: Array.isArray(binding.watch_paths) ? binding.watch_paths.map(String) : [],
      },
    ],
    input.changedFiles ? input.changedFiles.files : null,
    { forceAll: input.redeployAll === true }
  )
  return route.deploy[0] ?? route.skip[0]
}

/**
 * Push ordering facts scoped to one binding, target and ref. Provider
 * signatures cover the body only, so a captured signed payload can be
 * replayed under a fresh (unsigned) delivery id, and a provider backlog
 * can deliver an older push after a newer one already deployed. Delivery
 * receipts alone cannot stop either case; the persisted
 * `before_commit_sha -> commit_sha` chain can: every processed push
 * records the tip it advanced from, so an ancestor-or-equal commit is
 * recognizable even when its own delivery arrives first time, late.
 */
export interface GitPushOrderingFacts {
  queuedDeploymentId: string | null
  queuedStatus: string | null
  exactDeploymentId: string | null
  exactStatus: string | null
  exactIsStaleRecord: boolean
  commitDeploymentId: string | null
  commitIsBefore: boolean
  beforeIsKnown: boolean
  headCommitSha: string | null
  headDeploymentId: string | null
  commitSha: string
  /** Normalized incoming `beforeCommitSha` (the all-zero creation sha is null). */
  beforeCommitSha: string | null
}

export type GitPushOrderingDecision =
  | { kind: 'enqueue' }
  | { kind: 'duplicate'; deploymentId: string; status: string | null }
  | {
      kind: 'stale'
      /** Existing row to reference, or null when a stale record must be inserted. */
      deploymentId: string | null
      headDeploymentId: string | null
      headCommitSha: string | null
      reason: 'exact-stale-record' | 'known-commit' | 'known-before' | 'ancestor-before'
    }

/**
 * Pure ordering decision over {@link GitPushOrderingFacts}:
 * - a QUEUED job for the same commit, or an exact `(commit, before)`
 *   redelivery of any already-processed push, is a duplicate;
 * - a push whose before tip is the current head enqueues, even for a
 *   commit seen before (a force-push rollback to an earlier deploy);
 * - a commit that is already a processed tip (as a commit or as another
 *   push's before) is ancestor-or-equal of the current head;
 * - a push whose before tip is known but is no longer the head was
 *   generated before the current head and is stale even when its own
 *   commit never appeared in a processed push (a later push jumped over it);
 * - anything else (first push, in-order push whose before is the head, or
 *   a push whose before is unknown, e.g. a recreated branch) enqueues.
 */
export function decideGitPushOrdering(facts: GitPushOrderingFacts): GitPushOrderingDecision {
  if (facts.queuedDeploymentId !== null) {
    return { kind: 'duplicate', deploymentId: facts.queuedDeploymentId, status: facts.queuedStatus }
  }
  if (facts.exactDeploymentId !== null) {
    return facts.exactIsStaleRecord
      ? {
          kind: 'stale',
          deploymentId: facts.exactDeploymentId,
          headDeploymentId: facts.headDeploymentId,
          headCommitSha: facts.headCommitSha,
          reason: 'exact-stale-record',
        }
      : { kind: 'duplicate', deploymentId: facts.exactDeploymentId, status: facts.exactStatus }
  }
  // A push that advances from the current head is new work even when its
  // commit was processed before: a force-push rolling the branch back to an
  // earlier deployed commit names the head as its before tip. A delayed push
  // cannot do that (the head has moved past its before), and an exact replay
  // of an earlier head push is caught by the tuple check above.
  if (facts.beforeCommitSha !== null && facts.beforeCommitSha === facts.headCommitSha) {
    return { kind: 'enqueue' }
  }
  if (facts.commitDeploymentId !== null) {
    return {
      kind: 'stale',
      deploymentId: facts.commitDeploymentId,
      headDeploymentId: facts.headDeploymentId,
      headCommitSha: facts.headCommitSha,
      reason: 'known-commit',
    }
  }
  if (facts.commitIsBefore) {
    return {
      kind: 'stale',
      deploymentId: null,
      headDeploymentId: facts.headDeploymentId,
      headCommitSha: facts.headCommitSha,
      reason: 'known-before',
    }
  }
  if (
    facts.beforeCommitSha !== null &&
    facts.beforeIsKnown &&
    facts.headCommitSha !== null &&
    facts.beforeCommitSha !== facts.headCommitSha
  ) {
    return {
      kind: 'stale',
      deploymentId: null,
      headDeploymentId: facts.headDeploymentId,
      headCommitSha: facts.headCommitSha,
      reason: 'ancestor-before',
    }
  }
  return { kind: 'enqueue' }
}

const ZERO_COMMIT_SHA = '0000000000000000000000000000000000000000'
// Stored zero befores (branch creation) mean "no previous tip". Point
// lookups below compare plain columns (so the binding/ref indexes apply):
// a queried commit or normalized before is never the zero sha, so stored
// zero rows simply never match them, while the exact-tuple lookup keeps the
// raw before (zero and null are distinct stored forms; the known-commit
// tier backstops a cross-form redelivery).

const normalizeBeforeCommitSha = (sha: string | null | undefined): string | null =>
  sha == null || sha === ZERO_COMMIT_SHA ? null : sha

interface GitPushOrderingScope {
  targetType: GitTargetType
  targetId: string
  bindingId: string
  ref: string
}

async function classifyGitPushOrdering(
  client: PoolClient,
  scope: GitPushOrderingScope,
  commitSha: string,
  beforeCommitSha: string | null | undefined
): Promise<GitPushOrderingDecision> {
  const targetIdColumn = scope.targetType === 'app' ? 'container_id' : 'worker_id'
  const scopeSql = `target_type=$1 and ${targetIdColumn}=$2 and binding_id=$3 and ref=$4`
  const scopeParams = [scope.targetType, scope.targetId, scope.bindingId, scope.ref]
  const rawBefore = beforeCommitSha ?? null
  const before = normalizeBeforeCommitSha(beforeCommitSha)

  const queued = await client.query(
    `select deployment_id, status
       from plane_git_deployments
      where target_type=$1 and ${sqlFragment(targetIdColumn)}=$2 and commit_sha=$3 and status='QUEUED'
      order by created_at asc limit 1
        for update`,
    [scope.targetType, scope.targetId, commitSha]
  )
  const queuedRow = queued.rows[0] as SqlRow | undefined

  const exact = await client.query(
    `select deployment_id, status, error_code
       from plane_git_deployments
      where ${sqlFragment(scopeSql)} and commit_sha=$5
        and before_commit_sha is not distinct from $6
      order by created_at asc, deployment_id asc limit 1`,
    [...scopeParams, commitSha, rawBefore]
  )
  const exactRow = exact.rows[0] as SqlRow | undefined

  const commitRow = await client.query(
    `select deployment_id
       from plane_git_deployments
      where ${sqlFragment(scopeSql)} and commit_sha=$5
      order by created_at asc, deployment_id asc limit 1`,
    [...scopeParams, commitSha]
  )
  const commitDeploymentId = nullableText((commitRow.rows[0] as SqlRow | undefined)?.deployment_id)

  const head = await client.query(
    `select deployment_id, commit_sha
       from plane_git_deployments
      where ${sqlFragment(scopeSql)} and not ${sqlFragment(GIT_STALE_DEPLOYMENT_SQL)}
      order by created_at desc, deployment_id desc limit 1`,
    scopeParams
  )
  const headRow = head.rows[0] as SqlRow | undefined
  const headCommitSha = nullableText(headRow?.commit_sha)

  const commitAsBefore = await client.query(
    `select 1 from plane_git_deployments
      where ${sqlFragment(scopeSql)} and before_commit_sha=$5 limit 1`,
    [...scopeParams, commitSha]
  )

  let beforeIsKnown = false
  if (before !== null && headCommitSha !== null && before !== headCommitSha) {
    const known = await client.query(
      `select 1 from plane_git_deployments
        where ${sqlFragment(scopeSql)} and (commit_sha=$5 or before_commit_sha=$5) limit 1`,
      [...scopeParams, before]
    )
    beforeIsKnown = known.rows.length > 0
  }

  return decideGitPushOrdering({
    queuedDeploymentId: queuedRow ? text(queuedRow.deployment_id) : null,
    queuedStatus: queuedRow ? nullableText(queuedRow.status) : null,
    exactDeploymentId: exactRow ? text(exactRow.deployment_id) : null,
    exactStatus: exactRow ? nullableText(exactRow.status) : null,
    exactIsStaleRecord:
      exactRow !== undefined &&
      text(exactRow.status) === 'SUPERSEDED' &&
      text(exactRow.error_code) === 'STALE_PUSH',
    commitDeploymentId,
    commitIsBefore: commitAsBefore.rows.length > 0,
    beforeIsKnown,
    headCommitSha,
    headDeploymentId: nullableText(headRow?.deployment_id),
    commitSha,
    beforeCommitSha: before,
  })
}

function buildEnvironmentForDeployment(
  intent: TargetDeploymentIntent,
  deploymentId: string
): string | null {
  if (!intent.buildEnvironment) return null
  if (!intent.secrets) {
    throw new Error('git build environment cannot be resealed without the secrets cipher')
  }
  return intent.secrets.encrypt(
    intent.secrets.decrypt(
      intent.buildEnvironment,
      secretContexts.gitRepositoryBuildEnvironment(text(intent.binding.binding_id))
    ),
    secretContexts.gitDeploymentBuildEnvironment(deploymentId)
  )
}

/**
 * Record an ignored stale push as a birth-terminal SUPERSEDED deployment so
 * operators can audit why the push did not deploy, without queueing runner
 * work or superseding the current head. The row is excluded from head
 * determination (`STALE_PUSH`) so it can never become the effective tip.
 */
async function recordStaleGitDeployment(
  client: PoolClient,
  intent: TargetDeploymentIntent,
  decision: Extract<GitPushOrderingDecision, { kind: 'stale' }>
): Promise<PushJob> {
  const binding = intent.binding
  const deploymentId = newResourceId('gd')
  const deploymentBuildEnvironment = buildEnvironmentForDeployment(intent, deploymentId)
  const metadata = assertJsonMetadata({
    ...intent.metadata,
    stalePush: {
      reason: decision.reason,
      commitSha: intent.commitSha,
      beforeCommitSha: intent.beforeCommitSha ?? null,
      headCommitSha: decision.headCommitSha,
      headDeploymentId: decision.headDeploymentId,
    },
  })
  await client.query(
    `insert into plane_git_deployments
         (deployment_id, binding_id, delivery_id, installation_id,
          team_id, cell_id, target_type, worker_id, worker_name, container_id, container_name,
          repo_owner, repo_name, branch, ref, commit_sha, before_commit_sha, actor_login,
          commit_message, commit_author_login, root_directory, install_command, build_command,
          strategy_preference, dockerfile_path, build_target, build_args, build_overrides,
          status, error_code, superseded_by_deployment_id, finished_at,
          metadata, build_environment, provider, connection_id)
       values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25,$26,$27,$28,'SUPERSEDED','STALE_PUSH',$29,now(),$30::jsonb,$31,$32,$33)
       returning deployment_id`,
    [
      deploymentId,
      binding.binding_id,
      intent.deliveryId,
      binding.installation_id,
      binding.team_id,
      binding.cell_id,
      intent.targetType,
      intent.targetType === 'worker' ? intent.targetId : null,
      intent.targetType === 'worker' ? intent.targetName : null,
      intent.targetType === 'app' ? intent.targetId : null,
      intent.targetType === 'app' ? intent.targetName : null,
      binding.repo_owner,
      binding.repo_name,
      intent.branch,
      intent.ref,
      intent.commitSha,
      intent.beforeCommitSha ?? null,
      intent.actorLogin ?? null,
      intent.commitMessage ?? null,
      intent.commitAuthorLogin ?? null,
      binding.root_directory,
      binding.install_command,
      binding.build_command,
      binding.strategy_preference ?? null,
      binding.dockerfile_path ?? null,
      binding.build_target ?? null,
      binding.build_args ?? null,
      binding.build_overrides ?? null,
      decision.headDeploymentId,
      JSON.stringify(metadata),
      deploymentBuildEnvironment,
      providerValue(binding.provider),
      binding.connection_id ?? null,
    ]
  )
  await insertDeploymentEvent(client, deploymentId, {
    state: 'SUPERSEDED',
    step: 'queue',
    message: 'ignored: stale push is ancestor-or-equal of the current head',
    metadata: {
      deliveryId: intent.deliveryId,
      reason: decision.reason,
      headCommitSha: decision.headCommitSha,
      headDeploymentId: decision.headDeploymentId,
    },
  })
  return {
    outcome: 'SUPERSEDED',
    bindingId: text(binding.binding_id),
    deploymentId,
    supersededIds: [],
  }
}

async function enqueueBoundPush(
  client: PoolClient,
  candidate: SqlRow,
  input: GitWebhookEvent,
  metadata: JsonObject,
  route?: ChangedFilesRoute,
  secrets?: SecretsCipher
): Promise<PushJob | 'IGNORED_REPOSITORY' | 'IGNORED_BRANCH'> {
  // Serialize queue mutation per target before touching job rows. The
  // advisory predicate lock also protects lease recovery, which must reason
  // about the absence of queued replacements. The binding row lock remains
  // as the narrower installation/binding ordering primitive.
  const targetType = gitTargetTypeValue(candidate.target_type)
  const targetId = targetType === 'app' ? text(candidate.container_id) : text(candidate.worker_id)
  await lockGitDeploymentQueue(client, { type: targetType, id: targetId })
  // Re-read and revalidate under the row lock: the unlocked snapshot above
  // may be stale if the operator disabled the binding, moved it to another
  // repository/branch, or suspended the installation concurrently.
  const locked = await client.query(
    `select b.*
         from plane_git_repositories b
         left join plane_github_installations i on i.installation_id=b.installation_id
         left join plane_git_connections gc on gc.connection_id=b.connection_id
        where b.binding_id=$1
          and b.status='ACTIVE'
          and coalesce(i.status, gc.status)='ACTIVE'
        for update of b`,
    [candidate.binding_id]
  )
  const lockedBinding = locked.rows[0] as SqlRow | undefined
  if (
    !lockedBinding ||
    gitTargetTypeValue(lockedBinding.target_type) !== targetType ||
    providerValue(lockedBinding.provider) !== (input.provider ?? 'github') ||
    nullableText(lockedBinding.installation_id) !== (input.installationId ?? null) ||
    nullableText(lockedBinding.connection_id) !== (input.connectionId ?? null) ||
    text(lockedBinding.repo_owner).toLowerCase() !== input.repositoryOwner?.toLowerCase() ||
    text(lockedBinding.repo_name).toLowerCase() !== input.repositoryName?.toLowerCase()
  ) {
    // Disabled, rebound to another installation/repository, or suspended
    // upstream: the push no longer matches the live binding state.
    return 'IGNORED_REPOSITORY'
  }
  if (text(lockedBinding.branch) !== input.branch) {
    return 'IGNORED_BRANCH'
  }
  const targetName =
    targetType === 'app' ? text(lockedBinding.container_name) : text(lockedBinding.worker_name)
  const baseIntent = {
    binding: lockedBinding,
    targetType,
    targetId,
    targetName,
    branch: text(lockedBinding.branch),
    deliveryId: input.deliveryId,
    ref: text(input.ref),
    commitSha: text(input.commitSha),
    beforeCommitSha: input.beforeCommitSha ?? null,
    actorLogin: input.actorLogin ?? null,
    commitMessage: input.commitMessage ?? null,
    commitAuthorLogin: input.commitAuthorLogin ?? null,
    buildEnvironment: nullableText(lockedBinding.build_environment),
    ...(secrets ? { secrets } : {}),
    queueLocked: true,
  }
  // Ordering guard runs before changed-file routing: a delayed ancestor
  // push must be recorded stale even when this service would have skipped
  // it, and a skipped stale row must never become the effective head.
  const ordering = await classifyGitPushOrdering(
    client,
    {
      targetType,
      targetId,
      bindingId: text(lockedBinding.binding_id),
      ref: baseIntent.ref,
    },
    baseIntent.commitSha,
    baseIntent.beforeCommitSha
  )
  if (ordering.kind === 'duplicate') {
    if (targetType === 'app' && ordering.status === 'QUEUED') {
      await markAppContainerBuildingForSourceJob(client, targetId)
    }
    return {
      outcome: 'DEDUPLICATED',
      bindingId: text(lockedBinding.binding_id),
      deploymentId: ordering.deploymentId,
      supersededIds: [],
    }
  }
  if (ordering.kind === 'stale') {
    if (ordering.deploymentId !== null) {
      return {
        outcome: 'SUPERSEDED',
        bindingId: text(lockedBinding.binding_id),
        deploymentId: ordering.deploymentId,
        supersededIds: [],
      }
    }
    const service = route ? routeOneService(lockedBinding, input) : undefined
    return recordStaleGitDeployment(
      client,
      {
        ...baseIntent,
        metadata:
          route && service
            ? { ...metadata, routing: routingMetadata(lockedBinding, route, service) }
            : metadata,
      },
      ordering
    )
  }
  if (route) {
    const service = routeOneService(lockedBinding, input)
    if (!service) return 'IGNORED_REPOSITORY'
    if (!service.deploy) {
      return recordSkippedDeployment(client, lockedBinding, input, metadata, route, service)
    }
    return enqueueGitTargetDeployment(client, {
      ...baseIntent,
      metadata: { ...metadata, routing: routingMetadata(lockedBinding, route, service) },
    })
  }
  return enqueueGitTargetDeployment(client, {
    ...baseIntent,
    metadata,
  })
}

/** One queued source/deployment job for an exact target and commit. */
export interface TargetDeploymentIntent {
  /** Repository binding row supplying source scope and immutable build settings. */
  binding: SqlRow
  targetType: GitTargetType
  targetId: string
  targetName: string
  branch: string
  deliveryId: string
  ref: string
  commitSha: string
  beforeCommitSha?: string | null
  actorLogin?: string | null
  commitMessage?: string | null
  commitAuthorLogin?: string | null
  metadata: JsonObject
  /** Sealed worker build environment owned by the binding row, or null for none/apps. */
  buildEnvironment: string | null
  /** Reseals a non-null binding environment for the new deployment row. */
  secrets?: SecretsCipher
  /** True when the caller already holds the target queue advisory lock. */
  queueLocked?: boolean
  supersedeMessage?: string
}

/** Existing worker callers keep the narrower worker-shaped input. */
export interface WorkerDeploymentIntent extends Omit<
  TargetDeploymentIntent,
  'targetType' | 'targetId' | 'targetName'
> {
  workerId: string
  workerName: string
}

/**
 * Queue a job for one target inside the caller's transaction, under the
 * per-target queue lock: dedupe an exact redelivery and ignore a stale
 * ancestor-or-equal push (see {@link classifyGitPushOrdering}), insert the
 * immutable snapshot and its queue event, then supersede every other QUEUED
 * job for that target. App targets additionally signal already-running older
 * checkouts; the runner observes the request and the handoff fence rejects
 * it if it still reaches the plane.
 */
export async function enqueueGitTargetDeployment(
  client: PoolClient,
  intent: TargetDeploymentIntent
): Promise<PushJob> {
  const binding = intent.binding
  if (!intent.queueLocked) {
    await lockGitDeploymentQueue(client, { type: intent.targetType, id: intent.targetId })
  }
  const metadata = assertJsonMetadata(intent.metadata)
  const targetIdColumn = intent.targetType === 'app' ? 'container_id' : 'worker_id'
  const ordering = await classifyGitPushOrdering(
    client,
    {
      targetType: intent.targetType,
      targetId: intent.targetId,
      bindingId: text(binding.binding_id),
      ref: intent.ref,
    },
    intent.commitSha,
    intent.beforeCommitSha ?? null
  )
  if (ordering.kind === 'duplicate') {
    if (intent.targetType === 'app' && ordering.status === 'QUEUED') {
      await markAppContainerBuildingForSourceJob(client, intent.targetId)
    }
    return {
      outcome: 'DEDUPLICATED',
      bindingId: text(binding.binding_id),
      deploymentId: ordering.deploymentId,
      supersededIds: [],
    }
  }
  if (ordering.kind === 'stale') {
    if (ordering.deploymentId !== null) {
      return {
        outcome: 'SUPERSEDED',
        bindingId: text(binding.binding_id),
        deploymentId: ordering.deploymentId,
        supersededIds: [],
      }
    }
    return recordStaleGitDeployment(client, { ...intent, metadata }, ordering)
  }

  const deploymentId = newResourceId('gd')
  const deploymentBuildEnvironment = buildEnvironmentForDeployment(intent, deploymentId)
  const insertedDeployment = await client.query(
    `insert into plane_git_deployments
         (deployment_id, binding_id, delivery_id, installation_id,
          team_id, cell_id, target_type, worker_id, worker_name, container_id, container_name,
          repo_owner, repo_name, branch, ref, commit_sha, before_commit_sha, actor_login,
          commit_message, commit_author_login, root_directory, install_command, build_command,
          strategy_preference, dockerfile_path, build_target, build_args, build_overrides,
          status, metadata, build_environment, provider, connection_id)
       values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25,$26,$27,$28,'QUEUED',$29::jsonb,$30,$31,$32)
       returning *`,
    [
      deploymentId,
      binding.binding_id,
      intent.deliveryId,
      binding.installation_id,
      binding.team_id,
      binding.cell_id,
      intent.targetType,
      intent.targetType === 'worker' ? intent.targetId : null,
      intent.targetType === 'worker' ? intent.targetName : null,
      intent.targetType === 'app' ? intent.targetId : null,
      intent.targetType === 'app' ? intent.targetName : null,
      binding.repo_owner,
      binding.repo_name,
      intent.branch,
      intent.ref,
      intent.commitSha,
      intent.beforeCommitSha ?? null,
      intent.actorLogin ?? null,
      intent.commitMessage ?? null,
      intent.commitAuthorLogin ?? null,
      binding.root_directory,
      binding.install_command,
      binding.build_command,
      binding.strategy_preference ?? null,
      binding.dockerfile_path ?? null,
      binding.build_target ?? null,
      binding.build_args ?? null,
      binding.build_overrides ?? null,
      JSON.stringify(metadata),
      deploymentBuildEnvironment,
      providerValue(binding.provider),
      binding.connection_id ?? null,
    ]
  )
  const deployment = insertedDeployment.rows[0] as SqlRow
  await insertDeploymentEvent(client, deploymentId, {
    state: 'QUEUED',
    step: 'queue',
    message: intent.targetType === 'app' ? 'source checkout queued' : 'deployment queued',
    metadata: { deliveryId: intent.deliveryId },
  })

  // Only QUEUED worker jobs are superseded. A worker job that already entered
  // CLONING or a later executing state is allowed to finish; the newly queued
  // replacement becomes claimable once that execution reaches a terminal
  // state. App checkouts are inert until handoff, so an executing older app
  // checkout receives explicit supersede intent instead.
  const superseded = await client.query(
    `update plane_git_deployments
          set status='SUPERSEDED',
              superseded_by_deployment_id=$3,
              error_code=coalesce(error_code,'SUPERSEDED'),
              finished_at=coalesce(finished_at,now()),
              updated_at=now()
        where target_type=$1 and ${sqlFragment(targetIdColumn)}=$2 and status='QUEUED' and deployment_id<>$3
        returning deployment_id`,
    [intent.targetType, intent.targetId, deploymentId]
  )
  const supersededIds = (superseded.rows as SqlRow[]).map((row) => text(row.deployment_id))
  for (const supersededId of supersededIds) {
    await insertDeploymentEvent(client, supersededId, {
      state: 'SUPERSEDED',
      step: 'queue',
      message: intent.supersedeMessage ?? 'superseded by a newer push',
      metadata: { supersededByDeploymentId: deploymentId },
    })
  }

  if (intent.targetType === 'app') {
    await requestAppSupersede(
      client,
      intent.targetId,
      deploymentId,
      intent.supersedeMessage ?? 'supersede requested by a newer push'
    )
  }

  if (intent.targetType === 'app') {
    await markAppContainerBuildingForSourceJob(client, intent.targetId)
  }

  return {
    outcome: 'ENQUEUED',
    bindingId: text(deployment.binding_id),
    deploymentId,
    supersededIds,
  }
}

/** Compatibility wrapper for existing Worker artifact deployments. */
export async function enqueueWorkerDeployment(
  client: PoolClient,
  intent: WorkerDeploymentIntent
): Promise<PushJob> {
  const { workerId, workerName, ...rest } = intent
  return enqueueGitTargetDeployment(client, {
    ...rest,
    targetType: 'worker',
    targetId: workerId,
    targetName: workerName,
  })
}
