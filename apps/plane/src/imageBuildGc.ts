/**
 * Build-image garbage collection and terminal build-row retention
 * (docs/image-build-pipeline.md §12.2, §12.3).
 *
 * Image GC runs inside the retention sweep. Per container it keeps:
 *
 * - the active deployment's digest, always — even when it falls outside
 *   the keep window;
 * - every digest referenced by the last `PLANE_BUILD_IMAGE_KEEP`
 *   successful (ACTIVE) deployments;
 * - every digest referenced by a queued, preparing, building or pushing
 *   build.
 *
 * Every other succeeded build's tag is deleted from the first-party build
 * registry by tag, in bounded batches. Progress is recorded per tag in
 * `plane_collected_build_image_tags`; only after no uncollected succeeded tag
 * still references a digest is that digest recorded in
 * `plane_collected_build_images` so a later rollback to it fails with
 * `OF_DEPLOYMENT_IMAGE_GONE` instead of re-pulling a missing image. The
 * registry's own blob GC reclaims layers afterwards; this module never
 * deletes outside the configured registry and the build's own
 * `<teamId>/<containerName>` repository with its `build-<buildId>` tag.
 *
 * Terminal build rows are retained for `PLANE_BUILD_RETENTION_DAYS` or as
 * long as the linked deployment row exists, whichever is longer. Stage
 * logs are deleted with their build row.
 */
import type { Pool, PoolClient } from 'pg'
import { forgetTeamImageBlobs } from './imageBuildQuotas.js'
import { resolveBatchedDeleteOptions, type BatchedDeleteOptions } from './retentionBatch.js'
import {
  normalizeImageBuildRegistryCredentials,
  type ImageBuildPushCredentialProvider,
  defaultImageBuildPushCredentialProvider,
} from './imageBuilds.js'
import { normalizeRegistryHost, parseImageReference } from './imageResolver.js'
import { containerLock } from './containerLocks.js'
import { sqlFragment } from './sqlFragment.js'

/** Successful deployments whose digests image GC keeps per container. */
export const DEFAULT_BUILD_IMAGE_KEEP = 10
/** Hard bound for `PLANE_BUILD_IMAGE_KEEP`. */
export const MAX_BUILD_IMAGE_KEEP = 1_000
/** Terminal build-row retention window in days. */
export const DEFAULT_BUILD_RETENTION_DAYS = 30
/** Hard bound for `PLANE_BUILD_RETENTION_DAYS`. */
export const MAX_BUILD_RETENTION_DAYS = 3_650
/** Tag deletions per retention pass unless the caller bounds them lower. */
export const DEFAULT_BUILD_IMAGE_GC_BATCH_SIZE = 100

const DIGEST_PATTERN = /^sha256:[0-9a-f]{64}$/
const TERMINAL_BUILD_STATUSES = "'SUCCEEDED','FAILED','CANCELED','SUPERSEDED'"
const NON_TERMINAL_BUILD_STATUSES = "'QUEUED','PREPARING','BUILDING','PUSHING'"

/** Delete one registry tag. Resolves `'gone'` when the tag no longer exists. */
export type BuildImageTagDeleter = (input: {
  registry: string
  repository: string
  tag: string
  username: string
  password: string
}) => Promise<'deleted' | 'gone'>

export interface BuildImageGcDeps {
  /** Normalized first-party build registry host; the only deletable namespace. */
  registry: string
  /** Deletes one tag; the real implementation is the pinned HTTPS deleter. */
  deleteTag: BuildImageTagDeleter
  /** Per-team push credential issuer (push credentials may delete tags). */
  pushCredentialProvider?: ImageBuildPushCredentialProvider
}

export interface BuildImageRetentionReport {
  buildImagesDeleted: number
  buildImagesAlreadyGone: number
  buildImageDeleteFailures: number
  buildImagesSkippedOutsideNamespace: number
  imageBuildsDeleted: number
  buildStageLogsDeleted: number
  truncated: boolean
}

export const emptyBuildImageRetentionReport = (): BuildImageRetentionReport => ({
  buildImagesDeleted: 0,
  buildImagesAlreadyGone: 0,
  buildImageDeleteFailures: 0,
  buildImagesSkippedOutsideNamespace: 0,
  imageBuildsDeleted: 0,
  buildStageLogsDeleted: 0,
  truncated: false,
})

