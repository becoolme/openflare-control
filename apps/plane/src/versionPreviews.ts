/**
 * Saved Worker version previews.
 *
 * A saved version can be smoke-tested at its own short-lived preview URL
 * without moving production traffic. The preview is a plane-owned Worker
 * (`vp-<version-slug>-<digest>-<worker>`, the digest covering team, worker
 * and version) pinned to a clone of the chosen version, claimed as a managed
 * hostname under the preview zone, and served through the same cell-router
 * token gate as pull request previews. The base Worker's active version is
 * never changed.
 *
 * Preview-only isolation: crons, queue consumers and tail consumers are not
 * copied so a preview cannot duplicate production side effects. The version's
 * vars snapshot and the base Worker's current secrets are copied so a
 * candidate that depends on them behaves like production. Everything is
 * removed with the preview on expiry, explicit teardown or when the source
 * Worker/version disappears.
 */
import { randomBytes } from 'node:crypto'
import type { Pool, PoolClient } from 'pg'
import { OfControlError, type OfStoreVersion, type SnapshotSigningContext } from 'openflare-control'
import type { AdminDeps } from './admin/context.js'
import { createVersionInTransaction } from './admin/workerVersionCreation.js'
import { activateVersionInTransaction } from './admin/workerVersions.js'
import {
  resolveVersionByIdentifier,
  versionNotFoundError,
} from './admin/workerVersionIdentifiers.js'
import type { VersionBody } from './admin/workerVersionSchemas.js'
import { assertReleaseCooldownClear, claimHostname, validateManagedHostname } from './hostnames.js'
import { insertAuditEvent } from './audit.js'
import { mutateCellAndPublish, publishCellInTransaction } from './publish.js'
import { evaluateCellVersionGate } from './cellVersionGate.js'
import { purgeWorkerMetrics } from './metrics/purge.js'
import { purgeQueuedWorkerLogs } from './logstore/purge.js'
import type { LogStore } from './logstore/store.js'
import type { MetricsStore } from './metrics/store.js'
import { secretContexts } from './secretContexts.js'
import type { SecretsCipher } from './secretsCipher.js'
import { lockTeamWorkerQuota, readTeamWorkerQuota } from './teamQuotas.js'
import { runPlaneCellClientTransaction } from './planeCellTx.js'
import { newGitResourceId } from './gitDeploymentModel.js'
import {
  isAnyPreviewWorkerName,
  previewTokenSha256,
  versionPreviewWorkerName,
} from './previewNaming.js'
import { PREVIEW_TOKEN_PARAM, PREVIEW_LIVE_SQL, DEFAULT_PREVIEWS_MAX } from './gitPreviews.js'
import { deleteWorkerRowAndRevokeDeployHooks } from './workerRowDeletion.js'
import { sqlFragment } from './sqlFragment.js'

export const VERSION_PREVIEW_LIVE_STATUSES = ['ACTIVE', 'TEARDOWN_PENDING'] as const
export const VERSION_PREVIEW_TERMINAL_STATUSES = ['DELETED', 'EXPIRED', 'ORPHANED'] as const
export type VersionPreviewStatus =
  | (typeof VERSION_PREVIEW_LIVE_STATUSES)[number]
  | (typeof VERSION_PREVIEW_TERMINAL_STATUSES)[number]

export const VERSION_PREVIEW_LIVE_SQL = `('${VERSION_PREVIEW_LIVE_STATUSES.join("','")}')`
export const VERSION_PREVIEW_TEARDOWN_STATUSES = ['DELETED', 'EXPIRED', 'ORPHANED'] as const
export type VersionPreviewTeardownReason = (typeof VERSION_PREVIEW_TEARDOWN_STATUSES)[number]

/** Default lifetime of a saved-version preview URL (24 hours). */
export const DEFAULT_VERSION_PREVIEW_TTL_SECONDS = 24 * 60 * 60
export const MIN_VERSION_PREVIEW_TTL_SECONDS = 5 * 60
/** Hard upper bound: the same 30-day maximum as signed preview tokens. */
export const MAX_VERSION_PREVIEW_TTL_SECONDS = 30 * 24 * 60 * 60

const RESOURCE_OWNING_SQL = '(worker_created or preview_container_id is not null)'

