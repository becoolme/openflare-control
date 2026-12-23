import { readBuildEnvironment, type BuildVariable } from './gitBuildEnvironment.js'
import { secretContexts } from './secretContexts.js'
import type { SecretsCipher } from './secretsCipher.js'
import type { Pool, PoolClient } from 'pg'
import { OfControlError } from 'openflare-control'

import {
  GIT_STALE_DEPLOYMENT_SQL,
  assertJsonMetadata,
  canTransitionGitDeployment,
  isTerminalGitDeploymentStatus,
  mapGitDeployment,
  normalizeGitDeploymentLeaseMs,
  hasControlCharacters,
  newResourceId,
  nullableText,
  numberValue,
  providerValue,
  text,
  timestamp,
  type SqlRow,
  type GitDeploymentDto,
  type GitDeploymentStatus,
  type JsonObject,
} from './gitDeploymentModel.js'

import {
  EXECUTING_GIT_DEPLOYMENT_STATUSES,
  expireGitDeploymentLeasesWithClient,
  inTransaction,
  insertDeploymentEvent,
  assertLeaseActive,
  assertRunner,
  deploymentForUpdate,
  gitDeploymentTargetKey,
  lockGitDeploymentQueue,
  markAppContainerBuildingForSourceJob,
  markAppContainerErrorIfIdle,
  notifyDeploymentOutcome,
  requestAppSupersede,
  type GitDeploymentExecutionOptions,
  type GitDeploymentTargetLock,
} from './gitDeploymentPersistence.js'
import { sqlFragment } from './sqlFragment.js'

const CLAIM_CANDIDATE_RACED = Symbol('git-claim-candidate-raced')

// Jobs whose connection is no longer ACTIVE stay queued (like a paused
// source) until the connection is reactivated or the job is superseded.
// Shared by the unlocked candidate scan and the revalidation under the target
// queue lock so both apply the same eligibility predicates.
const CLAIMABLE_GIT_DEPLOYMENT_SQL = `
  from plane_git_deployments d
  left join plane_git_connections gc on gc.connection_id=d.connection_id
  left join plane_git_repositories b on b.binding_id=d.binding_id
  left join plane_github_installations i on i.installation_id=b.installation_id
 where d.status='QUEUED' and (d.build_environment is null or $1::boolean)
   and (
     (d.provider='github' and d.connection_id is null)
     or (d.provider = any($2::text[]) and gc.status='ACTIVE' and gc.provider=d.provider)
   )
   -- Stale-authorization fence: enqueue required an ACTIVE binding and
   -- an ACTIVE installation/connection, and revocation after queueing
   -- must not silently re-authorize the queued commit at claim time.
   -- A deleted binding nulls binding_id (on delete set null), so the
   -- join misses and the row stays queued exactly like a paused source.
   and b.status='ACTIVE'
   and coalesce(i.status, gc.status)='ACTIVE'
   and not exists (
     select 1
       from plane_git_deployments active
      where active.target_type=d.target_type
        and coalesce(active.container_id, active.worker_id)=coalesce(d.container_id, d.worker_id)
        and active.status in ('CLONING','BUILDING','PACKING','UPLOADING','DEPLOYING','VERIFYING')
   )
`

/**
 * Atomically claim the oldest runnable queued job for a trusted runner.
 * The claim first reconciles expired leases in the same transaction, then
 * fences the new execution with a fresh lease expiration.
 *
 * Candidate discovery is deliberately unlocked. Every queue mutation takes
 * the per-target advisory lock before locking job rows, and this claim follows
 * the same order: it locks the target queue before locking and revalidating
 * the candidate row. If a concurrent webhook supersedes the candidate (or
 * another runner claims it) before that lock is granted, the claim retries in
 * a fresh transaction so the next runnable job can still be claimed.
 */
export async function claimNextGitDeployment(
  pool: Pool,
  runnerId: string,
  options: GitDeploymentExecutionOptions & {
    buildCipher?: SecretsCipher
    /**
     * Providers the claiming runner advertises. GitHub is always claimable
     * (legacy runners advertise nothing); connection-based providers are
     * claimable only when advertised AND `connectionCipher` is supplied.
     */
    providers?: readonly string[]
    /** Decrypts forge connection tokens handed to the runner in the job. */
    connectionCipher?: SecretsCipher
  } = {}
): Promise<
  (GitDeploymentDto & { buildEnvironment?: BuildVariable[]; connection?: GitJobConnection }) | null
