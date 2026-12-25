import { Hono, type Context } from 'hono'
import { randomUUID } from 'node:crypto'
import { OfControlError, isOfCellTrainVersion } from 'openflare-control'
import { mergeNodeUpdaterCapability } from '../nodeUpdaterCapability.js'
import { withAdvisoryLocks } from '../admin/context.js'
import {
  DEFAULT_BROWSER_RUN_ARTIFACT_MAX_BYTES,
  browserRunArtifactRef,
} from '../browserRunArtifacts.js'
import { browserRunPayloadForCell } from '../browserRunPayload.js'
import { secretContexts } from '../secretContexts.js'
import { normalizeQueueDropAck } from './queueDropAck.js'
import { readJson } from '../requestJson.js'
import { DEFAULT_D1_TRANSFER_MAX_BYTES, d1TransferExportRef } from '../d1TransferArtifacts.js'
import { DO_EXPORT_OP_KIND, doExportResultRef } from '../doExport.js'
import { DO_FAILOVER_FENCE_OP_KIND, parseDoFailoverFenceDone } from '../doFailover.js'
import { VOLUME_BACKUP_OP_KIND } from '../volumeBackups.js'
import { VOLUME_RESTORE_OP_KIND, markVolumeRestoreOpsDelivered } from '../volumeRestores.js'
import {
  CONTAINER_MIGRATION_PREPARE_OP_KIND,
  parseContainerMigrationPrepareDoneResult,
  verifyContainerMigrationPrepareDone,
} from '../containerMigrationPrepare.js'
import {
  CONTAINER_EXEC_OP_KIND,
  expireContainerExecs,
  parseContainerExecDoneResult,
} from '../containerExec.js'
import {
  DO_PRE_DEPLOY_CONFIRMED_RESTORE_SQL,
  DO_PRE_DEPLOY_LIST_OP_KIND,
  DO_PRE_DEPLOY_RESTORE_OP_KIND,
  parseDoPreDeployListDoneResult,
  parseDoPreDeployRestoreDoneResult,
} from '../doPreDeploy.js'
import {
  applyVolumeBackupAck,
  auditVolumeBackupDone,
  finishFailedVolumeBackup,
  verifyVolumeBackupDone,
  volumeBackupDoneRef,
} from '../cellVolumeBackups.js'
import {
  applyVolumeRestoreAck,
  verifyVolumeRestoreDone,
  volumeRestoreDoneRef,
} from '../cellVolumeRestores.js'

import type { AppDeps } from '../routes.js'
import { sqlFragment } from '../sqlFragment.js'

type ErrorResponder = (c: Context, error: unknown) => Response
type CellAuthenticator = (c: Context, deps: AppDeps) => Promise<string>

/**
 * A storage purge ack that reports leftover keys is retried, but not
 * forever: a cell bug or a permission problem that makes every ack return
 * `complete:false` used to re-insert an immediately deliverable op on every
 * poll, so the op table grew without bound and the index could never be
 * deleted. Each retry carries its attempt count, waits an exponential delay,
 * and the chain stops after this many attempts, leaving the index in place
 * for an operator to retry.
 */
export const MAX_STORAGE_PURGE_ATTEMPTS = 6
const STORAGE_PURGE_BASE_DELAY_MS = 60_000
const STORAGE_PURGE_MAX_DELAY_MS = 30 * 60_000
const STORAGE_PURGE_OP_TTL_MS = 60 * 60_000

/**
 * Next retry for an incomplete storage purge, or null when the attempt cap
 * is reached. The delay doubles per attempt (1, 2, 4, 8, 16, then 30 minutes
 * at the cap); `expiresAt` stays an hour past delivery so the retry is not
 * born expired.
 */
export function nextStoragePurgeOp(
  payload: Record<string, unknown>,
  nowMs: number
): { payload: Record<string, unknown>; notBefore: Date; expiresAt: Date } | null {
  const raw = Number(payload.purgeAttempt ?? 0)
  const attempt = Number.isSafeInteger(raw) && raw >= 0 ? raw : 0
  if (attempt >= MAX_STORAGE_PURGE_ATTEMPTS) return null
  const delayMs = Math.min(STORAGE_PURGE_BASE_DELAY_MS * 2 ** attempt, STORAGE_PURGE_MAX_DELAY_MS)
  return {
    payload: { ...payload, purgeAttempt: attempt + 1 },
    notBefore: new Date(nowMs + delayMs),
    expiresAt: new Date(nowMs + delayMs + STORAGE_PURGE_OP_TTL_MS),
  }
}

export function storagePurgePayloadForCell(kind: string, payload: unknown): unknown {
  if (kind !== 'STORAGE_PURGE' || !payload || typeof payload !== 'object' || Array.isArray(payload))
    return payload
  const wire = { ...(payload as Record<string, unknown>) }
  delete wire.purgeAttempt
  return wire
}

/** A FAILED volume backup ack carries `error: "<CODE>: <message>"` and
 * `result: {code, message}`; keep whichever is present, code first. */
function volumeAckError(error: unknown, result: unknown): string | null {
  if (typeof error === 'string' && error.trim()) return error.slice(0, 2048)
  const r = result && typeof result === 'object' ? (result as Record<string, unknown>) : {}
  const code = typeof r.code === 'string' ? r.code.slice(0, 64) : ''
  const message = typeof r.message === 'string' ? r.message.slice(0, 1900) : ''
  return code || message ? `${code}${code && message ? ': ' : ''}${message}` : null
}

/**
 * Cell pull page contract shared with the cell controller (which asks for
 * 64 ops per tick): `?limit=` is optional, defaults to 64, accepts 1..100,
 * and values above 100 clamp to the hard cap of 100. Anything that is not a
 * plain positive integer (`0`, negatives, floats, non-numeric text) is a
 * 400 — a silently ignored limit is what let a page of deferred ops starve
 * unrelated new work behind the plane's old fixed first-100 window.
 */
export const CELL_OPS_PULL_DEFAULT_LIMIT = 64
export const CELL_OPS_PULL_MAX_LIMIT = 100

/** Queue data-plane ops that prove the queue's storage was opened or is
 * about to be used, and therefore that a later `dropped:false` is not an
 * untouched empty queue. FAILED ops may have failed before touching storage,
 * and PENDING ops that already expired never reached the cell, so neither is
 * evidence. */
