import type { Pool, PoolClient } from 'pg'
import { OfControlError } from 'openflare-control'
import { enqueueDeploymentCommitStatus, isAppPreviewDeployment } from './gitCommitStatuses.js'
import { enqueueNotification } from './notifications/outbox.js'
import {
  GIT_DEPLOYMENT_MAX_CLAIM_ATTEMPTS,
  assertJsonMetadata,
  mapGitInstallation,
  nullableText,
  numberValue,
  text,
  gitTargetTypeValue,
  type GitDeploymentStatus,
  type GitInstallationDto,
  type GitTargetType,
  type JsonObject,
  type SqlRow,
} from './gitDeploymentModel.js'
import { lockForProviderRemoval } from './gitProviderGuard.js'
import { sqlFragment } from './sqlFragment.js'

export async function inTransaction<T>(
  pool: Pool,
  fn: (client: PoolClient) => Promise<T>
): Promise<T> {
  const client = await pool.connect()
  try {
    await client.query('begin')
    const result = await fn(client)
    await client.query('commit')
    return result
  } catch (error) {
    await client.query('rollback').catch(() => {})
    throw error
  } finally {
    client.release()
  }
}

export interface GitInstallationUpsertInput {
  installationId: string
  appId: string
  accountLogin: string
  accountType: 'User' | 'Organization'
  status: 'ACTIVE' | 'SUSPENDED' | 'REMOVED'
  /** External secret references for the legacy installer flow. */
  privateKeySecretRef?: string | null
  webhookSecretRef?: string | null
}

export interface GitInstallationUpsertResult {
  installation: GitInstallationDto
  /** True when the upsert inserted the row, false when it updated an existing one. */
  created: boolean
}

/**
 * Insert or update one GitHub App installation, enforcing the credential-tuple
 * invariant for ACTIVE rows.
 *
 * Why the invariant exists: the v1 runtime shape — the compose deployment and
 * the trusted runner — mounts exactly one GitHub App credential pair: a single
 * app private key file used to mint installation tokens and a single webhook
 * secret file used to verify push signatures. Those credentials serve every
 * installation regardless of what each row references, so ACTIVE rows whose
 * (app_id, private_key_secret_ref, webhook_secret_ref) tuples disagree can
 * never authenticate correctly; they would only surface later as opaque
 * webhook signature failures or runner token-minting errors. Rejecting the
 * activation here fails fast at the operator action that caused it. Multiple
 * ACTIVE installations of the SAME GitHub App — which share one tuple by
 * definition — remain valid, and SUSPENDED/REMOVED rows may keep historical
 * tuples because nothing authenticates for them.
 *
 * Why not a schema uniqueness constraint: the shared tuple value is not known
 * in advance, so no UNIQUE index can express "all ACTIVE rows agree on one
 * tuple", and the restriction belongs to the current single-credential
 * runtime rather than to the data model — a future runtime that resolves
 * credentials per installation must be able to lift it without a schema
 * migration. It is therefore a write-path invariant instead.
 *
 * Race safety: the scan and the upsert commit in one transaction behind a
 * SHARE ROW EXCLUSIVE table lock. That mode self-conflicts, so concurrent
 * upserts serialize on the lock instead of racing a check-then-write, and it
 * additionally blocks any incidental direct writer (ROW EXCLUSIVE) until
 * commit while leaving plain reads unimpeded. Every writer takes this one
 * lock as its first statement, so no lock-ordering deadlock exists;
 * installation writes are infrequent operator actions, so the serialization
 * cost is irrelevant. A reactivation is just an upsert whose incoming status
 * is ACTIVE, so it passes through the same check.
 */
