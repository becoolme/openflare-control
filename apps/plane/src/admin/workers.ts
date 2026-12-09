import { auditHint } from '../audit.js'
import {
  buildEnvironmentDraft,
  resolveBuildEnvironment,
  readBuildEnvironment,
  sealBuildEnvironment,
} from '../gitBuildEnvironment.js'
import {
  isValidGitBranch,
  isValidGitHubOwner,
  isValidGitHubRepositoryName,
  isValidRootDirectory,
  queueWorkerImport,
} from '../gitDeployments.js'
import { describeLimits } from '../workerLimits.js'
import {
  planTemplate,
  templateNames,
  templateBindings,
  templateCrons,
  templateDurableObjects,
  templateContainers,
  templateCompatibilityFlags,
  templateRequiredCapabilities,
  provisionTemplateResources,
  TemplateReplay,
  type WorkerTemplatePlan,
} from '../workerTemplates.js'
import { nextCronTimes } from '../cronPreview.js'
import { randomBytes } from 'node:crypto'
import type { Hono } from 'hono'
import { z } from 'zod'
import {
  assertWorkerCompatibility,
  assertSecretsStoreBindings,
  workerCompatibilityPolicy,
  buildRuntimeBundle,
  verifyRuntimeBundle,
  OfControlError,
  missingCapabilities,
  validOfCronExpression,
  bundleKeyFor,
  type OfQuotasRecord,
  type OfCellCapabilities,
} from 'openflare-control'
import { isPreviewWorkerName } from '../gitPreviews.js'
import { lockWorkerEnvBeforeCell, mutateCellAndPublish } from '../publish.js'
import { mapTlsWireFields } from '../tlsVerification.js'
import {
  type AdminDeps,
  claimHostname,
  defaultHostnameFor,
  doWorkerLockKey,
  mapWorker,
  parse,
  readJson,
  readBoundedStream,
  requireTeam,
  rows,
  sha256,
  teamId,
  validateManagedHostname,
  workerId,
  workerName,
} from './context.js'
import { assertTeamWorkerQuota, lockTeamWorkerQuota } from '../teamQuotas.js'
import {
  activateVersionInTransaction,
  activateVersionWithVarsAndPublish,
  createVersion,
  createVersionInTransaction,
  isActiveTailTarget,
  isWorkflowTarget,
  lockWorkerEnvAndKeysBeforeCell,
  versionAdmissionLockKeys,
  type ActivatableVersion,
  type CreateVersionResult,
  type DeployMutationResult,
} from './workerVersions.js'
import {
  baseVersionSchema,
  configFields,
  deployBody,
  deploySourceBody,
  editorLimit,
  jsonVariableMap,
  versionBody,
  type VersionBody,
} from './workerVersionSchemas.js'

export {
  activateVersionInTransaction,
  createVersion,
  createVersionInTransaction,
  deployBody,
  lockWorkerEnvAndKeysBeforeCell,
  versionAdmissionLockKeys,
  versionBody,
  type ActivatableVersion,
  type VersionBody,
}

function assertNotSystemWorker(name: string): void {
  if (name.startsWith('sys-'))
    throw new OfControlError(403, 'This Worker is managed by the platform')
  assertNotPreviewWorker(name)
}

/** Preview Workers (`pr-<n>--<worker>`) are owned by the previews lifecycle:
 * their bindings are gated at git deploy time, so direct uploads, activation,
 * edits and deletes through the general Worker routes are refused. Use the
 * previews API to delete one. */
function assertNotPreviewWorker(name: string): void {
  if (isPreviewWorkerName(name))
    throw new OfControlError(
      403,
      'This Worker is a pull request preview; manage it through the previews API',
      'OF_PREVIEW_MANAGED'
    )
}

export const createWorkerInput = z
  .object({
    teamId,
    name: workerName,
    creationKey: z.string().uuid().optional(),
    template: z.enum(templateNames).optional(),
    git: z
      .object({
        installationId: z.string().regex(/^[0-9]{1,39}$/),
        repositoryOwner: z.string().refine(isValidGitHubOwner),
        repositoryName: z.string().refine(isValidGitHubRepositoryName),
        branch: z.string().refine(isValidGitBranch),
        commitSha: z.string().regex(/^(?!0{40}$)[0-9a-f]{40}$/),
        rootDirectory: z.string().refine(isValidRootDirectory).default('.'),
        installCommand: z.string().min(1).max(1024).optional(),
        buildCommand: z.string().min(1).max(1024).optional(),
        buildEnvironment: buildEnvironmentDraft.optional(),
      })
      .strict()
      .optional(),
    entrypoint: z.string().min(1).max(255).optional(),
    compatibilityDate: z
      .string()
      .regex(/^\d{4}-\d{2}-\d{2}$/)
      .optional(),
  })
  .strict()

export const patchWorkerInput = z
  .object({
    entrypoint: z.string().min(1).max(255).optional(),
    compatibilityDate: z
      .string()
      .regex(/^\d{4}-\d{2}-\d{2}$/)
      .optional(),
    status: z.enum(['ACTIVE', 'SUSPENDED', 'DELETED']).optional(),
  })
  .strict()