type SqlRow = Record<string, unknown>
const text = (value: unknown): string => (value == null ? '' : String(value))
const nullableText = (value: unknown): string | null => (value == null ? null : String(value))
const iso = (value: unknown): string | null =>
  value == null ? null : new Date(String(value)).toISOString()

const lockPreviewKey = (client: PoolClient, key: string) =>
  client.query('select pg_advisory_xact_lock(hashtextextended($1, 0))', [key])

export function versionPreviewHostname(
  previewDomain: string,
  teamId: string,
  versionId: string,
  workerName: string
): string {
  return `${versionPreviewWorkerName(teamId, versionId, workerName)}.${previewDomain}`.toLowerCase()
}

export interface VersionPreviewDto {
  previewId: string
  teamId: string
  cellId: string
  baseWorkerId: string
  baseWorkerName: string
  versionId: string
  previewWorkerId: string
  previewWorkerName: string
  previewVersionId: string
  hostname: string
  url: string
  accessMode: 'TOKEN' | 'PUBLIC'
  status: VersionPreviewStatus
  statusReason: string | null
  expiresAt: string | null
  createdAt: string | null
  updatedAt: string | null
  closedAt: string | null
}

export function mapVersionPreview(row: SqlRow): VersionPreviewDto {
  const hostname = text(row.hostname)
  return {
    previewId: text(row.preview_id),
    teamId: text(row.team_id),
    cellId: text(row.cell_id),
    baseWorkerId: text(row.base_worker_id),
    baseWorkerName: text(row.base_worker_name),
    versionId: text(row.version_id),
    previewWorkerId: text(row.preview_worker_id),
    previewWorkerName: text(row.preview_worker_name),
    previewVersionId: text(row.preview_version_id),
    hostname,
    url: `https://${hostname}/`,
    accessMode: text(row.access_mode) === 'PUBLIC' ? 'PUBLIC' : 'TOKEN',
    status: text(row.status) as VersionPreviewStatus,
    statusReason: nullableText(row.status_reason),
    expiresAt: iso(row.expires_at),
    createdAt: iso(row.created_at),
    updatedAt: iso(row.updated_at),
    closedAt: iso(row.closed_at),
  }
}

export function previewAccessUrl(
  preview: VersionPreviewDto,
  row: SqlRow,
  secrets: SecretsCipher
): string | null {
  if (preview.status !== 'ACTIVE') return null
  if (preview.accessMode === 'PUBLIC') return preview.url
  if (row.access_token == null) return null
  const token = secrets.decrypt(
    String(row.access_token),
    secretContexts.versionPreviewAccessToken(preview.previewId)
  )
  return `${preview.url}?${PREVIEW_TOKEN_PARAM}=${encodeURIComponent(token)}`
}

export interface CreateVersionPreviewInput {
  cellId: string
  teamId: string
  workerName: string
  /** versionId or immutable rowId UUID */
  versionIdentifier: string
  ttlSeconds: number
  accessMode: 'TOKEN' | 'PUBLIC'
  confirmProductionExposure?: boolean
  previewDomain: string | undefined
  reservedWorkerLabels?: readonly string[]
  actorId: string
}

export interface CreateVersionPreviewResult {
  preview: VersionPreviewDto
  created: boolean
  revision: number | null
}

