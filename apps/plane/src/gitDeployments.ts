/**
 * Durable model and queue semantics for managed GitHub push deployments.
 *
 * The plane owns intent and ordering only. Execution (clone/build/upload) is
 * delegated to a trusted runner through the internal API; untrusted build
 * containers never see these rows or credentials.
 */
import { randomBytes } from 'node:crypto'
import type { Pool, PoolClient } from 'pg'
import { VrtControlError } from 'openflare-control'

export const GIT_DEPLOYMENT_STATUSES = [
  'QUEUED',
  'CLONING',
  'BUILDING',
  'UPLOADING',
  'DEPLOYING',
  'VERIFYING',
  'SUCCEEDED',
  'FAILED',
  'SUPERSEDED',
  'CANCELED',
] as const
export type GitDeploymentStatus = (typeof GIT_DEPLOYMENT_STATUSES)[number]

export const GIT_DEPLOYMENT_PROGRESS_STATUSES = [
  'CLONING',
  'BUILDING',
  'UPLOADING',
  'DEPLOYING',
  'VERIFYING',
] as const
export type GitDeploymentProgressStatus = (typeof GIT_DEPLOYMENT_PROGRESS_STATUSES)[number]

export const TERMINAL_GIT_DEPLOYMENT_STATUSES = [
  'SUCCEEDED',
  'FAILED',
  'SUPERSEDED',
  'CANCELED',
] as const

const hasControlCharacters = (value: string): boolean => {
  for (let index = 0; index < value.length; index++) {
    const code = value.charCodeAt(index)
    if (code < 32 || code === 127) return true
  }
  return false
}

const TRANSITIONS: Record<GitDeploymentStatus, readonly GitDeploymentStatus[]> = {
  QUEUED: ['CLONING', 'FAILED', 'SUPERSEDED', 'CANCELED'],
  CLONING: ['BUILDING', 'FAILED', 'CANCELED'],
  BUILDING: ['UPLOADING', 'FAILED', 'CANCELED'],
  UPLOADING: ['DEPLOYING', 'FAILED', 'CANCELED'],
  DEPLOYING: ['VERIFYING', 'FAILED', 'CANCELED'],
  VERIFYING: ['SUCCEEDED', 'FAILED', 'CANCELED'],
  SUCCEEDED: [],
  FAILED: [],
  SUPERSEDED: [],
  CANCELED: [],
}

export function canTransitionGitDeployment(
  from: GitDeploymentStatus,
  to: GitDeploymentStatus
): boolean {
  return TRANSITIONS[from].includes(to)
}

export const isTerminalGitDeploymentStatus = (status: GitDeploymentStatus): boolean =>
  (TERMINAL_GIT_DEPLOYMENT_STATUSES as readonly string[]).includes(status)

export type JsonObject = Record<string, unknown>
type SqlRow = Record<string, unknown>

export interface GitInstallationDto {
  installationId: string
  appId: string
  accountLogin: string
  accountType: string
  status: string
  privateKeySecretRef: string
  webhookSecretRef: string
  createdAt: string | null
  updatedAt: string | null
  bindings?: number
}

export interface GitRepositoryBindingDto {
  bindingId: string
  installationId: string
  teamId: string
  cellId: string
  workerId: string
  workerName: string
  repositoryOwner: string
  repositoryName: string
  repository: string
  branch: string
  rootDirectory: string
  installCommand: string | null
  buildCommand: string | null
  status: string
  createdAt: string | null
  updatedAt: string | null
}

export interface GitDeploymentDto {
  deploymentId: string
  bindingId: string | null
  deliveryId: string
  installationId: string
  teamId: string
  cellId: string
  workerId: string
  workerName: string
  repositoryOwner: string
  repositoryName: string
  repository: string
  branch: string
  ref: string
  commitSha: string
  beforeCommitSha: string | null
  actorLogin: string | null
  rootDirectory: string
  installCommand: string | null
  buildCommand: string | null
  status: GitDeploymentStatus
  errorCode: string | null
  errorMessage: string | null
  artifactDigest: string | null
  versionId: string | null
  planeRevision: number | null
  logRef: string | null
  metadata: unknown
  runnerId: string | null
  attemptCount: number
  supersededByDeploymentId: string | null
  createdAt: string | null
  claimedAt: string | null
  finishedAt: string | null
  updatedAt: string | null
}