> {
  const leaseMs = normalizeGitDeploymentLeaseMs(options.leaseMs)
  const forgeProviders = options.connectionCipher
    ? (options.providers ?? []).filter((p) => p !== 'github')
    : []
  const canClaimSealedBuild = Boolean(options.buildCipher)
  for (;;) {
    const outcome = await inTransaction(pool, async (client) => {
      await expireGitDeploymentLeasesWithClient(client)
      const selected = await client.query(
        `select d.*
           ${sqlFragment(CLAIMABLE_GIT_DEPLOYMENT_SQL)}
          order by d.created_at asc, d.deployment_id asc
          limit 1`,
        [canClaimSealedBuild, forgeProviders]
      )
      const candidate = selected.rows[0] as SqlRow | undefined
      if (!candidate) return null
      const target = gitDeploymentTargetKey(candidate)
      // Serialize against webhook enqueue/supersede for the same target before
      // locking or publishing the executing state that grants the lease.
      await lockGitDeploymentQueue(client, target)
      const revalidated = await client.query(
        `select d.*
           ${sqlFragment(CLAIMABLE_GIT_DEPLOYMENT_SQL)}
            and d.deployment_id=$3
            and d.target_type=$4
            and coalesce(d.container_id, d.worker_id)=$5
          limit 1
          for update of d`,
        [canClaimSealedBuild, forgeProviders, text(candidate.deployment_id), target.type, target.id]
      )
      const row = revalidated.rows[0] as SqlRow | undefined
      if (!row) return CLAIM_CANDIDATE_RACED
      const deploymentId = text(row.deployment_id)
      const updated = await client.query(
        `update plane_git_deployments
            set status='CLONING', runner_id=$2, claimed_at=now(),
                heartbeat_at=now(),
                lease_expires_at=now() + ($3::int * interval '1 millisecond'),
                baseline_active_version_id=(
                  select active_version_id from plane_workers where id=plane_git_deployments.worker_id
                ),
                attempt_count=attempt_count+1, updated_at=now()
          where deployment_id=$1 and status='QUEUED'
          returning *`,
        [deploymentId, runnerId, leaseMs]
      )
      const claimed = updated.rows[0] as SqlRow | undefined
      if (!claimed) return null
      await insertDeploymentEvent(client, deploymentId, {
        state: 'CLONING',
        step: 'claim',
        message: 'deployment claimed',
        metadata: { runnerId, leaseExpiresAt: timestamp(claimed.lease_expires_at) },
      })
      const job = mapGitDeployment(claimed)
      const connection =
        claimed.connection_id && options.connectionCipher
          ? await readJobConnection(client, options.connectionCipher, String(claimed.connection_id))
          : undefined
      const withConnection = connection ? { ...job, connection } : job
      return claimed.build_environment && options.buildCipher
        ? {
            ...withConnection,
            buildEnvironment: readBuildEnvironment(
              options.buildCipher,
              String(claimed.build_environment),
              secretContexts.gitDeploymentBuildEnvironment(String(claimed.deployment_id))
            ),
          }
        : withConnection
    })
    if (outcome !== CLAIM_CANDIDATE_RACED) return outcome
  }
}

/**
 * Forge access handed to a trusted runner with a claimed GitLab/Gitea job.
 * Only the claim response carries the decrypted token; it is never stored on
 * the job row or returned by any operator API.
 */
export interface GitJobConnection {
  connectionId: string
  baseUrl: string
  token: string
  tokenUsername: string | null
}

async function readJobConnection(
  client: PoolClient,
  cipher: SecretsCipher,
  connectionId: string
): Promise<GitJobConnection> {
  const result = await client.query(
    `select connection_id, base_url, token_username, access_token
       from plane_git_connections where connection_id=$1`,
    [connectionId]
  )
  const row = result.rows[0] as SqlRow | undefined
  if (!row) throw new OfControlError(409, 'Git connection not found', 'OF_GIT_CONNECTION_NOT_FOUND')
  return {
    connectionId: text(row.connection_id),
    baseUrl: text(row.base_url),
    token: cipher.decrypt(
      text(row.access_token),
      secretContexts.gitConnectionAccessToken(connectionId)
    ),
    tokenUsername: nullableText(row.token_username),
  }
}

export interface GitDeploymentEventPatch {
  runnerId?: string
  step?: string
  message?: string | null
  logRef?: string | null
  metadata?: JsonObject
}