export async function createVersionPreview(
  deps: AdminDeps,
  input: CreateVersionPreviewInput
): Promise<CreateVersionPreviewResult> {
  if (input.accessMode === 'PUBLIC' && input.confirmProductionExposure !== true) {
    throw new OfControlError(
      400,
      'accessMode: PUBLIC creates an unauthenticated preview that runs with copied production secrets and shared bindings; acknowledge this by sending confirmProductionExposure: true',
      'OF_CONFIRMATION_REQUIRED'
    )
  }
  if (!input.previewDomain) {
    throw new OfControlError(
      409,
      'Previews are not configured on this plane (no preview domain)',
      'OF_PREVIEW_DOMAIN_MISSING'
    )
  }
  if (
    !Number.isInteger(input.ttlSeconds) ||
    input.ttlSeconds < MIN_VERSION_PREVIEW_TTL_SECONDS ||
    input.ttlSeconds > MAX_VERSION_PREVIEW_TTL_SECONDS
  ) {
    throw new OfControlError(
      400,
      `ttlSeconds must be an integer between ${MIN_VERSION_PREVIEW_TTL_SECONDS} and ${MAX_VERSION_PREVIEW_TTL_SECONDS}`,
      'OF_VERSION_PREVIEW_TTL_INVALID'
    )
  }
  if (isAnyPreviewWorkerName(input.workerName)) {
    throw new OfControlError(
      403,
      'Preview Workers cannot be previewed through the version preview API',
      'OF_PREVIEW_MANAGED'
    )
  }
  const baseWorkerId = `${input.teamId}:${input.workerName}`
  const [base] = (
    await deps.pool.query(
      `select id, team_id, cluster_id, name, entrypoint, compatibility_date
         from plane_workers
        where id=$1 and team_id=$2 and cluster_id=$3`,
      [baseWorkerId, input.teamId, input.cellId]
    )
  ).rows as SqlRow[]
  if (!base) throw new OfControlError(404, 'Worker not found', 'OF_WORKER_NOT_FOUND')

  const resolved = await resolveVersionByIdentifier(deps, baseWorkerId, input.versionIdentifier)
  if (!resolved) throw versionNotFoundError()
  const sourceVersionId = resolved.versionId
  const previewWorkerName = versionPreviewWorkerName(
    input.teamId,
    sourceVersionId,
    input.workerName
  )
  const previewWorkerId = `${input.teamId}:${previewWorkerName}`
  const hostname = validateManagedHostname(
    versionPreviewHostname(input.previewDomain, input.teamId, sourceVersionId, input.workerName),
    input.previewDomain,
    input.reservedWorkerLabels
  ).hostname

  return runPlaneCellClientTransaction(
    deps.pool,
    input.cellId,
    async (tx, client) => {
      const live = (
        await client.query(
          `select * from plane_version_previews
            where base_worker_id=$1 and version_id=$2
              and status in ${sqlFragment(VERSION_PREVIEW_LIVE_SQL)}
            for update`,
          [baseWorkerId, sourceVersionId]
        )
      ).rows[0] as SqlRow | undefined
      if (live) {
        if (text(live.status) === 'TEARDOWN_PENDING') {
          throw new OfControlError(
            409,
            'A preview of this version is being torn down; retry after it finishes',
            'OF_PREVIEW_INVALID_STATE'
          )
        }
        return { preview: mapVersionPreview(live), created: false, revision: null }
      }

      const baseRow = (
        await client.query(
          `select id, team_id, cluster_id, name, entrypoint, compatibility_date
             from plane_workers where id=$1 and cluster_id=$2 and team_id=$3 for update`,
          [baseWorkerId, input.cellId, input.teamId]
        )
      ).rows[0] as SqlRow | undefined
      if (!baseRow) throw new OfControlError(404, 'Worker not found', 'OF_WORKER_NOT_FOUND')
      const cellRow = (
        await client.query('select status, capabilities from plane_cells where cluster_id=$1', [
          input.cellId,
        ])
      ).rows[0] as SqlRow | undefined
      if (text(cellRow?.status) === 'LOST') {
        throw new OfControlError(
          409,
          'Cell is lost: new preview placement is refused until it is activated again',
          'OF_CELL_LOST'
        )
      }
      if (text(cellRow?.status) === 'DRAINING') {
        throw new OfControlError(
          409,
          'Cell is draining: new preview placement is refused',
          'OF_CELL_DRAINING'
        )
      }
      const gate = evaluateCellVersionGate(
        (cellRow?.capabilities as import('openflare-control').OfCellCapabilities | null) ?? null
      )
      if (!gate.allowed) {
        throw new OfControlError(
          409,
          gate.reason ?? 'Cell is outside the version-skew window',
          'OF_CELL_VERSION_SKEW'
        )
      }

      const sourceRow = (
        await client.query(
          `select v.version_id, v.bundle_sha256, v.row, v.kv_binding_routes, v.r2_binding_routes
             from plane_versions v
             join plane_workers w on w.id=v.worker_id
            where v.worker_id=$1 and v.version_id=$2
              and w.cluster_id=$3 and w.team_id=$4
            for share`,
          [baseWorkerId, sourceVersionId, input.cellId, input.teamId]
        )
      ).rows[0] as SqlRow | undefined
      if (!sourceRow) throw versionNotFoundError()

      const quota = (
        await client.query(
          `select coalesce((select previews_max from plane_team_quotas where team_id=$1), $2)::int as max,
                  ((select count(*) from plane_git_previews
                     where team_id=$1 and status in ${sqlFragment(PREVIEW_LIVE_SQL)}
                       and ${sqlFragment(RESOURCE_OWNING_SQL)})
                   + (select count(*) from plane_version_previews
                       where team_id=$1 and status in ${sqlFragment(VERSION_PREVIEW_LIVE_SQL)}))::int as used`,
          [input.teamId, DEFAULT_PREVIEWS_MAX]
        )
      ).rows[0] as { max: number; used: number }
      if (quota.used >= quota.max) {
        throw new OfControlError(
          409,
          `Team preview quota reached (${quota.used}/${quota.max})`,
          'OF_PREVIEW_QUOTA'
        )
      }
      const workerQuota = await readTeamWorkerQuota(client, input.teamId)
      const previewWorkerExists = await client.query('select 1 from plane_workers where id=$1', [
        previewWorkerId,
      ])
      if (
        !previewWorkerExists.rowCount &&
        workerQuota.max !== null &&
        workerQuota.used >= workerQuota.max
      ) {
        throw new OfControlError(
          409,
          `Team worker quota reached (${workerQuota.used}/${workerQuota.max})`,
          'OF_TEAM_QUOTA_WORKERS'
        )
      }

      const source = sourceRow.row as OfStoreVersion
      const previewId = newGitResourceId('pv')
      const token = input.accessMode === 'TOKEN' ? randomBytes(32).toString('base64url') : null
      const previewVersionId = `pv-${randomBytes(10).toString('hex')}`

      await client.query(
        `insert into plane_workers (id, team_id, cluster_id, name, entrypoint, compatibility_date)
         values ($1,$2,$3,$4,$5,$6)`,
        [
          previewWorkerId,
          input.teamId,
          input.cellId,
          previewWorkerName,
          text(baseRow.entrypoint) || 'src/index.ts',
          text(baseRow.compatibility_date) || '2025-01-01',
        ]
      )
      // The preview hostname routes without a DNS proof, so a name another
      // team released within the cooldown is refused, as for custom hostnames.
      await assertReleaseCooldownClear(client, hostname, input.teamId)
      await claimHostname(client, {
        workerId: previewWorkerId,
        hostname,
        status: 'VERIFIED',
        kind: 'MANAGED',
      })

      // Current base-Worker secrets are copied encrypted under the preview
      // Worker's own AAD so a candidate using production secrets behaves the
      // same at its preview URL. Teardown deletes them with the Worker row.
      const secretRows = await client.query(
        'select key, value from plane_secrets where worker_id=$1 order by key',
        [baseWorkerId]
      )
      for (const secret of secretRows.rows as { key: string; value: string }[]) {
        const plaintext = deps.secrets.decrypt(
          secret.value,
          secretContexts.workerSecret(baseWorkerId, secret.key)
        )
        await client.query('insert into plane_secrets (worker_id, key, value) values ($1,$2,$3)', [
          previewWorkerId,
          secret.key,
          deps.secrets.encrypt(plaintext, secretContexts.workerSecret(previewWorkerId, secret.key)),
        ])
      }

      // Carry the source map across to the preview Worker so exception logs
      // from the preview clone still remap to original source locations.
      const sourceMapRow = await client.query<{ source_map: string }>(
        `select source_map from plane_bundle_source_maps
          where worker_id=$1 and bundle_sha256=$2`,
        [baseWorkerId, source.bundleSha256]
      )
      const sourceMapText = sourceMapRow.rows[0]?.source_map

      const selfClasses = new Set<string>(source.exportedClassNames ?? [])
      const selfPrefix = `${baseWorkerId}:`
      const bindings = (source.bindings ?? []).map((binding) => {
        if (
          binding.type === 'DO' &&
          typeof binding.resourceId === 'string' &&
          binding.resourceId.startsWith(selfPrefix)
        ) {
          const className = binding.resourceId.slice(selfPrefix.length)
          selfClasses.add(className)
          return {
            ...binding,
            resourceId: `${previewWorkerId}:${className}`,
          }
        }
        return { ...binding }
      })
      const vars: VersionBody['vars'] = {
        ...(source.varValues ?? {}),
        ...((source.jsonVars ?? {}) as Record<string, never>),
      }
      const versionBody = {
        versionId: previewVersionId,
        bundleSha256: source.bundleSha256,
        ...(typeof source.bundleBytes === 'number' ? { bundleBytes: source.bundleBytes } : {}),
        mainModule: source.mainModule ?? 'index.js',
        modules: source.modules ?? [],
        compatibilityDate: source.compatibilityDate,
        compatibilityFlags: [...(source.compatibilityFlags ?? [])],
        crons: [],
        ...(source.quotas ? { quotas: source.quotas } : {}),
        vars,
        bindings: bindings as unknown as VersionBody['bindings'],
        ...(source.observability ? { observability: source.observability } : {}),
        ...(source.cache ? { cache: source.cache } : {}),
        ...(source.tag ? { tag: source.tag } : {}),
        ...(source.versionMetadata ? { versionMetadata: source.versionMetadata } : {}),
        queueConsumers: [],
        tailConsumers: [],
        streamingTailConsumers: [],
        ...(source.assetsRouting ? { assetsRouting: source.assetsRouting } : {}),
        assetsRunWorkerFirst: source.assetsRunWorkerFirst ?? [],
        ...(source.assetsBasePath ? { assetsBasePath: source.assetsBasePath } : {}),
        ...(selfClasses.size ? { exportedClassNames: [...selfClasses].sort() } : {}),
        ...(sourceMapText ? { sourceMap: { text: sourceMapText } } : {}),
      } as unknown as VersionBody

      const createdVersion = await createVersionInTransaction(
        deps,
        previewWorkerId,
        versionBody,
        client,
        input.actorId
      )
      await activateVersionInTransaction(tx, input.teamId, previewWorkerId, createdVersion.version)

      const inserted = (
        await client.query(
          `insert into plane_version_previews
             (preview_id, team_id, cell_id, base_worker_id, base_worker_name, version_id,
              preview_worker_id, preview_worker_name, preview_version_id, hostname,
              access_mode, access_token, access_token_sha256, status, expires_at)
           values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,'ACTIVE',
                   now() + make_interval(secs => $14))
           returning *`,
          [
            previewId,
            input.teamId,
            input.cellId,
            baseWorkerId,
            input.workerName,
            sourceVersionId,
            previewWorkerId,
            previewWorkerName,
            createdVersion.version.versionId,
            hostname,
            input.accessMode,
            token
              ? deps.secrets.encrypt(token, secretContexts.versionPreviewAccessToken(previewId))
              : null,
            token ? previewTokenSha256(token) : null,
            input.ttlSeconds,
          ]
        )
      ).rows[0] as SqlRow

      let revision: number | null = null
      if (deps.signing) {
        revision = await publishCellInTransaction(tx, {
          cellId: input.cellId,
          signing: deps.signing,
          cause: 'DEPLOY',
          workerId: previewWorkerId,
          versionId: createdVersion.version.versionId,
          requestTeamId: input.teamId,
        })
      }
      return { preview: mapVersionPreview(inserted), created: true, revision }
    },
    {
      beforeCellLock: async (client) => {
        // Team preview quota, per-version idempotency and the team Worker
        // quota are acquired before the cell row lock, matching the git
        // preview creation order (no inverted lock acquisition).
        await lockPreviewKey(client, `plane-preview-team:${input.teamId}`)
        await lockPreviewKey(client, `plane-version-preview:${baseWorkerId}:${sourceVersionId}`)
        await lockTeamWorkerQuota(client, input.teamId)
      },
    }
  )
}

