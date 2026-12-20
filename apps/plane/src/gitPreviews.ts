/**
 * Pull/merge request preview deployments.
 *
 * A preview is a separate, plane-owned target in the same team and cell as the
 * bound production target: a Worker (`pr-<n>--<worker>`) for a Worker binding,
 * or a standalone container (`pr-<n>--<app>`) for an app binding. It is built
 * from the pull request head through the ordinary git deployment queue, served
 * on `pr-<n>--<target>.<preview zone>`, and removed when the request closes,
 * the preview expires, previews are disabled, or the project is deleted.
 *
 * Security invariants (pinned by the release security gate):
 * - Previews are opt-in per binding (`plane_git_preview_settings.enabled`).
 * - A fork pull request never builds automatically: a maintainer must approve
 *   the exact head commit (console/API) or add the configured approval label.
 *   A label only counts when its sender has write (or higher) repository
 *   permission; the webhook ingress verifies that before this handler runs.
 *   Approval is pinned to one head SHA; a later push needs a new approval.
 * - A preview never inherits production configuration: the build environment
 *   is null and the runtime receives only the preview environment explicitly
 *   configured for previews. Resource bindings are refused at deploy time
 *   unless the project opted in.
 * - Preview hostnames are claimed MANAGED/VERIFIED through the shared
 *   hostname machinery (tombstones and release cooldown apply), and the
 *   `pr-<n>--` label shape is reserved so users can never claim it.
 */
import { randomBytes } from 'node:crypto'
import type { Pool, PoolClient } from 'pg'
import { OfControlError, type SnapshotSigningContext } from 'openflare-control'
import { assertContainerSpec, type ContainerSpec } from './containerSpec.js'
import { readBuildEnvironment } from './gitBuildEnvironment.js'
import {
  enqueueWorkerDeployment,
  isValidGitBranch,
  newGitResourceId,
  type GitWebhookOutcome,
  type GitWebhookPreviewHandler,
} from './gitDeployments.js'
import { enqueueGitTargetDeployment } from './gitWebhookIntake.js'
import {
  GIT_APP_PREVIEW_CONTEXT,
  appPreviewCommitStatus,
  appPreviewConsoleUrl,
  enqueueGitCommitStatus,
  previewCommitStatus,
} from './gitCommitStatuses.js'
import type { GitProviderId, GitWebhookEvent } from './gitProviders/types.js'
import { claimHostname, validateManagedHostname } from './hostnames.js'
import { mutateCellAndPublish } from './publish.js'
import { purgeWorkerMetrics } from './metrics/purge.js'
import { purgeQueuedWorkerLogs } from './logstore/purge.js'
import type { LogStore } from './logstore/store.js'
import type { MetricsStore } from './metrics/store.js'
import type { SecretsCipher } from './secretsCipher.js'
import { secretContexts } from './secretContexts.js'
import { lockTeamWorkerQuota, readTeamWorkerQuota } from './teamQuotas.js'
import { assertSpecCredentialScope } from './admin/registryCredentials.js'
import { previewTokenSha256, previewWorkerName } from './previewNaming.js'
import { deleteWorkerRowAndRevokeDeployHooks } from './workerRowDeletion.js'

export const PREVIEW_LIVE_STATUSES = [
  'AWAITING_APPROVAL',
  'QUOTA_BLOCKED',
  'BLOCKED',
  'ACTIVE',
  'IDLE_STOPPED',
  'TEARDOWN_PENDING',
] as const

/**
 * Statuses in which a preview may still accept a deployment or resource
 * resolution. TEARDOWN_PENDING is deliberately absent: it counts as live for
 * quota and lifecycle accounting because the resources still exist, but the
 * close/disable/delete decision is already final. Treating it as deployable
 * let an in-flight deploy activate and serve revoked code at the preview
 * hostname for the whole teardown window.
 */
export const PREVIEW_DEPLOYABLE_STATUSES = PREVIEW_LIVE_STATUSES.filter(
  (status) => status !== 'TEARDOWN_PENDING'
)
export const PREVIEW_TERMINAL_STATUSES = ['CLOSED', 'EXPIRED', 'DELETED', 'ORPHANED'] as const
export type PreviewStatus =
  (typeof PREVIEW_LIVE_STATUSES)[number] | (typeof PREVIEW_TERMINAL_STATUSES)[number]
export type PreviewTeardownReason = (typeof PREVIEW_TERMINAL_STATUSES)[number]

export const DEFAULT_PREVIEW_TTL_SECONDS = 7 * 24 * 60 * 60
export const DEFAULT_PREVIEWS_MAX = 10
export const DEFAULT_APP_PREVIEWS_MAX = 3
export const DEFAULT_APP_PREVIEW_IDLE_STOP_SECONDS = 24 * 60 * 60
export const APP_PREVIEW_INSTANCE_PRESETS = ['lite', 'basic'] as const
export const APP_PREVIEW_VOLUME_MODES = ['NONE', 'EPHEMERAL'] as const

/** Upper bound of preview-owned ephemeral storage per app preview. */
export const APP_PREVIEW_EPHEMERAL_TOTAL_GB = 8

/**
 * Image placeholder of an app preview before its first verified build. The
 * reserved BUILDING deployment carries it so the handoff has a base spec; no
 * cell ever receives this value because activation requires a build digest.
 */
const APP_PREVIEW_PENDING_IMAGE = `openflare-build-pending@sha256:${'0'.repeat(64)}`

const APP_PREVIEW_PRESETS: Readonly<
  Record<string, { vcpuMicros: number; memoryMib: number; diskMb: number }>
> = {
  lite: { vcpuMicros: 62_500, memoryMib: 256, diskMb: 2_000 },
  basic: { vcpuMicros: 250_000, memoryMib: 1_024, diskMb: 4_000 },
}

/** Columns every preview binding query reads from `plane_git_preview_settings`. */
const PREVIEW_SETTINGS_COLUMNS = `s.enabled as preview_enabled, s.ttl_seconds, s.approval_label,
            s.access_mode, s.environment as preview_environment,
            s.instance_preset, s.port_name, s.volume_mode, s.ephemeral_volume_size_gb,
            s.idle_stop_after_seconds`

export {
  PREVIEW_LABEL,
  isPreviewWorkerName,
  previewTokenSha256,
  previewWorkerName,
} from './previewNaming.js'

/** Query parameter, cookie and header the edge accepts for protected previews. */
export const PREVIEW_TOKEN_PARAM = 'openflare_preview_token'

/** SQL list literal of the live statuses (constant, never user input). */
export const PREVIEW_LIVE_SQL = `('${PREVIEW_LIVE_STATUSES.join("','")}')`
const LIVE_SQL = PREVIEW_LIVE_SQL
const RESOURCE_OWNING_SQL = '(worker_created or preview_container_id is not null)'
const HEX40 = /^[0-9a-f]{40}$/

type SqlRow = Record<string, unknown>
const text = (value: unknown): string => (value == null ? '' : String(value))
const nullableText = (value: unknown): string | null => (value == null ? null : String(value))

/** The provider ref that always points at the pull request head. */
export function previewRef(provider: GitProviderId, prNumber: number): string {
  return provider === 'gitlab'
    ? `refs/merge-requests/${prNumber}/head`
    : `refs/pull/${prNumber}/head`
}

export interface PreviewDeps {
  /** Zone previews are served under; undefined disables preview creation. */
  previewDomain?: string
  reservedWorkerLabels?: readonly string[]
  /** Console origin used as the target link on blocked-preview statuses. */
  consoleBaseUrl?: string | null
  secrets: SecretsCipher
}

interface PullRequestFacts {
  provider: GitProviderId
  number: number
  headSha: string
  headBranch: string | null
  isFork: boolean
  deliveryId: string
  actorLogin: string | null
  /** A head SHA a maintainer approved in this call (fork gating). */
  approveSha?: string | null
  /** The provider action explicitly reopened the pull request. */
  reopened?: boolean
}

interface PreviewStep {
  outcome: GitWebhookOutcome
  previewId: string | null
  deploymentId: string | null
  supersededIds: string[]
  /** Live app preview to wake after the webhook transaction commits. */
  wakePreviewId?: string | null
}

const OUTCOME_RANK: GitWebhookOutcome[] = [
  'PREVIEW_ENQUEUED',
  'PREVIEW_DEDUPLICATED',
  'PREVIEW_AWAITING_APPROVAL',
  'PREVIEW_BLOCKED',
  'PREVIEW_CLOSED',
  'PREVIEW_IGNORED',
]
const strongest = (outcomes: GitWebhookOutcome[]): GitWebhookOutcome =>
  OUTCOME_RANK.find((o) => outcomes.includes(o)) ?? 'PREVIEW_IGNORED'

/** Bindings (with preview settings) whose repository scope matches the event. */
async function matchingBindings(
  client: PoolClient,
  event: GitWebhookEvent & { provider: GitProviderId; connectionId: string | null },
  opts: { enabledOnly: boolean; baseBranch?: string | null }
): Promise<SqlRow[]> {
  const result = await client.query(
    `select b.*, ${PREVIEW_SETTINGS_COLUMNS}
       from plane_git_repositories b
       ${opts.enabledOnly ? 'join' : 'left join'} plane_git_preview_settings s
         on s.binding_id=b.binding_id ${opts.enabledOnly ? 'and s.enabled' : ''}
       left join plane_github_installations i on i.installation_id=b.installation_id
       left join plane_git_connections gc on gc.connection_id=b.connection_id
      where b.installation_id is not distinct from $1
        and b.connection_id is not distinct from $5
        and lower(b.repo_owner)=lower($2)
        and lower(b.repo_name)=lower($3)
        and b.provider=$4
        and b.status='ACTIVE'
        and coalesce(i.status, gc.status)='ACTIVE'
        and ($6::text is null or b.branch=$6)
      order by coalesce(b.container_id, b.worker_id) asc`,
    [
      event.provider === 'github' ? (event.installationId ?? null) : null,
      event.repositoryOwner,
      event.repositoryName,
      event.provider,
      event.provider === 'github' ? null : event.connectionId,
      opts.baseBranch ?? null,
    ]
  )
  return result.rows as SqlRow[]
}

const lockPreviewKey = (client: PoolClient, key: string) =>
  client.query('select pg_advisory_xact_lock(hashtextextended($1, 0))', [key])