function assertEventPatch(input: GitDeploymentEventPatch): JsonObject {
  if (input.step !== undefined && (input.step.length > 64 || hasControlCharacters(input.step))) {
    throw new OfControlError(400, 'step must be at most 64 printable characters')
  }
  if (input.message !== undefined && input.message !== null && input.message.length > 2048) {
    throw new OfControlError(400, 'message must be at most 2048 characters')
  }
  if (
    input.logRef !== undefined &&
    input.logRef !== null &&
    (input.logRef.length > 1024 || hasControlCharacters(input.logRef))
  ) {
    throw new OfControlError(400, 'logRef must be at most 1024 printable characters')
  }
  return assertJsonMetadata(input.metadata)
}

export interface GitDeploymentHeartbeatInput {
  runnerId: string
}

/**
 * Extend the executing runner's lease without appending a state event. The
 * response carries cancelRequestedAt so a runner can observe operator intent
 * even during a long clone/build/upload phase.
 */
export async function heartbeatGitDeployment(
  pool: Pool,
  deploymentId: string,
  input: GitDeploymentHeartbeatInput,
  options: GitDeploymentExecutionOptions = {}
): Promise<GitDeploymentDto> {
  const leaseMs = normalizeGitDeploymentLeaseMs(options.leaseMs)
  return inTransaction(pool, async (client) => {
    const row = await deploymentForUpdate(client, deploymentId)
    const current = text(row.status) as GitDeploymentStatus
    if (!(EXECUTING_GIT_DEPLOYMENT_STATUSES as readonly string[]).includes(current)) {
      throw new OfControlError(
        409,
        `cannot heartbeat deployment in ${current}`,
        'OF_GIT_DEPLOYMENT_INVALID_TRANSITION'
      )
    }
    assertRunner(row, input.runnerId)
    assertLeaseActive(row)
    const updated = await client.query(
      `update plane_git_deployments
          set heartbeat_at=now(),
              lease_expires_at=clock_timestamp() + ($2::int * interval '1 millisecond'),
              updated_at=now()
        where deployment_id=$1
        returning *`,
      [deploymentId, leaseMs]
    )
    return mapGitDeployment(updated.rows[0] as SqlRow)
  })
}

/**
 * Apply one forward state-machine edge and write the matching audit event.
 * A state report is also proof of life and extends the execution lease.
 */
export async function transitionGitDeployment(
  pool: Pool,
  deploymentId: string,
  target: GitDeploymentStatus,
  input: GitDeploymentEventPatch = {},
  options: GitDeploymentExecutionOptions = {}
): Promise<GitDeploymentDto> {
  const metadata = assertEventPatch(input)
  const leaseMs = normalizeGitDeploymentLeaseMs(options.leaseMs)
  return inTransaction(pool, async (client) => {
    const row = await deploymentForUpdate(client, deploymentId)
    const current = text(row.status) as GitDeploymentStatus
    if (!canTransitionGitDeployment(current, target)) {
      throw new OfControlError(
        409,
        `cannot transition deployment from ${current} to ${target}`,
        'OF_GIT_DEPLOYMENT_INVALID_TRANSITION'
      )
    }
    const targetType = String(row.target_type ?? 'worker')
    if (targetType === 'app') {
      if (!['PACKING', 'UPLOADING', 'FAILED', 'SUPERSEDED', 'CANCELED'].includes(target)) {
        throw new OfControlError(
          409,
          `cannot transition app source job from ${current} to ${target}`,
          'OF_GIT_DEPLOYMENT_INVALID_TRANSITION'
        )
      }
    } else if (target === 'PACKING' || target === 'HANDED_OFF') {
      throw new OfControlError(
        409,
        `cannot transition worker deployment from ${current} to ${target}`,
        'OF_GIT_DEPLOYMENT_INVALID_TRANSITION'
      )
    }
    assertRunner(row, input.runnerId)
    assertLeaseActive(row)
    const terminal = isTerminalGitDeploymentStatus(target)
    const updated = await client.query(
      `update plane_git_deployments
          set status=$2,
              runner_id=coalesce(runner_id,$3),
              claimed_at=case
                when $2='CLONING' and claimed_at is null then now()
                else claimed_at
              end,
              attempt_count=case
                when $2='CLONING' and claimed_at is null then attempt_count+1
                else attempt_count
              end,
              log_ref=coalesce($4,log_ref),
              metadata=metadata || $5::jsonb,
              heartbeat_at=now(),
              lease_expires_at=case
                when $6 then lease_expires_at
                else clock_timestamp() + ($7::int * interval '1 millisecond')
              end,
              finished_at=case when $6 then coalesce(finished_at,now()) else finished_at end,
              updated_at=now()
        where deployment_id=$1
        returning *`,
      [
        deploymentId,
        target,
        input.runnerId ?? null,
        input.logRef ?? null,
        JSON.stringify(metadata),
        terminal,
        leaseMs,
      ]
    )
    await insertDeploymentEvent(client, deploymentId, {
      state: target,
      step: input.step,
      message: input.message ?? null,
      logRef: input.logRef ?? null,
      metadata,
    })
    if (targetType === 'app' && terminal) {
      await markAppContainerErrorIfIdle(client, text(row.container_id))
    }
    return mapGitDeployment(updated.rows[0] as SqlRow)
  })
}