export interface VersionPreviewTeardownDeps {
  pool: Pool
  signing?: SnapshotSigningContext | null
  metrics?: MetricsStore
  /** The plane-local log store; when present, the preview worker's SQLite
   * rows are purged alongside the SQL plane_logs rows for the same reuse
   * hazard. */
  logstore?: LogStore
}

export async function teardownVersionPreview(
  deps: VersionPreviewTeardownDeps,
  previewId: string
): Promise<'TORN_DOWN' | 'SKIPPED'> {
  const found = await deps.pool.query(
    `select preview_id, preview_worker_id, cell_id, team_id
       from plane_version_previews
      where preview_id=$1 and status='TEARDOWN_PENDING'`,
    [previewId]
  )
  const row = found.rows[0] as SqlRow | undefined
  if (!row) return 'SKIPPED'
  const workerId = text(row.preview_worker_id)
  const cellId = text(row.cell_id)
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
          if (revision === null) {
            throw new Error('version preview teardown requires a publication revision')
          }
          await tx.deleteWorker(workerId, [], { revision, actorId: 'plane-version-previews' })
        }
      )
    } catch (error) {
      if (!(error instanceof Error) || !/has no state row/.test(error.message)) throw error
      await deleteWorkerRowAndRevokeDeployHooks(deps.pool, workerId, cellId)
    }
    try {
      if (deps.metrics) purgeWorkerMetrics(deps.metrics, cellId, workerId)
    } catch (error) {
      console.warn('version preview worker metrics cleanup failed', {
        cell: cellId,
        worker: workerId,
        error,
      })
    }
  }
  // Purge even when the worker row is already gone: a retried teardown after
  // a crash between worker deletion and this step must still remove leftover
  // log rows; ensureQueued covers an older row already gone.
  try {
    await purgeQueuedWorkerLogs(deps, cellId, workerId, { ensureQueued: true })
  } catch (error) {
    console.warn('version preview worker logs cleanup failed', {
      cell: cellId,
      worker: workerId,
      error,
    })
  }
  await deps.pool.query(
    `update plane_version_previews
        set status=coalesce(teardown_status, 'DELETED'), access_token=null,
            closed_at=now(), updated_at=now()
      where preview_id=$1 and status='TEARDOWN_PENDING'`,
    [previewId]
  )
  return 'TORN_DOWN'
}