export function registerWorkers(app: Hono, deps: AdminDeps): void {
  app.get('/api/v1/cells/:cellId/teams/:teamId/workers/:name/limits', async (c) => {
    const { cellId, teamId, name } = c.req.param()
    const [row] = await rows(
      deps,
      `select w.active_version_id,w.status,c.capabilities,v.row->'quotas' as quotas,
        (select jsonb_build_object('revision',p.revision::text,'ackStatus',p.ack_status)
         from plane_publications p where p.cell_id=w.cluster_id and p.worker_id=w.id
           and p.version_id=w.active_version_id order by p.revision desc limit 1) as publication
       from plane_workers w join plane_cells c on c.cluster_id=w.cluster_id
       left join plane_versions v on v.worker_id=w.id and v.version_id=w.active_version_id
       where w.id=$1 and w.team_id=$2 and w.cluster_id=$3`,
      [workerId(teamId, name), teamId, cellId]
    )
    if (!row) throw new OfControlError(404, 'Worker not found')
    return c.json({
      data: {
        activeVersionId: row.active_version_id,
        workerStatus: row.status,
        publication: row.publication,
        limits: describeLimits(
          row.quotas as OfQuotasRecord | null,
          row.capabilities as OfCellCapabilities | null
        ),
      },
    })
  })

  app.get('/api/v1/cells/:cellId/teams/:teamId/workers/:name/dependencies', async (c) => {
    const { cellId, teamId, name } = c.req.param()
    const id = workerId(teamId, name)
    const [worker] = await rows(
      deps,
      `select w.id,
      coalesce((select jsonb_agg(jsonb_build_object('direction',case when d.source_id=w.id then 'outbound' else 'inbound' end,
        'workerId',p.id,'name',p.name,'teamId',p.team_id,'status',p.status,'kind',d.kind,
        'binding',d.binding,'entrypoint',d.entrypoint,'versionId',d.version_id)
        order by d.source_id,d.target_id,d.kind,d.binding)
        from plane_worker_dependencies d join plane_workers p
          on p.id=case when d.source_id=w.id then d.target_id else d.source_id end
          and p.cluster_id=w.cluster_id and p.team_id=w.team_id
        where d.cell_id=w.cluster_id and d.team_id=w.team_id and d.source_id<>d.target_id
          and (d.source_id=w.id or d.target_id=w.id)), '[]') as dependencies
      from plane_workers w where w.id=$1 and w.team_id=$2 and w.cluster_id=$3`,
      [id, teamId, cellId]
    )
    if (!worker) throw new OfControlError(404, 'Worker not found')
    return c.json({ data: { workerId: id, dependencies: worker.dependencies } })
  })

  app.get('/api/v1/worker-compatibility', (c) => c.json({ data: workerCompatibilityPolicy }))

  app.get('/api/v1/cron/preview', (c) => {
    const expression = parse(z.string().refine(validOfCronExpression), c.req.query('expression'))
    return c.json({ data: { times: nextCronTimes(expression, Date.now()) } })
  })

  app.get('/api/v1/cells/:cellId/workers', async (c) => {
    const cell = c.req.param('cellId')
    const team = c.req.query('teamId')
    const list = await rows(
      deps,
      `select w.*, v.created_at as deployed_at
         from plane_workers w
         left join plane_versions v on v.worker_id=w.id and v.version_id=w.active_version_id
        where w.cluster_id=$1 and ($2::text is null or w.team_id=$2)
          and w.name not like 'sys-%'
          and w.name !~ '^pr-[0-9]+--'
        order by w.team_id, w.name`,
      [cell, team ?? null]
    )
    return c.json({ data: { workers: list.map(mapWorker) } })
  })

  app.post('/api/v1/cells/:cellId/workers', async (c) => {
    const cell = c.req.param('cellId')
    const body = parse(createWorkerInput, await readJson(c))
    auditHint(c, {
      teamId: body.teamId,
      resourceKind: 'worker',
      resourceId: `${cell}/${body.name}`,
      details: { template: body.template ?? null, git: Boolean(body.git) },
    })
    if (body.template && (!body.creationKey || body.git))
      throw new OfControlError(400, 'A template requires a creation key and a single source')
    if (body.template === 'kv-d1' && body.name.length > 60)
      throw new OfControlError(400, 'KV + D1 Worker names must be at most 60 characters')
    if (body.name.startsWith('sys-'))
      throw new OfControlError(400, 'The sys- name prefix is reserved')
    if (isPreviewWorkerName(body.name))
      throw new OfControlError(400, 'The pr-<number>-- name prefix is reserved for previews')
    const mainModule = body.entrypoint ?? (body.template ? 'main.js' : 'src/index.ts')
    const compatibilityDate = body.compatibilityDate ?? '2025-01-01'
    assertWorkerCompatibility(compatibilityDate, [])
    const template = body.template
      ? planTemplate(body.template, mainModule, compatibilityDate)
      : null
    if (template) {
      // Refuse before any row exists: deploying the template would fail the
      // same check later and leave an empty Worker behind.
      const caps = await deps.store.cellCapabilities(cell)
      const missing =
        caps === null ? [] : missingCapabilities(templateRequiredCapabilities(template), caps)
      if (missing.length > 0)
        throw new OfControlError(
          409,
          `Cell lacks capabilities: ${missing.join(', ')}`,
          'OF_CELL_CAPABILITY_MISSING'
        )
    }
    if (body.git && !body.creationKey)
      throw new OfControlError(400, 'A creation key is required for Git import')
    const buildEnvironment = resolveBuildEnvironment(body.git?.buildEnvironment ?? [])
    const importDigest = body.git
      ? sha256(JSON.stringify({ ...body.git, buildEnvironment: undefined }))
      : null
    let gitDeploymentId: string | undefined
    const id = workerId(body.teamId, body.name)
    await requireTeam(deps, body.teamId)
    // Placement lifecycle gate. A missing row is not an error: cells spring
    // into existence lazily on first publish, so only an explicitly
    // registered DRAINING cell refuses new workers. This is an advisory
    // pre-check — drain is an operator workflow, so the millisecond race
    // against a concurrent status flip carries no meaningful correctness
    // weight and needs no row lock.
    const [cellRow] = await rows(deps, 'select status from plane_cells where cell_id=$1', [cell])
    if (cellRow && String(cellRow.status) === 'DRAINING') {
      throw new OfControlError(
        409,
        'Cell is draining: new worker placement is refused until it is activated again',
        'OF_CELL_DRAINING'
      )
    }
    // Validate before inserting the worker: a reserved label, an invalid base
    // domain, or a generated name that violates the single-label managed
    // invariant must not leave a worker row without its ingress hostname.
    const managed =
      deps.defaultWorkerDomain === undefined
        ? null
        : validateManagedHostname(
            `${body.name}.${deps.defaultWorkerDomain}`,
            deps.defaultWorkerDomain,
            deps.reservedWorkerLabels
          )
    const client = await deps.pool.connect()
    try {
      await client.query('begin')
      // Serialize Worker creation per team, then decide the quota before the
      // insert. An existing id is a retry or conflict, not a new placement, so
      // it skips the quota check and keeps its idempotent response.
      await lockTeamWorkerQuota(client, body.teamId)
      const alreadyExists = await client.query('select 1 from plane_workers where id=$1', [id])
      if ((alreadyExists.rowCount ?? 0) === 0) await assertTeamWorkerQuota(client, body.teamId)
      const inserted = await client.query(
        `insert into plane_workers (id, team_id, cluster_id, name, entrypoint, compatibility_date, creation_key, creation_template)
         values ($1,$2,$3,$4,$5,$6,$7,$8)
         on conflict (id) do nothing`,
        [
          id,
          body.teamId,
          cell,
          body.name,
          mainModule,
          compatibilityDate,
          body.creationKey ?? null,
          template,
        ]
      )
      if ((inserted.rowCount ?? 0) === 0) {
        // Worker ids are globally team-scoped, not cell-scoped: a conflict
        // means the worker already exists somewhere. Report a truthful
        // conflict instead of pretending a cross-cell creation succeeded.
        const existing = await client.query('select * from plane_workers where id=$1 for update', [
          id,
        ])
        const existingCell = existing.rows[0]?.cluster_id
        if (existingCell !== undefined && existingCell !== cell) {
          throw new OfControlError(
            409,
            'Worker already exists in another cell',
            'OF_WORKER_CONFLICT'
          )
        }
        if (body.creationKey && existing.rows[0]?.creation_key === body.creationKey) {
          const first = await client.query(
            'select deployment_id,metadata,build_environment from plane_git_deployments where worker_id=$1 and delivery_id=$2',
            [id, 'worker-import:' + body.creationKey]
          )
          if (
            (first.rows[0]?.metadata?.importDigest ?? null) !== importDigest ||
            JSON.stringify(
              readBuildEnvironment(deps.secrets, first.rows[0]?.build_environment ?? null)
            ) !== JSON.stringify(buildEnvironment)
          ) {
            throw new OfControlError(409, 'Creation key was used with a different Git source')
          }
          const previous = existing.rows[0]
          // An older console had only the creation key. The owner can explicitly
          // select its template while this Worker still has no deployment.
          if (
            template &&
            !previous.creation_template &&
            !previous.active_version_id &&
            !first.rowCount
          ) {
            const adopted = planTemplate(
              template.name,
              body.entrypoint ?? 'main.js',
              previous.compatibility_date
            )
            await client.query(
              'update plane_workers set creation_template=$2,entrypoint=$3 where id=$1',
              [id, adopted, adopted.mainModule]
            )
            previous.creation_template = adopted
            previous.entrypoint = adopted.mainModule
          }
          const priorPlan = previous.creation_template as WorkerTemplatePlan | null
          if (
            (priorPlan?.name ?? null) !== (body.template ?? null) ||
            (priorPlan &&
              ((body.entrypoint && priorPlan.mainModule !== body.entrypoint) ||
                (body.compatibilityDate && priorPlan.compatibilityDate !== body.compatibilityDate)))
          ) {
            throw new OfControlError(409, 'Creation key was used with different template settings')
          }
          await client.query('commit')
          return c.json({
            data: {
              worker: mapWorker(existing.rows[0]),
              resumed: true,
              gitDeploymentId: first.rows[0]?.deployment_id,
            },
          })
        }
        throw new OfControlError(409, 'Worker already exists', 'OF_WORKER_CONFLICT')
      }
      // The worker insert and hostname claim are one transaction. If another
      // worker owns the name, this worker creation rolls back instead of
      // silently existing without the default ingress promised by the API.
      if (managed) {
        await claimHostname(client, {
          workerId: id,
          hostname: managed.hostname,
          status: 'VERIFIED',
          kind: 'MANAGED',
        })
      }
      if (body.git && body.creationKey && importDigest) {
        gitDeploymentId = await queueWorkerImport(
          client,
          { id, team: body.teamId, cell, name: body.name },
          body.git,
          body.creationKey,
          importDigest,
          sealBuildEnvironment(deps.secrets, buildEnvironment)
        )
      }
      await client.query('commit')
    } catch (error) {
      await client.query('rollback').catch(() => {})
      throw error
    } finally {
      client.release()
    }
    const [worker] = await rows(deps, 'select * from plane_workers where id=$1', [id])
    return c.json({ data: { worker: mapWorker(worker!), gitDeploymentId } }, 201)
  })

  app.get('/api/v1/cells/:cellId/teams/:teamId/workers/:name', async (c) => {
    const { cellId: cell, teamId: team, name } = c.req.param()
    const id = workerId(team, name)
    const [worker] = await rows(deps, 'select * from plane_workers where id=$1 and cluster_id=$2', [
      id,
      cell,
    ])
    if (!worker) throw new OfControlError(404, 'Worker not found', 'OF_WORKER_NOT_FOUND')
    const activeVersionId = (worker.active_version_id as string | null) ?? null
    const versions = await deps.store.listVersions(id, {
      limit: 50,
      alwaysIncludeVersionId: activeVersionId,
    })
    const activeVersion = activeVersionId
      ? await deps.store.getVersionByVersionId(id, activeVersionId)
      : null
    const vars = await rows(
      deps,
      'select key, value from plane_vars where worker_id=$1 order by key',
      [id]
    )
    const secrets = await rows(
      deps,
      'select key from plane_secrets where worker_id=$1 order by key',
      [id]
    )
    const hosts = await rows(
      deps,
      `select hostname, status, kind, route_enabled, route_revision, verified_at as "verifiedAt", verification_token as "verificationToken",
        verification_expires_at as "verificationExpiresAt", tls_status, tls_error, tls_error_kind,
        tls_checked_at, cert_expires_at, tls_action_required, tls_next_retry_at
          from plane_hostnames where worker_id=$1`,
      [id]
    )
    return c.json({
      data: {
        worker: mapWorker(worker),
        versions,
        vars,
        activeCompatibility: activeVersion
          ? { date: activeVersion.compatibilityDate, flags: activeVersion.compatibilityFlags }
          : null,
        jsonVars: activeVersion?.jsonVars ?? null,
        observability: activeVersion?.observability ?? null,
        cache: activeVersion?.cache ?? null,
        versionMetadata: activeVersion?.versionMetadata ?? null,
        tailConsumers: activeVersion?.tailConsumers ?? [],
        streamingTailConsumers: activeVersion?.streamingTailConsumers ?? [],
        queueConsumers: activeVersion?.queueConsumers ?? [],
        assetsRouting: activeVersion?.assetsRouting ?? null,
        assetsRunWorkerFirst: activeVersion?.assetsRunWorkerFirst ?? [],
        secretKeys: secrets.map((r) => r.key),
        defaultHostname: defaultHostnameFor(deps, name),
        bindings: activeVersion?.bindings ?? [],
        hostnames: hosts.map(
          ({
            route_enabled,
            route_revision,
            verifiedAt,
            verificationToken,
            verificationExpiresAt,
            tls_status,
            tls_error,
            tls_error_kind,
            tls_checked_at,
            cert_expires_at,
            tls_action_required,
            tls_next_retry_at,
            ...host
          }) => ({
            ...(route_enabled === false ? { routeEnabled: false } : {}),
            ...(route_revision != null ? { routeRevision: Number(route_revision) } : {}),
            ...host,
            ...(verifiedAt ? { verifiedAt } : {}),
            ...(verificationToken ? { verificationToken, verificationExpiresAt } : {}),
            ...mapTlsWireFields(
              {
                tls_status,
                tls_error,
                tls_error_kind,
                tls_checked_at,
                cert_expires_at,
                tls_action_required,
                tls_next_retry_at,
              },
              deps.tlsVerification?.intervalMs
            ),
          })
        ),
      },
    })
  })

  app.get('/api/v1/cells/:cellId/teams/:teamId/workers/:name/durable-objects', async (c) => {
    const { cellId: cell, teamId: team, name } = c.req.param()
    const id = workerId(team, name)
    const [worker] = await rows(
      deps,
      'select active_version_id from plane_workers where id=$1 and cluster_id=$2',
      [id, cell]
    )
    if (!worker) throw new OfControlError(404, 'Worker not found')
    const versionId = worker.active_version_id as string | null
    const version = versionId ? await deps.store.getVersionByVersionId(id, versionId) : null
    const classes = await rows(
      deps,
      `select class_name, unique_key, enable_sql, transfer_from_worker_id
         from plane_do_classes where worker_id=$1 order by class_name`,
      [id]
    )
    const bindings = (version?.bindings ?? []).filter((b) => b.type === 'DO')
    return c.json({
      data: {
        versionId,
        classes: classes.map((row) => ({
          className: String(row.class_name),
          uniqueKey: String(row.unique_key),
          enableSql: row.enable_sql === true,
          transferFromWorkerId: (row.transfer_from_worker_id as string | null) ?? null,
        })),
        bindings,
      },
    })
  })

  app.patch('/api/v1/cells/:cellId/teams/:teamId/workers/:name', async (c) => {
    const { cellId: cell, teamId: team, name } = c.req.param()
    assertNotPreviewWorker(name)
    const id = workerId(team, name)
    const body = parse(patchWorkerInput, await readJson(c))
    if (body.compatibilityDate !== undefined) assertWorkerCompatibility(body.compatibilityDate, [])
    const mutation = await mutateCellAndPublish(
      deps,
      {
        cellId: cell,
        cause: 'CONFIG',
        target: { workerId: id, requestTeamId: team },
        beforeCellLock: lockWorkerEnvBeforeCell(id),
      },
      async (client, tx) => {
        const locked = await client.query(
          'select id from plane_workers where id=$1 and cluster_id=$2 for update',
          [id, cell]
        )
        if (locked.rows.length === 0) throw new OfControlError(404, 'Worker not found')
        if (body.status !== undefined && body.status !== 'ACTIVE') {
          // The worker row lock is the serialization point with activation:
          // once it is acquired, either a referencing activation is already
          // visible here or a later activation blocks and then fails its own
          // target-state revalidation.
          if (await tx.countServiceDependents(id)) {
            throw new OfControlError(409, 'Worker is referenced by a selected service binding')
          }
          if (await isActiveTailTarget(client, cell, id)) {
            throw new OfControlError(409, 'Worker is an active tail consumer')
          }
          if (await isWorkflowTarget(client, cell, id)) {
            throw new OfControlError(409, 'Worker is the target of a workflow binding')
          }
        }
        const updated = await client.query(
          `update plane_workers set
             entrypoint = coalesce($3, entrypoint),
             compatibility_date = coalesce($4, compatibility_date),
             status = coalesce($5, status)
           where id=$1 and cluster_id=$2 returning *`,
          [id, cell, body.entrypoint ?? null, body.compatibilityDate ?? null, body.status ?? null]
        )
        return updated.rows[0]!
      }
    )
    return c.json({ data: { worker: mapWorker(mutation.result), revision: mutation.revision } })
  })

  app.delete('/api/v1/cells/:cellId/teams/:teamId/workers/:name', async (c) => {
    assertNotSystemWorker(c.req.param('name'))
    const { cellId: cell, teamId: team, name } = c.req.param()
    const id = workerId(team, name)
    const mutation = await mutateCellAndPublish(
      deps,
      {
        cellId: cell,
        cause: 'DELETE',
        target: { workerId: id, requestTeamId: team },
        allocateRevisionFirst: true,
        beforeCellLock: lockWorkerEnvAndKeysBeforeCell(id, [doWorkerLockKey(id)]),
      },
      async (client, tx, publicationRevision) => {
        // Lock the worker before any dependency predicate is evaluated. An
        // activation that references this worker takes a SHARE lock on the same
        // row; whichever transaction wins the row-lock race rechecks the other
        // transaction's committed state instead of using a stale precheck.
        const locked = await client.query(
          'select id from plane_workers where id=$1 and cluster_id=$2 for update',
          [id, cell]
        )
        if (locked.rows.length === 0) throw new OfControlError(404, 'Worker not found')
        if (await isActiveTailTarget(client, cell, id)) {
          throw new OfControlError(409, 'Worker is an active tail consumer')
        }
        if (await isWorkflowTarget(client, cell, id)) {
          throw new OfControlError(409, 'Worker is the target of a workflow binding')
        }
        const transferSource = await client.query(
          'select 1 from plane_do_classes where transfer_from_worker_id=$1 limit 1',
          [id]
        )
        if (transferSource.rows.length > 0) {
          throw new OfControlError(409, 'Worker is a DO class transfer source')
        }
        if (publicationRevision === null) {
          throw new Error('worker deletion requires a publication revision')
        }
        await tx.deleteWorker(id, [], {
          revision: publicationRevision,
          actorId: 'plane-admin',
        })
      }
    )
    return c.json({ data: { deleted: true, revision: mutation.revision } })
  })

  app.get(
    '/api/v1/cells/:cellId/teams/:teamId/workers/:name/versions/:versionId/source',
    async (c) => {
      const { cellId, teamId, name, versionId } = c.req.param()
      const [version] = await rows(
        deps,
        `select v.bundle_sha256, v.row from plane_versions v
      join plane_workers w on w.id=v.worker_id where w.cluster_id=$1 and w.id=$2 and v.version_id=$3`,
        [cellId, workerId(teamId, name), versionId]
      )
      if (!version) throw new OfControlError(404, 'Version not found')
      const digest = String(version.bundle_sha256)
      const object = await deps.bundleStore.get(bundleKeyFor(digest))
      if (!object) throw new OfControlError(404, 'Bundle not found')
      if (object.bytes !== null && object.bytes > editorLimit) {
        await object.stream.cancel()
        throw new OfControlError(413, 'Bundle exceeds the 10 MiB editor limit')
      }
      const bytes = await readBoundedStream(
        object.stream,
        editorLimit,
        new OfControlError(413, 'Bundle exceeds the 10 MiB editor limit')
      )
      if (!verifyRuntimeBundle(digest, bytes))
        throw new OfControlError(422, 'Bundle has no editable module sources')
      const bundle = JSON.parse(new TextDecoder().decode(bytes))
      const row = version.row as Record<string, unknown>
      const config = Object.fromEntries(configFields.map((field) => [field, row[field]]))
      return c.json({
        data: {
          mainModule: bundle.mainModule,
          modules: bundle.modules,
          ...(c.get('member') ? {} : { config: { ...config, jsonVars: row.jsonVars ?? {} } }),
        },
      })
    }
  )

  app.get('/api/v1/cells/:cellId/teams/:teamId/workers/:name/versions', async (c) => {
    const { cellId: cell, teamId: team, name } = c.req.param()
    const id = workerId(team, name)
    const [worker] = await rows(deps, 'select 1 from plane_workers where id=$1 and cluster_id=$2', [
      id,
      cell,
    ])
    if (!worker) throw new OfControlError(404, 'Worker not found', 'OF_WORKER_NOT_FOUND')
    const versions = await deps.store.listVersions(id, { limit: 100 })
    return c.json({ data: { versions } })
  })

  app.post('/api/v1/cells/:cellId/teams/:teamId/workers/:name/versions', async (c) => {
    const { cellId: cell, teamId: team, name } = c.req.param()
    assertNotPreviewWorker(name)
    const id = workerId(team, name)
    const [worker] = await rows(deps, 'select * from plane_workers where id=$1 and cluster_id=$2', [
      id,
      cell,
    ])
    if (!worker) throw new OfControlError(404, 'Worker not found')
    const body = parse(versionBody, await readJson(c))
    const { version, created } = await createVersion(deps, id, body)
    return c.json({ data: { version, created } }, created ? 201 : 200)
  })

  // JSON bindings belong to a version. Copy its immutable configuration and
  // bundle reference, then snapshot the live text vars under the env lock.
  app.post('/api/v1/cells/:cellId/teams/:teamId/workers/:name/json-vars', async (c) => {
    const { cellId: cell, teamId: team, name } = c.req.param()
    const id = workerId(team, name)
    const request = parse(
      z
        .object({
          baseVersionId: z.string().min(1).max(128),
          jsonVars: jsonVariableMap,
          activate: z.boolean().default(true),
        })
        .strict(),
      await readJson(c)
    )
    const [base] = await rows(
      deps,
      `select w.active_version_id,v.row from plane_workers w left join plane_versions v
       on v.worker_id=w.id and v.version_id=w.active_version_id where w.cluster_id=$1 and w.id=$2`,
      [cell, id]
    )
    if (!base) throw new OfControlError(404, 'Worker not found')
    if (base.active_version_id !== request.baseVersionId || !base.row)
      throw new OfControlError(409, 'Active version changed. Reload JSON variables.')
    const version = base.row as Record<string, unknown>
    const inherited = Object.fromEntries(
      configFields.filter((k) => version[k] != null).map((k) => [k, version[k]])
    )
    const body = parse(versionBody, {
      ...inherited,
      versionId: 'v-' + randomBytes(12).toString('hex'),
      bundleSha256: version.bundleSha256,
      bundleBytes: version.bundleBytes,
      mainModule: version.mainModule,
      modules: version.modules,
    })
    if (request.activate && !deps.signing)
      throw new OfControlError(501, 'Signing is not configured')
    const mutation = await mutateCellAndPublish<CreateVersionResult>(
      deps,
      {
        cellId: cell,
        cause: 'CONFIG',
        publish: request.activate,
        target: ({ version }) => ({
          workerId: id,
          versionId: version.versionId,
          requestTeamId: team,
        }),
        beforeCellLock: lockWorkerEnvAndKeysBeforeCell(id, versionAdmissionLockKeys(id, body)),
      },
      async (client, tx) => {
        const current = await client.query(
          'select active_version_id,status from plane_workers where id=$1 and cluster_id=$2 for update',
          [id, cell]
        )
        if (current.rows[0]?.active_version_id !== request.baseVersionId)
          throw new OfControlError(409, 'Active version changed. Reload JSON variables.')
        if (request.activate && current.rows[0].status !== 'ACTIVE')
          throw new OfControlError(409, 'Worker must be active to publish JSON variables')
        const text = await client.query(
          'select key,value from plane_vars where worker_id=$1 order by key',
          [id]
        )
        if (text.rows.some((r) => Object.hasOwn(request.jsonVars, r.key)))
          throw new OfControlError(409, 'JSON variable conflicts with a text variable')
        body.vars = {
          ...request.jsonVars,
          ...Object.fromEntries(text.rows.map((r) => [r.key, r.value])),
        }
        const result = await createVersion(deps, id, body, { client })
        const routes = await client.query(
          `select 1 from plane_versions a join plane_versions b on b.worker_id=a.worker_id
        where a.worker_id=$1 and a.version_id=$2 and b.version_id=$3 and
        (a.kv_binding_routes<>b.kv_binding_routes or a.r2_binding_routes<>b.r2_binding_routes)`,
          [id, request.baseVersionId, result.version.versionId]
        )
        if (routes.rowCount)
          throw new OfControlError(
            409,
            'Storage binding target changed. Review bindings before deploying.'
          )
        if (request.activate) await activateVersionInTransaction(tx, team, id, result.version)
        return result
      }
    )
    return c.json(
      {
        data: {
          versionId: mutation.result.version.versionId,
          activated: request.activate,
          revision: mutation.revision,
        },
      },
      mutation.result.created ? 201 : 200
    )
  })

  // One-call deploy: create the version, optionally activate it, optionally
  // publish the cell. The bundle bytes are still uploaded first via
  // `PUT /cells/{cell}/bundles/{sha256}`; this endpoint validates that upload.
  app.post('/api/v1/cells/:cellId/teams/:teamId/workers/:name/deploy', async (c) => {
    const { cellId: cell, teamId: team, name } = c.req.param()
    assertNotPreviewWorker(name)
    const id = workerId(team, name)
    const [worker] = await rows(
      deps,
      'select id from plane_workers where id=$1 and cluster_id=$2',
      [id, cell]
    )
    if (!worker) throw new OfControlError(404, 'Worker not found')
    const body = parse(deployBody, await readJson(c))
    const admissionKeys = versionAdmissionLockKeys(id, body)
    if (body.publish && !deps.signing) {
      throw new OfControlError(501, 'Signing is not configured')
    }
    const mutation = await mutateCellAndPublish<DeployMutationResult>(
      deps,
      {
        cellId: cell,
        cause: 'DEPLOY',
        publish: body.publish,
        target: (result) => ({
          workerId: id,
          versionId: result.version.versionId,
          requestTeamId: team,
        }),
        beforeCellLock: lockWorkerEnvAndKeysBeforeCell(id, admissionKeys),
      },
      async (client, tx) => {
        const { version, created } = await createVersion(deps, id, body, { client })
        let activated = false
        if (body.activate) {
          await activateVersionInTransaction(tx, team, id, version, body.publish)
          activated = true
        }
        return { version, created, activated }
      }
    )
    return c.json(
      { data: { ...mutation.result, revision: mutation.revision } },
      mutation.result.created ? 201 : 200
    )
  })

  app.post(
    '/api/v1/cells/:cellId/teams/:teamId/workers/:name/versions/:versionId/activate',
    async (c) => {
      const { cellId: cell, teamId: team, name, versionId } = c.req.param()
      assertNotPreviewWorker(name)
      const id = workerId(team, name)
      const [worker] = await rows(
        deps,
        'select id from plane_workers where id=$1 and cluster_id=$2',
        [id, cell]
      )
      if (!worker) throw new OfControlError(404, 'Worker not found')
      const version = await deps.store.getVersionByVersionId(id, versionId)
      if (!version) throw new OfControlError(404, 'Version not found')
      const revision = await activateVersionWithVarsAndPublish(deps, cell, team, id, version)
      return c.json({ data: { workerId: id, versionId, activated: true, revision } })
    }
  )

  /**
   * Source-level deploy for browser/console clients: accepts raw module
   * sources, builds the canonical runtime bundle server-side, stores it and
   * runs the identical create/activate/publish pipeline as /deploy. Keeping
   * bundling server-side means browser clients never need node primitives,
   * and the deploy boundary validates the same way for every client.
   */
  const workerDeployPath = '/api/v1/cells/:cellId/teams/:teamId/workers/:name'
  const deployPaths = [
    `${workerDeployPath}/deploy-source` as const,
    `${workerDeployPath}/template-deployment` as const,
  ]
  app.on('POST', deployPaths, async (c) => {
    const { cellId: cell, teamId: team, name } = c.req.param()
    assertNotSystemWorker(name)
    const id = workerId(team, name)
    const fromTemplate = c.req.path.endsWith('/template-deployment')
    const [worker] = await rows(
      deps,
      'select id,creation_template from plane_workers where id=$1 and cluster_id=$2',
      [id, cell]
    )
    if (!worker) throw new OfControlError(404, 'Worker not found')
    const input = await readJson(c, fromTemplate ? 1024 : editorLimit)
    let template: WorkerTemplatePlan | undefined
    if (fromTemplate) {
      const { attemptId } = parse(z.object({ attemptId: z.string().uuid() }).strict(), input)
      const plan = worker.creation_template as WorkerTemplatePlan | null
      if (!plan || plan.attemptId !== attemptId)
        throw new OfControlError(409, 'Template attempt no longer matches this Worker')
      if (plan.receipt) return c.json({ data: plan.receipt })
      template = plan
    }
    const raw: Record<string, unknown> = template
      ? {
          baseVersionId: null,
          mainModule: template.mainModule,
          compatibilityDate: template.compatibilityDate,
          compatibilityFlags: templateCompatibilityFlags(template),
          modules: [{ name: template.mainModule, type: 'esModule', text: template.source }],
          bindings: templateBindings(template, id),
          durableObjectClasses: templateDurableObjects(template),
          crons: templateCrons(template),
          ...(templateContainers(template).length
            ? { containers: templateContainers(template) }
            : {}),
        }
      : parse(z.record(z.string(), z.unknown()), input)
    const tokenId = c.get('workerToken')?.id
    const member = c.get('member')
    const actor = member ? 'member:' + member.login : tokenId ? 'token:' + tokenId : undefined
    if (actor) {
      const allowed = [
        'baseVersionId',
        'mainModule',
        'modules',
        'changeNote',
        'activate',
        'publish',
      ]
      if (
        !Object.hasOwn(raw, 'baseVersionId') ||
        Object.keys(raw).some((k) => !allowed.includes(k))
      ) {
        throw new OfControlError(
          403,
          'Code deployment requires baseVersionId and preserves Worker configuration'
        )
      }
    }
    const { baseVersionId, jsonVars: jsonPatch, ...request } = raw
    const baseId = baseVersionId === undefined ? undefined : parse(baseVersionSchema, baseVersionId)
    const clientSentVars = Object.hasOwn(request, 'vars')
    if (jsonPatch !== undefined && (baseId === undefined || clientSentVars)) {
      throw new OfControlError(
        400,
        'jsonVars requires baseVersionId and cannot be combined with vars'
      )
    }
    const defaults: Record<string, unknown> = {}
    let jsonVars: Record<string, unknown> = {}
    if (baseId) {
      const [base] = await rows(
        deps,
        'select row from plane_versions where worker_id=$1 and version_id=$2',
        [id, baseId]
      )
      if (!base) throw new OfControlError(409, 'Base version no longer exists')
      const previous = base.row as Record<string, unknown>
      for (const field of configFields)
        if (previous[field] != null) defaults[field] = previous[field]
      defaults.mainModule = previous.mainModule
      jsonVars = (previous.jsonVars ?? {}) as Record<string, unknown>
    }
    if (jsonPatch !== undefined) {
      jsonVars = parse(jsonVariableMap, jsonPatch)
    }
    const body = parse(deploySourceBody, { ...defaults, ...request })
    assertWorkerCompatibility(body.compatibilityDate, body.compatibilityFlags)
    assertSecretsStoreBindings(body.bindings)
    if (body.publish && !deps.signing) {
      throw new OfControlError(501, 'Signing is not configured')
    }
    const moduleNames = body.modules.map((m) => m.name)
    const mainModule =
      body.mainModule ??
      (moduleNames.includes('main.js')
        ? 'main.js'
        : moduleNames.includes('index.js')
          ? 'index.js'
          : moduleNames[0]!)
    let bundle
    try {
      bundle = buildRuntimeBundle({
        mainModule,
        modules: body.modules,
        compatibilityDate: body.compatibilityDate,
        compatibilityFlags: body.compatibilityFlags,
      })
    } catch (error) {
      throw new OfControlError(
        400,
        `Cannot build a runnable bundle: ${error instanceof Error ? error.message : String(error)}`
      )
    }
    const bytes = new Uint8Array(bundle.bytes)
    await deps.store.registerBundleObject({
      digest: bundle.digest,
      bytes: bytes.byteLength,
      createdById: actor ?? 'plane-api',
    })
    await deps.bundleStore.put(bundleKeyFor(bundle.digest), bytes)
    const { modules: sourceModules, activate, publish, versionId, ...rest } = body
    /* Vars are version-scoped and activation reasserts the version's
     * snapshot over plane_vars — so a deploy that carries no vars would wipe
     * every key written through the settings API. The console's settings
     * page is the source of truth for them: unless the request explicitly
     * declares vars (even empty), the version inherits the worker's current
     * rows, matching what the dashboard does on redeploy. */
    const baseVersionInput: VersionBody = {
      ...rest,
      versionId: versionId ?? `v-${Date.now().toString(36)}-${randomBytes(3).toString('hex')}`,
      bundleSha256: bundle.digest,
      bundleBytes: bytes.byteLength,
      mainModule,
      modules: sourceModules.map((m) => m.name),
    }
    const admissionKeys = versionAdmissionLockKeys(id, baseVersionInput)
    const mutation = await mutateCellAndPublish<DeployMutationResult>(
      deps,
      {
        cellId: cell,
        cause: 'DEPLOY',
        allocateRevisionFirst: !!template,
        publishedById: actor,
        publish,
        target: (result) => ({
          workerId: id,
          versionId: result.version.versionId,
          requestTeamId: team,
        }),
        beforeCellLock: lockWorkerEnvAndKeysBeforeCell(id, admissionKeys),
      },
      async (client, tx, revision) => {
        if (tokenId) {
          const grant = await client.query(
            'select 1 from plane_worker_tokens where id=$1 and worker_id=$2 and cell_id=$3 and revoked_at is null and expires_at>clock_timestamp() for share',
            [tokenId, id, cell]
          )
          if (!grant.rowCount) throw new OfControlError(401, 'Worker token expired or revoked')
        }
        if (member) {
          const grant = await client.query(
            `select 1 from plane_members m join plane_team_members t using(login)
             where m.login=$1 and m.credential_hash=$2 and m.revoked_at is null
               and t.team_id=$3 and t.role='deployer' for share of m,t`,
            [member.login, member.credentialHash, team]
          )
          if (!grant.rowCount) throw new OfControlError(403, 'Deployment permission changed')
        }
        const versionInput = { ...baseVersionInput }
        if (baseId !== undefined) {
          const current = await client.query(
            'select active_version_id,status,creation_template from plane_workers where id=$1 and cluster_id=$2 for update',
            [id, cell]
          )
          if (template) {
            const saved = current.rows[0]?.creation_template as WorkerTemplatePlan | null
            if (saved?.attemptId !== template.attemptId)
              throw new OfControlError(409, 'Template attempt no longer matches this Worker')
            if (saved.receipt) throw new TemplateReplay(saved.receipt)
            if (current.rows[0]?.status !== 'ACTIVE')
              throw new OfControlError(409, 'Worker must be active to deploy the template')
          }
          if (!current.rowCount || current.rows[0].active_version_id !== baseId) {
            throw new OfControlError(
              409,
              'Active version changed. Reopen the editor to load the current version.'
            )
          }
        }
        if (!clientSentVars) {
          const current = await client.query(
            'select key, value from plane_vars where worker_id=$1 order by key',
            [id]
          )
          const strings = Object.fromEntries(current.rows.map((row) => [row.key, row.value]))
          if (Object.keys(jsonVars).some((key) => Object.hasOwn(strings, key))) {
            throw new OfControlError(409, 'JSON variable conflicts with a string variable')
          }
          versionInput.vars = { ...jsonVars, ...strings } as VersionBody['vars']
        }
        if (template) await provisionTemplateResources(client, template, team, cell, name)
        const { version, created } = await createVersion(deps, id, versionInput, {
          client,
          createdById: actor,
        })
        let activated = false
        if (activate) {
          await activateVersionInTransaction(tx, team, id, version, publish)
          activated = true
        }
        if (template)
          await client.query(
            "update plane_workers set creation_template=jsonb_set(creation_template,'{receipt}',$2::jsonb) where id=$1",
            [id, JSON.stringify({ versionId: version.versionId, revision })]
          )
        return { version, created, activated }
      }
    ).catch((error: unknown) => {
      if (error instanceof TemplateReplay) return error
      throw error
    })
    if (mutation instanceof TemplateReplay) return c.json({ data: mutation.receipt })
    if (template)
      return c.json(
        { data: { versionId: mutation.result.version.versionId, revision: mutation.revision } },
        201
      )
    return c.json(
      {
        data: {
          ...mutation.result,
          ...(actor ? { version: { versionId: mutation.result.version.versionId } } : {}),
          revision: mutation.revision,
          bundleDigest: bundle.digest,
        },
      },
      mutation.result.created ? 201 : 200
    )
  })
}