export interface GitDeploymentCompletionInput extends GitDeploymentEventPatch {
  versionId: string
  artifactDigest: string
  planeRevision: number
}

/** VERIFYING → SUCCEEDED, with the plane deployment references persisted. */
export async function completeGitDeployment(
  pool: Pool,
  deploymentId: string,
  input: GitDeploymentCompletionInput
): Promise<GitDeploymentDto> {
  const metadata = assertEventPatch(input)
  return inTransaction(pool, async (client) => {
    const row = await deploymentForUpdate(client, deploymentId)
    const current = text(row.status) as GitDeploymentStatus
    // Idempotent replay runs before the transition fence: SUCCEEDED has no
    // outgoing edges, but re-acknowledging its exact stored coordinates is
    // not a transition. A completion whose success response was lost (or a
    // runner retry after a partition) re-presents those coordinates and
    // settles on SUCCEEDED instead of a fence error; different coordinates
    // are still a mismatch, never a rewrite.
    if (current === 'SUCCEEDED') {
      assertRunner(row, input.runnerId)
      if (
        row.version_id == null ||
        row.artifact_digest == null ||
        row.plane_revision == null ||
        text(row.version_id) !== input.versionId ||
        text(row.artifact_digest) !== input.artifactDigest ||
        numberValue(row.plane_revision) !== input.planeRevision
      ) {
        throw new OfControlError(
          409,
          'completion coordinates do not match the deployed job result',
          'OF_GIT_DEPLOYMENT_RESULT_MISMATCH'
        )
      }
      return mapGitDeployment(row)
    }
    if (!canTransitionGitDeployment(current, 'SUCCEEDED')) {
      throw new OfControlError(
        409,
        `cannot transition deployment from ${current} to SUCCEEDED`,
        'OF_GIT_DEPLOYMENT_INVALID_TRANSITION'
      )
    }
    assertRunner(row, input.runnerId)
    // No lease assertion here, deliberately: completion is legal only from
    // VERIFYING, a state entered exclusively through the atomic activation
    // fence, and it merely acknowledges coordinates that fence already
    // committed. A lease that lapsed between activation and this report
    // (runner crash, partition) must not fence out that acknowledgement —
    // the lease-expiry sweeper reconciles the same coordinates to SUCCEEDED,
    // and the row lock serializes the two paths. Runner identity above and
    // the exact coordinate match below remain the proof of ownership/result.
    // The artifact deploy fence writes the externally visible activation
    // coordinates atomically with the VERIFYING transition — the only legal
    // way to enter this state. Completion therefore always acknowledges
    // pre-existing coordinates; if they are absent the job never activated
    // and the caller is attempting to fabricate a deployment result.
    if (row.version_id == null || row.artifact_digest == null || row.plane_revision == null) {
      throw new OfControlError(
        409,
        'deployment has no activated coordinates; completion without the artifact deploy fence is not possible',
        'OF_GIT_DEPLOYMENT_NOT_DEPLOYED'
      )
    }
    if (text(row.version_id) !== input.versionId) {
      throw new OfControlError(
        409,
        'completion versionId does not match the deployed job result',
        'OF_GIT_DEPLOYMENT_RESULT_MISMATCH'
      )
    }
    if (text(row.artifact_digest) !== input.artifactDigest) {
      throw new OfControlError(
        409,
        'completion artifactDigest does not match the deployed job result',
        'OF_GIT_DEPLOYMENT_RESULT_MISMATCH'
      )
    }
    if (numberValue(row.plane_revision) !== input.planeRevision) {
      throw new OfControlError(
        409,
        'completion planeRevision does not match the deployed job result',
        'OF_GIT_DEPLOYMENT_RESULT_MISMATCH'
      )
    }
    const updated = await client.query(
      `update plane_git_deployments
          set status='SUCCEEDED', version_id=$2, artifact_digest=$3, plane_revision=$4,
              error_code=null, error_message=null,
              log_ref=coalesce($5,log_ref), metadata=metadata || $6::jsonb,
              heartbeat_at=now(),
              finished_at=coalesce(finished_at,now()), updated_at=now()
        where deployment_id=$1
        returning *`,
      [
        deploymentId,
        input.versionId,
        input.artifactDigest,
        input.planeRevision,
        input.logRef ?? null,
        JSON.stringify(metadata),
      ]
    )
    await notifyDeploymentOutcome(client, updated.rows[0] as SqlRow, 'SUCCEEDED', null, null)
    await insertDeploymentEvent(client, deploymentId, {
      state: 'SUCCEEDED',
      step: input.step,
      message: input.message ?? null,
      logRef: input.logRef ?? null,
      metadata,
    })
    return mapGitDeployment(updated.rows[0] as SqlRow)
  })
}

