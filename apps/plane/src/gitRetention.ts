/**
 * Retention for Git-triggered deployment history and webhook delivery receipts.
 *
 *   PLANE_GIT_DEPLOYMENT_KEEP=50                 # newest terminal jobs per worker or app target
 *   PLANE_GIT_DEPLOYMENT_RETENTION_DAYS=30       # older terminal jobs beyond keep
 *   PLANE_GIT_WEBHOOK_RETENTION_DAYS=30          # receipts (redelivery dedupe)
 *   PLANE_GIT_WEBHOOK_IGNORED_RETENTION_DAYS=7   # ignored/deduplicated receipts
 *
 * Deployment events and stage logs cascade from the deployment row, so
 * deleting one old job also removes its event history and build output.
 * In-flight jobs (QUEUED through VERIFYING) are never deleted by this sweep;
 * they are reconciled by the lease/requeue path instead.
 */
import type { Pool } from 'pg'
import { TERMINAL_GIT_DEPLOYMENT_STATUSES } from './gitDeploymentModel.js'
import {
  deleteBatched,
  type BatchedDeleteOptions,
  type BatchedDeleteResult,
} from './retentionBatch.js'

const TERMINAL_DEPLOYMENT_STATUSES = TERMINAL_GIT_DEPLOYMENT_STATUSES.map(
  (status) => `'${status}'`
).join(',')
const IGNORED_WEBHOOK_OUTCOMES =
  "'DEDUPLICATED','IGNORED_EVENT','IGNORED_REF','IGNORED_DELETION','IGNORED_REPOSITORY','IGNORED_BRANCH'"

export interface GitRetentionConfig {
  deploymentKeep: number
  deploymentRetentionDays: number
  webhookRetentionDays: number
  webhookIgnoredRetentionDays: number
}

export interface GitRetentionReport {
  gitDeploymentsDeleted: number
  gitWebhookDeliveriesDeleted: number
  gitDeploymentsTruncated: boolean
  gitWebhookDeliveriesTruncated: boolean
}

/**
 * Keep the newest `deploymentKeep` terminal jobs for each deployment target,
 * plus every terminal job newer than `deploymentRetentionDays`. Worker targets
 * rank by their worker id and app targets by their container id; app rows have
 * a NULL worker id, so partitioning by the worker alone would merge every app
 * into one keep window. In-flight jobs are never deletion candidates and do
 * not consume target-local keep slots. Both bounds are independent: `keep`
 * protects the recent history the UI pages through, and the age bound keeps a
 * quiet target from retaining years of jobs. A zero bound disables that
 * dimension.
 */
export async function pruneGitDeployments(
  pool: Pool,
  cfg: { keepPerWorker: number; retentionDays: number },
  opts: BatchedDeleteOptions = {}
): Promise<BatchedDeleteResult> {
  if (cfg.keepPerWorker <= 0 && cfg.retentionDays <= 0) {
    return { deleted: 0, truncated: false }
  }
  return deleteBatched(
    pool,
    (limit) => ({
      text: `delete from plane_git_deployments d
        where d.deployment_id in (
          select deployment_id from (
            select d.deployment_id, d.created_at,
                   row_number() over (
                     partition by d.target_type, d.worker_id, d.container_id
                     order by d.created_at desc, d.deployment_id desc
                   ) as rn
              from plane_git_deployments d
             where d.status in (${TERMINAL_DEPLOYMENT_STATUSES})
          ) ranked
           where ($1::int = 0 or ranked.rn > $1)
             and ($2::int = 0 or ranked.created_at < now() - ($2::int * interval '1 day'))
           order by ranked.created_at, ranked.deployment_id
           limit $3
        )`,
      values: [cfg.keepPerWorker, cfg.retentionDays, limit],
    }),
    opts
  )
}

/**
 * Delivery ids are redelivery idempotency keys. Ignored events carry no deploy
 * value, so they leave after a short window; a receipt that produced or
 * deduplicated runner work is kept long enough to explain recent history.
 */
export async function pruneGitWebhookDeliveries(
  pool: Pool,
  cfg: { retentionDays: number; ignoredRetentionDays: number },
  opts: BatchedDeleteOptions = {}
): Promise<BatchedDeleteResult> {
  let deleted = 0
  let truncated = false
  if (cfg.ignoredRetentionDays > 0) {
    const ignored = await deleteBatched(
      pool,
      (limit) => ({
        text: `delete from plane_git_webhook_deliveries
          where delivery_id in (
            select delivery_id from plane_git_webhook_deliveries
             where outcome in (${IGNORED_WEBHOOK_OUTCOMES})
               and received_at < now() - ($1::int * interval '1 day')
             order by received_at
             limit $2
          )`,
        values: [cfg.ignoredRetentionDays, limit],
      }),
      opts
    )
    deleted += ignored.deleted
    truncated ||= ignored.truncated
  }
  if (cfg.retentionDays > 0) {
    const rest = await deleteBatched(
      pool,
      (limit) => ({
        text: `delete from plane_git_webhook_deliveries
          where delivery_id in (
            select delivery_id from plane_git_webhook_deliveries
             where received_at < now() - ($1::int * interval '1 day')
             order by received_at
             limit $2
          )`,
        values: [cfg.retentionDays, limit],
      }),
      opts
    )
    deleted += rest.deleted
    truncated ||= rest.truncated
  }
  return { deleted, truncated }
}

export async function pruneGitHistory(
  pool: Pool,
  cfg: GitRetentionConfig,
  opts: BatchedDeleteOptions = {}
): Promise<GitRetentionReport> {
  const deployments = await pruneGitDeployments(
    pool,
    { keepPerWorker: cfg.deploymentKeep, retentionDays: cfg.deploymentRetentionDays },
    opts
  )
  const webhooks = await pruneGitWebhookDeliveries(
    pool,
    {
      retentionDays: cfg.webhookRetentionDays,
      ignoredRetentionDays: cfg.webhookIgnoredRetentionDays,
    },
    opts
  )
  return {
    gitDeploymentsDeleted: deployments.deleted,
    gitWebhookDeliveriesDeleted: webhooks.deleted,
    gitDeploymentsTruncated: deployments.truncated,
    gitWebhookDeliveriesTruncated: webhooks.truncated,
  }
}