const QUEUE_STATE_OP_KINDS = [
  'QUEUE_SEND',
  'QUEUE_PULL',
  'QUEUE_ACK',
  'QUEUE_HTTP_CONFIG',
  'QUEUE_CONFIG',
]

export function parseCellOpsPullLimit(raw: string | null | undefined): number {
  if (raw === null || raw === undefined) return CELL_OPS_PULL_DEFAULT_LIMIT
  if (!/^[0-9]+$/.test(raw)) {
    throw new OfControlError(
      400,
      `Invalid limit: expected an integer between 1 and ${CELL_OPS_PULL_MAX_LIMIT}`
    )
  }
  const parsed = Number(raw)
  if (parsed < 1) {
    throw new OfControlError(
      400,
      `Invalid limit: expected an integer between 1 and ${CELL_OPS_PULL_MAX_LIMIT}`
    )
  }
  return Math.min(parsed, CELL_OPS_PULL_MAX_LIMIT)
}

/** Optional op-kind filter for a dedicated puller (the node updater polls
 * only `NODE_UPGRADE`). Absent means every kind, matching the cell-controller
 * contract. Values are bounded uppercase identifiers; anything else is 400. */
export function parseCellOpsPullKind(raw: string | null | undefined): string | null {
  if (raw === null || raw === undefined || raw === '') return null
  if (!/^[A-Z][A-Z0-9_]{0,63}$/.test(raw)) {
    throw new OfControlError(400, 'Invalid kind: expected an uppercase operation kind')
  }
  return raw
}

/**
 * How many pending ops (metadata only, never payloads) one pull scans per
 * bucket before selecting a page. The scan bounds the work a pull does over
 * a large backlog and is the agreed visibility window: an undelivered op
 * inside a scan window is picked fairly on the next pull (below). An op
 * beyond the window reaches it as the window advances — every pull claims
 * a full first-claim quota out of the window, and claimed ops leave the
 * never-delivered bucket even when the cell defers them, so the window
 * keeps moving through the backlog instead of refilling with the same
 * waiting ops.
 */
export function cellOpsPullScanLimit(limit: number): number {
  return Math.min(1024, Math.max(256, limit * 8))
}

/**
 * Ordering group for per-resource write order: ops that share a group must
 * reach the cell in seq order (see the prefix rule in
 * `selectCellOpsPullPage`). The worker scopes the resource — the same
 * workflow/schedule name on two workers is two resources — and an op with
 * neither worker nor resource carries no plane-known ordering coupling, so
 * it forms a group of one rather than serialising against every other
 * unscoped op.
 */
export function cellOpsResourceGroupKey(
  workerId: string | null | undefined,
  resourceKey: string | null | undefined,
  opId: string
): string {
  const worker = workerId ?? ''
  const resource = resourceKey ?? ''
  // \u001f (unit separator) joins the parts: it cannot appear in a worker
  // id or resource key minted by the plane, and unlike a NUL byte it is a
  // legal character in logs and text parameters if a key ever travels.
  if (resource) return `${worker}\u001f${resource}`
  if (worker) return `${worker}\u001f`
  return `\u001fop:${opId}`
}

/** One pending op as the pull selector sees it (metadata only). */
export interface CellOpsPullCandidate {
  id: string
  seq: number
  kind: string
  groupKey: string
  /** Delivery state: `delivered_at` set means the cell was offered this op
   * at least once and has not acked it (running in the background, deferred
   * by its executor, spawned, or executed with a failed ack POST). */
  delivered: boolean
  lastDeliveredAtMs: number | null
  /** The database has an earlier eligible pending row in this ordering group
   * that is outside the bounded candidate union. Such an op stays in its
   * group's predecessor chain (so it still blocks later rows) but is not
   * itself pickable until a later scan contains that predecessor or the
   * predecessor reaches a terminal state. */
  missingPredecessor?: boolean
}

/**
 * Select one pull page from candidate metadata.
 *
 * First claims (never delivered) and re-checks (delivered at least once,
 * still PENDING) are separate buckets. Re-checks are how the cell polls
 * long-running ops and replays outcomes whose ack POST failed, so they must
 * keep flowing — but a page full of deferred volume backups must not crowd
 * out new work, so re-checks reserve a quarter of the page (16 of the
 * cell's 64, and at least one slot whenever the page holds two or more;
 * first claims get the rest, plus any slots the other bucket cannot fill).
 * Within each bucket, picks round-robin by op kind
 * first and by resource group second (earliest seq wins ties), so one busy
 * kind or one busy resource cannot take the whole bucket either. Re-checks
 * additionally rotate by least-recently delivered, so every waiting op is
 * re-offered regularly instead of the same front of the queue every tick.
 *
 * Per-resource write order is a hard constraint over the candidate union:
 * an op is pickable only when the next-earlier candidate for its group has
 * already been picked into this page (transitively, every earlier candidate
 * for the group is in the page ahead of it), and an op whose database
 * predecessor is known to be missing from that union is never pickable. A
 * later write for a resource
 * therefore never reaches the cell in a page that skips its still-pending
 * predecessor, while unrelated resources are unaffected. The returned page
 * is sorted by seq, which is the order the cell executes within a tick.
 */