export interface GitDeploymentFailureInput extends GitDeploymentEventPatch {
  errorCode: string
  errorMessage?: string | null
}

/**
 * Any claimed non-terminal state → FAILED. The exact machine code CANCELED is
 * reserved for acknowledging an operator cancellation and otherwise rejected;
 * terminal jobs remain immutable either way.
 */
export async function failGitDeployment(
  pool: Pool,
  deploymentId: string,
  input: GitDeploymentFailureInput
): Promise<GitDeploymentDto> {
  const metadata = assertEventPatch(input)
  if (!/^[A-Z][A-Z0-9_]{0,63}$/.test(input.errorCode)) {
    throw new OfControlError(400, 'errorCode must be an upper-snake machine code')
  }
  if (
    input.errorMessage !== undefined &&
    input.errorMessage !== null &&
    input.errorMessage.length > 2048
  ) {
    throw new OfControlError(400, 'errorMessage must be at most 2048 characters')
  }
  return inTransaction(pool, async (client) => {
    const row = await deploymentForUpdate(client, deploymentId)
    const current = text(row.status) as GitDeploymentStatus
    if (isTerminalGitDeploymentStatus(current)) {
      throw new OfControlError(
        409,
        `cannot transition deployment from ${current} to FAILED`,
        'OF_GIT_DEPLOYMENT_INVALID_TRANSITION'
      )
    }
    assertRunner(row, input.runnerId)
    assertLeaseActive(row)
    const cancellationAcknowledged = input.errorCode === 'CANCELED'
    const supersedeAcknowledged = input.errorCode === 'SUPERSEDED'
    if (supersedeAcknowledged && row.supersede_requested_at == null) {
      throw new OfControlError(
        409,
        'deployment supersede was not requested',
        'OF_GIT_DEPLOYMENT_SUPERSEDE_NOT_REQUESTED'
      )
    }
    if (supersedeAcknowledged && current === 'VERIFYING') {
      throw new OfControlError(
        409,
        'deployment already activated; supersede is impossible after activation',
        'OF_GIT_DEPLOYMENT_ACTIVATION_COMMITTED'
      )
    }
    if (cancellationAcknowledged && current === 'VERIFYING') {
      // VERIFYING is reachable only through the atomic activation fence, so
      // the deployment is already live and an exact pre-activation outcome no
      // longer exists. The honest outcome is a manual-review failure code
      // that retains the activation truth.
      throw new OfControlError(
        409,
        'deployment already activated; exact cancellation is impossible after activation',
        'OF_GIT_DEPLOYMENT_ACTIVATION_COMMITTED'
      )
    }
    if (cancellationAcknowledged && row.cancel_requested_at == null) {
      throw new OfControlError(
        409,
        'deployment cancellation was not requested',
        'OF_GIT_DEPLOYMENT_CANCEL_NOT_REQUESTED'
      )
    }
    const terminalStatus: GitDeploymentStatus = cancellationAcknowledged
      ? 'CANCELED'
      : supersedeAcknowledged
        ? 'SUPERSEDED'
        : 'FAILED'
    const errorMessage =
      input.errorMessage ??
      (cancellationAcknowledged
        ? 'canceled by operator'
        : supersedeAcknowledged
          ? 'superseded by a newer commit'
          : null)
    const updated = await client.query(
      `update plane_git_deployments
          set status=$2, error_code=$3, error_message=$4,
              log_ref=coalesce($5,log_ref), metadata=metadata || $6::jsonb,
              heartbeat_at=now(),
              finished_at=coalesce(finished_at,now()), updated_at=now()
        where deployment_id=$1
        returning *`,
      [
        deploymentId,
        terminalStatus,
        input.errorCode,
        errorMessage,
        input.logRef ?? null,
        JSON.stringify(metadata),
      ]
    )
    if (terminalStatus === 'FAILED') {
      await notifyDeploymentOutcome(
        client,
        updated.rows[0] as SqlRow,
        'FAILED',
        input.errorCode,
        errorMessage
      )
    }
    await insertDeploymentEvent(client, deploymentId, {
      state: terminalStatus,
      step: input.step,
      message: input.message ?? errorMessage,
      logRef: input.logRef ?? null,
      metadata: { ...metadata, errorCode: input.errorCode },
    })
    if (String(row.target_type ?? 'worker') === 'app') {
      await markAppContainerErrorIfIdle(client, text(row.container_id))
    }
    return mapGitDeployment(updated.rows[0] as SqlRow)
  })
}