export async function upsertGitInstallation(
  pool: Pool,
  input: GitInstallationUpsertInput
): Promise<GitInstallationUpsertResult> {
  return inTransaction(pool, async (client) => {
    await client.query('lock table plane_github_installations in share row exclusive mode')
    if (input.status === 'REMOVED') {
      await lockForProviderRemoval(client, 'installation', input.installationId)
    }
    if (input.status === 'ACTIVE' && input.privateKeySecretRef && input.webhookSecretRef) {
      const conflict = await client.query(
        `select 1
           from plane_github_installations
          where status='ACTIVE'
            and installation_id <> $1
            and private_key_secret_ref is not null
            and webhook_secret_ref is not null
            and (app_id <> $2 or private_key_secret_ref <> $3 or webhook_secret_ref <> $4)
          limit 1`,
        [input.installationId, input.appId, input.privateKeySecretRef, input.webhookSecretRef]
      )
      if ((conflict.rowCount ?? 0) > 0) {
        // Secret refs are pointers rather than secret material, but the error
        // still does not echo them: the stable code carries the precise cause.
        throw new OfControlError(
          409,
          'GitHub App credential tuple conflicts with another active installation',
          'OF_GITHUB_INSTALLATION_CREDENTIAL_CONFLICT'
        )
      }
    }
    const existing = await client.query(
      'select 1 from plane_github_installations where installation_id=$1',
      [input.installationId]
    )
    const result = await client.query(
      `insert into plane_github_installations
         (installation_id, app_id, account_login, account_type, status,
          private_key_secret_ref, webhook_secret_ref)
       values ($1,$2,$3,$4,$5,$6,$7)
       on conflict (installation_id) do update set
         app_id=excluded.app_id,
         account_login=excluded.account_login,
         account_type=excluded.account_type,
         status=excluded.status,
         private_key_secret_ref=excluded.private_key_secret_ref,
         webhook_secret_ref=excluded.webhook_secret_ref,
         updated_at=now()
       returning *`,
      [
        input.installationId,
        input.appId,
        input.accountLogin,
        input.accountType,
        input.status,
        input.privateKeySecretRef ?? null,
        input.webhookSecretRef ?? null,
      ]
    )
    return {
      installation: mapGitInstallation(result.rows[0] as SqlRow),
      created: (existing.rowCount ?? 0) === 0,
    }
  })
}

export interface GitDeploymentExecutionOptions {
  /** Milliseconds a claimed job may go without a claim/state/heartbeat update. */
  leaseMs?: number
}

export interface GitDeploymentTargetLock {
  type: GitTargetType
  id: string
}

/** Stable target identity used for queue serialization and ordering. */
export function gitDeploymentTargetKey(row: SqlRow): GitDeploymentTargetLock {
  const type = gitTargetTypeValue(row.target_type)
  return {
    type,
    id: type === 'app' ? text(row.container_id) : text(row.worker_id),
  }
}

/**
 * Queue mutations for one target are serialized with a transaction-scoped
 * advisory lock. Row locks alone cannot express "there is no queued row" —
 * that predicate depends on rows another transaction may be about to insert.
 */
export async function lockGitDeploymentQueue(
  client: PoolClient,
  target: GitDeploymentTargetLock
): Promise<void> {
  await client.query('select pg_advisory_xact_lock(hashtext($1), hashtext($2))', [
    `openflare-git-deploy-${target.type}`,
    target.id,
  ])
}

/** Compatibility wrapper for existing Worker artifact deployments. */
export async function lockWorkerDeploymentQueue(
  client: PoolClient,
  workerId: string
): Promise<void> {
  await lockGitDeploymentQueue(client, { type: 'worker', id: workerId })
}

/**
 * First-build state for app source jobs: a container created from GitHub has
 * no active deployment while its first checkout/build runs. When the last
 * pending source job or image build reaches a terminal outcome without
 * activating anything, the container becomes ERROR (never rendered to the
 * cell); the binding stays ACTIVE so a later push can retry it. While any
 * newer job or build is still pending — or an active deployment exists —
 * the status is left alone.
 */
export async function markAppContainerErrorIfIdle(
  client: PoolClient,
  containerId: string
): Promise<void> {
  await client.query(
    `update plane_containers c
        set status='ERROR', updated_at=now()
      where c.container_id=$1 and c.status='BUILDING' and c.active_deployment_id is null
        and not exists (
          select 1 from plane_git_deployments pending
           where pending.target_type='app' and pending.container_id=c.container_id
             and pending.status in ('QUEUED','CLONING','BUILDING','PACKING','UPLOADING')
        )
        and not exists (
          select 1 from plane_image_builds pending_build
           where pending_build.container_id=c.container_id
             and pending_build.status in ('QUEUED','PREPARING','BUILDING','PUSHING')
        )`,
    [containerId]
  )
}