type Queryable = Pick<Pool, 'query'> | PoolClient
type SqlRow = Record<string, unknown>

const text = (value: unknown): string => String(value)

/** The bare digest a deployment row records, from its column or its spec. */
const DEPLOYMENT_DIGEST_SQL = `coalesce(
  d.image_digest,
  case
    when d.spec->>'image' ~ '@sha256:[0-9a-f]{64}$'
      then substring(d.spec->>'image' from '@(sha256:[0-9a-f]{64}$)')
  end
)`

export interface BuildImageCandidate {
  buildId: string
  teamId: string
  cellId: string
  containerId: string
  containerName: string
  lockTeamId: string
  lockCellId: string
  deploymentId: string | null
  digest: string
  imageRef: string
  attempt: number
}

export interface ValidatedBuildImageCandidate {
  registry: string
  repository: string
  tag: string
  digest: string
}

/**
 * The one namespace GC may delete in: the configured registry host, the
 * build's own `<teamId>/<containerName>` repository and its
 * `build-<buildId>` tag, with a well-formed digest. Anything else —
 * another registry, another team's repository, a digest reference, a
 * foreign tag — returns null and is never deleted or recorded.
 */
export function validateBuildImageCandidate(
  registry: string,
  candidate: Pick<
    BuildImageCandidate,
    'buildId' | 'teamId' | 'containerName' | 'digest' | 'imageRef'
  >
): ValidatedBuildImageCandidate | null {
  const configured = normalizeRegistryHost(registry)
  if (!configured) return null
  if (!DIGEST_PATTERN.test(candidate.digest)) return null
  if (!candidate.teamId || !candidate.containerName) return null
  let parsed: ReturnType<typeof parseImageReference>
  try {
    parsed = parseImageReference(candidate.imageRef)
  } catch {
    // ignore: an unparsable stored reference can never be inside the
    // configured namespace, so it is refused rather than deleted.
    return null
  }
  if ((normalizeRegistryHost(parsed.registry) ?? parsed.registry.toLowerCase()) !== configured) {
    return null
  }
  const repository = `${candidate.teamId}/${candidate.containerName}`
  if (parsed.repository !== repository) return null
  const tag = `build-${candidate.buildId}`
  if (parsed.reference !== tag) return null
  return { registry: configured, repository, tag, digest: candidate.digest }
}

/**
 * SQL predicate that is true when `digest` is protected in `containerId` at
 * the current scan point. Shared by the candidate filter and the final
 * pre-delete check so both use the same protection rules.
 */
function digestProtectedSql(containerId: string, digest: string, keep: string): string {
  return `(
    exists (
      select 1
        from plane_containers pc
        join plane_container_deployments d
          on d.deployment_id = pc.active_deployment_id
       where pc.container_id = ${containerId} and ${DEPLOYMENT_DIGEST_SQL} = ${digest}
    )
    or exists (
      select 1 from (
        select ${DEPLOYMENT_DIGEST_SQL} as digest,
               row_number() over (
                 partition by d.container_id
                 order by coalesce(d.activated_at, d.finished_at, d.created_at) desc,
                          d.deployment_id desc
               ) as rn
          from plane_container_deployments d
         where d.container_id = ${containerId} and d.status = 'ACTIVE'
      ) ranked
       where ranked.rn <= ${keep} and ranked.digest = ${digest}
    )
    or exists (
      select 1 from plane_image_builds pb
       where pb.container_id = ${containerId}
         and pb.status in (${NON_TERMINAL_BUILD_STATUSES})
         and pb.digest = ${digest}
    )
  )`
}

/** Whether this container's digest is protected from GC right now. */
async function isDigestProtected(
  db: Queryable,
  containerId: string,
  digest: string,
  keep: number
): Promise<boolean> {
  const { rows } = await db.query(
    `select ${sqlFragment(digestProtectedSql('$1', '$2', '$3'))} as protected`,
    [containerId, digest, keep]
  )
  return rows[0]?.protected === true
}

interface TeamCredentials {
  username: string
  password: string
}