/**
 * Pure tombstone decision over the latest preview row for a pull request.
 * A delayed `synchronize` delivered after teardown must not resurrect the
 * preview: when the pull request itself closed (`CLOSED`), every non-reopen
 * upsert is ignored. Plane-side endings (`DELETED`/`EXPIRED`/`ORPHANED`)
 * tombstone only the exact head that was torn down (a delayed or replayed
 * delivery of that commit), so a genuinely new push to a still-open pull
 * request, an explicit maintainer approval of that head, or an explicit
 * reopen can still start a fresh lifetime.
 */
export function previewUpsertTombstoned(
  latest: { status: string; headSha: string } | null,
  facts: { headSha: string; reopened?: boolean; approveSha?: string | null }
): boolean {
  if (!latest || facts.reopened === true) return false
  if (latest.status === 'CLOSED') return true
  if (latest.status === 'DELETED' || latest.status === 'EXPIRED' || latest.status === 'ORPHANED') {
    return latest.headSha === facts.headSha && facts.approveSha !== facts.headSha
  }
  return false
}

/**
 * Latest preview row for `(binding, pull request)` including terminal rows,
 * locked for the caller transaction duration. Terminal rows are the
 * tombstone a delayed upsert must consult before inserting a fresh preview.
 */
async function latestPreviewRow(
  client: PoolClient,
  bindingId: string,
  prNumber: number,
  targetType?: 'app'
): Promise<SqlRow | undefined> {
  const result = await client.query(
    `select * from plane_git_previews
      where binding_id=$1 and pr_number=$2 ${targetType === 'app' ? "and target_type='app'" : ''}
      order by created_at desc, preview_id desc
      limit 1
        for update`,
    [bindingId, prNumber]
  )
  return result.rows[0] as SqlRow | undefined
}

function tombstonedStep(latest: SqlRow): PreviewStep {
  return {
    outcome: 'PREVIEW_IGNORED',
    previewId: text(latest.preview_id),
    deploymentId: null,
    supersededIds: [],
  }
}

/**
 * Build, gate, or refresh the preview for one binding and pull request. The
 * caller's transaction holds everything: a rollback leaves no worker,
 * hostname, environment, or queued job behind.
 */
export async function upsertPreview(
  client: PoolClient,
  deps: PreviewDeps,
  binding: SqlRow,
  pr: PullRequestFacts
): Promise<PreviewStep> {
  const bindingId = text(binding.binding_id)
  await lockPreviewKey(client, `plane-preview:${bindingId}:${pr.number}`)
  const live = (
    await client.query(
      `select * from plane_git_previews
        where binding_id=$1 and pr_number=$2 and status in ${LIVE_SQL}
        for update`,
      [bindingId, pr.number]
    )
  ).rows[0] as SqlRow | undefined

  if (live && text(live.status) === 'TEARDOWN_PENDING') {
    return {
      outcome: 'PREVIEW_IGNORED',
      previewId: text(live.preview_id),
      deploymentId: null,
      supersededIds: [],
    }
  }
  // No live row: consult the tombstone before creating a fresh preview, so
  // a pre-close synchronize delivered after teardown cannot resurrect it.
  if (!live) {
    const latest = await latestPreviewRow(client, bindingId, pr.number)
    if (
      latest &&
      previewUpsertTombstoned({ status: text(latest.status), headSha: text(latest.head_sha) }, pr)
    ) {
      return tombstonedStep(latest)
    }
  }
  if (
    live &&
    text(live.status) === 'ACTIVE' &&
    text(live.head_sha) === pr.headSha &&
    live.worker_created === true
  ) {
    return {
      outcome: 'PREVIEW_DEDUPLICATED',
      previewId: text(live.preview_id),
      deploymentId: nullableText(live.last_deployment_id),
      supersededIds: [],
    }
  }

  const ttlSeconds = Number(binding.ttl_seconds ?? DEFAULT_PREVIEW_TTL_SECONDS)
  const accessMode = text(binding.access_mode) === 'PUBLIC' ? 'PUBLIC' : 'TOKEN'
  const workerName = previewWorkerName(pr.number, text(binding.worker_name))
  const workerId = `${text(binding.team_id)}:${workerName}`
  const hostname = deps.previewDomain ? `${workerName}.${deps.previewDomain}`.toLowerCase() : ''

  let previewId: string
  let row: SqlRow
  if (live) {
    previewId = text(live.preview_id)
    row = live
  } else {
    previewId = newGitResourceId('pv')
    const token = accessMode === 'TOKEN' ? randomBytes(32).toString('base64url') : null
    row = (
      await client.query(
        `insert into plane_git_previews
           (preview_id, binding_id, base_worker_id, team_id, cell_id, provider, pr_number,
            is_fork, head_branch, head_sha, worker_id, worker_name, hostname, access_mode,
            access_token, access_token_sha256, status, expires_at)
         values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,'BLOCKED',
                 now() + make_interval(secs => $17))
         returning *`,
        [
          previewId,
          bindingId,
          text(binding.worker_id),
          text(binding.team_id),
          text(binding.cell_id),
          pr.provider,
          pr.number,
          pr.isFork,
          pr.headBranch && pr.headBranch.length <= 255 ? pr.headBranch : null,
          pr.headSha,
          workerId,
          workerName,
          hostname || `${workerName}.invalid`,
          accessMode,
          token
            ? deps.secrets.encrypt(token, secretContexts.gitPreviewAccessToken(previewId))
            : null,
          token ? previewTokenSha256(token) : null,
          ttlSeconds,
        ]
      )
    ).rows[0] as SqlRow
  }

  const setStatus = async (
    status: PreviewStatus,
    reason: string | null,
    extra: { approvedSha?: string | null } = {}
  ) => {
    await client.query(
      `update plane_git_previews
          set status=$2, status_reason=$3, head_sha=$4, is_fork=$5,
              head_branch=coalesce($6, head_branch),
              approved_sha=coalesce($7, approved_sha), updated_at=now()
        where preview_id=$1`,
      [
        previewId,
        status,
        reason ? reason.slice(0, 512) : null,
        pr.headSha,
        pr.isFork,
        pr.headBranch && pr.headBranch.length <= 255 ? pr.headBranch : null,
        extra.approvedSha ?? null,
      ]
    )
    if (status === 'AWAITING_APPROVAL' || status === 'QUOTA_BLOCKED' || status === 'BLOCKED') {
      const mapping = previewCommitStatus(status, reason)
      const consoleBase = deps.consoleBaseUrl?.replace(/\/+$/, '')
      await enqueueGitCommitStatus(client, {
        provider: text(binding.provider) || pr.provider,
        repoOwner: text(binding.repo_owner),
        repoName: text(binding.repo_name),
        commitSha: pr.headSha,
        context: 'openflare/preview',
        state: mapping.state,
        description: mapping.description,
        targetUrl: consoleBase ? `${consoleBase}/workers/${encodeURIComponent(workerName)}` : null,
        previewId,
        teamId: text(binding.team_id),
        installationId: nullableText(binding.installation_id),
        connectionId: nullableText(binding.connection_id),
      })
    }
  }

  // Fork gating: only an exact, approved head SHA ever builds.
  const approvedSha = pr.approveSha ?? nullableText(row.approved_sha)
  if (pr.isFork && approvedSha !== pr.headSha) {
    await setStatus('AWAITING_APPROVAL', 'Fork pull request: a maintainer must approve this commit')
    return {
      outcome: 'PREVIEW_AWAITING_APPROVAL',
      previewId,
      deploymentId: null,
      supersededIds: [],
    }
  }

  if (!deps.previewDomain) {
    await setStatus('BLOCKED', 'Previews are not configured on this plane (no preview domain)')
    return { outcome: 'PREVIEW_BLOCKED', previewId, deploymentId: null, supersededIds: [] }
  }

  if (row.worker_created !== true) {
    const blocked = await createPreviewWorker(client, deps, binding, {
      previewId,
      workerId,
      workerName,
      hostname,
      teamId: text(binding.team_id),
    })
    if (blocked) {
      await setStatus(blocked.status, blocked.reason, { approvedSha: pr.approveSha ?? null })
      return {
        outcome: 'PREVIEW_BLOCKED',
        previewId,
        deploymentId: null,
        supersededIds: [],
      }
    }
  }

  const branch =
    pr.headBranch && isValidGitBranch(pr.headBranch) ? pr.headBranch : `pr-${pr.number}`
  const url = `https://${hostname}/`
  const job = await enqueueWorkerDeployment(client, {
    binding,
    workerId,
    workerName,
    branch,
    deliveryId: pr.deliveryId,
    ref: previewRef(pr.provider, pr.number),
    commitSha: pr.headSha,
    actorLogin: pr.actorLogin,
    metadata: {
      trigger: 'PULL_REQUEST',
      preview: { previewId, prNumber: pr.number, hostname, url },
    },
    // Previews never receive the production build environment.
    buildEnvironment: null,
    supersedeMessage: 'superseded by a newer pull request commit',
  })
  if (job.outcome === 'SUPERSEDED') {
    // A delayed older synchronize: the queue recorded it as stale, so the
    // preview stays on its newer head instead of regressing to this commit.
    return {
      outcome: 'PREVIEW_DEDUPLICATED',
      previewId,
      deploymentId: job.deploymentId,
      supersededIds: [],
    }
  }
  await client.query(
    `update plane_git_previews
        set status='ACTIVE', status_reason=null, head_sha=$2, is_fork=$3,
            head_branch=coalesce($4, head_branch), approved_sha=coalesce($5, approved_sha),
            last_deployment_id=$6, worker_created=true,
            expires_at=now() + make_interval(secs => $7), updated_at=now()
      where preview_id=$1`,
    [
      previewId,
      pr.headSha,
      pr.isFork,
      pr.headBranch && pr.headBranch.length <= 255 ? pr.headBranch : null,
      pr.approveSha ?? null,
      job.deploymentId,
      ttlSeconds,
    ]
  )
  return {
    outcome: job.outcome === 'ENQUEUED' ? 'PREVIEW_ENQUEUED' : 'PREVIEW_DEDUPLICATED',
    previewId,
    deploymentId: job.deploymentId,
    supersededIds: job.supersededIds,
  }
}

/**
 * Build, gate, or refresh the preview container for one app binding and pull
 * request. Mirrors {@link upsertPreview}: one transaction holds the preview
 * record, the hidden environment, the preview container, its hostname, the
 * reserved deployment spec and the queued source job, so a rollback leaves no
 * partial preview behind.
 *
 * Isolation invariants: the preview container never joins the production
 * environment, never copies production variables or secrets, and receives
 * `replicas: 1` with the bounded preview instance preset.
 */