/**
 * The retry counterpart of {@link markAppContainerErrorIfIdle}: enqueueing a
 * new source job for a never-activated container moves it back from ERROR to
 * BUILDING while the retry is pending.
 */
export async function markAppContainerBuildingForSourceJob(
  client: PoolClient,
  containerId: string
): Promise<void> {
  await client.query(
    `update plane_containers
        set status='BUILDING', updated_at=now()
      where container_id=$1 and status='ERROR' and active_deployment_id is null`,
    [containerId]
  )
}

export const EXECUTING_GIT_DEPLOYMENT_STATUSES = [
  'CLONING',
  'BUILDING',
  'PACKING',
  'UPLOADING',
  'DEPLOYING',
  'VERIFYING',
] as const

/**
 * Give already-running app checkouts explicit supersede intent. Only QUEUED
 * rows become terminally SUPERSEDED at enqueue time; an executing checkout is
 * inert until handoff, so it keeps its state and observes the request on the
 * next heartbeat or at the handoff fence. The replacement row must already
 * exist because the immediate foreign key points at it.
 */
export async function requestAppSupersede(
  client: PoolClient,
  containerId: string,
  replacementDeploymentId: string,
  message: string
): Promise<string[]> {
  const signaled = await client.query(
    `update plane_git_deployments
        set supersede_requested_at=coalesce(supersede_requested_at,now()),
            superseded_by_deployment_id=$2,
            updated_at=now()
      where target_type='app' and container_id=$1
        and deployment_id<>$2
        and status in ('CLONING','BUILDING','PACKING','UPLOADING')
        and supersede_requested_at is null
      returning deployment_id, status`,
    [containerId, replacementDeploymentId]
  )
  const ids: string[] = []
  for (const row of signaled.rows as SqlRow[]) {
    const deploymentId = text(row.deployment_id)
    ids.push(deploymentId)
    await insertDeploymentEvent(client, deploymentId, {
      state: text(row.status) as GitDeploymentStatus,
      step: 'queue',
      message,
      metadata: { supersededByDeploymentId: replacementDeploymentId, supersedeRequested: true },
    })
  }
  return ids
}

export interface GitDeploymentLeaseExpiryResult {
  requeuedDeploymentIds: string[]
  failedDeploymentIds: string[]
  canceledDeploymentIds: string[]
  succeededDeploymentIds: string[]
}

interface LeaseExpiryScope {
  workerId?: string
  targetType?: GitTargetType
  targetId?: string
}

function leaseExpiryTarget(scope: LeaseExpiryScope): GitDeploymentTargetLock | null {
  if (scope.targetType && scope.targetId) return { type: scope.targetType, id: scope.targetId }
  if (scope.workerId) return { type: 'worker', id: scope.workerId }
  return null
}

function expiredLeaseIsReclaimable(row: SqlRow, status: GitDeploymentStatus): boolean {
  if (status === 'CLONING' || status === 'BUILDING' || status === 'PACKING') return true
  // App upload bytes are inert until the atomic handoff. A crashed uploader can
  // therefore be retried; worker artifact UPLOADING stays non-reclaimable
  // because worker artifact upload and activation are externally visible phases
  // in the legacy protocol.
  return gitTargetTypeValue(row.target_type) === 'app' && status === 'UPLOADING'
}

/** Enqueue deploy.succeeded / deploy.failed inside the transition's
 * transaction, so the notification commits (or rolls back) with the state. */