/**
 * Delete registry tags for succeeded builds whose digest is outside every
 * keep set. Deletions are bounded by `opts.batchSize` (per pass) and by the
 * batched-delete time budget; a tag is recorded as collected only after the
 * registry confirms the tag is gone, so a registry outage leaves the image
 * rollback-able and retries on the next pass. The digest-level ledger row and
 * blob-ledger cleanup wait until every succeeded build tag for that digest in
 * the repository has been collected. Protected candidates are filtered before
 * the batch limit so a stable set of protected rows cannot starve later
 * eligible builds, and protection is re-checked immediately before each
 * delete to close the race with a new activation or build.
 */
export async function pruneBuildImageTags(
  pool: Pool,
  cfg: { keep: number },
  deps: BuildImageGcDeps,
  opts: BatchedDeleteOptions = {}
): Promise<BuildImageRetentionReport> {
  const report = emptyBuildImageRetentionReport()
  const registry = normalizeRegistryHost(deps.registry)
  if (!registry) return report
  const keep =
    Number.isSafeInteger(cfg.keep) && cfg.keep >= 0
      ? Math.min(cfg.keep, MAX_BUILD_IMAGE_KEEP)
      : DEFAULT_BUILD_IMAGE_KEEP
  const { batchSize, deadline, now } = resolveBatchedDeleteOptions({
    ...opts,
    batchSize: opts.batchSize ?? DEFAULT_BUILD_IMAGE_GC_BATCH_SIZE,
  })
  const provider = deps.pushCredentialProvider ?? defaultImageBuildPushCredentialProvider

  const { rows } = await pool.query(
    `select b.build_id, b.team_id, b.cell_id, b.container_id, b.deployment_id,
            b.digest, b.image_ref, b.attempt_count, c.name as container_name,
            c.team_id as container_team_id, c.cluster_id as container_cell_id
       from plane_image_builds b
       join plane_containers c on c.container_id = b.container_id
      where b.status = 'SUCCEEDED'
        and b.digest is not null
        and b.image_ref is not null
        and c.deleted_at is null
        and b.image_ref = $1::text || '/' || b.team_id || '/' || c.name || ':build-' || b.build_id
        and not ${sqlFragment(digestProtectedSql('b.container_id', 'b.digest', '$3'))}
        and not exists (
          select 1 from plane_collected_build_image_tags t
           where t.registry = $1::text
             and t.repository = b.team_id || '/' || c.name
             and t.tag = 'build-' || b.build_id
        )
      order by b.finished_at asc nulls first, b.build_id asc
      limit $2`,
    [registry, batchSize, keep]
  )
  const candidates = rows as SqlRow[]
  if (candidates.length === batchSize) report.truncated = true

  const credentialsByTeam = new Map<string, TeamCredentials | null>()
  const credentialsFor = async (
    candidate: BuildImageCandidate
  ): Promise<TeamCredentials | null> => {
    if (credentialsByTeam.has(candidate.teamId))
      return credentialsByTeam.get(candidate.teamId) ?? null
    let credentials: TeamCredentials | null = null
    try {
      const issued = normalizeImageBuildRegistryCredentials(
        await provider({
          buildId: candidate.buildId,
          deploymentId: candidate.deploymentId ?? '',
          teamId: candidate.teamId,
          cellId: candidate.cellId,
          containerId: candidate.containerId,
          containerName: candidate.containerName,
          attempt: candidate.attempt,
        })
      )
      if (issued && (normalizeRegistryHost(issued.registry) ?? issued.registry) === registry) {
        credentials = { username: issued.username, password: issued.password }
      }
    } catch {
      // ignore: a credential outage fails this team's deletions closed; the
      // tags stay and the next pass retries with a fresh lookup.
      credentials = null
    }
    credentialsByTeam.set(candidate.teamId, credentials)
    return credentials
  }

  for (const [index, row] of candidates.entries()) {
    if (index > 0 && now() >= deadline) {
      report.truncated = true
      break
    }
    const candidate: BuildImageCandidate = {
      buildId: text(row.build_id),
      teamId: text(row.team_id),
      cellId: text(row.cell_id),
      containerId: text(row.container_id),
      containerName: text(row.container_name),
      lockTeamId: text(row.container_team_id),
      lockCellId: text(row.container_cell_id),
      deploymentId: row.deployment_id == null ? null : text(row.deployment_id),
      digest: text(row.digest),
      imageRef: text(row.image_ref),
      attempt: Number(row.attempt_count),
    }
    const validated = validateBuildImageCandidate(registry, candidate)
    if (!validated) {
      // Unreachable behind the canonical-image_ref candidate filter; kept
      // as the fail-closed namespace guard if the filter ever loosens.
      report.buildImagesSkippedOutsideNamespace += 1
      continue
    }
    const credentials = await credentialsFor(candidate)
    if (!credentials) {
      report.buildImageDeleteFailures += 1
      continue
    }

    const client = await pool.connect()
    let inTransaction = false
    let releaseError: Error | undefined
    const rollback = async () => {
      try {
        await client.query('rollback')
      } catch (error) {
        // ignore: not swallowed; the rollback error is handed to
        // client.release, which destroys the connection instead of pooling it.
        releaseError = error instanceof Error ? error : new Error(String(error))
      }
      inTransaction = false
    }
    try {
      await client.query('begin')
      inTransaction = true
      await containerLock(
        candidate.lockTeamId,
        candidate.lockCellId,
        candidate.containerName
      )(client)
      const current = await client.query(
        `select b.build_id
           from plane_image_builds b
           join plane_containers c on c.container_id = b.container_id
          where b.build_id = $1
            and b.container_id = $2
            and b.status = 'SUCCEEDED'
            and b.digest = $3
            and b.image_ref = $4
            and c.deleted_at is null
            and c.team_id = $7
            and c.cluster_id = $8
            and c.name = $9
            and not exists (
              select 1 from plane_collected_build_image_tags t
               where t.registry = $5::text
                 and t.repository = $6::text
                 and t.tag = 'build-' || b.build_id
            )
          for update of b, c`,
        [
          candidate.buildId,
          candidate.containerId,
          candidate.digest,
          candidate.imageRef,
          validated.registry,
          validated.repository,
          candidate.lockTeamId,
          candidate.lockCellId,
          candidate.containerName,
        ]
      )
      // Re-check protection immediately before the external delete: a
      // rollback or activation that committed since the candidate scan can
      // have made this digest the active one.
      if (
        current.rows.length !== 1 ||
        (await isDigestProtected(client, candidate.containerId, candidate.digest, keep))
      ) {
        await rollback()
        continue
      }

      let outcome: 'deleted' | 'gone'
      try {
        outcome = await deps.deleteTag({
          registry: validated.registry,
          repository: validated.repository,
          tag: validated.tag,
          username: credentials.username,
          password: credentials.password,
        })
      } catch {
        // ignore: the tag stays, nothing is recorded, and the next pass
        // retries. The error text is deliberately not surfaced: it must
        // never carry a credential or token value into the report.
        await rollback()
        report.buildImageDeleteFailures += 1
        continue
      }
      // Serialize per repository+digest so concurrent sweeps cannot both see
      // a sibling tag as still uncollected and leave the digest unrecorded.
      // Taken after the container lock above; nothing else takes this key,
      // so the container -> digest order cannot invert.
      await client.query('select pg_advisory_xact_lock(hashtextextended($1, 0))', [
        `plane-collected-build-image:${validated.registry}/${validated.repository}@${validated.digest}`,
      ])
      await client.query(
        `insert into plane_collected_build_image_tags
           (registry, repository, tag, digest, team_id, container_id, build_id)
         values ($1,$2,$3,$4,$5,$6,$7)
         on conflict (registry, repository, tag) do update
           set digest = excluded.digest, team_id = excluded.team_id,
               container_id = excluded.container_id, build_id = excluded.build_id,
               collected_at = now()`,
        [
          validated.registry,
          validated.repository,
          validated.tag,
          validated.digest,
          candidate.teamId,
          candidate.containerId,
          candidate.buildId,
        ]
      )
      const remaining = await client.query(
        `select exists (
           select 1
             from plane_image_builds b
             join plane_containers c on c.container_id = b.container_id
            where b.status = 'SUCCEEDED'
              and b.digest = $3
              and c.deleted_at is null
              and b.team_id || '/' || c.name = $2
              and b.image_ref = $1 || '/' || b.team_id || '/' || c.name || ':build-' || b.build_id
              and not exists (
                select 1 from plane_collected_build_image_tags t
                 where t.registry = $1
                   and t.repository = b.team_id || '/' || c.name
                   and t.tag = 'build-' || b.build_id
              )
         ) as referenced`,
        [validated.registry, validated.repository, validated.digest]
      )
      if (remaining.rows[0]?.referenced === true) {
        // Sibling tags still serve this content, so the digest is not
        // collected yet: keep blob accounting and drop any stale digest-level
        // collection recorded before per-tag progress existed.
        await client.query(
          `delete from plane_collected_build_images
            where registry=$1 and repository=$2 and digest=$3`,
          [validated.registry, validated.repository, validated.digest]
        )
      } else {
        await client.query(
          `insert into plane_collected_build_images
             (registry, repository, digest, tag, team_id, container_id, build_id)
           values ($1,$2,$3,$4,$5,$6,$7)
           on conflict (registry, repository, digest) do update
             set tag = excluded.tag, team_id = excluded.team_id,
                 container_id = excluded.container_id, build_id = excluded.build_id,
                 collected_at = now()`,
          [
            validated.registry,
            validated.repository,
            validated.digest,
            validated.tag,
            candidate.teamId,
            candidate.containerId,
            candidate.buildId,
          ]
        )
        // The collected image no longer holds storage the image quota counts;
        // drop its ledger rows so the ledger stays bounded.
        await forgetTeamImageBlobs(client, {
          registry: validated.registry,
          repository: validated.repository,
          digest: validated.digest,
        })
      }
      await client.query('commit')
      inTransaction = false
      if (outcome === 'deleted') report.buildImagesDeleted += 1
      else report.buildImagesAlreadyGone += 1
    } catch (error) {
      if (inTransaction) await rollback()
      throw error
    } finally {
      client.release(releaseError)
    }
  }
  return report
}