async function upsertAppPreview(
  client: PoolClient,
  deps: PreviewDeps,
  binding: SqlRow,
  pr: PullRequestFacts
): Promise<PreviewStep> {
  const bindingId = text(binding.binding_id)
  const baseContainerId = text(binding.container_id)
  const baseContainerName = text(binding.container_name)
  await lockPreviewKey(client, `plane-preview:${bindingId}:${pr.number}`)
  const readLive = async () =>
    (
      await client.query(
        `select * from plane_git_previews
          where binding_id=$1 and pr_number=$2 and target_type='app' and status in ${LIVE_SQL}
          for update`,
        [bindingId, pr.number]
      )
    ).rows[0] as SqlRow | undefined
  let live = await readLive()

  // An idle-stopped preview keeps its row and container; the next accepted
  // head starts the retained deployment again after the webhook commits.
  let containerStopped = false
  if (live && nullableText(live.preview_container_id) != null) {
    const container = await client.query(
      'select status from plane_containers where container_id=$1 and deleted_at is null',
      [nullableText(live.preview_container_id)]
    )
    containerStopped = text(container.rows[0]?.status) === 'STOPPED'
  }

  if (live && text(live.status) === 'TEARDOWN_PENDING') {
    return {
      outcome: 'PREVIEW_IGNORED',
      previewId: text(live.preview_id),
      deploymentId: null,
      supersededIds: [],
    }
  }
  // App mirror of the Worker tombstone: no live row means the latest row
  // (including terminal rows) decides whether this upsert may recreate.
  if (!live) {
    const latest = await latestPreviewRow(client, bindingId, pr.number, 'app')
    if (
      latest &&
      previewUpsertTombstoned({ status: text(latest.status), headSha: text(latest.head_sha) }, pr)
    ) {
      return tombstonedStep(latest)
    }
  }
  if (
    live &&
    text(live.status) === 'ACTIVE' &&
    text(live.head_sha) === pr.headSha &&
    nullableText(live.preview_container_id) != null
  ) {
    if (containerStopped) {
      await client.query(
        `update plane_containers set status='ACTIVE', updated_at=now()
          where container_id=$1 and status='STOPPED'`,
        [nullableText(live.preview_container_id)]
      )
      await client.query(
        `update plane_git_previews set last_activity_at=now(), updated_at=now()
          where preview_id=$1`,
        [text(live.preview_id)]
      )
    }
    return {
      outcome: 'PREVIEW_DEDUPLICATED',
      previewId: text(live.preview_id),
      deploymentId: nullableText(live.last_deployment_id),
      supersededIds: [],
      ...(containerStopped ? { wakePreviewId: text(live.preview_id) } : {}),
    }
  }

  const ttlSeconds = Number(binding.ttl_seconds ?? DEFAULT_PREVIEW_TTL_SECONDS)
  const accessMode = text(binding.access_mode) === 'PUBLIC' ? 'PUBLIC' : 'TOKEN'
  const previewName = previewWorkerName(pr.number, baseContainerName)
  const hostname = deps.previewDomain ? `${previewName}.${deps.previewDomain}`.toLowerCase() : ''

  let previewId: string
  let row: SqlRow
  if (live) {
    previewId = text(live.preview_id)
    row = live
  } else {
    previewId = newGitResourceId('pv')
    const token = accessMode === 'TOKEN' ? randomBytes(32).toString('base64url') : null
    row = (
      await client.query(
        `insert into plane_git_previews
           (preview_id, binding_id, base_container_id, base_container_name, team_id, cell_id,
            provider, pr_number, is_fork, head_branch, head_sha, target_type,
            preview_container_name, port_name, hostname, access_mode, access_token,
            access_token_sha256, status, expires_at)
         values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,'app',$12,$13,$14,$15,$16,$17,'BLOCKED',
                 now() + make_interval(secs => $18))
         returning *`,
        [
          previewId,
          bindingId,
          baseContainerId,
          baseContainerName,
          text(binding.team_id),
          text(binding.cell_id),
          pr.provider,
          pr.number,
          pr.isFork,
          pr.headBranch && pr.headBranch.length <= 255 ? pr.headBranch : null,
          pr.headSha,
          previewName,
          nullableText(binding.port_name),
          hostname || `${previewName}.invalid`,
          accessMode,
          token
            ? deps.secrets.encrypt(token, secretContexts.gitPreviewAccessToken(previewId))
            : null,
          token ? previewTokenSha256(token) : null,
          ttlSeconds,
        ]
      )
    ).rows[0] as SqlRow
  }

  const consoleUrl = appPreviewConsoleUrl(deps.consoleBaseUrl, baseContainerName)
  const setStatus = async (status: PreviewStatus, reason: string | null) => {
    await client.query(
      `update plane_git_previews
          set status=$2, status_reason=$3, head_sha=$4, is_fork=$5,
              head_branch=coalesce($6, head_branch),
              approved_sha=coalesce($7, approved_sha), updated_at=now()
        where preview_id=$1`,
      [
        previewId,
        status,
        reason ? reason.slice(0, 512) : null,
        pr.headSha,
        pr.isFork,
        pr.headBranch && pr.headBranch.length <= 255 ? pr.headBranch : null,
        pr.approveSha ?? null,
      ]
    )
    if (status === 'AWAITING_APPROVAL' || status === 'QUOTA_BLOCKED' || status === 'BLOCKED') {
      const mapping = appPreviewCommitStatus(status, reason)
      await enqueueGitCommitStatus(client, {
        provider: text(binding.provider) || pr.provider,
        repoOwner: text(binding.repo_owner),
        repoName: text(binding.repo_name),
        commitSha: pr.headSha,
        context: GIT_APP_PREVIEW_CONTEXT,
        state: mapping.state,
        description: mapping.description,
        targetUrl: consoleUrl,
        previewId,
        teamId: text(binding.team_id),
        installationId: nullableText(binding.installation_id),
        connectionId: nullableText(binding.connection_id),
      })
    }
  }

  // Fork gating: only an exact, approved head SHA ever builds.
  const approvedSha = pr.approveSha ?? nullableText(row.approved_sha)
  if (pr.isFork && approvedSha !== pr.headSha) {
    await setStatus('AWAITING_APPROVAL', 'Fork pull request: a maintainer must approve this commit')
    return {
      outcome: 'PREVIEW_AWAITING_APPROVAL',
      previewId,
      deploymentId: null,
      supersededIds: [],
    }
  }

  if (!deps.previewDomain) {
    await setStatus('BLOCKED', 'Previews are not configured on this plane (no preview domain)')
    return { outcome: 'PREVIEW_BLOCKED', previewId, deploymentId: null, supersededIds: [] }
  }

  // Team-wide quota: the shared preview cap and the lower app-only cap apply
  // before any runtime object exists. The lock serializes the count with
  // concurrent deliveries for the same team.
  await lockPreviewKey(client, `plane-preview-team:${text(binding.team_id)}`)
  const quota = (
    await client.query(
      `select coalesce((select previews_max from plane_team_quotas where team_id=$1), $2)::int as max,
              coalesce((select app_previews_max from plane_team_quotas where team_id=$1), $3)::int as app_max,
              ((select count(*) from plane_git_previews
                 where team_id=$1 and status in ${LIVE_SQL}
                   and ${RESOURCE_OWNING_SQL})
               + (select count(*) from plane_version_previews
                   where team_id=$1 and status in ('ACTIVE','TEARDOWN_PENDING')))::int as used,
              (select count(*) from plane_git_previews
                where team_id=$1 and status in ${LIVE_SQL}
                  and target_type='app' and preview_container_id is not null)::int as app_used`,
      [text(binding.team_id), DEFAULT_PREVIEWS_MAX, DEFAULT_APP_PREVIEWS_MAX]
    )
  ).rows[0] as { max: number; app_max: number; used: number; app_used: number }
  const alreadyOwnsResources = nullableText(row.preview_container_id) != null
  if (!alreadyOwnsResources) {
    if (quota.app_used >= quota.app_max) {
      await setStatus(
        'QUOTA_BLOCKED',
        `App preview quota reached (${quota.app_used}/${quota.app_max})`
      )
      return { outcome: 'PREVIEW_BLOCKED', previewId, deploymentId: null, supersededIds: [] }
    }
    if (quota.used >= quota.max) {
      await setStatus('QUOTA_BLOCKED', `Team preview quota reached (${quota.used}/${quota.max})`)
      return { outcome: 'PREVIEW_BLOCKED', previewId, deploymentId: null, supersededIds: [] }
    }
  }

  let created: {
    previewContainerId: string
    hiddenEnvironmentId: string
    portName: string
  } | null = null
  if (!alreadyOwnsResources) {
    const result = await createAppPreviewResources(client, deps, binding, {
      previewId,
      previewName,
      hostname,
      portName: nullableText(binding.port_name),
    })
    if (result.blocked) {
      await setStatus(result.blocked.status, result.blocked.reason)
      return { outcome: 'PREVIEW_BLOCKED', previewId, deploymentId: null, supersededIds: [] }
    }
    created = result.created
  }

  const previewContainerId =
    created?.previewContainerId ?? nullableText(row.preview_container_id) ?? ''
  const branch =
    pr.headBranch && isValidGitBranch(pr.headBranch) ? pr.headBranch : `pr-${pr.number}`
  const url = `https://${hostname}/`
  const job = await enqueueGitTargetDeployment(client, {
    binding,
    targetType: 'app',
    targetId: previewContainerId,
    targetName: previewName,
    branch,
    deliveryId: pr.deliveryId,
    ref: previewRef(pr.provider, pr.number),
    commitSha: pr.headSha,
    actorLogin: pr.actorLogin,
    metadata: {
      trigger: 'PULL_REQUEST',
      preview: {
        previewId,
        prNumber: pr.number,
        hostname,
        url,
        targetType: 'app',
        ...(consoleUrl ? { consoleUrl } : {}),
      },
    },
    buildEnvironment: null,
    supersedeMessage: 'superseded by a newer pull request commit',
  })
  if (job.outcome === 'SUPERSEDED') {
    // App mirror of the Worker stale-synchronize guard: keep the preview on
    // its newer head and do not wake a stopped container for an old commit.
    return {
      outcome: 'PREVIEW_DEDUPLICATED',
      previewId,
      deploymentId: job.deploymentId,
      supersededIds: [],
    }
  }
  await client.query(
    `update plane_git_previews
        set status='ACTIVE', status_reason=null, head_sha=$2, is_fork=$3,
            head_branch=coalesce($4, head_branch), approved_sha=coalesce($5, approved_sha),
            last_deployment_id=$6, preview_container_id=$7,
            hidden_environment_id=coalesce($8, hidden_environment_id),
            port_name=coalesce($9, port_name),
            last_activity_at=now(),
            expires_at=now() + make_interval(secs => $10), updated_at=now()
      where preview_id=$1`,
    [
      previewId,
      pr.headSha,
      pr.isFork,
      pr.headBranch && pr.headBranch.length <= 255 ? pr.headBranch : null,
      pr.approveSha ?? null,
      job.deploymentId,
      previewContainerId,
      created?.hiddenEnvironmentId ?? null,
      created?.portName ?? null,
      ttlSeconds,
    ]
  )
  if (containerStopped) {
    // The webhook transaction records the intent to run again; the
    // post-commit wake publishes it, and a later build activation publishes
    // the same state even if the wake call failed.
    await client.query(
      `update plane_containers set status='ACTIVE', updated_at=now()
        where container_id=$1 and status='STOPPED'`,
      [previewContainerId]
    )
  }
  return {
    outcome: job.outcome === 'ENQUEUED' ? 'PREVIEW_ENQUEUED' : 'PREVIEW_DEDUPLICATED',
    previewId,
    deploymentId: job.deploymentId,
    supersededIds: job.supersededIds,
    ...(containerStopped ? { wakePreviewId: previewId } : {}),
  }
}