export interface GitDeploymentEventDto {
  eventId: number
  deploymentId: string
  state: GitDeploymentStatus
  step: string
  message: string | null
  logRef: string | null
  metadata: unknown
  createdAt: string | null
}

const text = (value: unknown): string => (value == null ? '' : String(value))
const nullableText = (value: unknown): string | null => (value == null ? null : String(value))
const numberValue = (value: unknown): number => Number(value)
const nullableNumber = (value: unknown): number | null => (value == null ? null : Number(value))
const timestamp = (value: unknown): string | null => {
  if (value == null) return null
  if (value instanceof Date) return value.toISOString()
  return new Date(String(value)).toISOString()
}

export function mapGitInstallation(row: SqlRow): GitInstallationDto {
  return {
    installationId: text(row.installation_id),
    appId: text(row.app_id),
    accountLogin: text(row.account_login),
    accountType: text(row.account_type),
    status: text(row.status),
    privateKeySecretRef: text(row.private_key_secret_ref),
    webhookSecretRef: text(row.webhook_secret_ref),
    createdAt: timestamp(row.created_at),
    updatedAt: timestamp(row.updated_at),
    ...(row.bindings === undefined ? {} : { bindings: numberValue(row.bindings) }),
  }
}

export function mapGitRepositoryBinding(row: SqlRow): GitRepositoryBindingDto {
  const owner = text(row.repo_owner)
  const name = text(row.repo_name)
  return {
    bindingId: text(row.binding_id),
    installationId: text(row.installation_id),
    teamId: text(row.team_id),
    cellId: text(row.cell_id),
    workerId: text(row.worker_id),
    workerName: text(row.worker_name),
    repositoryOwner: owner,
    repositoryName: name,
    repository: `${owner}/${name}`,
    branch: text(row.branch),
    rootDirectory: text(row.root_directory),
    installCommand: nullableText(row.install_command),
    buildCommand: nullableText(row.build_command),
    status: text(row.status),
    createdAt: timestamp(row.created_at),
    updatedAt: timestamp(row.updated_at),
  }
}

export function mapGitDeployment(row: SqlRow): GitDeploymentDto {
  const owner = text(row.repo_owner)
  const name = text(row.repo_name)
  return {
    deploymentId: text(row.deployment_id),
    bindingId: nullableText(row.binding_id),
    deliveryId: text(row.delivery_id),
    installationId: text(row.installation_id),
    teamId: text(row.team_id),
    cellId: text(row.cell_id),
    workerId: text(row.worker_id),
    workerName: text(row.worker_name),
    repositoryOwner: owner,
    repositoryName: name,
    repository: `${owner}/${name}`,
    branch: text(row.branch),
    ref: text(row.ref),
    commitSha: text(row.commit_sha),
    beforeCommitSha: nullableText(row.before_commit_sha),
    actorLogin: nullableText(row.actor_login),
    rootDirectory: text(row.root_directory),
    installCommand: nullableText(row.install_command),
    buildCommand: nullableText(row.build_command),
    status: text(row.status) as GitDeploymentStatus,
    errorCode: nullableText(row.error_code),
    errorMessage: nullableText(row.error_message),
    artifactDigest: nullableText(row.artifact_digest),
    versionId: nullableText(row.version_id),
    planeRevision: nullableNumber(row.plane_revision),
    logRef: nullableText(row.log_ref),
    metadata: row.metadata ?? {},
    runnerId: nullableText(row.runner_id),
    attemptCount: numberValue(row.attempt_count),
    supersededByDeploymentId: nullableText(row.superseded_by_deployment_id),
    createdAt: timestamp(row.created_at),
    claimedAt: timestamp(row.claimed_at),
    finishedAt: timestamp(row.finished_at),
    updatedAt: timestamp(row.updated_at),
  }
}

export function mapGitDeploymentEvent(row: SqlRow): GitDeploymentEventDto {
  return {
    eventId: numberValue(row.event_id),
    deploymentId: text(row.deployment_id),
    state: text(row.state) as GitDeploymentStatus,
    step: text(row.step),
    message: nullableText(row.message),
    logRef: nullableText(row.log_ref),
    metadata: row.metadata ?? {},
    createdAt: timestamp(row.created_at),
  }
}