export async function notifyDeploymentOutcome(
  client: PoolClient,
  row: SqlRow,
  outcome: 'SUCCEEDED' | 'FAILED',
  errorCode: string | null,
  errorMessage: string | null
): Promise<void> {
  if (gitTargetTypeValue(row.target_type) !== 'worker') return
  const deploymentId = text(row.deployment_id)
  const worker = text(row.worker_name)
  const repo = `${text(row.repo_owner)}/${text(row.repo_name)}`
  const commit = text(row.commit_sha).slice(0, 12)
  const failed = outcome === 'FAILED'
  await enqueueNotification(
    client,
    {
      type: failed ? 'deploy.failed' : 'deploy.succeeded',
      teamId: text(row.team_id),
      title: failed
        ? `Deployment of ${worker} failed (${errorCode ?? 'UNKNOWN'})`
        : `Deployed ${worker} from ${repo}@${commit}`,
      summary: failed
        ? `Git deployment ${deploymentId} of ${worker} (${repo} ${text(row.branch)}@${commit}) failed: ${errorMessage ?? errorCode ?? 'no error message'}`
        : `Git deployment ${deploymentId} of ${worker} (${repo} ${text(row.branch)}@${commit}) succeeded.`,
      data: {
        deploymentId,
        worker,
        cell: text(row.cell_id),
        repository: repo,
        branch: text(row.branch),
        commitSha: text(row.commit_sha),
        ...(failed ? { errorCode, errorMessage } : { versionId: nullableText(row.version_id) }),
      },
      dedupeKey: `deploy:${deploymentId}:${outcome}`,
    },
    { inTransaction: true }
  )
}