/**
 * Create the preview container, its hidden single-container environment and
 * its managed hostname from a frozen copy of the production app's non-secret
 * shape. Runtime variables come only from the preview settings; volumes are
 * empty preview-owned rows or omitted entirely.
 */
async function createAppPreviewResources(
  client: PoolClient,
  deps: PreviewDeps,
  binding: SqlRow,
  target: {
    previewId: string
    previewName: string
    hostname: string
    portName: string | null
  }
): Promise<
  | { blocked: { status: 'BLOCKED'; reason: string }; created?: never }
  | {
      blocked?: never
      created: { previewContainerId: string; hiddenEnvironmentId: string; portName: string }
    }
> {
  const base = (
    await client.query(
      `select c.container_id, c.name, c.status, c.active_deployment_id, c.environment_id,
              e.project_id, e.egress_mode, d.spec as active_spec,
              cell.status as cell_status, cell.capabilities
         from plane_containers c
         join plane_project_environments e on e.environment_id=c.environment_id
         join plane_cells cell on cell.cluster_id=c.cluster_id
         left join plane_container_deployments d on d.deployment_id=c.active_deployment_id
        where c.container_id=$1 and c.deleted_at is null`,
      [text(binding.container_id)]
    )
  ).rows[0] as SqlRow | undefined
  const blocked = (reason: string) => ({ blocked: { status: 'BLOCKED' as const, reason } })
  if (!base) return blocked('Production app not found')
  if (text(base.cell_status) === 'DRAINING') {
    return blocked('Cell is draining; new preview placement is refused')
  }
  const capabilities = (base.capabilities ?? {}) as Record<string, unknown>
  if (capabilities.standaloneContainers !== true) {
    return blocked('Cell lacks capability: standaloneContainers')
  }
  // Idle stop is part of the app-preview cost model. Without the stopped
  // desired state an idle preview could never be parked, so creation fails
  // closed instead of running an unmanaged preview forever.
  if (capabilities.containerStoppedState !== true) {
    return blocked('Cell lacks capability: containerStoppedState')
  }
  const baseSpec = (base.active_spec ?? null) as ContainerSpec | null
  if (!baseSpec) return blocked('OF_APP_PREVIEW_NO_BASE_DEPLOYMENT')

  const requestedPort = target.portName
  const httpPorts = baseSpec.ports.filter((port) => port.protocol === 'http')
  const selected = requestedPort
    ? httpPorts.find((port) => port.name === requestedPort)
    : httpPorts[0]
  if (!selected) {
    return blocked(
      requestedPort
        ? `OF_APP_PREVIEW_NO_HTTP_PORT: '${requestedPort}' is not an HTTP port of the active deployment`
        : 'OF_APP_PREVIEW_NO_HTTP_PORT'
    )
  }

  let managed: { hostname: string }
  try {
    managed = validateManagedHostname(
      target.hostname,
      deps.previewDomain as string,
      deps.reservedWorkerLabels
    )
  } catch (error) {
    // ignore: an invalid hostname is the operator's input; it becomes the preview's BLOCKED reason
    return blocked(`Invalid preview hostname: ${(error as Error).message}`)
  }

  const instancePreset = text(binding.instance_preset) === 'basic' ? 'basic' : 'lite'
  const volumeMode = text(binding.volume_mode) === 'EPHEMERAL' ? 'EPHEMERAL' : 'NONE'
  const volumeSizeGb = Number(binding.ephemeral_volume_size_gb ?? 1)
  if (
    volumeMode === 'EPHEMERAL' &&
    baseSpec.volumes.length * volumeSizeGb > APP_PREVIEW_EPHEMERAL_TOTAL_GB
  ) {
    return blocked('OF_APP_PREVIEW_VOLUME_QUOTA')
  }

  const environment = readBuildEnvironment(
    deps.secrets,
    nullableText(binding.preview_environment),
    secretContexts.gitPreviewSettingsEnvironment(text(binding.binding_id))
  )
  const variables = environment.filter((entry) => !entry.secret)
  const secrets = environment.filter((entry) => entry.secret)
  // Phase 1 previews expose HTTP only, so raw TCP ports (and a TCP health
  // check that would need one) are not part of the preview spec.
  const ports = httpPorts
  const healthCheck =
    baseSpec.healthCheck && ports.some((port) => port.name === baseSpec.healthCheck?.portName)
      ? baseSpec.healthCheck
      : undefined
  const spec: ContainerSpec = {
    image: APP_PREVIEW_PENDING_IMAGE,
    ...(baseSpec.command ? { command: baseSpec.command } : {}),
    ...(baseSpec.args ? { args: baseSpec.args } : {}),
    env: variables.map((entry) => ({ name: entry.name, value: entry.value })),
    ports,
    instance: APP_PREVIEW_PRESETS[instancePreset]!,
    instancePreset,
    replicas: 1,
    ...(healthCheck ? { healthCheck } : {}),
    volumes:
      volumeMode === 'EPHEMERAL'
        ? baseSpec.volumes.map((volume) => ({ ...volume, sizeGb: volumeSizeGb }))
        : [],
    restartPolicy: baseSpec.restartPolicy,
    ...(baseSpec.stopTimeoutSecs !== undefined
      ? { stopTimeoutSecs: baseSpec.stopTimeoutSecs }
      : {}),
    ...(baseSpec.readonlyRootfs ? { readonlyRootfs: true } : {}),
  }
  try {
    assertContainerSpec(
      spec,
      secrets.map((entry) => entry.name)
    )
  } catch (error) {
    // ignore: a spec the cell would reject becomes the preview's BLOCKED reason
    return blocked(`Invalid preview spec: ${(error as Error).message}`)
  }

  const environmentId = `env_${randomBytes(10).toString('hex')}`
  const containerId = `ctr_${randomBytes(10).toString('hex')}`
  await client.query('savepoint app_preview_create')
  try {
    await client.query(
      `insert into plane_project_environments
         (environment_id, project_id, name, egress_mode)
       values ($1,$2,$3,$4)`,
      [
        environmentId,
        text(base.project_id),
        target.previewId,
        text(base.egress_mode) === 'none' ? 'none' : 'internet',
      ]
    )
    const inserted = await client.query(
      `insert into plane_containers
         (container_id, team_id, cluster_id, environment_id, name, status)
       values ($1,$2,$3,$4,$5,'BUILDING')
       on conflict do nothing
       returning container_id`,
      [containerId, text(binding.team_id), text(binding.cell_id), environmentId, target.previewName]
    )
    if ((inserted.rowCount ?? 0) === 0) {
      await client.query('rollback to savepoint app_preview_create')
      return blocked(`Container name ${target.previewName} is already in use`)
    }
    for (const volume of spec.volumes) {
      await client.query(
        `insert into plane_container_volumes
           (volume_id, container_id, team_id, cluster_id, name, size_gb)
         values ($1,$2,$3,$4,$5,$6)`,
        [
          `vol_${randomBytes(10).toString('hex')}`,
          containerId,
          text(binding.team_id),
          text(binding.cell_id),
          volume.name,
          volume.sizeGb,
        ]
      )
    }
    for (const secret of secrets) {
      await client.query(
        `insert into plane_container_secrets (container_id, key, value)
         values ($1,$2,$3)`,
        [
          containerId,
          secret.name,
          deps.secrets.encrypt(
            secret.value,
            secretContexts.containerSecret(containerId, secret.name)
          ),
        ]
      )
    }
    await claimHostname(client, {
      containerId,
      containerPort: selected.name,
      hostname: managed.hostname,
      status: 'VERIFIED',
      kind: 'MANAGED',
    })
    // Reserve the first BUILDING deployment with the frozen spec. The checkout
    // handoff reuses this row and stamps the github source and exact commit, so
    // the first verified build has a base spec to activate.
    await client.query(
      `insert into plane_container_deployments
         (deployment_id, container_id, spec, cause, created_by, status, source)
       values ($1,$2,$3::jsonb,'DEPLOY','plane-previews','BUILDING','github')`,
      [`dep_${randomBytes(10).toString('hex')}`, containerId, JSON.stringify(spec)]
    )
    await client.query('release savepoint app_preview_create')
    return {
      created: {
        previewContainerId: containerId,
        hiddenEnvironmentId: environmentId,
        portName: selected.name,
      },
    }
  } catch (error) {
    await client.query('rollback to savepoint app_preview_create')
    if (error instanceof OfControlError && error.status < 500) return blocked(error.message)
    throw error
  }
}

/**
 * Create the preview Worker, its managed hostname and its preview-only
 * environment. Returns a blocking status instead of throwing for conditions
 * the operator must resolve; the savepoint keeps a partial create out of the
 * webhook transaction.
 */
