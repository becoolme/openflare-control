/**
 * Pull/merge request preview deployments.
 *
 * A preview is a separate, plane-owned Worker (`pr-<n>--<worker>`) in the same
 * team and cell as the bound production Worker. It is built from the pull
 * request head through the ordinary git deployment queue, served on
 * `pr-<n>--<worker>.<preview zone>`, and removed when the request closes, the
 * preview expires, previews are disabled, or the project is deleted.
 *
 * Security invariants (pinned by the release security gate):
 * - Previews are opt-in per binding (`plane_git_preview_settings.enabled`).
 * - A fork pull request never builds automatically: a maintainer must approve
 *   the exact head commit (console/API) or add the configured approval label.
 *   Approval is pinned to one head SHA; a later push needs a new approval.
 * - A preview never inherits production configuration: the build environment
 *   is null and the runtime receives only the preview environment explicitly
 *   configured for previews. Resource bindings are refused at deploy time
 *   unless the project opted in.
 * - Preview hostnames are claimed MANAGED/VERIFIED through the shared
 *   hostname machinery (tombstones and release cooldown apply), and the
 *   `pr-<n>--` label shape is reserved so users can never claim it.
 */
import { createHash, randomBytes } from 'node:crypto'
import type { Pool, PoolClient } from 'pg'
import { OfControlError, type SnapshotSigningContext } from 'openflare-control'
import { readBuildEnvironment } from './gitBuildEnvironment.js'
import {
  enqueueWorkerDeployment,
  isValidGitBranch,
  newGitResourceId,
  type GitWebhookOutcome,
  type GitWebhookPreviewHandler,
} from './gitDeployments.js'
import { enqueueGitCommitStatus, previewCommitStatus } from './gitCommitStatuses.js'
import type { GitProviderId, GitWebhookEvent } from './gitProviders/types.js'
import { claimHostname, validateManagedHostname } from './hostnames.js'
import { mutateCellAndPublish } from './publish.js'
import type { SecretsCipher } from './secretsCipher.js'
import { lockTeamWorkerQuota, readTeamWorkerQuota } from './teamQuotas.js'

export const PREVIEW_LIVE_STATUSES = [
  'AWAITING_APPROVAL',
  'QUOTA_BLOCKED',
  'BLOCKED',
  'ACTIVE',
  'IDLE_STOPPED',
  'TEARDOWN_PENDING',
] as const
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

/** Worker-name / hostname-label shape reserved for previews. */
export const PREVIEW_LABEL = /^pr-[0-9]+--/

export const isPreviewWorkerName = (name: string): boolean => PREVIEW_LABEL.test(name)

/** Query parameter, cookie and header the edge accepts for protected previews. */
export const PREVIEW_TOKEN_PARAM = 'openflare_preview_token'

/** SQL list literal of the live statuses (constant, never user input). */
export const PREVIEW_LIVE_SQL = `('${PREVIEW_LIVE_STATUSES.join("','")}')`
const LIVE_SQL = PREVIEW_LIVE_SQL
const HEX40 = /^[0-9a-f]{40}$/

type SqlRow = Record<string, unknown>
const text = (value: unknown): string => (value == null ? '' : String(value))
const nullableText = (value: unknown): string | null => (value == null ? null : String(value))

/**
 * `pr-<n>--<worker>` bounded to one 63-byte DNS label. A long name keeps a
 * prefix of the worker name plus an 8-hex digest of the full name, so two
 * workers sharing a long prefix never collide.
 */
export function previewWorkerName(prNumber: number, workerName: string): string {
  const full = `pr-${prNumber}--${workerName}`
  if (full.length <= 63) return full
  const digest = createHash('sha256').update(workerName).digest('hex').slice(0, 8)
  const room = 63 - `pr-${prNumber}--`.length - 1 - digest.length
  const prefix = workerName.slice(0, Math.max(0, room)).replace(/-+$/, '')
  return `pr-${prNumber}--${prefix ? `${prefix}-` : ''}${digest}`
}

/** The provider ref that always points at the pull request head. */
export function previewRef(provider: GitProviderId, prNumber: number): string {
  return provider === 'gitlab'
    ? `refs/merge-requests/${prNumber}/head`
    : `refs/pull/${prNumber}/head`
}

export const previewTokenSha256 = (token: string): string =>
  createHash('sha256').update(token).digest('hex')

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
}