export function selectCellOpsPullPage(
  candidates: readonly CellOpsPullCandidate[],
  limit: number
): CellOpsPullCandidate[] {
  const pageSize = Math.min(
    Math.max(Math.trunc(limit) || CELL_OPS_PULL_DEFAULT_LIMIT, 1),
    CELL_OPS_PULL_MAX_LIMIT
  )
  // The candidate union may repeat an op (several scans feed it); keep one.
  const unique: CellOpsPullCandidate[] = []
  const seenIds = new Set<string>()
  for (const candidate of candidates) {
    if (seenIds.has(candidate.id)) continue
    seenIds.add(candidate.id)
    unique.push(candidate)
  }
  // Immediate predecessor per group (next-lower seq candidate). An op is
  // pickable iff its predecessor is none or already picked — picking is
  // only ever done through that gate, so the whole earlier prefix of the
  // group is in the page before any later op joins it.
  const predecessor = new Map<string, string | null>()
  const byGroup = new Map<string, CellOpsPullCandidate[]>()
  for (const candidate of unique) {
    const group = byGroup.get(candidate.groupKey)
    if (group) group.push(candidate)
    else byGroup.set(candidate.groupKey, [candidate])
  }
  for (const group of byGroup.values()) {
    group.sort((a, b) => a.seq - b.seq)
    group.forEach((candidate, index) => {
      predecessor.set(candidate.id, index === 0 ? null : (group[index - 1]?.id ?? null))
    })
  }

  const picked = new Set<string>()
  const page: CellOpsPullCandidate[] = []
  const isPickable = (candidate: CellOpsPullCandidate): boolean => {
    if (candidate.missingPredecessor) return false
    const pred = predecessor.get(candidate.id)
    return pred === null || pred === undefined || picked.has(pred)
  }
  const take = (candidate: CellOpsPullCandidate): void => {
    picked.add(candidate.id)
    page.push(candidate)
  }

  const compareKeys = (a: readonly number[], b: readonly number[]): number => {
    for (let i = 0; i < a.length; i++) {
      const av = a[i] ?? 0
      const bv = b[i] ?? 0
      if (av !== bv) return av - bv
    }
    return 0
  }

  // Fair pick loop for one bucket. `keyOf` ranks candidates with the counts
  // of already-picked ops of the same kind/group in this bucket, so each
  // pick evens the counts out before seq order decides anything.
  const pickBucket = (
    delivered: boolean,
    quota: number,
    kindCounts: Map<string, number>,
    groupCounts: Map<string, number>,
    keyOf: (candidate: CellOpsPullCandidate, kindCount: number, groupCount: number) => number[]
  ): void => {
    let taken = 0
    while (taken < quota && page.length < pageSize) {
      let best: CellOpsPullCandidate | null = null
      let bestKey: readonly number[] | null = null
      for (const candidate of unique) {
        if (candidate.delivered !== delivered || picked.has(candidate.id)) continue
        if (!isPickable(candidate)) continue
        const key = keyOf(
          candidate,
          kindCounts.get(candidate.kind) ?? 0,
          groupCounts.get(candidate.groupKey) ?? 0
        )
        if (bestKey === null || compareKeys(key, bestKey) < 0) {
          best = candidate
          bestKey = key
        }
      }
      if (!best) return
      take(best)
      kindCounts.set(best.kind, (kindCounts.get(best.kind) ?? 0) + 1)
      groupCounts.set(best.groupKey, (groupCounts.get(best.groupKey) ?? 0) + 1)
      taken++
    }
  }

  const firstKindCounts = new Map<string, number>()
  const recheckKindCounts = new Map<string, number>()
  // Group counts persist across a bucket's quota and fill phases, like the
  // kind counts: restarting them at the fill phase would let a group the
  // quota phase already served heavily look untouched again.
  const firstGroupCounts = new Map<string, number>()
  const recheckGroupCounts = new Map<string, number>()
  const firstKey = (
    candidate: CellOpsPullCandidate,
    kindCount: number,
    groupCount: number
  ): number[] => [kindCount, groupCount, candidate.seq]
  const recheckKey = (candidate: CellOpsPullCandidate, kindCount: number): number[] => [
    kindCount,
    candidate.lastDeliveredAtMs ?? -1,
    candidate.seq,
  ]

  // Re-checks reserve a quarter of the page — 16 of the cell's 64 — with a
  // floor of one slot on any multi-op page, so even a limit=2 pull keeps
  // polling waiting ops instead of starving them behind first claims. A
  // page of one can only carry one bucket; it carries the first claim.
  const recheckQuota = pageSize >= 2 ? Math.max(1, Math.floor(pageSize / 4)) : 0
  pickBucket(false, pageSize - recheckQuota, firstKindCounts, firstGroupCounts, firstKey)
  pickBucket(true, recheckQuota, recheckKindCounts, recheckGroupCounts, recheckKey)
  // Fill unused slots from whichever bucket still has pickable candidates
  // (a blocked first claim may also have been unblocked by the re-check
  // phase picking its group's predecessor).
  pickBucket(false, pageSize, firstKindCounts, firstGroupCounts, firstKey)
  pickBucket(true, pageSize, recheckKindCounts, recheckGroupCounts, recheckKey)

  return page.sort((a, b) => a.seq - b.seq)
}