async function createPreviewWorker(
  client: PoolClient,
  deps: PreviewDeps,
  binding: SqlRow,
  target: {
    previewId: string
    workerId: string
    workerName: string
    hostname: string
    teamId: string
  }
): Promise<{ status: 'QUOTA_BLOCKED' | 'BLOCKED'; reason: string } | null> {
  // Team-wide quota: serialize concurrent creations for the team, then count
  // every live preview that already owns runtime resources (Worker or app).
  await lockPreviewKey(client, `plane-preview-team:${target.teamId}`)
  const quota = (
    await client.query(
      `select coalesce((select previews_max from plane_team_quotas where team_id=$1), $2)::int as max,
              ((select count(*) from plane_git_previews
                 where team_id=$1 and status in ${LIVE_SQL}
                   and ${RESOURCE_OWNING_SQL})
               + (select count(*) from plane_version_previews
                   where team_id=$1 and status in ('ACTIVE','TEARDOWN_PENDING')))::int as used`,
      [target.teamId, DEFAULT_PREVIEWS_MAX]
    )
  ).rows[0] as { max: number; used: number }
  if (quota.used >= quota.max) {
    return {
      status: 'QUOTA_BLOCKED',
      reason: `Team preview quota reached (${quota.used}/${quota.max})`,
    }
  }
  // Preview Workers are ordinary catalog entries, so the team `workersMax`
  // applies as well. An already-present row is handled by the insert below
  // instead of consuming another slot.
  await lockTeamWorkerQuota(client, target.teamId)
  const alreadyExists = await client.query('select 1 from plane_workers where id=$1', [
    target.workerId,
  ])
  if ((alreadyExists.rowCount ?? 0) === 0) {
    const workers = await readTeamWorkerQuota(client, target.teamId)
    if (workers.max !== null && workers.used >= workers.max) {
      return {
        status: 'QUOTA_BLOCKED',
        reason: `Team worker quota reached (${workers.used}/${workers.max})`,
      }
    }
  }

  const base = (
    await client.query(
      `select w.entrypoint, w.compatibility_date, w.cluster_id, c.status as cell_status
         from plane_workers w left join plane_cells c on c.cell_id=w.cluster_id
        where w.id=$1`,
      [text(binding.worker_id)]
    )
  ).rows[0] as SqlRow | undefined
  if (!base) return { status: 'BLOCKED', reason: 'Production Worker not found' }
  if (text(base.cell_status) === 'DRAINING') {
    return { status: 'BLOCKED', reason: 'Cell is draining; new preview placement is refused' }
  }

  let managed: { hostname: string }
  try {
    managed = validateManagedHostname(
      target.hostname,
      deps.previewDomain as string,
      deps.reservedWorkerLabels
    )
  } catch (error) {
    return { status: 'BLOCKED', reason: `Invalid preview hostname: ${(error as Error).message}` }
  }

  await client.query('savepoint preview_worker')
  try {
    const inserted = await client.query(
      `insert into plane_workers (id, team_id, cluster_id, name, entrypoint, compatibility_date)
       values ($1,$2,$3,$4,$5,$6)
       on conflict (id) do nothing`,
      [
        target.workerId,
        target.teamId,
        text(base.cluster_id),
        target.workerName,
        text(base.entrypoint),
        text(base.compatibility_date),
      ]
    )
    if ((inserted.rowCount ?? 0) === 0) {
      await client.query('rollback to savepoint preview_worker')
      return { status: 'BLOCKED', reason: `Worker name ${target.workerName} is already in use` }
    }
    await claimHostname(client, {
      workerId: target.workerId,
      hostname: managed.hostname,
      status: 'VERIFIED',
      kind: 'MANAGED',
    })
    // Only variables configured for previews reach the preview Worker. They
    // are stored as worker secrets (sealed at rest) so activation of a
    // preview version, which rewrites version-scoped vars, never drops them.
    const environment = readBuildEnvironment(
      deps.secrets,
      nullableText(binding.preview_environment),
      secretContexts.gitPreviewSettingsEnvironment(text(binding.binding_id))
    )
    for (const item of environment) {
      await client.query(
        `insert into plane_secrets (worker_id, key, value) values ($1,$2,$3)
         on conflict (worker_id, key) do update set value=excluded.value`,
        [
          target.workerId,
          item.name,
          deps.secrets.encrypt(item.value, secretContexts.workerSecret(target.workerId, item.name)),
        ]
      )
    }
    await client.query('release savepoint preview_worker')
    return null
  } catch (error) {
    await client.query('rollback to savepoint preview_worker')
    if (error instanceof OfControlError && error.status < 500) {
      return { status: 'BLOCKED', reason: error.message }
    }
    throw error
  }
}

/** Mark live previews for one pull request as pending teardown. */
async function closePreviews(
  client: PoolClient,
  bindingIds: string[],
  prNumber: number,
  reason: PreviewTeardownReason
): Promise<string[]> {
  if (!bindingIds.length) return []
  const result = await client.query(
    `update plane_git_previews
        set status='TEARDOWN_PENDING', teardown_status=$3, updated_at=now()
      where binding_id = any($1::text[]) and pr_number=$2
        and status in ${LIVE_SQL} and status<>'TEARDOWN_PENDING'
      returning preview_id`,
    [bindingIds, prNumber, reason]
  )
  return (result.rows as SqlRow[]).map((r) => text(r.preview_id))
}

/** Webhook hook: maps a pull/merge request event onto the preview lifecycle. */
export function createPreviewHandler(deps: PreviewDeps): GitWebhookPreviewHandler {
  return {
    async handlePullRequest(client, event) {
      const pr = event.pullRequest
      if (!pr || !event.repositoryOwner || !event.repositoryName) return null
      if (pr.kind === 'other') return null

      if (pr.kind === 'close') {
        // Close regardless of the current base branch or settings: a preview
        // must not outlive its pull request because the PR was retargeted or
        // previews were disabled in between.
        const bindings = await matchingBindings(client, event, { enabledOnly: false })
        if (!bindings.length) return null
        const ids = bindings.map((b) => text(b.binding_id))
        const teardownIds = await closePreviews(client, ids, pr.number, 'CLOSED')
        if (!teardownIds.length && !bindings.some((b) => b.preview_enabled === true)) return null
        return {
          outcome: teardownIds.length ? 'PREVIEW_CLOSED' : 'PREVIEW_IGNORED',
          bindingId: ids[0] ?? null,
          deploymentIds: [],
          supersededDeploymentIds: [],
          teardownIds,
          wakeIds: [],
        }
      }

      if (!pr.baseBranch) return null
      const bindings = await matchingBindings(client, event, {
        enabledOnly: true,
        baseBranch: pr.baseBranch,
      })
      if (!bindings.length) return null
      const headSha = pr.headCommitSha ?? ''
      if (!HEX40.test(headSha) || /^0{40}$/.test(headSha)) {
        return {
          outcome: 'PREVIEW_IGNORED',
          bindingId: text(bindings[0]!.binding_id),
          deploymentIds: [],
          supersededDeploymentIds: [],
          teardownIds: [],
          wakeIds: [],
        }
      }

      const steps: PreviewStep[] = []
      for (const binding of bindings) {
        let approveSha: string | null = null
        if (pr.kind === 'label') {
          const label = nullableText(binding.approval_label)
          // A label approves a fork build only when it is the configured
          // approval label, this event added it, and the ingress verified that
          // the sender may write to the repository. Same-repository pull
          // requests already build on open/synchronize.
          if (
            !pr.isFork ||
            !label ||
            !pr.addedLabels.includes(label) ||
            event.labelApprovalAuthorized !== true
          ) {
            steps.push({
              outcome: 'PREVIEW_IGNORED',
              previewId: null,
              deploymentId: null,
              supersededIds: [],
            })
            continue
          }
          approveSha = headSha
        }
        const facts: PullRequestFacts = {
          provider: event.provider,
          number: pr.number,
          headSha,
          headBranch: pr.headBranch,
          isFork: pr.isFork,
          deliveryId: event.deliveryId,
          actorLogin: event.actorLogin ?? null,
          approveSha,
          // GitHub/Gitea send `reopened`; GitLab sends `reopen`.
          reopened: pr.action === 'reopened' || pr.action === 'reopen',
        }
        steps.push(
          text(binding.target_type) === 'app'
            ? await upsertAppPreview(client, deps, binding, facts)
            : await upsertPreview(client, deps, binding, facts)
        )
      }
      return {
        outcome: strongest(steps.map((s) => s.outcome)),
        bindingId: text(bindings[0]!.binding_id),
        deploymentIds: steps.flatMap((s) => (s.deploymentId ? [s.deploymentId] : [])),
        supersededDeploymentIds: steps.flatMap((s) => s.supersededIds),
        teardownIds: [],
        wakeIds: steps.flatMap((s) => (s.wakePreviewId ? [s.wakePreviewId] : [])),
      }
    },
  }
}

export interface PreviewTeardownDeps {
  pool: Pool
  signing?: SnapshotSigningContext | null
  /** When present, a torn-down preview worker's metrics series are dropped
   * with it so a later preview reusing the deterministic worker id does not
   * inherit them. Callers that hold no store simply skip the purge. */
  metrics?: MetricsStore
  /** The plane-local log store; when present, the preview worker's SQLite
   * rows are purged alongside the SQL plane_logs rows for the same reuse
   * hazard. */
  logstore?: LogStore
  /** Only resume needs the cipher, to re-prove a retained deployment's
   * registry credential scope before it runs again. */
  secrets?: SecretsCipher
}

/**
 * Cancel a preview container's pending work, delete the container through the
 * normal signed desired-state path, purge its preview-owned volumes and drop
 * its hidden environment. The row itself stays as a tombstone for retention;
 * production containers, volumes and environments are never touched.
 */