export async function expireGitDeploymentLeasesWithClient(
  client: PoolClient,
  scope: LeaseExpiryScope = {}
): Promise<GitDeploymentLeaseExpiryResult> {
  const values: unknown[] = []
  let targetFilter = ''
  const scopedTarget = leaseExpiryTarget(scope)
  if (scopedTarget) {
    values.push(scopedTarget.type, scopedTarget.id)
    targetFilter = 'and target_type=$1 and coalesce(container_id, worker_id)=$2'
  }
  const candidates = await client.query(
    `select deployment_id, target_type, worker_id, container_id
       from plane_git_deployments
      where status in ('CLONING','BUILDING','PACKING','UPLOADING','DEPLOYING','VERIFYING')
        and (lease_expires_at is null or lease_expires_at <= now())
        ${sqlFragment(targetFilter)}
      order by coalesce(container_id, worker_id) asc, deployment_id asc
      limit 500`,
    values
  )

  const result: GitDeploymentLeaseExpiryResult = {
    requeuedDeploymentIds: [],
    failedDeploymentIds: [],
    canceledDeploymentIds: [],
    succeededDeploymentIds: [],
  }

  for (const candidate of candidates.rows as SqlRow[]) {
    const target = gitDeploymentTargetKey(candidate)
    const deploymentId = text(candidate.deployment_id)
    await lockGitDeploymentQueue(client, target)
    const locked = await client.query(
      `select *, (lease_expires_at is null or lease_expires_at <= now()) as lease_expired
         from plane_git_deployments
        where deployment_id=$1
          and status in ('CLONING','BUILDING','PACKING','UPLOADING','DEPLOYING','VERIFYING')
          and (lease_expires_at is null or lease_expires_at <= now())
        for update`,
      [deploymentId]
    )
    const row = locked.rows[0] as SqlRow | undefined
    if (!row) continue
    const status = text(row.status) as GitDeploymentStatus
    if (
      !(EXECUTING_GIT_DEPLOYMENT_STATUSES as readonly string[]).includes(status) ||
      row.lease_expired !== true
    ) {
      continue
    }

    // VERIFYING is reachable only through the atomic artifact-deploy fence,
    // which commits activation, the signed publication, and the job's
    // version_id / artifact_digest / plane_revision coordinates together.
    // A lease that lapses after that commit (runner crash, partition longer
    // than the lease, plane restart) therefore cannot mean the deployment
    // failed: the new version is live. Reconcile from the stored coordinates
    // instead of trusting lease state alone — history and commit status must
    // never report FAILED for traffic the new version is already serving.
    // This precedes cancel/supersede handling for the same reason: exact
    // cancellation and supersession are both impossible after activation
    // committed (see failGitDeployment).
    if (
      status === 'VERIFYING' &&
      row.version_id != null &&
      row.artifact_digest != null &&
      row.plane_revision != null
    ) {
      const updated = await client.query(
        `update plane_git_deployments
            set status='SUCCEEDED', error_code=null, error_message=null,
                finished_at=coalesce(finished_at,now()), updated_at=now()
          where deployment_id=$1
          returning *`,
        [deploymentId]
      )
      const updatedRow = updated.rows[0] as SqlRow
      await notifyDeploymentOutcome(client, updatedRow, 'SUCCEEDED', null, null)
      await insertDeploymentEvent(client, deploymentId, {
        state: 'SUCCEEDED',
        step: 'lease-expired',
        message:
          'runner lease expired after activation committed; deployment reconciled from stored coordinates',
        metadata: {
          previousStatus: status,
          runnerId: nullableText(row.runner_id),
          attemptCount: numberValue(row.attempt_count),
          leaseExpiredAfterActivation: true,
          versionId: text(row.version_id),
          artifactDigest: text(row.artifact_digest),
          planeRevision: numberValue(row.plane_revision),
        },
      })
      result.succeededDeploymentIds.push(deploymentId)
      continue
    }

    const attemptCount = numberValue(row.attempt_count)
    const cancelRequested = row.cancel_requested_at != null
    const supersedeRequested = row.supersede_requested_at != null
    const targetIdColumn = target.type === 'app' ? 'container_id' : 'worker_id'
    const queuedReplacement = await client.query(
      `select deployment_id
         from plane_git_deployments
        where target_type=$1 and ${sqlFragment(targetIdColumn)}=$2 and status='QUEUED'
        order by created_at asc, deployment_id asc
        limit 1`,
      [target.type, target.id]
    )
    const hasQueuedReplacement = (queuedReplacement.rowCount ?? 0) > 0
    const reclaimable = expiredLeaseIsReclaimable(row, status)
    const canRequeue =
      reclaimable &&
      attemptCount < GIT_DEPLOYMENT_MAX_CLAIM_ATTEMPTS &&
      !hasQueuedReplacement &&
      !supersedeRequested

    if (cancelRequested && status !== 'VERIFYING') {
      // Exact cancellation is sound for every pre-VERIFYING state, not just
      // the reclaimable ones: the activation fence and the VERIFYING
      // transition commit in one atomic transaction, and the fence rejects
      // cancel-requested jobs — so observing any earlier state is proof that
      // no activation ever committed. This holds regardless of whether the
      // attempt would otherwise have been requeued.
      await client.query(
        `update plane_git_deployments
            set status='CANCELED', error_code='CANCELED',
                error_message='canceled by operator before runner lease recovery',
                finished_at=coalesce(finished_at,now()), updated_at=now()
          where deployment_id=$1`,
        [deploymentId]
      )
      await insertDeploymentEvent(client, deploymentId, {
        state: 'CANCELED',
        step: 'lease-expired',
        message: 'canceled after runner lease expiry',
        metadata: {
          previousStatus: status,
          runnerId: nullableText(row.runner_id),
          attemptCount,
        },
      })
      if (target.type === 'app') await markAppContainerErrorIfIdle(client, target.id)
      result.canceledDeploymentIds.push(deploymentId)
      continue
    }

    if (supersedeRequested) {
      await client.query(
        `update plane_git_deployments
            set status='SUPERSEDED', error_code='SUPERSEDED',
                error_message='superseded by a newer commit before runner lease recovery',
                finished_at=coalesce(finished_at,now()), updated_at=now()
          where deployment_id=$1`,
        [deploymentId]
      )
      await insertDeploymentEvent(client, deploymentId, {
        state: 'SUPERSEDED',
        step: 'lease-expired',
        message: 'superseded after runner lease expiry',
        metadata: {
          previousStatus: status,
          runnerId: nullableText(row.runner_id),
          attemptCount,
        },
      })
      if (target.type === 'app') await markAppContainerErrorIfIdle(client, target.id)
      result.failedDeploymentIds.push(deploymentId)
      continue
    }

    if (canRequeue) {
      await client.query(
        `update plane_git_deployments
            set status='QUEUED', runner_id=null, claimed_at=null,
                lease_expires_at=null, heartbeat_at=null,
                baseline_active_version_id=null,
                error_code=null, error_message=null, updated_at=now()
          where deployment_id=$1`,
        [deploymentId]
      )
      await insertDeploymentEvent(client, deploymentId, {
        state: 'QUEUED',
        step: 'lease-expired',
        message: 'runner lease expired; deployment requeued',
        metadata: {
          previousStatus: status,
          runnerId: nullableText(row.runner_id),
          attemptCount,
        },
      })
      result.requeuedDeploymentIds.push(deploymentId)
      continue
    }

    const reason = reclaimable
      ? hasQueuedReplacement
        ? 'a queued replacement exists'
        : 'the maximum claim attempts were exhausted'
      : 'execution may have reached an externally visible phase'
    const errorMessage = `runner lease expired; ${reason}; the job was not requeued`
    await client.query(
      `update plane_git_deployments
          set status='FAILED', error_code='RUNNER_LEASE_EXPIRED', error_message=$2,
              finished_at=coalesce(finished_at,now()), updated_at=now()
        where deployment_id=$1`,
      [deploymentId, errorMessage]
    )
    await notifyDeploymentOutcome(client, row, 'FAILED', 'RUNNER_LEASE_EXPIRED', errorMessage)
    await insertDeploymentEvent(client, deploymentId, {
      state: 'FAILED',
      step: 'lease-expired',
      message: errorMessage,
      metadata: {
        previousStatus: status,
        runnerId: nullableText(row.runner_id),
        attemptCount,
        reason,
      },
    })
    if (target.type === 'app') await markAppContainerErrorIfIdle(client, target.id)
    result.failedDeploymentIds.push(deploymentId)
  }
  return result
}