export function registerCellOpsReadRoutes(
  app: Hono,
  deps: AppDeps,
  auth: CellAuthenticator,
  respondError: ErrorResponder
): void {
  app.get('/api/internal/clusters/:clusterId/of/cell-ops', async (c) => {
    try {
      const cellId = await auth(c, deps)
      const limit = parseCellOpsPullLimit(c.req.query('limit'))
      const kind = parseCellOpsPullKind(c.req.query('kind'))
      await expireContainerExecs(deps.pool)
      // Selection runs over bounded metadata scans (no payloads): first
      // claims by seq, re-checks least-recently delivered first (rotation),
      // plus re-checks by seq so a group's earliest waiting ops are in the
      // candidate union the per-resource prefix rule runs over. The marking
      // UPDATE below returns the full rows for exactly the picked page, so
      // payloads are only read for ops the cell is actually offered.
      const scanLimit = cellOpsPullScanLimit(limit)
      const candidateColumns =
        'id, seq, kind, worker_id, resource_key, delivered_at, last_delivered_at'
      const eligible = (kindParam: string) => `cell_id=$1 and status='PENDING'
            and (
              expires_at is null or expires_at > now()
              or (delivered_at is not null and ${DO_PRE_DEPLOY_CONFIRMED_RESTORE_SQL})
            )
            and (not_before is null or not_before <= now())
            and (kind<>'R2_PROXY_DETACH' or created_at<now()-interval '35 seconds')
            and (${kindParam}::text is null or kind=${kindParam})`
      const [firstClaims, rechecksByAge, rechecksBySeq] = await Promise.all([
        deps.pool.query(
          `select ${sqlFragment(candidateColumns)} from plane_cell_ops
            where ${sqlFragment(eligible('$3'))} and delivered_at is null
            order by seq limit $2`,
          [cellId, scanLimit, kind]
        ),
        deps.pool.query(
          `select ${sqlFragment(candidateColumns)} from plane_cell_ops
            where ${sqlFragment(eligible('$3'))} and delivered_at is not null
            order by last_delivered_at, seq limit $2`,
          [cellId, scanLimit, kind]
        ),
        deps.pool.query(
          `select ${sqlFragment(candidateColumns)} from plane_cell_ops
            where ${sqlFragment(eligible('$3'))} and delivered_at is not null
            order by seq limit $2`,
          [cellId, scanLimit, kind]
        ),
      ])
      const candidateRows: {
        id: string
        seq: number
        kind: string
        workerId: string
        resourceKey: string
        delivered: boolean
        lastDeliveredAtMs: number | null
      }[] = []
      const seenCandidateIds = new Set<string>()
      for (const r of [...firstClaims.rows, ...rechecksByAge.rows, ...rechecksBySeq.rows]) {
        const id = String(r.id)
        if (seenCandidateIds.has(id)) continue
        seenCandidateIds.add(id)
        candidateRows.push({
          id,
          seq: Number(r.seq),
          kind: String(r.kind),
          workerId: (r.worker_id as string | null) ?? '',
          resourceKey: (r.resource_key as string | null) ?? '',
          delivered: r.delivered_at !== null && r.delivered_at !== undefined,
          lastDeliveredAtMs: r.last_delivered_at ? new Date(r.last_delivered_at).getTime() : null,
        })
      }

      // The prefix rule is only sound when every predecessor of a scanned op
      // is itself in the candidate union. The two seq-ordered scans are
      // prefixes of their delivery buckets: rows outside a saturated scan have
      // a higher seq than its cutoff, so only a candidate beyond one of those
      // cutoffs can have a predecessor missing from the union. Check the
      // immediate database predecessor of just those scoped candidates before
      // selecting. This remains metadata-only and bounded by the scan union;
      // unscoped ops form one-op groups and have no plane-known predecessor.
      const seqScanCutoff = (rows: { seq?: unknown }[]): number | null => {
        if (rows.length < scanLimit) return null
        return Number(rows[rows.length - 1]?.seq)
      }
      const firstClaimsCutoff = seqScanCutoff(firstClaims.rows)
      const rechecksCutoff = seqScanCutoff(rechecksBySeq.rows)
      const scopedCandidates = candidateRows.filter((r) => r.workerId || r.resourceKey)
      const predecessorCheckCandidates = scopedCandidates.filter(
        (r) =>
          (firstClaimsCutoff !== null && r.seq > firstClaimsCutoff) ||
          (rechecksCutoff !== null && r.seq > rechecksCutoff)
      )
      const missingPredecessorIds = new Set<string>()
      if (predecessorCheckCandidates.length) {
        const missing = await deps.pool.query(
          `with scanned as (
             select * from jsonb_to_recordset($2::jsonb) as x(
               id text,
               seq bigint,
               worker_id text,
               resource_key text
             )
           ),
           scanned_ids as (
             select id from jsonb_array_elements_text($3::jsonb) as x(id)
           )
           select scanned.id
             from scanned
             left join lateral (
               select p.id
                 from plane_cell_ops p
                where ${sqlFragment(eligible('$4'))}
                  and coalesce(worker_id, '') = scanned.worker_id
                  and resource_key = scanned.resource_key
                  and seq < scanned.seq
                order by seq desc
                limit 1
             ) predecessor on true
             left join scanned_ids earlier on earlier.id = predecessor.id
            where predecessor.id is not null
              and earlier.id is null`,
          [
            cellId,
            JSON.stringify(
              predecessorCheckCandidates.map((r) => ({
                id: r.id,
                seq: r.seq,
                worker_id: r.workerId,
                resource_key: r.resourceKey,
              }))
            ),
            JSON.stringify(scopedCandidates.map((r) => r.id)),
            kind,
          ]
        )
        for (const row of missing.rows) missingPredecessorIds.add(String(row.id))
      }
      const candidates: CellOpsPullCandidate[] = candidateRows.map((r) => ({
        id: r.id,
        seq: r.seq,
        kind: r.kind,
        groupKey: cellOpsResourceGroupKey(r.workerId, r.resourceKey, r.id),
        delivered: r.delivered,
        lastDeliveredAtMs: r.lastDeliveredAtMs,
        missingPredecessor: missingPredecessorIds.has(r.id),
      }))
      const page = selectCellOpsPullPage(candidates, limit)
      // Side-table RUNNING marks run before the delivery stamp below: they
      // are idempotent and status-guarded, so an op a concurrent ack already
      // finished is a no-op here, and a failure in one of them fails the
      // pull before anything is stamped delivered (the retry re-offers the
      // same page instead of rotating these ops away unheard).
      const volumeOps = page.filter((r) => r.kind === VOLUME_BACKUP_OP_KIND).map((r) => r.id)
      if (volumeOps.length) {
        // Delivered to the cell: the backup is now in its hands.
        await deps.pool.query(
          `update plane_volume_backups set status='RUNNING', started_at=coalesce(started_at, now())
            where op_id = any($1::text[]) and status='PENDING'`,
          [volumeOps]
        )
      }
      const restoreOps = page.filter((r) => r.kind === VOLUME_RESTORE_OP_KIND).map((r) => r.id)
      if (restoreOps.length) await markVolumeRestoreOpsDelivered(deps.pool, restoreOps)
      const execOps = page.filter((r) => r.kind === CONTAINER_EXEC_OP_KIND).map((r) => r.id)
      if (execOps.length) {
        await deps.pool.query(
          `update plane_container_execs set status='RUNNING', started_at=coalesce(started_at, now())
            where op_id = any($1::text[]) and status='PENDING'`,
          [execOps]
        )
      }
      // Delivery is the claim: stamp first/last delivery and return the
      // full rows in the same statement (the status guard drops any op a
      // concurrent ack finished between the scan and this update). Ops in
      // the page leave the never-delivered bucket here, which is what
      // keeps the first-claim window moving past deferred ops.
      const rows: {
        id: string
        seq: number | string
        worker_id: string | null
        resource_key: string | null
        kind: string
        payload: unknown
        team_id: string | null
        expires_at: string | Date | null
      }[] = []
      if (page.length) {
        const marked = await deps.pool.query(
          `update plane_cell_ops
              set delivered_at = coalesce(delivered_at, now()), last_delivered_at = now()
            where cell_id=$1 and status='PENDING' and id = any($2::text[])
            returning id, seq, worker_id, resource_key, kind, payload, team_id, expires_at`,
          [cellId, page.map((candidate) => candidate.id)]
        )
        rows.push(...(marked.rows as typeof rows))
        rows.sort((a, b) => Number(a.seq) - Number(b.seq))
      }
      return c.json({
        data: {
          ops: rows.map((r) => ({
            id: r.id,
            seq: Number(r.seq),
            kind: r.kind,
            workerId: r.worker_id ?? '',
            resourceKey: r.resource_key ?? '',
            // Control-plane-attested tenant. D1 transfer ops require it for
            // signed of-sql quota attribution; a missing value fails the op.
            tenantId: r.team_id ?? null,
            payload: storagePurgePayloadForCell(
              r.kind,
              browserRunPayloadForCell(deps.secrets, r.kind, r.payload, r.id)
            ),
            expiresAt: r.expires_at ? Math.floor(new Date(r.expires_at).getTime() / 1000) : null,
          })),
        },
      })
    } catch (error) {
      return respondError(c, error)
    }
  })
}