async function teardownAppPreviewContainer(deps: PreviewTeardownDeps, row: SqlRow): Promise<void> {
  const containerId = text(row.preview_container_id)
  if (!containerId) return
  const cellId = text(row.cell_id)
  const teamId = text(row.team_id)
  const environmentId = nullableText(row.hidden_environment_id)
  const exists = await deps.pool.query(
    'select 1 from plane_containers where container_id=$1 and cluster_id=$2 and deleted_at is null',
    [containerId, cellId]
  )
  if (!exists.rows.length) {
    if (environmentId) await dropPreviewEnvironment(deps.pool, environmentId)
    return
  }
  const mutate = async (client: PoolClient, revision: number | null) => {
    const locked = await client.query(
      `select container_id from plane_containers
        where container_id=$1 and cluster_id=$2 and deleted_at is null
        for update`,
      [containerId, cellId]
    )
    if (!locked.rows.length) return
    if (revision === null) throw new Error('preview teardown requires a publication revision')
    await deleteAppPreviewContainerRows(client, {
      containerId,
      teamId,
      cellId,
      environmentId,
      revision,
    })
  }
  try {
    await mutateCellAndPublish(
      deps,
      {
        cellId,
        cause: 'CONTAINER_DELETE',
        target: { requestTeamId: teamId },
        allocateRevisionFirst: true,
        beforeCellLock: async (client) => {
          await client.query('select pg_advisory_xact_lock(hashtext($1))', [
            `plane-preview-container:${containerId}`,
          ])
        },
      },
      async (client, _tx, revision) => mutate(client, revision)
    )
  } catch (error) {
    if (!(error instanceof Error) || !/has no state row/.test(error.message)) throw error
    // A cell that never received a publication has no state row; nothing was
    // ever served, so the plain teardown is complete.
    const client = await deps.pool.connect()
    try {
      await client.query('begin')
      await mutate(client, 0)
      await client.query('commit')
    } catch (inner) {
      await client.query('rollback').catch(() => {})
      throw inner
    } finally {
      client.release()
    }
  }
}

async function dropPreviewEnvironment(pool: Pool, environmentId: string): Promise<void> {
  await pool.query(
    `delete from plane_project_environments e
      where e.environment_id=$1
        and not exists (select 1 from plane_containers c where c.environment_id=$1)`,
    [environmentId]
  )
}

async function deleteAppPreviewContainerRows(
  client: PoolClient,
  input: {
    containerId: string
    teamId: string
    cellId: string
    environmentId: string | null
    revision: number
  }
): Promise<void> {
  // Fence every queued or executing stage: a stale runner can no longer hand
  // off a context or activate a build for the removed preview container.
  await client.query(
    `update plane_git_deployments
        set status='CANCELED', error_code=coalesce(error_code,'PREVIEW_CLOSED'),
            finished_at=coalesce(finished_at,now()), updated_at=now()
      where target_type='app' and container_id=$1
        and status in ('QUEUED','CLONING','PACKING','UPLOADING')`,
    [input.containerId]
  )
  await client.query(
    `update plane_image_builds
        set status='CANCELED', cancel_requested_at=coalesce(cancel_requested_at,now()),
            error_code=coalesce(error_code,'PREVIEW_CLOSED'),
            finished_at=coalesce(finished_at,now()), updated_at=now()
      where container_id=$1 and status in ('QUEUED','PREPARING','BUILDING','PUSHING')`,
    [input.containerId]
  )
  await client.query(
    `update plane_containers
        set deleted_at=now(), status='DELETED', environment_id=null,
            build_environment=null, build_env_revision=null, updated_at=now()
      where container_id=$1 and deleted_at is null`,
    [input.containerId]
  )
  // Preview containers accept the ordinary app deploy-hook management routes
  // while they are live. Their teardown is still the target deletion, so the
  // bearer URLs die in the same transaction rather than surviving as orphans.
  await client.query(
    `update plane_deploy_hooks set revoked_at=now()
      where target_kind='app' and target_id=$1 and revoked_at is null`,
    [input.containerId]
  )
  await client.query('delete from plane_hostnames where container_id=$1', [input.containerId])
  await client.query('delete from plane_hostname_challenges where container_id=$1', [
    input.containerId,
  ])
  await client.query('delete from plane_container_secrets where container_id=$1', [
    input.containerId,
  ])
  const purged = (
    await client.query(
      `update plane_container_volumes
          set deleted_at=now(), purged_at=now()
        where container_id=$1 and purged_at is null
        returning volume_id`,
      [input.containerId]
    )
  ).rows as SqlRow[]
  await client.query(
    `insert into plane_container_deletions (team_id, cluster_id, container_id, revision)
     values ($1,$2,$3,$4)`,
    [input.teamId, input.cellId, input.containerId, input.revision]
  )
  for (const volume of purged) {
    await client.query(
      `insert into plane_container_deletions
         (team_id, cluster_id, container_id, volume_id, revision)
       values ($1,$2,$3,$4,$5)`,
      [input.teamId, input.cellId, input.containerId, text(volume.volume_id), input.revision]
    )
  }
  if (input.environmentId) {
    await client.query(
      `delete from plane_project_environments e
        where e.environment_id=$1
          and not exists (select 1 from plane_containers c where c.environment_id=$1)`,
      [input.environmentId]
    )
  }
}

/**
 * Remove a TEARDOWN_PENDING preview's Worker (and with it the hostname,
 * environment and queued jobs) and record its terminal status. Safe to retry:
 * a preview that is no longer pending is skipped.
 */
export async function teardownPreview(
  deps: PreviewTeardownDeps,
  previewId: string
): Promise<'TORN_DOWN' | 'SKIPPED'> {
  const found = await deps.pool.query(
    `select preview_id, worker_id, cell_id, team_id, worker_created, target_type,
            preview_container_id, hidden_environment_id
       from plane_git_previews where preview_id=$1 and status='TEARDOWN_PENDING'`,
    [previewId]
  )
  const row = found.rows[0] as SqlRow | undefined
  if (!row) return 'SKIPPED'
  const workerId = text(row.worker_id)
  const cellId = text(row.cell_id)
  if (text(row.target_type) === 'app') {
    await teardownAppPreviewContainer(deps, row)
  } else if (row.worker_created === true) {
    const exists = await deps.pool.query(
      'select 1 from plane_workers where id=$1 and cluster_id=$2',
      [workerId, cellId]
    )
    if (exists.rows.length) {
      try {
        await mutateCellAndPublish(
          deps,
          {
            cellId,
            cause: 'DELETE',
            target: { workerId, requestTeamId: text(row.team_id) },
            allocateRevisionFirst: true,
            beforeCellLock: async (client) => {
              await client.query('select pg_advisory_xact_lock(hashtext($1))', [
                `plane-env:${workerId}`,
              ])
            },
          },
          async (client, tx, revision) => {
            const locked = await client.query(
              'select id from plane_workers where id=$1 and cluster_id=$2 for update',
              [workerId, cellId]
            )
            if (!locked.rows.length) return
            if (revision === null)
              throw new Error('preview teardown requires a publication revision')
            await tx.deleteWorker(workerId, [], { revision, actorId: 'plane-previews' })
          }
        )
      } catch (error) {
        // A cell that never received a publication has no state row; nothing
        // was ever served, so the plain row delete is the whole teardown.
        if (!(error instanceof Error) || !/has no state row/.test(error.message)) throw error
        await deleteWorkerRowAndRevokeDeployHooks(deps.pool, workerId, cellId)
      }
      // Same post-commit metrics purge as the worker delete route: the
      // preview worker id is deterministic (pr-<n>--<worker>), so its
      // series would reattach to the next preview of the same number.
      try {
        if (deps.metrics) purgeWorkerMetrics(deps.metrics, cellId, workerId)
      } catch (error) {
        console.warn('preview worker metrics cleanup failed', {
          cell: cellId,
          worker: workerId,
          error,
        })
      }
    }
    // Purge even when the worker row is already gone: a retried teardown
    // after a crash between worker deletion and this step must still remove
    // leftover log rows; ensureQueued covers an older row already gone.
    try {
      await purgeQueuedWorkerLogs(deps, cellId, workerId, { ensureQueued: true })
    } catch (error) {
      console.warn('preview worker logs cleanup failed', {
        cell: cellId,
        worker: workerId,
        error,
      })
    }
  }
  await deps.pool.query(
    `update plane_git_previews
        set status=coalesce(teardown_status, 'DELETED'), access_token=null,
            closed_at=now(), updated_at=now()
      where preview_id=$1 and status='TEARDOWN_PENDING'`,
    [previewId]
  )
  return 'TORN_DOWN'
}

/** Best-effort teardown of several previews; failures are left for the sweeper. */
export async function teardownPreviews(
  deps: PreviewTeardownDeps,
  previewIds: readonly string[]
): Promise<{ tornDown: number; failed: number }> {
  let tornDown = 0
  let failed = 0
  for (const id of previewIds) {
    try {
      if ((await teardownPreview(deps, id)) === 'TORN_DOWN') tornDown++
    } catch (error) {
      failed++
      console.error(
        '[openflare-plane] preview teardown failed:',
        id,
        error instanceof Error ? error.message : 'unknown error'
      )
    }
  }
  return { tornDown, failed }
}

export type AppPreviewResumeOutcome = 'RESUMED' | 'UNCHANGED' | 'SKIPPED'

/**
 * Start the retained deployment of an idle-stopped app preview again. The
 * same deployment, hostname, image and volumes are kept; only the container
 * status and preview status move back to ACTIVE. The mutation and the signed
 * publication commit together, so the cell never sees the preview marked
 * awake without the matching desired state. A retained deployment that names
 * a registry credential is re-proved against the live credential before it
 * resumes; a narrowed or deleted credential leaves the preview stopped.
 *
 * Wake is idempotent: a preview that is already running stays running (and
 * its activity time is refreshed), a terminal or tearing-down preview is
 * skipped, and a preview without an active deployment has nothing to start.
 */