export const GIT_DEPLOYMENT_CANCEL_OUTCOMES = ['CANCELED', 'CANCEL_REQUESTED'] as const
export type GitDeploymentCancelOutcome = (typeof GIT_DEPLOYMENT_CANCEL_OUTCOMES)[number]

export interface GitDeploymentCancelResult {
  outcome: GitDeploymentCancelOutcome
  job: GitDeploymentDto
}

/**
 * Operator cancellation with explicit race semantics: QUEUED jobs become
 * CANCELED atomically; executing jobs are only marked cancel-requested and
 * remain non-terminal until the owning runner reports a real terminal outcome.
 */
export async function cancelGitDeployment(
  pool: Pool,
  deploymentId: string
): Promise<GitDeploymentCancelResult> {
  return inTransaction(pool, async (client) => {
    // Cancellation is also an operator-triggered recovery point: reconcile an
    // already-expired owner first, otherwise a dead runner's CLONING row would
    // merely be signaled and could remain nonterminal until another poll.
    const scope = await client.query(
      'select worker_id from plane_git_deployments where deployment_id=$1',
      [deploymentId]
    )
    const scopeRow = scope.rows[0] as SqlRow | undefined
    if (!scopeRow) {
      throw new OfControlError(404, 'Git deployment not found', 'OF_GIT_DEPLOYMENT_NOT_FOUND')
    }
    await expireGitDeploymentLeasesWithClient(client, { workerId: text(scopeRow.worker_id) })
    const row = await deploymentForUpdate(client, deploymentId)
    const current = text(row.status) as GitDeploymentStatus
    if (isTerminalGitDeploymentStatus(current)) {
      throw new OfControlError(
        409,
        `cannot cancel deployment in terminal state ${current}`,
        'OF_GIT_DEPLOYMENT_TERMINAL'
      )
    }

    if (current === 'QUEUED') {
      const updated = await client.query(
        `update plane_git_deployments
            set status='CANCELED', error_code='CANCELED',
                error_message='canceled by operator',
                finished_at=coalesce(finished_at,now()), updated_at=now()
          where deployment_id=$1
          returning *`,
        [deploymentId]
      )
      await insertDeploymentEvent(client, deploymentId, {
        state: 'CANCELED',
        step: 'cancel',
        message: 'canceled by operator',
      })
      if (String(row.target_type ?? 'worker') === 'app') {
        await markAppContainerErrorIfIdle(client, text(row.container_id))
      }
      return {
        outcome: 'CANCELED',
        job: mapGitDeployment(updated.rows[0] as SqlRow),
      }
    }

    if (row.cancel_requested_at == null) {
      const updated = await client.query(
        `update plane_git_deployments
            set cancel_requested_at=now(), updated_at=now()
          where deployment_id=$1
          returning *`,
        [deploymentId]
      )
      await insertDeploymentEvent(client, deploymentId, {
        state: current,
        step: 'cancel',
        message: 'cancellation requested; waiting for the runner to reach a terminal outcome',
        metadata: { runnerId: nullableText(row.runner_id) },
      })
      return {
        outcome: 'CANCEL_REQUESTED',
        job: mapGitDeployment(updated.rows[0] as SqlRow),
      }
    }

    return { outcome: 'CANCEL_REQUESTED', job: mapGitDeployment(row) }
  })
}

export interface GitDeploymentRedeployResult {
  job: GitDeploymentDto
  supersededDeploymentIds: string[]
}

/** Per-request deploy-hook parameters recorded on the queued job. The app
 * handoff reads `cache` back when it enqueues the image build; Worker jobs
 * carry it as audit metadata (the git-runner builds in a fresh workspace). */
export interface GitRedeployDeployHook {
  env: string | null
  build: string
  cache: boolean
}

