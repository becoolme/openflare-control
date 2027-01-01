import type { PoolClient } from 'pg'
import { OfControlError } from 'openflare-control'

/** The quota row default in schema.sql. Teams created through the API always
 * get a row; a legacy team without one keeps the same default cap. */
export const DEFAULT_WORKERS_MAX = 100

export const TEAM_WORKER_QUOTA_CODE = 'OF_TEAM_QUOTA_WORKERS'

export interface TeamWorkerQuota {
  /** `null` means unlimited. */
  max: number | null
  used: number
}

/**
 * Serialize every Worker creation for one team on the same transaction-scoped
 * advisory lock, so a concurrent create cannot both observe an unused slot.
 * The caller must already be inside a transaction and must keep using the same
 * client for the count and the insert.
 */
export async function lockTeamWorkerQuota(client: PoolClient, teamId: string): Promise<void> {
  await client.query('select pg_advisory_xact_lock(hashtextextended($1, 0))', [
    `plane-worker-team:${teamId}`,
  ])
}

/**
 * Read the team's Worker quota and current catalog size. Platform-managed
 * `sys-` Workers are ordinary rows in the same catalog, so they count just as
 * they do in team usage.
 */
export async function readTeamWorkerQuota(
  client: PoolClient,
  teamId: string
): Promise<TeamWorkerQuota> {
  const { rows } = await client.query(
    `select q.team_id is not null as configured, q.workers_max,
            (select count(*)::int from plane_workers w where w.team_id=$1)::int as used
       from (select $1::text as team_id) t
       left join plane_team_quotas q on q.team_id=t.team_id`,
    [teamId]
  )
  const row = rows[0] as
    { configured: boolean; workers_max: number | string | null; used: number | string } | undefined
  if (!row) return { max: DEFAULT_WORKERS_MAX, used: 0 }
  return {
    max: !row.configured
      ? DEFAULT_WORKERS_MAX
      : row.workers_max === null
        ? null
        : Number(row.workers_max),
    used: Number(row.used),
  }
}

/**
 * Refuse a Worker insert that would exceed the team's `workersMax`. The caller
 * holds the team lock and must skip this check when the Worker already exists,
 * so an idempotent retry never looks like a new placement.
 */
export async function assertTeamWorkerQuota(
  client: PoolClient,
  teamId: string
): Promise<TeamWorkerQuota> {
  const quota = await readTeamWorkerQuota(client, teamId)
  if (quota.max !== null && quota.used >= quota.max) {
    throw new OfControlError(
      409,
      `Team worker quota reached (${quota.used}/${quota.max})`,
      TEAM_WORKER_QUOTA_CODE
    )
  }
  return quota
}