/** `file:/run/secrets/x` or `env-file:GITHUB_PRIVATE_KEY_FILE`; never the secret itself. */
export function isValidSecretReference(value: string): boolean {
  if (value.length > 520 || value.length === 0 || /\s/.test(value)) return false
  if (value.startsWith('file:/')) {
    return value.length > 'file:/'.length && value.length <= 'file:/'.length + 512
  }
  if (value.startsWith('env-file:')) {
    return /^[A-Z][A-Z0-9_]{0,127}$/.test(value.slice('env-file:'.length))
  }
  return false
}

export function isValidGitHubOwner(owner: string): boolean {
  return owner.length <= 39 && /^[A-Za-z0-9][A-Za-z0-9-]*$/.test(owner) && !owner.endsWith('-')
}

export function isValidGitHubRepositoryName(name: string): boolean {
  return name.length <= 100 && /^[A-Za-z0-9._-]+$/.test(name) && name !== '.' && name !== '..'
}

/**
 * Conservative git branch validation. It intentionally rejects whitespace even
 * though git can represent it: managed bindings are operator configuration,
 * and a narrower shape avoids ambiguous refs and shell/logging mistakes.
 */
export function isValidGitBranch(branch: string): boolean {
  if (
    branch.length === 0 ||
    branch.length > 255 ||
    /\s/.test(branch) ||
    hasControlCharacters(branch) ||
    /[~^:?*[\]\\]/.test(branch) ||
    branch.startsWith('/') ||
    branch.endsWith('/') ||
    branch.includes('//') ||
    branch.includes('..') ||
    branch.includes('@{') ||
    branch === '@'
  ) {
    return false
  }
  return branch
    .split('/')
    .every((part) => part.length > 0 && !part.startsWith('.') && !part.endsWith('.lock'))
}

export function isValidRootDirectory(value: string): boolean {
  if (value === '.') return true
  if (
    value.length === 0 ||
    value.length > 1024 ||
    value.startsWith('/') ||
    value.endsWith('/') ||
    value.includes('\\') ||
    hasControlCharacters(value)
  ) {
    return false
  }
  return value.split('/').every((part) => part.length > 0 && part !== '.' && part !== '..')
}

export function normalizeRootDirectory(value: string): string {
  if (!isValidRootDirectory(value)) {
    throw new VrtControlError(400, 'rootDirectory must be a relative POSIX directory')
  }
  return value
}

export function assertJsonMetadata(metadata: JsonObject | undefined): JsonObject {
  if (metadata === undefined) return {}
  let encoded: string | undefined
  try {
    encoded = JSON.stringify(metadata)
  } catch {
    throw new VrtControlError(400, 'metadata must be JSON-serializable')
  }
  if (encoded === undefined || Buffer.byteLength(encoded, 'utf8') > 16 * 1024) {
    throw new VrtControlError(400, 'metadata exceeds the 16 KiB limit')
  }
  return metadata
}

const newResourceId = (prefix: string): string =>
  `${prefix}${randomBytes(16).toString('hex')}`.slice(0, 26)