/** Sweep expired leases without requiring an operator/runner mutation first. */
export async function expireGitDeploymentLeases(
  pool: Pool,
  scope: LeaseExpiryScope = {}
): Promise<GitDeploymentLeaseExpiryResult> {
  return inTransaction(pool, (client) => expireGitDeploymentLeasesWithClient(client, scope))
}

interface EventInput {
  state: GitDeploymentStatus
  step?: string
  message?: string | null
  logRef?: string | null
  metadata?: JsonObject
}

export async function insertDeploymentEvent(
  client: PoolClient,
  deploymentId: string,
  input: EventInput
): Promise<void> {
  const metadata = assertJsonMetadata(input.metadata)
  await client.query(
    `insert into plane_git_deployment_events
       (deployment_id, state, step, message, log_ref, metadata)
     values ($1,$2,$3,$4,$5,$6::jsonb)`,
    [
      deploymentId,
      input.state,
      input.step ?? '',
      input.message ?? null,
      input.logRef ?? null,
      JSON.stringify(metadata),
    ]
  )
  // Every durable state event doubles as a commit-status checkpoint. The
  // payload digest makes repeated events for the same state a no-op, so the
  // hook is safe for non-transition events (cancel requested, resource
  // resolution) as well as real edges.
  const current = await client.query(
    `select deployment_id, provider, repo_owner, repo_name, commit_sha, ref,
            target_type, worker_name, status, error_code, metadata, installation_id,
            connection_id, team_id
       from plane_git_deployments where deployment_id=$1`,
    [deploymentId]
  )
  const row = current.rows[0] as SqlRow | undefined
  // Worker deployments publish their own lifecycle. App checkouts hand off to
  // an image build, so only app pull request previews report checkout progress;
  // production app statuses keep waiting for their own context.
  if (row && (gitTargetTypeValue(row.target_type) === 'worker' || isAppPreviewDeployment(row))) {
    await enqueueDeploymentCommitStatus(client, row)
  }
}

/** Append an event inside a caller-owned transaction (used by the artifact deploy fence). */
export async function appendGitDeploymentEvent(
  client: PoolClient,
  deploymentId: string,
  input: EventInput
): Promise<void> {
  await insertDeploymentEvent(client, deploymentId, input)
}

export interface GitDeploymentArtifactAccessOptions {
  /** States in which the requested artifact operation is meaningful. */
  statuses: readonly GitDeploymentStatus[]
  /** Verb used in the invalid-state error, for example `upload artifacts for`. */
  action: string
  /** Artifact deploy must reject a prior cancellation before any activation. */
  rejectCancelRequested?: boolean
  /** Activation must re-prove the source authorization: the binding and the
   * GitHub installation/forge connection the job was queued under must still
   * be ACTIVE, or revocation mid-build would not stop the queued commit from
   * activating. Upload/log operations stay exempt so post-revocation
   * forensics keep flowing. */
  requireActiveSource?: boolean
}