export async function resumeAppPreview(
  deps: PreviewTeardownDeps,
  previewId: string,
  opts: { bindingId?: string } = {}
): Promise<{ outcome: AppPreviewResumeOutcome; revision: number | null }> {
  const found = await deps.pool.query(
    `select preview_id, cell_id, team_id, preview_container_id
       from plane_git_previews
      where preview_id=$1 and target_type='app'
        ${opts.bindingId === undefined ? '' : 'and binding_id=$2'}`,
    opts.bindingId === undefined ? [previewId] : [previewId, opts.bindingId]
  )
  const row = found.rows[0] as SqlRow | undefined
  const containerId = nullableText(row?.preview_container_id)
  if (!row || !containerId) return { outcome: 'SKIPPED', revision: null }
  const cellId = text(row.cell_id)
  const teamId = text(row.team_id)
  const outcome = await mutateCellAndPublish(
    deps,
    {
      cellId,
      cause: 'CONTAINER_START',
      target: { workerId: containerId, requestTeamId: teamId },
      beforeCellLock: async (client) => {
        await client.query('select pg_advisory_xact_lock(hashtext($1))', [
          `plane-preview-container:${containerId}`,
        ])
      },
    },
    async (client) => {
      const preview = (
        await client.query('select * from plane_git_previews where preview_id=$1 for update', [
          previewId,
        ])
      ).rows[0] as SqlRow | undefined
      if (!preview || text(preview.target_type) !== 'app') return 'SKIPPED'
      if (
        text(preview.status) === 'TEARDOWN_PENDING' ||
        (PREVIEW_TERMINAL_STATUSES as readonly string[]).includes(text(preview.status))
      ) {
        return 'SKIPPED'
      }
      const container = (
        await client.query(
          `select c.status, c.active_deployment_id, d.spec
             from plane_containers c
             left join plane_container_deployments d
               on d.deployment_id=c.active_deployment_id
            where c.container_id=$1 and c.cluster_id=$2 and c.deleted_at is null
            for update of c`,
          [containerId, cellId]
        )
      ).rows[0] as SqlRow | undefined
      if (!container || container.active_deployment_id == null) return 'UNCHANGED'
      const wasStopped = text(container.status) === 'STOPPED'
      const wasIdle = text(preview.status) === 'IDLE_STOPPED'
      if (wasStopped || wasIdle) {
        // Resuming re-runs the retained deployment — re-prove its
        // registry credential scope against the live credential first.
        const spec = container.spec as ContainerSpec | null
        if (typeof spec?.imageCredentialRef === 'string' && spec.imageCredentialRef) {
          if (!deps.secrets)
            throw new OfControlError(
              500,
              'Registry credential scope cannot be rechecked without the secrets cipher',
              'OF_REGISTRY_CREDENTIAL_NOT_CONFIGURED'
            )
          await assertSpecCredentialScope({ secrets: deps.secrets }, client, teamId, spec)
        }
      }
      if (wasStopped) {
        await client.query(
          `update plane_containers set status='ACTIVE', updated_at=now() where container_id=$1`,
          [containerId]
        )
      }
      await client.query(
        `update plane_git_previews
            set status='ACTIVE', status_reason=null, last_activity_at=now(), updated_at=now()
          where preview_id=$1`,
        [previewId]
      )
      return wasStopped || wasIdle ? 'RESUMED' : 'UNCHANGED'
    }
  )
  return { outcome: outcome.result, revision: outcome.revision }
}

/** Best-effort wake of several app previews after a webhook commit. */
export async function wakeAppPreviews(
  deps: PreviewTeardownDeps,
  previewIds: readonly string[]
): Promise<{ resumed: number; failed: number }> {
  let resumed = 0
  let failed = 0
  for (const id of previewIds) {
    try {
      if ((await resumeAppPreview(deps, id)).outcome === 'RESUMED') resumed++
    } catch (error) {
      failed++
      console.error(
        '[openflare-plane] preview wake failed:',
        id,
        error instanceof Error ? error.message : 'unknown error'
      )
    }
  }
  return { resumed, failed }
}

/**
 * Stop app previews whose last accepted activity is older than their
 * configured idle period. The retained deployment keeps the preview record,
 * hostname, image and volumes; activity only flips the container to the
 * stopped desired state and the preview to IDLE_STOPPED.
 *
 * Candidates are selected cheaply, then re-read and re-checked under the
 * per-preview/container lock so a push or wake that committed first cannot be
 * overwritten by a stop decision based on a stale activity time.
 */
export async function stopIdleAppPreviews(
  deps: PreviewTeardownDeps,
  opts: { limit?: number } = {}
): Promise<{ stopped: number; failed: number }> {
  const candidates = await deps.pool.query(
    `select p.preview_id, p.cell_id, p.team_id, p.preview_container_id
       from plane_git_previews p
       join plane_git_preview_settings s on s.binding_id=p.binding_id
       join plane_containers c on c.container_id=p.preview_container_id
      where p.target_type='app' and p.status='ACTIVE'
        and s.enabled and s.idle_stop_after_seconds is not null
        and coalesce(p.last_activity_at, p.created_at)
              <= now() - make_interval(secs => s.idle_stop_after_seconds)
        and p.expires_at > now()
        and c.status='ACTIVE' and c.deleted_at is null
        and c.active_deployment_id is not null
        and exists (
          select 1 from plane_container_deployments d
           where d.deployment_id=c.active_deployment_id and d.status='ACTIVE'
        )
        and not exists (
          select 1 from plane_git_deployments gd
           where gd.target_type='app' and gd.container_id=c.container_id
             and gd.status in ('QUEUED','CLONING','PACKING','UPLOADING')
        )
        and not exists (
          select 1 from plane_image_builds ib
           where ib.container_id=c.container_id
             and ib.status in ('QUEUED','PREPARING','BUILDING','PUSHING')
        )
      order by coalesce(p.last_activity_at, p.created_at) asc
      limit $1`,
    [opts.limit ?? 50]
  )
  let stopped = 0
  let failed = 0
  for (const candidate of candidates.rows as SqlRow[]) {
    const previewId = text(candidate.preview_id)
    const candidateContainerId = nullableText(candidate.preview_container_id)
    try {
      if (!candidateContainerId) continue
      const result = await mutateCellAndPublish(
        deps,
        {
          cellId: text(candidate.cell_id),
          cause: 'CONTAINER_STOP',
          target: { workerId: candidateContainerId, requestTeamId: text(candidate.team_id) },
          beforeCellLock: async (client) => {
            await client.query('select pg_advisory_xact_lock(hashtext($1))', [
              `plane-preview-container:${candidateContainerId}`,
            ])
          },
        },
        async (client) => {
          const preview = (
            await client.query(
              `select p.*, s.enabled, s.idle_stop_after_seconds
                 from plane_git_previews p
                 left join plane_git_preview_settings s on s.binding_id=p.binding_id
                where p.preview_id=$1
                for update of p`,
              [previewId]
            )
          ).rows[0] as SqlRow | undefined
          const containerId = nullableText(preview?.preview_container_id)
          if (
            !preview ||
            text(preview.target_type) !== 'app' ||
            text(preview.status) !== 'ACTIVE' ||
            preview.enabled !== true ||
            preview.idle_stop_after_seconds == null ||
            containerId == null
          ) {
            return 'UNCHANGED'
          }
          const container = (
            await client.query(
              `select status, active_deployment_id
                 from plane_containers
                where container_id=$1 and cluster_id=$2 and deleted_at is null
                for update`,
              [containerId, text(preview.cell_id)]
            )
          ).rows[0] as SqlRow | undefined
          if (
            !container ||
            text(container.status) !== 'ACTIVE' ||
            !container.active_deployment_id
          ) {
            return 'UNCHANGED'
          }
          const stillIdle = (
            await client.query(
              `select coalesce(last_activity_at, created_at)
                      <= now() - make_interval(secs => $2)
                      and expires_at > now() as idle
                 from plane_git_previews where preview_id=$1`,
              [previewId, Number(preview.idle_stop_after_seconds)]
            )
          ).rows[0] as { idle: boolean } | undefined
          if (stillIdle?.idle !== true) return 'UNCHANGED'
          const pending = (
            await client.query(
              `select 1
                 from plane_git_deployments gd
                where gd.target_type='app' and gd.container_id=$1
                  and gd.status in ('QUEUED','CLONING','PACKING','UPLOADING')
                union all
               select 1 from plane_image_builds ib
                where ib.container_id=$1
                  and ib.status in ('QUEUED','PREPARING','BUILDING','PUSHING')
                limit 1`,
              [containerId]
            )
          ).rows.length
          if (pending) return 'UNCHANGED'
          await client.query(
            `update plane_containers set status='STOPPED', updated_at=now()
              where container_id=$1`,
            [containerId]
          )
          await client.query(
            `update plane_git_previews
                set status='IDLE_STOPPED', status_reason=null, updated_at=now()
              where preview_id=$1`,
            [previewId]
          )
          return 'STOPPED'
        }
      )
      if (result.result === 'STOPPED') stopped++
    } catch (error) {
      failed++
      console.error(
        '[openflare-plane] preview idle stop failed:',
        previewId,
        error instanceof Error ? error.message : 'unknown error'
      )
    }
  }
  return { stopped, failed }
}

/**
 * Orphan sweep: expire previews past their TTL, orphan those whose project
 * binding was deleted, delete those whose project disabled previews, then
 * retry every pending teardown. Terminal rows stay for history.
 */
export async function sweepPreviews(
  deps: PreviewTeardownDeps,
  opts: { limit?: number } = {}
): Promise<{ marked: number; idleStopped: number; tornDown: number; failed: number }> {
  const marked = await deps.pool.query(
    `update plane_git_previews p
        set status='TEARDOWN_PENDING', updated_at=now(),
            teardown_status = case
              when p.binding_id is null then 'ORPHANED'
              when p.expires_at <= now() then 'EXPIRED'
              when p.target_type='app' and not exists (
                select 1 from plane_git_repositories b
                 where b.binding_id=p.binding_id and b.status='ACTIVE'
              ) then 'ORPHANED'
              else 'DELETED' end
      where p.status in ${LIVE_SQL} and p.status<>'TEARDOWN_PENDING'
        and (p.binding_id is null
             or p.expires_at <= now()
             or (p.target_type='app' and not exists (
               select 1 from plane_git_repositories b
                where b.binding_id=p.binding_id and b.status='ACTIVE'))
             or not exists (select 1 from plane_git_preview_settings s
                             where s.binding_id=p.binding_id and s.enabled))`
  )
  // Idle stop runs after expiry/disablement marking, so a preview that is
  // both expired and idle is torn down instead of being parked first.
  const idle = await stopIdleAppPreviews(deps, { limit: opts.limit })
  const pending = await deps.pool.query(
    `select preview_id from plane_git_previews
      where status='TEARDOWN_PENDING' order by updated_at asc limit $1`,
    [opts.limit ?? 50]
  )
  const result = await teardownPreviews(
    deps,
    (pending.rows as SqlRow[]).map((r) => text(r.preview_id))
  )
  return {
    marked: marked.rowCount ?? 0,
    idleStopped: idle.stopped,
    tornDown: result.tornDown,
    failed: result.failed + idle.failed,
  }
}