export async function teardownVersionPreviews(
  deps: VersionPreviewTeardownDeps,
  previewIds: readonly string[]
): Promise<{ tornDown: number; failed: number }> {
  let tornDown = 0
  let failed = 0
  for (const id of previewIds) {
    try {
      if ((await teardownVersionPreview(deps, id)) === 'TORN_DOWN') tornDown++
    } catch (error) {
      failed++
      console.error(
        '[openflare-plane] version preview teardown failed:',
        id,
        error instanceof Error ? error.message : 'unknown error'
      )
    }
  }
  return { tornDown, failed }
}

export async function sweepVersionPreviews(
  deps: VersionPreviewTeardownDeps,
  opts: { limit?: number } = {}
): Promise<{ marked: number; tornDown: number; failed: number }> {
  const marked = await deps.pool.query(
    `update plane_version_previews p
        set status='TEARDOWN_PENDING', updated_at=now(),
            teardown_status = case
              when not exists (
                select 1 from plane_workers w
                 where w.id=p.base_worker_id and w.team_id=p.team_id and w.cluster_id=p.cell_id
              ) or not exists (
                select 1 from plane_versions v
                 where v.worker_id=p.base_worker_id and v.version_id=p.version_id
              ) then 'ORPHANED'
              when p.expires_at <= now() then 'EXPIRED'
              else 'DELETED' end
      where p.status='ACTIVE'
        and (
          p.expires_at <= now()
          or not exists (
            select 1 from plane_workers w
             where w.id=p.base_worker_id and w.team_id=p.team_id and w.cluster_id=p.cell_id
          )
          or not exists (
            select 1 from plane_versions v
             where v.worker_id=p.base_worker_id and v.version_id=p.version_id
          )
        )
      returning preview_id, team_id, version_id, teardown_status`
  )
  for (const row of marked.rows as SqlRow[]) {
    try {
      await insertAuditEvent(deps.pool, {
        actorKind: 'system',
        actorId: 'plane-version-previews',
        teamId: text(row.team_id),
        action:
          text(row.teardown_status) === 'ORPHANED'
            ? 'worker.version_preview.orphan'
            : 'worker.version_preview.expire',
        resourceKind: 'worker_version_preview',
        resourceId: text(row.preview_id),
        details: { versionId: text(row.version_id), reason: text(row.teardown_status) },
      })
    } catch (error) {
      console.warn('version preview sweep audit failed', {
        preview: text(row.preview_id),
        error: error instanceof Error ? error.message : 'unknown error',
      })
    }
  }
  const pending = await deps.pool.query(
    `select preview_id from plane_version_previews
      where status='TEARDOWN_PENDING' order by updated_at asc limit $1`,
    [opts.limit ?? 50]
  )
  const result = await teardownVersionPreviews(
    deps,
    (pending.rows as SqlRow[]).map((r) => text(r.preview_id))
  )
  return {
    marked: marked.rowCount ?? 0,
    tornDown: result.tornDown,
    failed: result.failed,
  }
}