async function inTransaction<T>(pool: Pool, fn: (client: PoolClient) => Promise<T>): Promise<T> {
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

interface EventInput {
  state: GitDeploymentStatus
  step?: string
  message?: string | null
  logRef?: string | null
  metadata?: JsonObject
}

async function insertDeploymentEvent(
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
}

export const GIT_WEBHOOK_OUTCOMES = [
  'ENQUEUED',
  'DEDUPLICATED',
  'IGNORED_EVENT',
  'IGNORED_REF',
  'IGNORED_DELETION',
  'IGNORED_REPOSITORY',
  'IGNORED_BRANCH',
] as const
export type GitWebhookOutcome = (typeof GIT_WEBHOOK_OUTCOMES)[number]

export interface GitHubWebhookInput {
  deliveryId: string
  eventType: string
  installationId: string | null
  repositoryOwner: string | null
  repositoryName: string | null
  ref: string | null
  branch: string | null
  commitSha: string | null
  beforeCommitSha?: string | null
  actorLogin?: string | null
  metadata?: JsonObject
}

export interface GitHubWebhookProcessResult {
  duplicate: boolean
  outcome: GitWebhookOutcome
  bindingId: string | null
  deploymentId: string | null
  supersededDeploymentIds: string[]
}

const zeroCommit = (sha: string | null): boolean => sha !== null && /^0{40}$/.test(sha)

/**
 * Claim a delivery receipt and enqueue at most one replacement job. Receipt,
 * supersede markers, job, and queue event commit atomically: a crash cannot
 * both acknowledge GitHub and lose the deployment intent.
 */
export async function processGitHubWebhook(
  pool: Pool,
  input: GitHubWebhookInput
): Promise<GitHubWebhookProcessResult> {
  const metadata = assertJsonMetadata(input.metadata)
  if (
    input.eventType === 'push' &&
    (!input.installationId ||
      !input.repositoryOwner ||
      !input.repositoryName ||
      !input.ref ||
      !input.commitSha)
  ) {
    throw new VrtControlError(400, 'Invalid GitHub push webhook payload')
  }

  return inTransaction(pool, async (client) => {
    const inserted = await client.query(
      `insert into plane_git_webhook_deliveries
         (delivery_id, event_type, installation_id, repo_owner, repo_name, ref, branch, commit_sha, outcome)
       values ($1,$2,$3,$4,$5,$6,$7,$8,'RECEIVED')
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
      ]
    )
    if ((inserted.rowCount ?? 0) === 0) {
      const existing = await client.query(
        `select outcome, binding_id, deployment_id
           from plane_git_webhook_deliveries where delivery_id=$1`,
        [input.deliveryId]
      )
      const row = existing.rows[0] as SqlRow | undefined
      return {
        duplicate: true,
        outcome: text(row?.outcome) as GitWebhookOutcome,
        bindingId: nullableText(row?.binding_id),
        deploymentId: nullableText(row?.deployment_id),
        supersededDeploymentIds: [],
      }
    }

    const finish = async (
      outcome: GitWebhookOutcome,
      bindingId: string | null = null,
      deploymentId: string | null = null,
      supersededDeploymentIds: string[] = []
    ): Promise<GitHubWebhookProcessResult> => {
      await client.query(
        `update plane_git_webhook_deliveries
            set outcome=$2, binding_id=$3, deployment_id=$4, processed_at=now()
          where delivery_id=$1`,
        [input.deliveryId, outcome, bindingId, deploymentId]
      )
      return { duplicate: false, outcome, bindingId, deploymentId, supersededDeploymentIds }
    }

    if (input.eventType !== 'push') {
      return finish('IGNORED_EVENT')
    }
    if (!input.branch) {
      return finish('IGNORED_REF')
    }
    if (zeroCommit(input.commitSha)) {
      return finish('IGNORED_DELETION')
    }

    const bindings = await client.query(
      `select b.*
         from plane_git_repositories b
         join plane_github_installations i using (installation_id)
        where b.installation_id=$1
          and lower(b.repo_owner)=lower($2)
          and lower(b.repo_name)=lower($3)
          and b.status='ACTIVE'
          and i.status='ACTIVE'
        order by b.created_at asc`,
      [input.installationId, input.repositoryOwner, input.repositoryName]
    )
    if (bindings.rows.length === 0) {
      return finish('IGNORED_REPOSITORY')
    }
    const binding = (bindings.rows as SqlRow[]).find((row) => text(row.branch) === input.branch)
    if (!binding) {
      return finish('IGNORED_BRANCH')
    }

    // Serialize webhook enqueueing per binding (and therefore per worker in the
    // first-version one-binding model). This makes supersede/dedupe decisions
    // race-free without taking a global queue lock.
    const locked = await client.query(
      'select binding_id from plane_git_repositories where binding_id=$1 for update',
      [binding.binding_id]
    )
    if ((locked.rowCount ?? 0) === 0) {
      return finish('IGNORED_REPOSITORY')
    }

    const existingQueued = await client.query(
      `select deployment_id, binding_id
         from plane_git_deployments
        where worker_id=$1 and commit_sha=$2 and status='QUEUED'
        order by created_at asc limit 1
        for update`,
      [binding.worker_id, input.commitSha]
    )
    const queued = existingQueued.rows[0] as SqlRow | undefined
    if (queued) {
      return finish(
        'DEDUPLICATED',
        nullableText(queued.binding_id),
        nullableText(queued.deployment_id)
      )
    }

    const deploymentId = newResourceId('gd')
    const insertedDeployment = await client.query(
      `insert into plane_git_deployments
         (deployment_id, binding_id, delivery_id, installation_id,
          team_id, cell_id, worker_id, worker_name,
          repo_owner, repo_name, branch, ref, commit_sha, before_commit_sha, actor_login,
          root_directory, install_command, build_command,
          status, metadata)
       values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,'QUEUED',$19::jsonb)
       returning *`,
      [
        deploymentId,
        binding.binding_id,
        input.deliveryId,
        binding.installation_id,
        binding.team_id,
        binding.cell_id,
        binding.worker_id,
        binding.worker_name,
        binding.repo_owner,
        binding.repo_name,
        binding.branch,
        input.ref,
        input.commitSha,
        input.beforeCommitSha ?? null,
        input.actorLogin ?? null,
        binding.root_directory,
        binding.install_command,
        binding.build_command,
        JSON.stringify(metadata),
      ]
    )
    const deployment = insertedDeployment.rows[0] as SqlRow
    await insertDeploymentEvent(client, deploymentId, {
      state: 'QUEUED',
      step: 'queue',
      message: 'deployment queued',
      metadata: { deliveryId: input.deliveryId },
    })

    // Only QUEUED jobs are superseded. A job that already entered CLONING or a
    // later executing state is allowed to finish; the newly queued replacement
    // becomes claimable once that execution reaches a terminal state.
    const superseded = await client.query(
      `update plane_git_deployments
          set status='SUPERSEDED',
              superseded_by_deployment_id=$2,
              error_code=coalesce(error_code,'SUPERSEDED'),
              finished_at=coalesce(finished_at,now()),
              updated_at=now()
        where worker_id=$1 and status='QUEUED' and deployment_id<>$2
        returning deployment_id`,
      [binding.worker_id, deploymentId]
    )
    const supersededIds = (superseded.rows as SqlRow[]).map((row) => text(row.deployment_id))
    for (const supersededId of supersededIds) {
      await insertDeploymentEvent(client, supersededId, {
        state: 'SUPERSEDED',
        step: 'queue',
        message: 'superseded by a newer push',
        metadata: { supersededByDeploymentId: deploymentId },
      })
    }

    return finish('ENQUEUED', text(deployment.binding_id), deploymentId, supersededIds)
  })
}

/** Atomically claim the oldest runnable queued job for a trusted runner. */
export async function claimNextGitDeployment(
  pool: Pool,
  runnerId: string
): Promise<GitDeploymentDto | null> {
  return inTransaction(pool, async (client) => {
    const selected = await client.query(
      `select d.*
         from plane_git_deployments d
        where d.status='QUEUED'
          and not exists (
            select 1
              from plane_git_deployments active
             where active.worker_id=d.worker_id
               and active.status in ('CLONING','BUILDING','UPLOADING','DEPLOYING','VERIFYING')
          )
        order by d.created_at asc, d.deployment_id asc
        limit 1
        for update skip locked`
    )
    const row = selected.rows[0] as SqlRow | undefined
    if (!row) return null
    const deploymentId = text(row.deployment_id)
    const updated = await client.query(
      `update plane_git_deployments
          set status='CLONING', runner_id=$2, claimed_at=now(),
              attempt_count=attempt_count+1, updated_at=now()
        where deployment_id=$1 and status='QUEUED'
        returning *`,
      [deploymentId, runnerId]
    )
    const claimed = updated.rows[0] as SqlRow | undefined
    if (!claimed) return null
    await insertDeploymentEvent(client, deploymentId, {
      state: 'CLONING',
      step: 'claim',
      message: 'deployment claimed',
      metadata: { runnerId },
    })
    return mapGitDeployment(claimed)
  })
}

export interface GitDeploymentEventPatch {
  runnerId?: string
  step?: string
  message?: string | null
  logRef?: string | null
  metadata?: JsonObject
}

function assertRunner(row: SqlRow, runnerId: string | undefined): void {
  const expected = nullableText(row.runner_id)
  if (expected && runnerId !== expected) {
    throw new VrtControlError(
      409,
      'deployment is owned by a different runner',
      'VRT_GIT_DEPLOYMENT_RUNNER_MISMATCH'
    )
  }
}

async function deploymentForUpdate(client: PoolClient, deploymentId: string): Promise<SqlRow> {
  const result = await client.query(
    'select * from plane_git_deployments where deployment_id=$1 for update',
    [deploymentId]
  )
  const row = result.rows[0] as SqlRow | undefined
  if (!row) {
    throw new VrtControlError(404, 'Git deployment not found', 'VRT_GIT_DEPLOYMENT_NOT_FOUND')
  }
  return row
}

function assertEventPatch(input: GitDeploymentEventPatch): JsonObject {
  if (input.step !== undefined && (input.step.length > 64 || hasControlCharacters(input.step))) {
    throw new VrtControlError(400, 'step must be at most 64 printable characters')
  }
  if (input.message !== undefined && input.message !== null && input.message.length > 2048) {
    throw new VrtControlError(400, 'message must be at most 2048 characters')
  }
  if (
    input.logRef !== undefined &&
    input.logRef !== null &&
    (input.logRef.length > 1024 || hasControlCharacters(input.logRef))
  ) {
    throw new VrtControlError(400, 'logRef must be at most 1024 printable characters')
  }
  return assertJsonMetadata(input.metadata)
}

/** Apply one forward state-machine edge and write the matching audit event. */
export async function transitionGitDeployment(
  pool: Pool,
  deploymentId: string,
  target: GitDeploymentStatus,
  input: GitDeploymentEventPatch = {}
): Promise<GitDeploymentDto> {
  const metadata = assertEventPatch(input)
  return inTransaction(pool, async (client) => {
    const row = await deploymentForUpdate(client, deploymentId)
    assertRunner(row, input.runnerId)
    const current = text(row.status) as GitDeploymentStatus
    if (!canTransitionGitDeployment(current, target)) {
      throw new VrtControlError(
        409,
        `cannot transition deployment from ${current} to ${target}`,
        'VRT_GIT_DEPLOYMENT_INVALID_TRANSITION'
      )
    }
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
      ]
    )
    await insertDeploymentEvent(client, deploymentId, {
      state: target,
      step: input.step,
      message: input.message ?? null,
      logRef: input.logRef ?? null,
      metadata,
    })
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
    assertRunner(row, input.runnerId)
    const current = text(row.status) as GitDeploymentStatus
    if (!canTransitionGitDeployment(current, 'SUCCEEDED')) {
      throw new VrtControlError(
        409,
        `cannot transition deployment from ${current} to SUCCEEDED`,
        'VRT_GIT_DEPLOYMENT_INVALID_TRANSITION'
      )
    }
    const updated = await client.query(
      `update plane_git_deployments
          set status='SUCCEEDED', version_id=$2, artifact_digest=$3, plane_revision=$4,
              error_code=null, error_message=null,
              log_ref=coalesce($5,log_ref), metadata=metadata || $6::jsonb,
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

/** Any non-terminal state → FAILED. Terminal jobs remain immutable. */
export async function failGitDeployment(
  pool: Pool,
  deploymentId: string,
  input: GitDeploymentFailureInput
): Promise<GitDeploymentDto> {
  const metadata = assertEventPatch(input)
  if (!/^[A-Z][A-Z0-9_]{0,63}$/.test(input.errorCode)) {
    throw new VrtControlError(400, 'errorCode must be an upper-snake machine code')
  }
  if (
    input.errorMessage !== undefined &&
    input.errorMessage !== null &&
    input.errorMessage.length > 2048
  ) {
    throw new VrtControlError(400, 'errorMessage must be at most 2048 characters')
  }
  return inTransaction(pool, async (client) => {
    const row = await deploymentForUpdate(client, deploymentId)
    assertRunner(row, input.runnerId)
    const current = text(row.status) as GitDeploymentStatus
    if (isTerminalGitDeploymentStatus(current)) {
      throw new VrtControlError(
        409,
        `cannot transition deployment from ${current} to FAILED`,
        'VRT_GIT_DEPLOYMENT_INVALID_TRANSITION'
      )
    }
    const updated = await client.query(
      `update plane_git_deployments
          set status='FAILED', error_code=$2, error_message=$3,
              log_ref=coalesce($4,log_ref), metadata=metadata || $5::jsonb,
              finished_at=coalesce(finished_at,now()), updated_at=now()
        where deployment_id=$1
        returning *`,
      [
        deploymentId,
        input.errorCode,
        input.errorMessage ?? null,
        input.logRef ?? null,
        JSON.stringify(metadata),
      ]
    )
    await insertDeploymentEvent(client, deploymentId, {
      state: 'FAILED',
      step: input.step,
      message: input.message ?? input.errorMessage ?? null,
      logRef: input.logRef ?? null,
      metadata: { ...metadata, errorCode: input.errorCode },
    })
    return mapGitDeployment(updated.rows[0] as SqlRow)
  })
}
