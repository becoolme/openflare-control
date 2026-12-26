/**
 * Plane event log helpers (GET /api/v1/watch).
 *
 * `plane_events` is append-only and written in the same transaction as the
 * state change it describes. `appendPlaneEvent` therefore takes the caller's
 * existing transaction client and issues exactly one INSERT; it never opens a
 * connection or queues work after commit. Cell operation events are emitted
 * by database triggers on the two op tables for the same guarantee.
 *
 * A deferred constraint trigger assigns each row's `commit_seq` at commit
 * time, under a transaction-scoped advisory lock, so `commit_seq` and Watch
 * cursors order events by commit order rather than by INSERT allocation.
 */
import type { Pool, PoolClient } from 'pg'
import { resolveBatchedDeleteOptions, type BatchedDeleteResult } from './retentionBatch.js'
import { sqlFragment } from './sqlFragment.js'

export const PLANE_EVENT_KINDS = [
  'cell.status.changed',
  'cell.capabilities.changed',
  'publication.created',
  'publication.acked',
  'cell_op.state_changed',
  'd1_op.state_changed',
] as const
export type PlaneEventKind = (typeof PLANE_EVENT_KINDS)[number]

export const PLANE_EVENT_RETENTION_HOURS = 24
export const PLANE_EVENT_RETENTION_MAX_ROWS = 1_000_000

export interface PlaneEventInput {
  kind: PlaneEventKind | string
  resourceKind: string
  resourceId: string
  teamId?: string | null
  payload?: unknown
}

export type PlaneEventQueryable = Pick<PoolClient, 'query'>

/** Append one event using the caller's transaction client (one INSERT). */
export async function appendPlaneEvent(
  client: PlaneEventQueryable,
  event: PlaneEventInput
): Promise<void> {
  await client.query(
    `insert into plane_events (kind, resource_kind, resource_id, team_id, payload)
     values ($1,$2,$3,$4,$5::jsonb)`,
    [
      event.kind,
      event.resourceKind,
      event.resourceId,
      event.teamId ?? null,
      JSON.stringify(event.payload ?? {}),
    ]
  )
}

export interface PlaneEventRow {
  seq: string | number
  kind: string
  resource_kind: string
  resource_id: string
  team_id: string | null
  payload: unknown
  created_at: Date | string
}

export function mapPlaneEvent(row: PlaneEventRow) {
  return {
    seq: Number(row.seq),
    kind: String(row.kind),
    resourceKind: String(row.resource_kind),
    resourceId: String(row.resource_id),
    teamId: row.team_id ?? null,
    payload: row.payload ?? {},
    createdAt:
      row.created_at instanceof Date
        ? row.created_at.toISOString()
        : new Date(String(row.created_at)).toISOString(),
  }
}

export interface PlaneEventHead {
  /** Highest committed commit_seq that has ever been retained (the cursor to
   * hand clients when they must relist or start watching from the current
   * head). */
  head: number
  /** Lowest commit_seq that is not known to be deleted; cursors below
   * `floor - 1` miss at least one event. */
  floor: number
}

export async function readPlaneEventHead(pool: Pick<Pool, 'query'>): Promise<PlaneEventHead> {
  const { rows } = await pool.query<{
    floor_seq: string | number | null
    max_seq: string | number | null
  }>(
    `select (select floor_seq from plane_event_retention where id=true) as floor_seq,
            (select max(commit_seq) from plane_events) as max_seq`
  )
  const floor = Math.max(1, Number(rows[0]?.floor_seq ?? 1))
  const maxSeq = Number(rows[0]?.max_seq ?? 0)
  return { head: Math.max(maxSeq, floor - 1), floor }
}

export interface PrunePlaneEventsOptions {
  /** Rows older than this many hours are deleted. Default 24. */
  maxAgeHours?: number
  /** Keep at most this many newest rows. Default 1,000,000. */
  maxRows?: number
  batchSize?: number
  budgetMs?: number
  now?: () => number
}

async function pruneEventBatch(
  pool: Pool,
  query: { text: string; values: unknown[] }
): Promise<number> {
  const client = await pool.connect()
  try {
    await client.query('begin')
    await client.query("select set_config('openflare.events_prune', 'on', true)")
    const res = await client.query<{ deleted: number | string }>(
      `with removed as (
         ${sqlFragment(query.text)} returning commit_seq
       ), summary as (
         select coalesce(max(commit_seq), 0) as max_seq, count(*)::int as deleted from removed
       ), advance as (
         insert into plane_event_retention (id, floor_seq, updated_at)
         select true, max_seq + 1, now() from summary where max_seq > 0
         on conflict (id) do update set
           floor_seq = greatest(plane_event_retention.floor_seq, excluded.floor_seq),
           updated_at = now()
         returning id
       )
       select deleted from summary`,
      query.values
    )
    await client.query('commit')
    return Number(res.rows[0]?.deleted ?? 0)
  } catch (error) {
    await client.query('rollback').catch(() => undefined)
    throw error
  } finally {
    client.release()
  }
}

async function prunePlaneEventsLoop(
  pool: Pool,
  build: (limit: number) => { text: string; values: unknown[] },
  opts: PrunePlaneEventsOptions & { deadline?: number; now: () => number; batchSize: number }
): Promise<BatchedDeleteResult> {
  let deleted = 0
  for (;;) {
    const count = await pruneEventBatch(pool, build(opts.batchSize))
    deleted += count
    if (count < opts.batchSize) return { deleted, truncated: false }
    if (opts.now() >= (opts.deadline ?? Number.POSITIVE_INFINITY)) {
      return { deleted, truncated: true }
    }
  }
}

/**
 * Delete events past 24 hours or beyond the newest 1,000,000 rows, whichever
 * keeps fewer rows, and advance the retention floor in each delete
 * transaction. Batched under the shared retention time budget.
 */
export async function prunePlaneEvents(
  pool: Pool,
  opts: PrunePlaneEventsOptions = {}
): Promise<BatchedDeleteResult> {
  const maxAgeHours = opts.maxAgeHours ?? PLANE_EVENT_RETENTION_HOURS
  const maxRows = opts.maxRows ?? PLANE_EVENT_RETENTION_MAX_ROWS
  const resolved = resolveBatchedDeleteOptions(opts)
  const loopOpts = {
    ...opts,
    now: resolved.now,
    batchSize: resolved.batchSize,
    deadline: resolved.deadline,
  }
  const age = await prunePlaneEventsLoop(
    pool,
    (limit) => ({
      text: `delete from plane_events where commit_seq in (
               select commit_seq from plane_events
                where created_at < now() - ($1::double precision * interval '1 hour')
                order by commit_seq limit $2
             )`,
      values: [maxAgeHours, limit],
    }),
    loopOpts
  )
  let deleted = age.deleted
  let truncated = age.truncated
  if (!truncated) {
    const { rows } = await pool.query<{ max_seq: string | number | null }>(
      'select max(commit_seq) as max_seq from plane_events'
    )
    const maxSeq = Number(rows[0]?.max_seq ?? 0)
    const cutoff = maxSeq - maxRows
    if (cutoff > 0) {
      const rowsResult = await prunePlaneEventsLoop(
        pool,
        (limit) => ({
          text: `delete from plane_events where commit_seq in (
                   select commit_seq from plane_events
                    where commit_seq <= $1
                    order by commit_seq limit $2
                 )`,
          values: [cutoff, limit],
        }),
        loopOpts
      )
      deleted += rowsResult.deleted
      truncated = rowsResult.truncated
    }
  }
  return { deleted, truncated }
}