/**
 * Lock one job row and prove runner ownership, a live lease, and an expected
 * state. The artifact endpoints all use this single fence so a scoped runner
 * cannot act for another runner, a terminal job, or a job whose lease has
 * already been lost. The row lock is also the cancellation ordering primitive:
 * when held through activation, cancellation either commits first (and deploy
 * rejects) or waits until the activation transaction has committed.
 */
export async function lockGitDeploymentForArtifactAccess(
  client: PoolClient,
  deploymentId: string,
  runnerId: string,
  options: GitDeploymentArtifactAccessOptions
): Promise<SqlRow> {
  const row = await deploymentForUpdate(client, deploymentId)
  const current = text(row.status) as GitDeploymentStatus
  if (!options.statuses.includes(current)) {
    throw new OfControlError(
      409,
      `cannot ${options.action} deployment in ${current}`,
      'OF_GIT_DEPLOYMENT_INVALID_STATE'
    )
  }
  assertRunner(row, runnerId)
  assertLeaseActive(row)
  if (options.rejectCancelRequested && row.cancel_requested_at != null) {
    throw new OfControlError(
      409,
      'deployment cancellation was requested before activation',
      'OF_GIT_DEPLOYMENT_CANCEL_REQUESTED'
    )
  }
  if (options.rejectCancelRequested && row.supersede_requested_at != null) {
    throw new OfControlError(
      409,
      'deployment supersede was requested before activation',
      'OF_GIT_DEPLOYMENT_SUPERSEDED'
    )
  }
  if (options.requireActiveSource) {
    // Re-prove the enqueue-time authorization under the job lock: binding
    // disabled/deleted or installation/connection suspended after the claim
    // must defeat activation, or revocation is meaningless for in-flight jobs.
    // The claim-time fence applies the same predicates, so a revoked job can
    // neither activate now nor be re-claimed after its lease lapses.
    const source = await client.query(
      `select b.status as binding_status,
              coalesce(i.status, gc.status) as source_status
         from plane_git_deployments d
         left join plane_git_repositories b on b.binding_id=d.binding_id
         left join plane_github_installations i on i.installation_id=b.installation_id
         left join plane_git_connections gc on gc.connection_id=d.connection_id
        where d.deployment_id=$1`,
      [deploymentId]
    )
    const state = source.rows[0] as SqlRow | undefined
    if (
      text(state?.binding_status) !== 'ACTIVE' ||
      nullableText(state?.source_status) !== 'ACTIVE'
    ) {
      throw new OfControlError(
        409,
        'deployment source binding or installation is no longer active',
        'OF_GIT_DEPLOYMENT_SOURCE_REVOKED'
      )
    }
  }
  return row
}

export function assertRunner(row: SqlRow, runnerId: string | undefined): void {
  const expected = nullableText(row.runner_id)
  if (!expected) {
    throw new OfControlError(
      409,
      'deployment is not claimed by a runner',
      'OF_GIT_DEPLOYMENT_NOT_CLAIMED'
    )
  }
  if (runnerId !== expected) {
    throw new OfControlError(
      409,
      'deployment is owned by a different runner',
      'OF_GIT_DEPLOYMENT_RUNNER_MISMATCH'
    )
  }
}

export function assertLeaseActive(row: SqlRow): void {
  if (row.lease_expired === true) {
    throw new OfControlError(
      409,
      'deployment runner lease has expired',
      'OF_GIT_DEPLOYMENT_LEASE_EXPIRED'
    )
  }
}

export async function deploymentForUpdate(
  client: PoolClient,
  deploymentId: string
): Promise<SqlRow> {
  const result = await client.query(
    `select *, (lease_expires_at is null or lease_expires_at <= clock_timestamp()) as lease_expired
       from plane_git_deployments
      where deployment_id=$1
      for update`,
    [deploymentId]
  )
  const row = result.rows[0] as SqlRow | undefined
  if (!row) {
    throw new OfControlError(404, 'Git deployment not found', 'OF_GIT_DEPLOYMENT_NOT_FOUND')
  }
  return row
}
