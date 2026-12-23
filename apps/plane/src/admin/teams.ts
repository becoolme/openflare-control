import type { Hono } from 'hono'
import { z } from 'zod'
import { OfControlError } from 'openflare-control'
import { auditHint } from '../audit.js'
import {
  type AdminDeps,
  isMaster,
  isUniqueViolation,
  mapTeam,
  parse,
  readJson,
  rows,
  teamId,
} from './context.js'
import { lockTeamWorkerQuota } from '../teamQuotas.js'
import { purgeTeamMetrics } from '../metrics/purge.js'
import { canManageTeamWithRole, lockedActiveTeamRole } from '../teamRoles.js'
import {
  DEFAULT_BUILD_CONCURRENCY,
  DEFAULT_BUILD_MINUTES_MONTH,
  DEFAULT_BUILDS_MONTH,
  DEFAULT_IMAGE_STORAGE_BYTES,
} from '../imageBuildQuotas.js'

export const createTeamInput = z
  .object({
    teamId,
    name: z.string().min(1).max(191),
    plan: z.string().min(1).max(64).optional(),
  })
  .strict()

export const patchTeamInput = z
  .object({
    name: z.string().min(1).max(191).optional(),
    plan: z.string().min(1).max(64).optional(),
    /** Instance owner/admin and team-owner managed: lets deploy-capable members write standalone containers. */
    allowMemberContainerDeploy: z.boolean().optional(),
    quotas: z
      .object({
        /** Advisory monthly request threshold, used for usage reporting. */
        requestsMonth: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).optional(),
        /** Advisory monthly CPU threshold, used for usage reporting. */
        cpuMsMonth: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).optional(),
        /** Hard Worker limit for the team. `null` means unlimited. */
        workersMax: z.number().int().min(0).max(2_147_483_647).nullable().optional(),
        /** Concurrent pull request previews (live preview Workers and apps) per team. */
        previewsMax: z.number().int().min(0).max(10_000).optional(),
        /** Concurrent live standalone-app previews per team. Zero disables them. */
        appPreviewsMax: z.number().int().min(0).max(10_000).optional(),
        /** Compressed build-context bytes retained across all uploads. Null uses the platform default; zero disables uploads. */
        uploadStorageBytes: z
          .number()
          .int()
          .min(0)
          .max(Number.MAX_SAFE_INTEGER)
          .nullable()
          .optional(),
        /** Concurrent non-terminal image builds. Null uses the platform default; zero disables builds. */
        buildConcurrency: z.number().int().min(0).max(2_147_483_647).nullable().optional(),
        /** Image builds admitted per UTC month. Null uses the platform default; zero disables builds. */
        buildsMonth: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).nullable().optional(),
        /** Build minutes per UTC month, actual plus estimated. Null uses the platform default; zero disables builds. */
        buildMinutesMonth: z
          .number()
          .int()
          .min(0)
          .max(Number.MAX_SAFE_INTEGER)
          .nullable()
          .optional(),
        /** Unique referenced image blob bytes retained for the team. Null uses the platform default; zero disables the completion check. */
        imageStorageBytes: z
          .number()
          .int()
          .min(0)
          .max(Number.MAX_SAFE_INTEGER)
          .nullable()
          .optional(),
      })
      .strict()
      .optional(),
  })
  .strict()