/**
 * Delete terminal build rows older than the retention window whose linked
 * deployment row is gone. A build whose deployment is still retained is
 * kept however old it is (§12.3). Stage logs are deleted explicitly with
 * the row and counted; build events cascade.
 */
export async function pruneImageBuildRows(
  pool: Pool,
  cfg: { retentionDays: number },
  opts: BatchedDeleteOptions = {}
): Promise<BuildImageRetentionReport> {
  const report = emptyBuildImageRetentionReport()
  if (!(cfg.retentionDays > 0)) return report
  const retentionDays = Math.min(
    Number.isSafeInteger(cfg.retentionDays) ? cfg.retentionDays : DEFAULT_BUILD_RETENTION_DAYS,
    MAX_BUILD_RETENTION_DAYS
  )
  const { batchSize, deadline, now } = resolveBatchedDeleteOptions(opts)
  for (;;) {
    const client = await pool.connect()
    let deleted = 0
    try {
      await client.query('begin')
      const victims = await client.query(
        `select b.build_id
           from plane_image_builds b
          where b.status in (${sqlFragment(TERMINAL_BUILD_STATUSES)})
            and coalesce(b.finished_at, b.updated_at) < now() - ($1::int * interval '1 day')
            and not exists (
              select 1 from plane_container_deployments d
               where d.build_id = b.build_id or d.deployment_id = b.deployment_id
            )
          order by coalesce(b.finished_at, b.updated_at) asc, b.build_id asc
          limit $2
          for update of b skip locked`,
        [retentionDays, batchSize]
      )
      const ids = (victims.rows as SqlRow[]).map((row) => text(row.build_id))
      if (ids.length > 0) {
        const logs = await client.query(
          'delete from plane_build_stage_logs where build_id = any($1::text[])',
          [ids]
        )
        report.buildStageLogsDeleted += logs.rowCount ?? 0
        const builds = await client.query(
          `delete from plane_image_builds b
            where b.build_id = any($1::text[])
              and b.status in (${sqlFragment(TERMINAL_BUILD_STATUSES)})
              and not exists (
                select 1 from plane_container_deployments d
                 where d.build_id = b.build_id or d.deployment_id = b.deployment_id
              )`,
          [ids]
        )
        deleted = builds.rowCount ?? 0
        report.imageBuildsDeleted += deleted
      }
      await client.query('commit')
    } catch (error) {
      await client.query('rollback').catch(() => undefined)
      throw error
    } finally {
      client.release()
    }
    if (deleted < batchSize) break
    if (now() >= deadline) {
      report.truncated = true
      break
    }
  }
  return report
}