interface PreviewStep {
  outcome: GitWebhookOutcome
  previewId: string | null
  deploymentId: string | null
  supersededIds: string[]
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
    `select b.*, s.enabled as preview_enabled, s.ttl_seconds, s.approval_label,
            s.access_mode, s.environment as preview_environment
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
        and b.target_type='worker'
        and coalesce(i.status, gc.status)='ACTIVE'
        and ($6::text is null or b.branch=$6)
      order by b.worker_id asc`,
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
          token ? deps.secrets.encrypt(token) : null,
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
  // every live preview that already owns a Worker.
  await lockPreviewKey(client, `plane-preview-team:${target.teamId}`)
  const quota = (
    await client.query(
      `select coalesce((select previews_max from plane_team_quotas where team_id=$1), $2)::int as max,
              (select count(*) from plane_git_previews
                where team_id=$1 and worker_created and status in ${LIVE_SQL})::int as used`,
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
      nullableText(binding.preview_environment)
    )
    for (const item of environment) {
      await client.query(
        `insert into plane_secrets (worker_id, key, value) values ($1,$2,$3)
         on conflict (worker_id, key) do update set value=excluded.value`,
        [target.workerId, item.name, deps.secrets.encrypt(item.value)]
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
        }
      }

      const steps: PreviewStep[] = []
      for (const binding of bindings) {
        let approveSha: string | null = null
        if (pr.kind === 'label') {
          const label = nullableText(binding.approval_label)
          // A label approves a fork build only when it is the configured
          // approval label and this event added it. Same-repository pull
          // requests already build on open/synchronize.
          if (!pr.isFork || !label || !pr.addedLabels.includes(label)) {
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
        steps.push(
          await upsertPreview(client, deps, binding, {
            provider: event.provider,
            number: pr.number,
            headSha,
            headBranch: pr.headBranch,
            isFork: pr.isFork,
            deliveryId: event.deliveryId,
            actorLogin: event.actorLogin ?? null,
            approveSha,
          })
        )
      }
      return {
        outcome: strongest(steps.map((s) => s.outcome)),
        bindingId: text(bindings[0]!.binding_id),
        deploymentIds: steps.flatMap((s) => (s.deploymentId ? [s.deploymentId] : [])),
        supersededDeploymentIds: steps.flatMap((s) => s.supersededIds),
        teardownIds: [],
      }
    },
  }
}

export interface PreviewTeardownDeps {
  pool: Pool
  signing?: SnapshotSigningContext | null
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
    `select preview_id, worker_id, cell_id, team_id, worker_created
       from plane_git_previews where preview_id=$1 and status='TEARDOWN_PENDING'`,
    [previewId]
  )
  const row = found.rows[0] as SqlRow | undefined
  if (!row) return 'SKIPPED'
  const workerId = text(row.worker_id)
  const cellId = text(row.cell_id)
  if (row.worker_created === true) {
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
        await deps.pool.query('delete from plane_workers where id=$1 and cluster_id=$2', [
          workerId,
          cellId,
        ])
      }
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

/**
 * Orphan sweep: expire previews past their TTL, orphan those whose project
 * binding was deleted, delete those whose project disabled previews, then
 * retry every pending teardown. Terminal rows stay for history.
 */
export async function sweepPreviews(
  deps: PreviewTeardownDeps,
  opts: { limit?: number } = {}
): Promise<{ marked: number; tornDown: number; failed: number }> {
  const marked = await deps.pool.query(
    `update plane_git_previews p
        set status='TEARDOWN_PENDING', updated_at=now(),
            teardown_status = case
              when p.binding_id is null then 'ORPHANED'
              when p.expires_at <= now() then 'EXPIRED'
              else 'DELETED' end
      where p.status in ${LIVE_SQL} and p.status<>'TEARDOWN_PENDING'
        and (p.binding_id is null
             or p.expires_at <= now()
             or not exists (select 1 from plane_git_preview_settings s
                             where s.binding_id=p.binding_id and s.enabled))`
  )
  const pending = await deps.pool.query(
    `select preview_id from plane_git_previews
      where status='TEARDOWN_PENDING' order by updated_at asc limit $1`,
    [opts.limit ?? 50]
  )
  const result = await teardownPreviews(
    deps,
    (pending.rows as SqlRow[]).map((r) => text(r.preview_id))
  )
  return { marked: marked.rowCount ?? 0, ...result }
}

export interface PreviewDto {
  previewId: string
  bindingId: string | null
  baseWorkerId: string
  teamId: string
  cellId: string
  provider: string
  prNumber: number
  isFork: boolean
  headBranch: string | null
  headSha: string
  approvedSha: string | null
  workerName: string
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
    baseWorkerId: text(row.base_worker_id),
    teamId: text(row.team_id),
    cellId: text(row.cell_id),
    provider: text(row.provider),
    prNumber: Number(row.pr_number),
    isFork: row.is_fork === true,
    headBranch: nullableText(row.head_branch),
    headSha: text(row.head_sha),
    approvedSha: nullableText(row.approved_sha),
    workerName: text(row.worker_name),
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
    live: (PREVIEW_LIVE_STATUSES as readonly string[]).includes(text(row.status)),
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
export const PREVIEW_BINDING_SELECT = `select b.*, s.enabled as preview_enabled, s.ttl_seconds, s.approval_label,
         s.access_mode, s.environment as preview_environment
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
  return upsertPreview(client, deps, binding, {
    provider: text(preview.provider) as GitProviderId,
    number: Number(preview.pr_number),
    headSha: input.headSha,
    headBranch: nullableText(preview.head_branch),
    isFork,
    deliveryId: `preview-approve:${newGitResourceId('pa')}`,
    actorLogin: input.actor ? input.actor.slice(0, 255) : null,
    approveSha: isFork ? input.headSha : null,
  })
}