export function registerCellOpsAckRoutes(
  app: Hono,
  deps: AppDeps,
  auth: CellAuthenticator,
  respondError: ErrorResponder
): void {
  app.post('/api/internal/clusters/:clusterId/of/cell-ops/ack', async (c) => {
    try {
      const cellId = await auth(c, deps)
      const body = (await readJson(c, 16 * 1024 * 1024)) as { acks?: unknown }
      const acks = Array.isArray(body.acks) ? body.acks : []
      let acked = 0
      let malformed = 0
      const statuses = new Set(['DONE', 'FAILED', 'EXPIRED'])
      for (const raw of acks.slice(0, 500)) {
        const ack = raw as { seq?: unknown; status?: unknown; result?: unknown; error?: unknown }
        const seq = Number(ack.seq)
        const status = ack.status
        if (
          !Number.isSafeInteger(seq) ||
          seq < 0 ||
          typeof status !== 'string' ||
          !statuses.has(status)
        ) {
          malformed++
          continue
        }
        const [pendingLifecycle] = (
          await deps.pool.query(
            `select id, kind, payload, resource_key, team_id from plane_cell_ops
              where cell_id=$1 and seq=$2 and status='PENDING'`,
            [cellId, seq]
          )
        ).rows as {
          id: string
          kind: string
          payload: unknown
          resource_key: string
          team_id: string | null
        }[]
        const lifecyclePayload = (pendingLifecycle?.payload ?? null) as Record<
          string,
          unknown
        > | null
        const lifecycleKeys: string[] = []
        if (pendingLifecycle?.kind === 'DROP' && lifecyclePayload) {
          if (lifecyclePayload.kind === 'k2')
            lifecycleKeys.push(`k2-stream:${pendingLifecycle.resource_key}`)
          if (lifecyclePayload.kind === 'd1')
            lifecycleKeys.push(`d1:${pendingLifecycle.resource_key}`)
          if (lifecyclePayload.kind === 'queue')
            lifecycleKeys.push(`queue:${pendingLifecycle.resource_key}`)
        }
        if (pendingLifecycle?.kind === 'STORAGE_PURGE') {
          if (lifecyclePayload?.storage === 'vectorize') {
            lifecycleKeys.push(`vectorize:${pendingLifecycle.resource_key}`)
          } else if (lifecyclePayload?.storage === 'kv') {
            const [namespace] = (
              await deps.pool.query(
                'select namespace_id from plane_kv_namespaces where physical_id=$1 and cluster_id=$2',
                [pendingLifecycle.resource_key, cellId]
              )
            ).rows as { namespace_id?: string }[]
            if (namespace?.namespace_id) lifecycleKeys.push(`kv:${namespace.namespace_id}`)
          } else if (lifecyclePayload?.storage === 'r2') {
            const [bucket] = (
              await deps.pool.query(
                'select bucket_name from plane_r2_buckets where bucket_id=$1 and cluster_id=$2',
                [pendingLifecycle.resource_key, cellId]
              )
            ).rows as { bucket_name?: string }[]
            if (bucket?.bucket_name) lifecycleKeys.push(`r2:${bucket.bucket_name}`)
            lifecycleKeys.push(`r2:${pendingLifecycle.resource_key}`)
          }
        }
        const artifactMaxBytes =
          deps.browserRunArtifactMaxBytes ?? DEFAULT_BROWSER_RUN_ARTIFACT_MAX_BYTES
        const artifactRef =
          pendingLifecycle?.kind === 'BROWSER_RUN' && status === 'DONE'
            ? browserRunArtifactRef(
                ack.result,
                pendingLifecycle.id,
                (pendingLifecycle.payload as { action?: unknown })?.action,
                artifactMaxBytes
              )
            : 'none'
        if (artifactRef === 'invalid') {
          malformed++
          continue
        }
        // D1 EXPORT: the DONE result is only trustworthy when its compact
        // reference exactly matches the stored artifact metadata — same
        // honest-verification rule as the browser-run channel.
        const transferMaxBytes = deps.d1TransferArtifactMaxBytes ?? DEFAULT_D1_TRANSFER_MAX_BYTES
        // Durable Object exports ride the same artifact channel; their DONE
        // result carries the ZIP digest/size plus the `incomplete` flag and
        // is verified against the stored row exactly like a D1 export.
        const transferRef =
          pendingLifecycle?.kind === 'EXPORT' && status === 'DONE'
            ? d1TransferExportRef(ack.result, pendingLifecycle.id, transferMaxBytes)
            : pendingLifecycle?.kind === DO_EXPORT_OP_KIND && status === 'DONE'
              ? doExportResultRef(ack.result, pendingLifecycle.id)
              : 'none'
        if (transferRef === 'invalid') {
          malformed++
          continue
        }
        // Container volume backup: DONE must carry the archive digest the
        // plane recorded when it completed the multipart upload.
        const isVolumeBackup = pendingLifecycle?.kind === VOLUME_BACKUP_OP_KIND
        const volumeRef =
          isVolumeBackup && status === 'DONE' ? volumeBackupDoneRef(ack.result) : null
        if (isVolumeBackup && status === 'DONE' && !volumeRef) {
          malformed++
          continue
        }
        // Durable Object failover fence: DONE must name the fenced and reserved
        // epochs (or that the class had no placement record); the failover
        // run moves the Worker only on a well-formed DONE.
        if (
          pendingLifecycle?.kind === DO_FAILOVER_FENCE_OP_KIND &&
          status === 'DONE' &&
          !parseDoFailoverFenceDone(ack.result)
        ) {
          malformed++
          continue
        }
        // Staged volume restore: DONE must name the exact restore, phase,
        // validation and staging identity. It is never enough for the cell
        // merely to report success.
        const isVolumeRestore = pendingLifecycle?.kind === VOLUME_RESTORE_OP_KIND
        const restoreRef =
          isVolumeRestore && status === 'DONE' ? volumeRestoreDoneRef(ack.result) : null
        if (isVolumeRestore && status === 'DONE' && !restoreRef) {
          malformed++
          continue
        }
        // Mediated exec output is inline, so DONE is accepted only with the
        // strict bounded result shape. A malformed result must never reach
        // the team-facing operation row.
        const isContainerExec = pendingLifecycle?.kind === CONTAINER_EXEC_OP_KIND
        const execDone =
          isContainerExec && status === 'DONE' ? parseContainerExecDoneResult(ack.result) : null
        if (isContainerExec && status === 'DONE' && !execDone) {
          malformed++
          continue
        }
        // Target preparation: DONE must carry the exact migration/image
        // binding, an age recipient, readiness, and a safe target-volume
        // preflight shape. The executor revalidates the same evidence.
        const isMigrationPrepare = pendingLifecycle?.kind === CONTAINER_MIGRATION_PREPARE_OP_KIND
        const prepareDone =
          isMigrationPrepare && status === 'DONE'
            ? parseContainerMigrationPrepareDoneResult(ack.result)
            : null
        if (
          isMigrationPrepare &&
          status === 'DONE' &&
          (!prepareDone || !verifyContainerMigrationPrepareDone(lifecyclePayload, prepareDone))
        ) {
          malformed++
          continue
        }
        // Pre-deploy snapshot list/restore results are operator-visible data
        // loss estimates and destructive-operation receipts. DONE is accepted
        // only in the strict shape that matches the op's confirmation bit.
        const isPreDeployList = pendingLifecycle?.kind === DO_PRE_DEPLOY_LIST_OP_KIND
        const preDeployListDone =
          isPreDeployList && status === 'DONE'
            ? parseDoPreDeployListDoneResult(ack.result, lifecyclePayload?.uniqueKey)
            : null
        if (isPreDeployList && status === 'DONE' && !preDeployListDone) {
          malformed++
          continue
        }
        const isPreDeployRestore = pendingLifecycle?.kind === DO_PRE_DEPLOY_RESTORE_OP_KIND
        const preDeployRestoreDone =
          isPreDeployRestore && status === 'DONE'
            ? parseDoPreDeployRestoreDoneResult(ack.result, lifecyclePayload?.confirm === true, {
                epoch: lifecyclePayload?.epoch,
                seq: lifecyclePayload?.seq,
                uniqueKey: lifecyclePayload?.uniqueKey,
              })
            : null
        if (isPreDeployRestore && status === 'DONE' && !preDeployRestoreDone) {
          malformed++
          continue
        }
        let volumeFailure: Record<string, unknown> | null = null
        // Transfer artifacts retired by a successful D1 DROP in this ack's
        // transaction; their bytes are deleted after commit below.
        const droppedD1Artifacts: { cellId: string; artifactId: string }[] = []
        const written = await withAdvisoryLocks(deps, lifecycleKeys, async (lockClient) => {
          const tx = lockClient
          try {
            await tx.query('begin')
            if (artifactRef !== 'none') {
              const [artifact] = (
                await tx.query(
                  `select sha256, bytes, content_type from plane_browser_run_artifacts
                     where cell_id=$1 and op_id=$2`,
                  [cellId, artifactRef.opId]
                )
              ).rows as { sha256: string; bytes: number | string; content_type: string }[]
              if (
                !artifact ||
                artifact.sha256 !== artifactRef.sha256 ||
                Number(artifact.bytes) !== artifactRef.bytes ||
                artifact.content_type !== artifactRef.contentType
              ) {
                await tx.query('rollback')
                return -1
              }
            }
            if (transferRef !== 'none') {
              const [artifact] = (
                await tx.query(
                  `select sha256, bytes from plane_d1_transfer_artifacts
                     where cell_id=$1 and op_id=$2`,
                  [cellId, pendingLifecycle!.id]
                )
              ).rows as { sha256: string; bytes: number | string }[]
              if (
                !artifact ||
                artifact.sha256 !== transferRef.sha256 ||
                Number(artifact.bytes) !== transferRef.bytes
              ) {
                await tx.query('rollback')
                return -1
              }
            }
            if (volumeRef && !(await verifyVolumeBackupDone(tx, pendingLifecycle!.id, volumeRef))) {
              await tx.query('rollback')
              return -1
            }
            if (
              restoreRef &&
              !(await verifyVolumeRestoreDone(tx, pendingLifecycle!.id, restoreRef))
            ) {
              await tx.query('rollback')
              return -1
            }
            const isQueueDrop =
              pendingLifecycle?.kind === 'DROP' && lifecyclePayload?.kind === 'queue'
            let queueStateObserved = false
            if (status === 'DONE' && isQueueDrop) {
              const [observed] = (
                await tx.query(
                  `select exists(
                     select 1 from plane_cell_ops
                      where cell_id=$1 and resource_key=$2
                        and (
                          status='DONE'
                          or (
                            status='PENDING'
                            and (expires_at is null or expires_at > now())
                          )
                        )
                        and kind = any($3::text[])
                        -- A send racing the DELETE gets a later seq and must
                        -- not turn a real DROP into a contradiction.
                        and seq < $4
                   ) or exists(
                     select 1 from plane_resource_history
                      where cell_id=$1 and kind='queue' and resource_id=$2
                   ) as observed`,
                  [cellId, pendingLifecycle.resource_key, QUEUE_STATE_OP_KINDS, seq]
                )
              ).rows as { observed?: boolean }[]
              queueStateObserved = observed?.observed === true
            }
            const normalizedAck =
              status === 'DONE' && isQueueDrop
                ? normalizeQueueDropAck(status, ack.result, ack.error, queueStateObserved)
                : {
                    status,
                    result: ack.result ?? null,
                    error: typeof ack.error === 'string' ? ack.error.slice(0, 2048) : null,
                  }
            const opStatus = normalizedAck.status
            const opResult = normalizedAck.result ?? null
            const opError = normalizedAck.error
            const r = await tx.query(
              `update plane_cell_ops
                 set status=$1, result=$2, error=$3, finished_at=clock_timestamp(),
                   payload=case when kind='BROWSER_RUN' then payload-'token' else payload end
              where cell_id=$4 and seq=$5 and status='PENDING'
              returning id, kind, payload, resource_key`,
              [opStatus, opResult, opError, cellId, seq]
            )
            const done = r.rows[0] as
              { id: string; kind: string; payload: unknown; resource_key: string } | undefined
            if (done?.kind === VOLUME_BACKUP_OP_KIND) {
              volumeFailure = await applyVolumeBackupAck(
                tx,
                done.id,
                opStatus,
                volumeRef,
                volumeAckError(ack.error, ack.result)
              )
            }
            if (done?.kind === VOLUME_RESTORE_OP_KIND) {
              await applyVolumeRestoreAck(
                tx,
                cellId,
                done.id,
                opStatus,
                restoreRef,
                volumeAckError(ack.error, ack.result)
              )
            }
            if (done?.kind === 'NODE_UPGRADE' && opStatus === 'DONE') {
              const payload = done.payload as Record<string, unknown> | null
              const result =
                ack.result && typeof ack.result === 'object' && !Array.isArray(ack.result)
                  ? (ack.result as Record<string, unknown>)
                  : null
              const reported = result?.trainVersion ?? payload?.version
              if (isOfCellTrainVersion(reported)) {
                await mergeNodeUpdaterCapability(tx, cellId, reported)
              }
            }
            if (done?.kind === CONTAINER_EXEC_OP_KIND) {
              const updated = await tx.query(
                `update plane_container_execs
                    set status=$2,
                        result=case when $2='DONE' then $3::jsonb else null end,
                        error=$4,
                        started_at=coalesce(started_at, now()),
                        finished_at=now()
                  where op_id=$1 and status in ('PENDING','RUNNING')`,
                [
                  done.id,
                  opStatus,
                  opStatus === 'DONE' ? JSON.stringify(execDone) : null,
                  typeof ack.error === 'string' ? ack.error.slice(0, 2048) : null,
                ]
              )
              if (updated.rowCount !== 1) {
                await tx.query('rollback')
                return -1
              }
            }
            if (done?.kind === 'R2_PROXY_DETACH') {
              const {
                rows: [m],
              } = await tx.query(
                'select * from plane_r2_mounts where detach_op=$1 and cell_id=$2 for update',
                [done.id, cellId]
              )
              if (
                m &&
                opStatus === 'DONE' &&
                (ack.result as { emptyUploads?: boolean })?.emptyUploads === true
              ) {
                await tx.query(
                  `insert into plane_retired_r2_buckets(bucket_id,bucket_name,cluster_id,team_id)
                  select bucket_id,bucket_name,cluster_id,team_id from plane_r2_buckets where bucket_id=$1`,
                  [m.bucket_id]
                )
                await tx.query('delete from plane_r2_buckets where bucket_id=$1', [m.bucket_id])
                await tx.query(
                  "update plane_r2_mounts set state='detached',detach_op=null,credentials=null,next_credentials=null,probe_key=null,probe_id=null where bucket_id=$1",
                  [m.bucket_id]
                )
              } else if (m) {
                await tx.query(
                  'update plane_r2_mounts set detach_op=null,probe_key=null,last_probe=$2,checked_at=now() where bucket_id=$1',
                  [m.bucket_id, opStatus === 'DONE' ? 'unfinished-uploads' : 'detach-check-failed']
                )
              }
            }
            if (done?.kind === 'R2_PROXY_PROBE') {
              const result = ack.result as
                { reachable?: boolean; empty?: boolean; readWrite?: boolean } | undefined
              const requiresWrite = (done.payload as { writeTest?: boolean })?.writeTest === true
              const ok =
                opStatus === 'DONE' &&
                result?.reachable === true &&
                (!requiresWrite || result.readWrite === true)
              const {
                rows: [mount],
              } = await tx.query(
                `select bucket_id,initialized,next_credentials from plane_r2_mounts
                  where probe_id=$1 and state<>'detached' for update`,
                [done.id]
              )
              let promotedCredentials: string | null = null
              if (
                mount &&
                ok &&
                (mount.initialized === true || result?.empty === true) &&
                typeof mount.next_credentials === 'string'
              ) {
                // Column AAD deliberately prevents copying next_credentials
                // into credentials in SQL. The rotation plaintext exists only
                // inside this ack transaction before being sealed for its new
                // owning column.
                const plaintext = deps.secrets.decrypt(
                  String(mount.next_credentials),
                  secretContexts.r2MountNextCredentials(String(mount.bucket_id))
                )
                promotedCredentials = deps.secrets.encrypt(
                  plaintext,
                  secretContexts.r2MountCredentials(String(mount.bucket_id))
                )
              }
              await tx.query(
                `update plane_r2_mounts set
                last_probe=case when $2 and (initialized or $3) then 'connected' when $2 then 'prefix-in-use' else 'failed' end,
                state=case when initialized or ($2 and $3) then 'ready' else 'failed' end,
                credentials=case when $2 and (initialized or $3) then coalesce($4::text,credentials) else credentials end,
                version=case when $2 and (initialized or $3) and $4::text is not null then probe_id else version end,
                initialized=initialized or ($2 and $3),probe_key=null,next_credentials=null,checked_at=now()
                where probe_id=$1 and state<>'detached'`,
                [done.id, ok, result?.empty === true, promotedCredentials]
              )
            }
            if (done?.kind === 'R2_PROXY_PROBE')
              await tx.query(
                'delete from plane_r2_mounts where probe_id=$1 and temporary_until is not null',
                [done.id]
              )
            if (done?.kind === 'R2_STATS') {
              // Periodic bucket scans are health telemetry, not an audit
              // ledger. Keep the newest failure only, and let a successful
              // scan clear the failure once the bucket is readable again.
              if (opStatus === 'DONE') {
                await tx.query(
                  `delete from plane_cell_ops
                    where cell_id=$1 and resource_key=$2 and kind='R2_STATS'
                      and status in ('FAILED','EXPIRED')`,
                  [cellId, done.resource_key]
                )
              } else {
                await tx.query(
                  `delete from plane_cell_ops
                    where cell_id=$1 and resource_key=$2 and kind='R2_STATS'
                      and status in ('FAILED','EXPIRED') and id<>$3
                      and seq < (select seq from plane_cell_ops where id=$3)`,
                  [cellId, done.resource_key, done.id]
                )
              }
            }
            if (done && opStatus === 'DONE' && done.kind === 'DROP') {
              const p = done.payload as Record<string, unknown> | null
              const result = (ack.result ?? {}) as Record<string, unknown>
              // DONE is a cell claim, not proof of storage deletion. Only a
              // successful of-sql drop result may retire the catalog row; a
              // contradictory DONE+failure ack leaves the row in place so a
              // later DELETE can submit a fresh purge op.
              if (
                p &&
                (p.kind === 'k2' || p.kind === 'd1' || p.kind === 'queue') &&
                typeof p.tenantId === 'string'
              ) {
                if (result.success === true) {
                  if (p.kind === 'k2') {
                    await tx.query(
                      `delete from plane_k2_streams
                      where stream_id=$1 and team_id=$2 and cluster_id=$3`,
                      [done.resource_key, p.tenantId, cellId]
                    )
                  } else if (p.kind === 'd1') {
                    // Retire the database's transfer artifacts with the
                    // catalog row: export bytes behind a signed URL and
                    // import assets must not outlive the dropped database
                    // until ops retention happens to cascade them. The
                    // EXPORT op rows stay as history; the signed-download
                    // verify also re-joins the live catalog row, so a
                    // surviving row alone can never serve bytes again.
                    const { rows: doomedArtifacts } = await tx.query(
                      `select cell_id, artifact_id from plane_d1_transfer_artifacts
                        where database_id=$1 and team_id=$2 and cell_id=$3`,
                      [done.resource_key, p.tenantId, cellId]
                    )
                    for (const row of doomedArtifacts as {
                      cell_id: string
                      artifact_id: string
                    }[]) {
                      droppedD1Artifacts.push({
                        cellId: String(row.cell_id),
                        artifactId: String(row.artifact_id),
                      })
                    }
                    await tx.query(
                      `delete from plane_d1_transfer_artifacts
                        where database_id=$1 and team_id=$2 and cell_id=$3`,
                      [done.resource_key, p.tenantId, cellId]
                    )
                    await tx.query(
                      `delete from plane_d1_databases
                      where database_id=$1 and team_id=$2 and cluster_id=$3`,
                      [done.resource_key, p.tenantId, cellId]
                    )
                  } else {
                    await tx.query(
                      `delete from plane_queues
                      where queue_id=$1 and team_id=$2 and cluster_id=$3`,
                      [done.resource_key, p.tenantId, cellId]
                    )
                  }
                } else {
                  console.warn(
                    `[openflare-plane] ${String(p.kind).toUpperCase()} DROP acked DONE without a successful result`
                  )
                }
              }
            }
            if (done && opStatus === 'DONE' && done.kind === 'STORAGE_PURGE') {
              const p = done.payload as Record<string, unknown> | null
              const storage = p?.storage
              if (
                p &&
                (storage === 'vectorize' || storage === 'kv' || storage === 'r2') &&
                typeof p.storageId === 'string' &&
                p.storageId === done.resource_key &&
                typeof p.tenantId === 'string'
              ) {
                const result = (ack.result ?? {}) as Record<string, unknown>
                if (result.complete === true) {
                  if (storage === 'vectorize') {
                    await tx.query(
                      `delete from plane_vectorize_indexes
                      where index_id=$1 and team_id=$2 and cluster_id=$3`,
                      [p.storageId, p.tenantId, cellId]
                    )
                  } else if (storage === 'kv') {
                    await tx.query(
                      `insert into plane_retired_kv_namespaces(namespace_id,cluster_id,team_id)
                       select namespace_id,cluster_id,team_id from plane_kv_namespaces
                        where physical_id=$1 and team_id=$2 and cluster_id=$3
                       on conflict (namespace_id) do nothing`,
                      [p.storageId, p.tenantId, cellId]
                    )
                    await tx.query(
                      `delete from plane_kv_namespaces
                      where physical_id=$1 and team_id=$2 and cluster_id=$3`,
                      [p.storageId, p.tenantId, cellId]
                    )
                  } else {
                    await tx.query(
                      `insert into plane_retired_r2_buckets(bucket_id,bucket_name,cluster_id,team_id)
                       select bucket_id,bucket_name,cluster_id,team_id from plane_r2_buckets
                        where bucket_id=$1 and team_id=$2 and cluster_id=$3
                       on conflict (bucket_id) do nothing`,
                      [p.storageId, p.tenantId, cellId]
                    )
                    await tx.query(
                      `delete from plane_r2_buckets
                      where bucket_id=$1 and team_id=$2 and cluster_id=$3`,
                      [p.storageId, p.tenantId, cellId]
                    )
                  }
                } else if (result.complete === false) {
                  const retry = nextStoragePurgeOp(p, Date.now())
                  if (!retry) {
                    console.warn(
                      `[openflare-plane] ${storage} purge for ${p.storageId} still incomplete after ${MAX_STORAGE_PURGE_ATTEMPTS} attempts; leaving the resource in place`
                    )
                  } else {
                    // The retry continues the tenant's original purge, so it
                    // keeps the row's team attribution; the submitter columns
                    // stay null because this pass is system-generated.
                    await tx.query(
                      `insert into plane_cell_ops
                       (id, cell_id, worker_id, resource_key, kind, payload, expires_at, not_before, team_id)
                     values ($1,$2,'',$3,'STORAGE_PURGE',$4,$5,$6,$7)`,
                      [
                        randomUUID(),
                        cellId,
                        done.resource_key,
                        retry.payload,
                        retry.expiresAt,
                        retry.notBefore,
                        pendingLifecycle!.team_id,
                      ]
                    )
                  }
                }
              }
            }
            await tx.query('commit')
            return r.rowCount ?? 0
          } catch (error) {
            await tx.query('rollback').catch(() => undefined)
            throw error
          }
        })
        if (written < 0) malformed++
        else acked += written
        if (written > 0 && isVolumeBackup) {
          if (volumeFailure) await finishFailedVolumeBackup(deps, cellId, volumeFailure)
          else if (volumeRef)
            await auditVolumeBackupDone(deps, cellId, pendingLifecycle!.id, volumeRef)
        }
        if (written > 0 && droppedD1Artifacts.length > 0 && deps.d1TransferArtifactStore) {
          for (const artifact of droppedD1Artifacts) {
            try {
              await deps.d1TransferArtifactStore.delete(artifact.cellId, artifact.artifactId)
            } catch {
              // ignore: best-effort byte cleanup after the metadata row is
              // gone; the prune scan collects orphaned bytes, so a failed
              // delete only leaves them unreachable on disk until then.
            }
          }
        }
      }
      return c.json({ data: { acked, malformed } })
    } catch (error) {
      return respondError(c, error)
    }
  })
}