/**
 * One retention pass over build images and build rows: tag GC first (it
 * reads succeeded build rows), then terminal row pruning. Without registry
 * deps only the row pruning runs.
 */
export async function pruneBuildImages(
  pool: Pool,
  cfg: { keep: number; retentionDays: number },
  deps: BuildImageGcDeps | undefined,
  opts: BatchedDeleteOptions = {}
): Promise<BuildImageRetentionReport> {
  const tags = deps
    ? await pruneBuildImageTags(pool, { keep: cfg.keep }, deps, opts)
    : emptyBuildImageRetentionReport()
  const rowsReport = await pruneImageBuildRows(pool, { retentionDays: cfg.retentionDays }, opts)
  return {
    buildImagesDeleted: tags.buildImagesDeleted,
    buildImagesAlreadyGone: tags.buildImagesAlreadyGone,
    buildImageDeleteFailures: tags.buildImageDeleteFailures,
    buildImagesSkippedOutsideNamespace: tags.buildImagesSkippedOutsideNamespace,
    imageBuildsDeleted: rowsReport.imageBuildsDeleted,
    buildStageLogsDeleted: rowsReport.buildStageLogsDeleted,
    truncated: tags.truncated || rowsReport.truncated,
  }
}

export interface CollectedBuildImageRef {
  registry: string
  repository: string
  digest: string
}