export interface GitRedeployOptions {
  deployHook?: GitRedeployDeployHook
  /** Extra validation/locking inside the queue transaction before the new
   * row is written. Deploy hooks use this to bind their credential check to
   * the exact worker incarnation the queue row will target. */
  beforeEnqueue?: (client: PoolClient) => Promise<void>
}

/**
 * Queue an explicit redeployment of the newest commit known for the Worker's
 * current repository+branch binding.
 */
export async function redeployGitDeployment(
  pool: Pool,
  workerId: string,
  options: GitRedeployOptions = {},
  secrets?: SecretsCipher
): Promise<GitDeploymentRedeployResult> {
  return redeployGitTarget(pool, { type: 'worker', id: workerId }, options, secrets)
}

/**
 * Queue an explicit build of the newest commit known for a standalone app's
 * current repository+branch binding. The commit comes from the app's source-job
 * history; the branch head is not fetched again, so a moved branch cannot
 * change what an operator redeploys.
 */
export async function redeployAppGitDeployment(
  pool: Pool,
  containerId: string,
  options: GitRedeployOptions = {},
  secrets?: SecretsCipher
): Promise<GitDeploymentRedeployResult> {
  return redeployGitTarget(pool, { type: 'app', id: containerId }, options, secrets)
}

/**
 * Shared Worker/app operator redeploy. Queue creation uses the same per-target
 * advisory lock as webhook ingestion, and every older queued job — including a
 * queued job for the same commit — is superseded before insertion so the
 * partial unique index is never depended on as control flow. Executing app
 * checkouts receive supersede intent instead of being terminated.
 */