export function registerTeams(app: Hono, deps: AdminDeps): void {
  app.get('/api/v1/teams', async (c) => {
    const list = await rows(
      deps,
      `select t.*, q.requests_month, q.cpu_ms_month, q.workers_max, q.previews_max, q.app_previews_max, q.upload_storage_bytes, q.build_concurrency, q.builds_month, q.build_minutes_month, q.image_storage_bytes,
              (select count(*)::int from plane_workers w where w.team_id=t.team_id) as workers
         from plane_teams t left join plane_team_quotas q using (team_id)
        order by t.team_id`
    )
    return c.json({ data: { teams: list.map(mapTeam) } })
  })

  app.post('/api/v1/teams', async (c) => {
    const body = parse(createTeamInput, await readJson(c))
    const client = await deps.pool.connect()
    auditHint(c, {
      teamId: body.teamId,
      resourceId: body.teamId,
      details: { plan: body.plan ?? null },
    })
    try {
      await client.query('begin')
      await client
        .query(`insert into plane_teams (team_id, name, plan) values ($1,$2,$3)`, [
          body.teamId,
          body.name,
          body.plan ?? 'Free',
        ])
        .catch((error: unknown) => {
          if (isUniqueViolation(error)) {
            throw new OfControlError(409, 'That team already exists', 'OF_TEAM_EXISTS')
          }
          throw error
        })
      await client.query(
        'insert into plane_team_quotas (team_id) values ($1) on conflict (team_id) do nothing',
        [body.teamId]
      )
      await client.query('commit')
    } catch (error) {
      await client.query('rollback')
      throw error
    } finally {
      client.release()
    }
    const [team] = await rows(
      deps,
      `select t.*, q.requests_month, q.cpu_ms_month, q.workers_max, q.previews_max, q.app_previews_max, q.upload_storage_bytes, q.build_concurrency, q.builds_month, q.build_minutes_month, q.image_storage_bytes
         from plane_teams t left join plane_team_quotas q using (team_id)
        where t.team_id=$1`,
      [body.teamId]
    )
    if (!team) throw new OfControlError(500, 'Team insert did not round-trip')
    return c.json({ data: { team: mapTeam(team) } }, 201)
  })

  app.get('/api/v1/teams/:teamId', async (c) => {
    const [team] = await rows(
      deps,
      `select t.*, q.requests_month, q.cpu_ms_month, q.workers_max, q.previews_max, q.app_previews_max, q.upload_storage_bytes, q.build_concurrency, q.builds_month, q.build_minutes_month, q.image_storage_bytes,
              (select count(*)::int from plane_workers w where w.team_id=t.team_id) as workers
         from plane_teams t left join plane_team_quotas q using (team_id)
        where t.team_id=$1`,
      [c.req.param('teamId')]
    )
    if (!team) throw new OfControlError(404, 'Team not found')
    return c.json({ data: { team: mapTeam(team) } })
  })

  app.patch('/api/v1/teams/:teamId', async (c) => {
    const id = c.req.param('teamId')
    const body = parse(patchTeamInput, await readJson(c))
    const memberLogin = isMaster(c)
      ? null
      : ((c.get('member') as { login?: string } | undefined)?.login ?? null)
    if (memberLogin && Object.keys(body).some((key) => key !== 'allowMemberContainerDeploy')) {
      // Every caller here already holds the team owner role: admission denies
      // viewers, deployers and member API keys before the handler. What remains
      // is the instance-owner/admin boundary the member surface uses everywhere.
      throw new OfControlError(
        403,
        'Team owners can change only the member container-deploy policy; instance owners and admins manage the rest'
      )
    }
    const client = await deps.pool.connect()
    try {
      await client.query('begin')
      const upd = await client.query(
        `update plane_teams set name=coalesce($2,name), plan=coalesce($3,plan),
                allow_member_container_deploy=coalesce($4,allow_member_container_deploy)
          where team_id=$1 returning *`,
        [id, body.name ?? null, body.plan ?? null, body.allowMemberContainerDeploy ?? null]
      )
      if (upd.rowCount === 0) throw new OfControlError(404, 'Team not found')
      if (memberLogin) {
        // The route-admission role check is only a snapshot. The update above
        // holds the team row until commit; every membership mutation takes
        // the same lock first, so re-reading the caller here linearizes this
        // policy change against a concurrent owner revocation.
        const callerRole = await lockedActiveTeamRole(client, id, memberLogin)
        if (!callerRole || !canManageTeamWithRole(callerRole)) {
          throw new OfControlError(
            403,
            'Changing team policy requires the team owner role with the member credential or a console session',
            'OF_TEAM_OWNER_REQUIRED'
          )
        }
      }
      if (body.quotas) {
        // `workersMax` is nullable and `null` is meaningful (unlimited), so it
        // cannot use coalesce like the other fields: an omitted value keeps
        // the stored limit, while an explicit null clears it.
        const workersMaxProvided = Object.hasOwn(body.quotas, 'workersMax')
        const uploadStorageBytesProvided = Object.hasOwn(body.quotas, 'uploadStorageBytes')
        const buildConcurrencyProvided = Object.hasOwn(body.quotas, 'buildConcurrency')
        const buildsMonthProvided = Object.hasOwn(body.quotas, 'buildsMonth')
        const buildMinutesMonthProvided = Object.hasOwn(body.quotas, 'buildMinutesMonth')
        const imageStorageBytesProvided = Object.hasOwn(body.quotas, 'imageStorageBytes')
        await client.query(
          `insert into plane_team_quotas
             (team_id, requests_month, cpu_ms_month, workers_max, previews_max,
              app_previews_max, upload_storage_bytes, build_concurrency, builds_month,
              build_minutes_month, image_storage_bytes)
           values ($1, coalesce($2::bigint,100000000), coalesce($3::bigint,3600000000),
                   case when $6::boolean then $4::integer else 100 end,
                   coalesce($5::integer,10),
                   coalesce($9::integer,3),
                   case when $8::boolean then $7::bigint else null end,
                   case when $11::boolean then $10::integer else $16::integer end,
                   case when $13::boolean then $12::integer else $17::integer end,
                   case when $15::boolean then $14::integer else $18::integer end,
                   case when $20::boolean then $19::bigint else $21::bigint end)
           on conflict (team_id) do update set
             requests_month=coalesce($2, plane_team_quotas.requests_month),
             cpu_ms_month=coalesce($3, plane_team_quotas.cpu_ms_month),
             workers_max=case when $6::boolean then $4::integer else plane_team_quotas.workers_max end,
             previews_max=coalesce($5, plane_team_quotas.previews_max),
             app_previews_max=coalesce($9, plane_team_quotas.app_previews_max),
             upload_storage_bytes=case when $8::boolean then $7::bigint else plane_team_quotas.upload_storage_bytes end,
             build_concurrency=case when $11::boolean then $10::integer else plane_team_quotas.build_concurrency end,
             builds_month=case when $13::boolean then $12::integer else plane_team_quotas.builds_month end,
             build_minutes_month=case when $15::boolean then $14::integer else plane_team_quotas.build_minutes_month end,
             image_storage_bytes=case when $20::boolean then $19::bigint else plane_team_quotas.image_storage_bytes end`,
          [
            id,
            body.quotas.requestsMonth ?? null,
            body.quotas.cpuMsMonth ?? null,
            body.quotas.workersMax ?? null,
            body.quotas.previewsMax ?? null,
            workersMaxProvided,
            body.quotas.uploadStorageBytes ?? null,
            uploadStorageBytesProvided,
            body.quotas.appPreviewsMax ?? null,
            body.quotas.buildConcurrency ?? null,
            buildConcurrencyProvided,
            body.quotas.buildsMonth ?? null,
            buildsMonthProvided,
            body.quotas.buildMinutesMonth ?? null,
            buildMinutesMonthProvided,
            DEFAULT_BUILD_CONCURRENCY,
            DEFAULT_BUILDS_MONTH,
            DEFAULT_BUILD_MINUTES_MONTH,
            body.quotas.imageStorageBytes ?? null,
            imageStorageBytesProvided,
            DEFAULT_IMAGE_STORAGE_BYTES,
          ]
        )
      }
      await client.query('commit')
    } catch (error) {
      await client.query('rollback')
      throw error
    } finally {
      client.release()
    }
    const [team] = await rows(
      deps,
      `select t.*, q.requests_month, q.cpu_ms_month, q.workers_max, q.previews_max, q.app_previews_max, q.upload_storage_bytes, q.build_concurrency, q.builds_month, q.build_minutes_month, q.image_storage_bytes
         from plane_teams t left join plane_team_quotas q using (team_id)
        where t.team_id=$1`,
      [id]
    )
    if (!team) throw new OfControlError(404, 'Team not found')
    return c.json({ data: { team: mapTeam(team) } })
  })

  app.delete('/api/v1/teams/:teamId', async (c) => {
    const id = c.req.param('teamId')
    const [count] = await rows(
      deps,
      'select count(*)::int as n from plane_workers where team_id=$1',
      [id]
    )
    if (Number(count!.n) > 0) {
      throw new OfControlError(409, 'Team still has workers', 'OF_TEAM_NOT_EMPTY')
    }
    const [containers] = await rows(
      deps,
      'select count(*)::int as n from plane_containers where team_id=$1 and deleted_at is null',
      [id]
    )
    if (Number(containers!.n) > 0) {
      throw new OfControlError(409, 'Team still has containers', 'OF_TEAM_NOT_EMPTY')
    }
    // Asset rows are team-scoped across cells; their fs payloads are removed
    // through the store after commit so an abort can't orphan row state. The
    // digests are collected inside the transaction, under the same advisory
    // lock every upload path takes, so an upload that commits cannot slip in
    // between the collection and the row delete and leak its bytes.
    let assetRows: { manifests: { digest: string }[]; objects: { digest: string }[] } | null = null
    let d1TransferArtifacts: { cell_id: string; artifact_id: string }[]
    const client = await deps.pool.connect()
    try {
      await client.query('begin')
      // The upload paths (admin object/manifest PUT and the version asset
      // claim) hold this lock while they write rows and bytes, so holding it
      // for the whole deletion orders the collection before the row delete and
      // nothing can be stored for this team afterwards. It is taken first to
      // match the order those paths use relative to the worker quota lock.
      await client.query('select pg_advisory_xact_lock(hashtext($1))', [`plane-assets:${id}`])
      if (deps.assetStore) {
        assetRows = {
          manifests: (
            await client.query('select digest from plane_asset_manifests where team_id=$1', [id])
          ).rows as { digest: string }[],
          objects: (
            await client.query('select digest from plane_asset_objects where team_id=$1', [id])
          ).rows as { digest: string }[],
        }
      }
      // D1 transfer artifacts are team-scoped too: collect their bytes before
      // the rows go so the store copies can be removed after commit (the
      // signed-download revocation itself is the row + live-catalog join).
      d1TransferArtifacts = (
        await client.query(
          'select cell_id, artifact_id from plane_d1_transfer_artifacts where team_id=$1',
          [id]
        )
      ).rows as { cell_id: string; artifact_id: string }[]
      // Serialize against in-flight creations before believing any count:
      // the pre-transaction reads above are only a fast path. Worker creation
      // inserts under the per-team quota advisory lock and container creation
      // under the per-team project lock, so holding both here means every
      // creation that can still commit has already committed — and is visible
      // to the recount. Without this a worker or container created during the
      // deletion outlives the team and reattaches when the id is recreated.
      await lockTeamWorkerQuota(client, id)
      await client.query('select pg_advisory_xact_lock(hashtextextended($1, 0))', [
        `projects:${id}`,
      ])
      const [workersNow] = (
        await client.query('select count(*)::int as n from plane_workers where team_id=$1', [id])
      ).rows as { n: number }[]
      if (Number(workersNow?.n ?? 0) > 0) {
        throw new OfControlError(409, 'Team still has workers', 'OF_TEAM_NOT_EMPTY')
      }
      const [containersNow] = (
        await client.query(
          'select count(*)::int as n from plane_containers where team_id=$1 and deleted_at is null',
          [id]
        )
      ).rows as { n: number }[]
      if (Number(containersNow?.n ?? 0) > 0) {
        throw new OfControlError(409, 'Team still has containers', 'OF_TEAM_NOT_EMPTY')
      }
      // Team-scoped resources carry no cascade FK — leaving them behind
      // reattaches the dead team's catalog (and quota accounting) when the
      // team id is reused. Ops referencing those resources resurrect the
      // same way: ids are generatedId(cell:team:kind:name), so a recreated
      // same-named resource inherits the dead team's queued/resulted ops.
      // Delete ops first, while the resource rows they key on still exist.
      await client.query(
        `delete from plane_d1_ops
          where database_id in (select database_id from plane_d1_databases where team_id=$1)`,
        [id]
      )
      // Worker-scoped ops (WF_* carry worker_id=`team:name`, resource_key=
      // workflow name) resurrect the same way through the deterministic
      // worker id; team ids can't contain LIKE metacharacters. The union is
      // kind-filtered so another team's workflow that happens to be named
      // like a resource id keeps its ops.
      await client.query(
        `delete from plane_cell_ops
          where worker_id like $1 || ':%'
             or (kind not like 'WF\\_%'
                 and resource_key in (
                   select bucket_id from plane_r2_buckets where team_id=$1
                   union all select physical_id from plane_kv_namespaces where team_id=$1
                   union all select index_id from plane_vectorize_indexes where team_id=$1
                   union all select queue_id from plane_queues where team_id=$1
                   union all select hyperdrive_id from plane_hyperdrives where team_id=$1
                   union all select stream_id from plane_k2_streams where team_id=$1
                   union all select database_id from plane_d1_databases where team_id=$1
                 ))`,
        [id]
      )
      // Log rows key on the deterministic worker id (`team:name`), not on any
      // live worker row — the workers are long deleted by the time the team
      // can be. Left behind, a recreated team re-attaching a same-named
      // worker would inherit the dead tenant's retained logs.
      await client.query("delete from plane_logs where worker_id like $1 || ':%'", [id])
      // Per-minute meter rollups carry team_id (derived from the deterministic
      // worker id at fold time) but no FK to plane_teams. Left behind, a
      // recreated team id re-attaching a same-named worker would inherit the
      // dead tenant's retained usage counters; the usage/series query also
      // bounds buckets by the team row's created_at for rows that somehow
      // survive this delete (for example a late batch folded in afterwards).
      await client.query('delete from plane_meter_usage_rollups where team_id=$1', [id])
      // Alert state rows carry team_id for every team-scoped rule (user
      // rules copy the rule's team, container_mem copies the series label);
      // the rules themselves cascade with the team, but their state rows
      // have no foreign key. A recreated team id would otherwise inherit the
      // dead tenant's firing/resolved history.
      await client.query('delete from plane_metric_alerts where team_id=$1', [id])
      // Deploy hooks outlive manual revocation for audit, but they must not
      // outlive their owning team as usable bearer credentials. Team ids are
      // operator-chosen and reusable, and worker ids derive from them, so an
      // unrevoked row would revive against a same-named worker in a recreated
      // team. Stamp revocation here rather than deleting the audit rows.
      await client.query(
        'update plane_deploy_hooks set revoked_at=now() where team_id=$1 and revoked_at is null',
        [id]
      )
      await client.query('delete from plane_flagship_apps where team_id=$1', [id])
      // Bundle quota claims are keyed by the team id alone; without this a
      // recreated team would inherit the deleted team's charged bytes or its
      // legacy-backfill completion marker.
      await client.query('delete from plane_team_bundles where team_id=$1', [id])
      await client.query('delete from plane_team_bundle_backfills where team_id=$1', [id])
      await client.query('delete from plane_vectorize_indexes where team_id=$1', [id])
      await client.query('delete from plane_secrets_store where team_id=$1', [id])
      await client.query('delete from plane_mtls_certificates where team_id=$1', [id])
      await client.query('delete from plane_hyperdrives where team_id=$1', [id])
      // Bound artifacts already cascaded with their cell ops above; this
      // removes unbound import assets, which carry no op to cascade from.
      // Either way no signed download can outlive the team.
      await client.query('delete from plane_d1_transfer_artifacts where team_id=$1', [id])
      await client.query('delete from plane_d1_databases where team_id=$1', [id])
      // Mount rows carry the encrypted remote credentials and the namespace
      // reservation; orphaned they would reattach to a recreated same-id
      // team, exactly the reuse hazard this transaction exists to prevent.
      // They outlive their bucket by design, so nothing else in this list
      // reaches them.
      await client.query('delete from plane_r2_mounts where team_id=$1', [id])
      await client.query('delete from plane_r2_buckets where team_id=$1', [id])
      await client.query('delete from plane_kv_namespaces where team_id=$1', [id])
      await client.query('delete from plane_queues where team_id=$1', [id])
      await client.query('delete from plane_k2_streams where team_id=$1', [id])
      await client.query('delete from plane_pg_tenants where team_id=$1', [id])
      await client.query('delete from plane_asset_manifests where team_id=$1', [id])
      await client.query('delete from plane_asset_objects where team_id=$1', [id])
      // Deleted containers keep rows for volume retention; the team is going
      // away, so purge every retained volume now (tombstones outlive the
      // rows and ride the next publication of each cell).
      await client.query(
        `insert into plane_container_deletions (team_id, cluster_id, container_id, volume_id, revision)
         select v.team_id, v.cluster_id, v.container_id, v.volume_id, c.revision
           from plane_container_volumes v join plane_cells c on c.cluster_id = v.cluster_id
          where v.team_id=$1 and v.purged_at is null`,
        [id]
      )
      await client.query('delete from plane_containers where team_id=$1', [id])
      // Feature override rows key their team through the polymorphic scope
      // pair, so no database cascade can reach them. A recreated team id must
      // not inherit the dead team's switches.
      await client.query("delete from plane_feature_overrides where scope='team' and scope_id=$1", [
        id,
      ])
      // Audit events are append-only and outlive the team (retention prunes them).
      await client.query('delete from plane_projects where team_id=$1', [id])
      const deleted = await client.query('delete from plane_teams where team_id=$1', [id])
      if (deleted.rowCount === 0) throw new OfControlError(404, 'Team not found')
      await client.query('commit')
      deps.featureFlags?.forgetTeam(id)
    } catch (error) {
      await client.query('rollback')
      throw error
    } finally {
      client.release()
    }
    // The logstore is a separate SQLite store, so it cannot join the
    // postgres transaction; purge it best-effort after commit. A failure
    // here leaves rows a recreated team could read — surface it loudly
    // rather than swallowing it like the payload-file best-effort above,
    // because unlike those files these rows stay queryable through the API.
    if (deps.logstore) {
      try {
        await deps.logstore.deleteTeamRows(id)
      } catch (error) {
        console.error(
          `team ${id} deleted but its logstore rows survive: ` +
            (error instanceof Error ? error.message : String(error))
        )
      }
    }
    // The SQLite metrics store is separate for the same reason; left
    // behind, its tenant and worker series — keyed by the deterministic
    // team and worker ids — reattach to a recreated team id and are
    // readable through the per-worker metrics reads. Same loud failure as
    // the logstore purge above: these rows stay queryable through the API.
    try {
      purgeTeamMetrics(deps.metrics, id)
    } catch (error) {
      console.error(
        `team ${id} deleted but its metrics series survive: ` +
          (error instanceof Error ? error.message : String(error))
      )
    }
    if (assetRows && deps.assetStore) {
      // Best-effort, but never silent: the orphan sweep can reclaim a leaked
      // file after its grace window, but until then a failed delete leaves it
      // unreachable on disk.
      for (const row of assetRows.manifests) {
        try {
          await deps.assetStore.deleteManifest(id, row.digest)
        } catch (error) {
          console.error(
            `team ${id} deleted but asset manifest ${row.digest} survives: ` +
              (error instanceof Error ? error.message : String(error))
          )
        }
      }
      for (const row of assetRows.objects) {
        try {
          await deps.assetStore.deleteObject(id, row.digest)
        } catch (error) {
          console.error(
            `team ${id} deleted but asset object ${row.digest} survives: ` +
              (error instanceof Error ? error.message : String(error))
          )
        }
      }
    }
    if (deps.d1TransferArtifactStore) {
      for (const row of d1TransferArtifacts) {
        try {
          await deps.d1TransferArtifactStore.delete(String(row.cell_id), String(row.artifact_id))
        } catch {
          // ignore: best-effort byte cleanup after the row is gone; the
          // prune scan collects orphaned bytes, so a failed delete only
          // leaves them unreachable on disk until then.
        }
      }
    }
    return c.json({ data: { deleted: true } })
  })
}