export interface PreviewDto {
  previewId: string
  bindingId: string | null
  targetType: 'worker' | 'app'
  baseWorkerId: string | null
  baseContainerId: string | null
  baseContainerName: string | null
  previewContainerId: string | null
  previewContainerName: string | null
  portName: string | null
  teamId: string
  cellId: string
  provider: string
  prNumber: number
  isFork: boolean
  headBranch: string | null
  headSha: string
  approvedSha: string | null
  workerName: string | null
  hostname: string
  url: string
  accessMode: 'TOKEN' | 'PUBLIC'
  status: PreviewStatus
  statusReason: string | null
  lastDeploymentId: string | null
  expiresAt: string | null
  createdAt: string | null
  updatedAt: string | null
  closedAt: string | null
}

const iso = (value: unknown): string | null =>
  value == null ? null : new Date(String(value)).toISOString()

export function mapPreview(row: SqlRow): PreviewDto {
  const hostname = text(row.hostname)
  return {
    previewId: text(row.preview_id),
    bindingId: nullableText(row.binding_id),
    targetType: text(row.target_type) === 'app' ? 'app' : 'worker',
    baseWorkerId: nullableText(row.base_worker_id),
    baseContainerId: nullableText(row.base_container_id),
    baseContainerName: nullableText(row.base_container_name),
    previewContainerId: nullableText(row.preview_container_id),
    previewContainerName: nullableText(row.preview_container_name),
    portName: nullableText(row.port_name),
    teamId: text(row.team_id),
    cellId: text(row.cell_id),
    provider: text(row.provider),
    prNumber: Number(row.pr_number),
    isFork: row.is_fork === true,
    headBranch: nullableText(row.head_branch),
    headSha: text(row.head_sha),
    approvedSha: nullableText(row.approved_sha),
    workerName: nullableText(row.worker_name),
    hostname,
    url: `https://${hostname}/`,
    accessMode: text(row.access_mode) === 'PUBLIC' ? 'PUBLIC' : 'TOKEN',
    status: text(row.status) as PreviewStatus,
    statusReason: nullableText(row.status_reason),
    lastDeploymentId: nullableText(row.last_deployment_id),
    expiresAt: iso(row.expires_at),
    createdAt: iso(row.created_at),
    updatedAt: iso(row.updated_at),
    closedAt: iso(row.closed_at),
  }
}

/**
 * Live preview state of a worker, or null when the worker is not a preview.
 * Deploy-time enforcement uses this to refuse production-only features.
 */
export async function previewForWorker(
  client: Pool | PoolClient,
  workerId: string
): Promise<{ live: boolean; allowResourceBindings: boolean } | null> {
  const result = await client.query(
    `select p.status, coalesce(s.allow_resource_bindings, false) as allow
       from plane_git_previews p
       left join plane_git_preview_settings s on s.binding_id=p.binding_id
      where p.worker_id=$1
      order by (p.status in ${LIVE_SQL}) desc, p.created_at desc
      limit 1`,
    [workerId]
  )
  const row = result.rows[0] as SqlRow | undefined
  if (!row) return null
  return {
    live: (PREVIEW_DEPLOYABLE_STATUSES as readonly string[]).includes(text(row.status)),
    allowResourceBindings: row.allow === true,
  }
}

/**
 * Binding types a preview Worker may always carry: configuration that comes
 * from the preview itself (vars, preview secrets, its own assets and Durable
 * Objects) or that touches no shared state. Everything else (KV, R2, D1,
 * queues, service bindings, email, ...) could reach production data and needs
 * the project's explicit `allowResourceBindings` opt-in.
 */
export const PREVIEW_SAFE_BINDING_TYPES: ReadonlySet<string> = new Set([
  'VAR',
  'SECRET',
  'ASSETS',
  'DO',
  'RATELIMIT',
  'WORKER_LOADER',
  'UNSAFE_EVAL',
])

/** Artifact binding families the resolver may translate for a preview. */
export const PREVIEW_SAFE_RESOLVE_FAMILIES: ReadonlySet<string> = new Set([
  'ratelimit',
  'workerLoaders',
  'unsafeEvals',
  'versionMetadata',
])

export interface PreviewDeployPolicy {
  live: boolean
  allowResourceBindings: boolean
}

function previewDenied(message: string): never {
  throw new OfControlError(409, message, 'OF_PREVIEW_BINDING_DENIED')
}

const nonEmpty = (value: unknown): boolean =>
  Array.isArray(value)
    ? value.length > 0
    : value !== null && typeof value === 'object' && Object.keys(value).length > 0

/**
 * Deploy-time gate for a preview Worker version. Crons, queue/tail consumers
 * and containers are refused outright (a preview must not consume production
 * work or schedule jobs); resource bindings need the project opt-in; a Durable
 * Object binding may only point at the preview's own classes.
 */
export function assertPreviewVersionAllowed(
  policy: PreviewDeployPolicy | null,
  workerId: string,
  version: {
    bindings: readonly { type: string; name: string; resourceId?: unknown }[]
    crons?: readonly unknown[]
    queueConsumers?: readonly unknown[]
    tailConsumers?: readonly unknown[]
    streamingTailConsumers?: readonly unknown[]
    containers?: readonly unknown[]
  }
): void {
  if (!policy) return
  if (!policy.live) previewDenied('preview has been closed; refusing to deploy')
  if (nonEmpty(version.crons)) previewDenied('preview deployments cannot declare cron triggers')
  if (nonEmpty(version.queueConsumers) || nonEmpty(version.tailConsumers)) {
    previewDenied('preview deployments cannot consume queues or tail other Workers')
  }
  if (nonEmpty(version.streamingTailConsumers)) {
    previewDenied('preview deployments cannot consume queues or tail other Workers')
  }
  if (nonEmpty(version.containers)) previewDenied('preview deployments cannot run containers')
  for (const binding of version.bindings) {
    if (binding.type === 'DO') {
      const target = typeof binding.resourceId === 'string' ? binding.resourceId : ''
      const sep = target.lastIndexOf(':')
      if (sep <= 0 || target.slice(0, sep) !== workerId) {
        previewDenied(
          `preview Durable Object binding ${binding.name} must reference the preview's own classes`
        )
      }
      continue
    }
    if (PREVIEW_SAFE_BINDING_TYPES.has(binding.type) || policy.allowResourceBindings) continue
    previewDenied(
      `preview deployments cannot bind ${binding.type} resources (${binding.name}); enable allowResourceBindings in the project's preview settings to opt in`
    )
  }
}

/** Resolve-time gate: refuse before any named resource is looked up or created. */
export function assertPreviewResolveAllowed(
  policy: PreviewDeployPolicy | null,
  body: {
    bindings: Record<string, unknown>
    queueConsumers: readonly unknown[]
    tailConsumers: readonly unknown[]
    streamingTailConsumers: readonly unknown[]
  }
): void {
  if (!policy) return
  if (!policy.live) previewDenied('preview has been closed; refusing to resolve resources')
  if (
    nonEmpty(body.queueConsumers) ||
    nonEmpty(body.tailConsumers) ||
    nonEmpty(body.streamingTailConsumers)
  ) {
    previewDenied('preview deployments cannot consume queues or tail other Workers')
  }
  if (policy.allowResourceBindings) return
  for (const [family, value] of Object.entries(body.bindings)) {
    if (PREVIEW_SAFE_RESOLVE_FAMILIES.has(family) || !nonEmpty(value)) continue
    previewDenied(
      `preview deployments cannot bind '${family}' resources; enable allowResourceBindings in the project's preview settings to opt in`
    )
  }
}

/** Binding row joined with its preview settings, as `upsertPreview` expects. */
export const PREVIEW_BINDING_SELECT = `select b.*, ${PREVIEW_SETTINGS_COLUMNS}
    from plane_git_repositories b
    left join plane_git_preview_settings s on s.binding_id=b.binding_id`

/**
 * Maintainer action from the console/API: approve (fork) or retry (blocked)
 * the exact head commit the caller saw. A head that moved since is refused so
 * an approval can never cover code nobody looked at.
 */
export async function approvePreview(
  client: PoolClient,
  deps: PreviewDeps,
  input: { bindingId: string; previewId: string; headSha: string; actor: string | null }
): Promise<PreviewStep> {
  const binding = (
    await client.query(`${PREVIEW_BINDING_SELECT} where b.binding_id=$1`, [input.bindingId])
  ).rows[0] as SqlRow | undefined
  if (!binding) {
    throw new OfControlError(404, 'Git repository binding not found', 'OF_GIT_BINDING_NOT_FOUND')
  }
  if (binding.preview_enabled !== true || text(binding.status) !== 'ACTIVE') {
    throw new OfControlError(409, 'Previews are disabled for this project', 'OF_PREVIEW_DISABLED')
  }
  const readPreview = async () =>
    (
      await client.query('select * from plane_git_previews where preview_id=$1 and binding_id=$2', [
        input.previewId,
        input.bindingId,
      ])
    ).rows[0] as SqlRow | undefined
  const found = await readPreview()
  if (!found) throw new OfControlError(404, 'Preview not found', 'OF_PREVIEW_NOT_FOUND')
  // Serialize with webhook deliveries for the same pull request, then re-read
  // so a concurrent push cannot slip between the head check and the build.
  await lockPreviewKey(client, `plane-preview:${input.bindingId}:${Number(found.pr_number)}`)
  const preview = await readPreview()
  if (!preview) throw new OfControlError(404, 'Preview not found', 'OF_PREVIEW_NOT_FOUND')
  const status = text(preview.status)
  if (!['AWAITING_APPROVAL', 'BLOCKED', 'QUOTA_BLOCKED'].includes(status)) {
    throw new OfControlError(
      409,
      `Preview is ${status}; only waiting or blocked previews can be approved`,
      'OF_PREVIEW_INVALID_STATE'
    )
  }
  if (text(preview.head_sha) !== input.headSha) {
    throw new OfControlError(
      409,
      'The pull request head changed; review the new commit before approving',
      'OF_PREVIEW_HEAD_CHANGED'
    )
  }
  const isFork = preview.is_fork === true
  const facts: PullRequestFacts = {
    provider: text(preview.provider) as GitProviderId,
    number: Number(preview.pr_number),
    headSha: input.headSha,
    headBranch: nullableText(preview.head_branch),
    isFork,
    deliveryId: `preview-approve:${newGitResourceId('pa')}`,
    actorLogin: input.actor ? input.actor.slice(0, 255) : null,
    approveSha: isFork ? input.headSha : null,
  }
  return text(binding.target_type) === 'app'
    ? upsertAppPreview(client, deps, binding, facts)
    : upsertPreview(client, deps, binding, facts)
}