async function redeployGitTarget(
  pool: Pool,
  target: GitDeploymentTargetLock,
  options: GitRedeployOptions = {},
  secrets?: SecretsCipher
): Promise<GitDeploymentRedeployResult> {
  const targetColumn = target.type === 'app' ? 'container_id' : 'worker_id'
  return inTransaction(pool, async (client) => {
    await expireGitDeploymentLeasesWithClient(client, {
      targetType: target.type,
      targetId: target.id,
    })
    await lockGitDeploymentQueue(client, target)
    if (options.beforeEnqueue) await options.beforeEnqueue(client)
    const bindingResult = await client.query(
      `select b.*, coalesce(i.status, gc.status) as installation_status
         from plane_git_repositories b
         left join plane_github_installations i on i.installation_id=b.installation_id
         left join plane_git_connections gc on gc.connection_id=b.connection_id
        where b.target_type=$1 and b.${sqlFragment(targetColumn)}=$2
        for update of b`,
      [target.type, target.id]
    )
    const binding = bindingResult.rows[0] as SqlRow | undefined
    if (!binding) {
      throw new OfControlError(404, 'Git repository binding not found', 'OF_GIT_BINDING_NOT_FOUND')
    }
    if (text(binding.status) !== 'ACTIVE') {
      throw new OfControlError(409, 'Git repository binding is disabled', 'OF_GIT_BINDING_DISABLED')
    }
    if (text(binding.installation_status) !== 'ACTIVE') {
      throw binding.connection_id
        ? new OfControlError(409, 'Git connection is not active', 'OF_GIT_CONNECTION_INACTIVE')
        : new OfControlError(
            409,
            'GitHub installation is not active',
            'OF_GITHUB_INSTALLATION_INACTIVE'
          )
    }

    const latest = await client.query(
      `select *
         from plane_git_deployments
        where target_type=$1 and ${sqlFragment(targetColumn)}=$2
          and lower(repo_owner)=lower($3)
          and lower(repo_name)=lower($4)
          and branch=$5
          and installation_id is not distinct from $6
          and provider=$7
          and connection_id is not distinct from $8
          and not ${sqlFragment(GIT_STALE_DEPLOYMENT_SQL)}
        order by created_at desc, deployment_id desc
        limit 1`,
      [
        target.type,
        target.id,
        binding.repo_owner,
        binding.repo_name,
        binding.branch,
        binding.installation_id,
        providerValue(binding.provider),
        binding.connection_id ?? null,
      ]
    )
    const source = latest.rows[0] as SqlRow | undefined
    if (!source) {
      throw new OfControlError(
        409,
        'No known commit is available for the current git binding',
        'OF_GIT_REDEPLOY_COMMIT_UNKNOWN'
      )
    }

    const deploymentId = newResourceId('gd')
    const bindingBuildEnvironment = nullableText(binding.build_environment)
    if (bindingBuildEnvironment && !secrets) {
      throw new Error('git build environment cannot be resealed without the secrets cipher')
    }
    const deploymentBuildEnvironment = bindingBuildEnvironment
      ? secrets!.encrypt(
          secrets!.decrypt(
            bindingBuildEnvironment,
            secretContexts.gitRepositoryBuildEnvironment(text(binding.binding_id))
          ),
          secretContexts.gitDeploymentBuildEnvironment(deploymentId)
        )
      : null
    // The replacement row does not exist yet, so the first update cannot set
    // the FK target. Clear queued rows, insert the replacement, then backfill
    // `superseded_by` in the same transaction; the intermediate state is never
    // visible outside the transaction and the immediate FK remains valid.
    const superseded = await client.query(
      `update plane_git_deployments
          set status='SUPERSEDED',
              superseded_by_deployment_id=null,
              error_code=coalesce(error_code,'SUPERSEDED'),
              finished_at=coalesce(finished_at,now()),
              updated_at=now()
        where target_type=$1 and ${sqlFragment(targetColumn)}=$2 and status='QUEUED'
        returning deployment_id`,
      [target.type, target.id]
    )
    const supersededIds = (superseded.rows as SqlRow[]).map((row) => text(row.deployment_id))

    const deliveryId = `operator-redeploy:${deploymentId}`
    const metadata = {
      trigger: options.deployHook ? 'DEPLOY_HOOK' : 'OPERATOR_REDEPLOY',
      sourceDeploymentId: text(source.deployment_id),
      ...(options.deployHook ? { deployHook: options.deployHook } : {}),
    }
    const isApp = target.type === 'app'
    const inserted = await client.query(
      `insert into plane_git_deployments
         (deployment_id, binding_id, delivery_id, installation_id,
          team_id, cell_id, target_type, worker_id, worker_name, container_id, container_name,
          repo_owner, repo_name, branch, ref, commit_sha, before_commit_sha, actor_login,
          commit_message, commit_author_login,
          root_directory, install_command, build_command,
          strategy_preference, dockerfile_path, build_target, build_args, build_overrides,
          status, metadata, build_environment, provider, connection_id)
       values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,
               $21,$22,$23,$24,$25,$26,$27,$28,'QUEUED',$29::jsonb,$30,$31,$32)
       returning *`,
      [
        deploymentId,
        binding.binding_id,
        deliveryId,
        binding.installation_id,
        binding.team_id,
        binding.cell_id,
        target.type,
        isApp ? null : binding.worker_id,
        isApp ? null : binding.worker_name,
        isApp ? binding.container_id : null,
        isApp ? binding.container_name : null,
        binding.repo_owner,
        binding.repo_name,
        binding.branch,
        text(source.ref),
        text(source.commit_sha),
        null,
        null,
        isApp ? nullableText(source.commit_message) : null,
        isApp ? nullableText(source.commit_author_login) : null,
        binding.root_directory,
        isApp ? null : binding.install_command,
        isApp ? null : binding.build_command,
        isApp ? (binding.strategy_preference ?? null) : null,
        isApp ? (binding.dockerfile_path ?? null) : null,
        isApp ? (binding.build_target ?? null) : null,
        isApp ? (binding.build_args ?? null) : null,
        isApp ? (binding.build_overrides ?? null) : null,
        JSON.stringify(metadata),
        isApp ? null : deploymentBuildEnvironment,
        providerValue(binding.provider),
        binding.connection_id ?? null,
      ]
    )
    if (supersededIds.length > 0) {
      await client.query(
        `update plane_git_deployments
            set superseded_by_deployment_id=$1
          where deployment_id = any($2::text[])`,
        [deploymentId, supersededIds]
      )
      for (const supersededId of supersededIds) {
        await insertDeploymentEvent(client, supersededId, {
          state: 'SUPERSEDED',
          step: 'queue',
          message: 'superseded by an operator redeploy',
          metadata: { supersededByDeploymentId: deploymentId },
        })
      }
    }
    if (isApp) {
      await requestAppSupersede(
        client,
        target.id,
        deploymentId,
        'supersede requested by an operator redeploy'
      )
      // Same as webhook enqueue: a never-activated app parked in ERROR shows
      // BUILDING again while the redeploy is pending.
      await markAppContainerBuildingForSourceJob(client, target.id)
    }
    await insertDeploymentEvent(client, deploymentId, {
      state: 'QUEUED',
      step: 'queue',
      message: options.deployHook
        ? 'deploy hook redeployment queued'
        : 'operator redeployment queued',
      metadata: { ...metadata, deliveryId },
    })
    return {
      job: mapGitDeployment(inserted.rows[0] as SqlRow),
      supersededDeploymentIds: supersededIds,
    }
  })
}