/**
 * The collected-ledger key for a deployment spec image, or null when the
 * image string or digest is not a well-formed digest reference. Only
 * digests the GC itself recorded can match, so external-registry images
 * never produce a false collected verdict.
 */
export function collectedBuildImageRef(input: {
  image: string
  digest?: string | null
}): CollectedBuildImageRef | null {
  let parsed: ReturnType<typeof parseImageReference>
  try {
    parsed = parseImageReference(input.image)
  } catch {
    // ignore: a malformed spec image has no collected-ledger key; the
    // rollback proceeds on its other frozen facts.
    return null
  }
  const registry = normalizeRegistryHost(parsed.registry)
  if (!registry) return null
  const digest =
    input.digest && DIGEST_PATTERN.test(input.digest)
      ? input.digest
      : DIGEST_PATTERN.test(parsed.reference)
        ? parsed.reference
        : null
  if (!digest) return null
  return { registry, repository: parsed.repository, digest }
}

export async function isBuildImageCollected(
  db: Queryable,
  ref: CollectedBuildImageRef
): Promise<boolean> {
  const { rows } = await db.query(
    'select 1 from plane_collected_build_images where registry=$1 and repository=$2 and digest=$3',
    [ref.registry, ref.repository, ref.digest]
  )
  return rows.length > 0
}

/** A newly activated build of this digest supersedes an earlier collection. */
/**
 * True when another deployment of the container in the same registry
 * repository, or another succeeded build, still names `digest`. The completion refusal path checks this before it
 * deletes a refused manifest: a rebuild can reproduce the digest an existing
 * (possibly serving or rollback-able) deployment runs, and deleting the
 * manifest by digest would break that deployment.
 */
export async function isBuildImageDigestReferenced(
  db: Queryable,
  input: {
    containerId: string
    deploymentId: string
    buildId: string
    registry: string
    repository: string
    digest: string
  }
): Promise<boolean> {
  // A manifest delete is scoped to one registry repository, so only a
  // deployment whose image lives in that repository can share it; the same
  // digest under another repository is a different manifest entry.
  const { rows } = await db.query(
    `select (
       exists (
         select 1 from plane_container_deployments d
          where d.container_id = $1
            and d.deployment_id <> $2
            and ${sqlFragment(DEPLOYMENT_DIGEST_SQL)} = $4
            and regexp_replace(
                  regexp_replace(coalesce(d.spec->>'image', ''), '@sha256:[0-9a-f]{64}$', ''),
                  ':[^:/]+$', ''
                ) = $5
       )
       or exists (
         select 1 from plane_image_builds b
          where b.container_id = $1
            and b.build_id <> $3
            and b.status = 'SUCCEEDED'
            and b.digest = $4
       )
     ) as referenced`,
    [
      input.containerId,
      input.deploymentId,
      input.buildId,
      input.digest,
      `${input.registry}/${input.repository}`,
    ]
  )
  return rows[0]?.referenced === true
}

export async function clearCollectedBuildImage(
  db: Queryable,
  ref: CollectedBuildImageRef
): Promise<void> {
  await db.query(
    'delete from plane_collected_build_images where registry=$1 and repository=$2 and digest=$3',
    [ref.registry, ref.repository, ref.digest]
  )
}
