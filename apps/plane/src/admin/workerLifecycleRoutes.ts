import { auditHint, recordAudit } from '../audit.js'
import {
  applyWorkerLabelPatch,
  parseWorkerLabelFilters,
  parseWorkerLabels,
  workerLabelFilterQuery,
} from '../workerLabels.js'
import {
  buildEnvironmentDraft,
  resolveBuildEnvironment,
  readBuildEnvironment,
} from '../gitBuildEnvironment.js'
import { secretContexts } from '../secretContexts.js'
import {
  isValidGitBranch,
  isValidGitHubOwner,
  isValidGitHubRepositoryName,
  isValidRootDirectory,
  queueWorkerImport,
} from '../gitDeployments.js'
import {
  planTemplate,
  templateNames,
  templateRequiredCapabilities,
  type WorkerTemplatePlan,
} from '../workerTemplates.js'
import type { Hono } from 'hono'
import { z } from 'zod'
import {
  assertWorkerCompatibility,
  OfControlError,
  missingCapabilities,
  parseStoredTrafficSplit,
} from 'openflare-control'
import { isAnyPreviewWorkerName } from '../previewNaming.js'
import { cellCapabilityMissingError } from '../capabilityMissing.js'
import { evaluateCellVersionGate } from '../cellVersionGate.js'
import { lockWorkerEnvBeforeCell, mutateCellAndPublish } from '../publish.js'
import { purgeWorkerMetrics } from '../metrics/purge.js'
import { purgeQueuedWorkerLogs } from '../logstore/purge.js'
import { mapTlsWireFields } from '../tlsVerification.js'
import {
  type AdminDeps,
  type Row,
  claimHostname,
  defaultHostnameFor,
  doWorkerLockKey,
  mapWorker,
  parse,
  readJson,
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
  isActiveTailTarget,
  isWorkflowTarget,
  lockWorkerEnvAndKeysBeforeCell,
} from './workerVersions.js'
import { assertNotSystemWorker } from './workerGuards.js'
import { workerVersionWire } from './workerVersionIdentifiers.js'
import { hostnamePreemptionChallenges } from '../hostnames.js'

export const createWorkerInput = z
  .object({
    teamId,
    name: workerName,
    creationKey: z
      .string()
      .uuid()
      .optional()
      .describe(
        'Client-generated idempotency key. Retrying worker creation with the same key and the same source returns the existing Worker (`resumed: true`) instead of creating a duplicate or reporting a name conflict.'
      ),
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

export const workerListQuery = z.object({
  teamId: z.string().optional().describe('Only return resources owned by this team.'),
  ...workerLabelFilterQuery.shape,
})

export const workerLabelsPatchInput = z
  .object({
    set: z.record(z.string(), z.string()).optional(),
    remove: z.array(z.string()).optional(),
  })
  .strict()

/**
 * The wire entries for one worker's hostnames: stored claims plus any live
 * preemption challenges the worker holds against another claimant's
 * unverified pending claim, mapped exactly as the worker detail payload
 * has always carried them. Shared by the detail route and the dedicated
 * `GET .../hostnames` collection so the two read-backs cannot drift.
 */
async function listWorkerHostnames(deps: AdminDeps, id: string) {
  const hosts = await rows(
    deps,
    `select hostname, status, kind, route_enabled, route_revision, verified_at as "verifiedAt", verification_token as "verificationToken",
        verification_expires_at as "verificationExpiresAt", tls_status, tls_error, tls_error_kind,
        tls_checked_at, cert_expires_at, tls_action_required, tls_next_retry_at
          from plane_hostnames where worker_id=$1 order by hostname`,
    [id]
  )
  const claimedHostnames = new Set(hosts.map((host) => String(host.hostname)))
  for (const challenge of await hostnamePreemptionChallenges(deps.pool, { workerId: id })) {
    if (claimedHostnames.has(challenge.hostname)) continue
    hosts.push({
      hostname: challenge.hostname,
      status: 'PENDING',
      kind: 'CUSTOM',
      verificationToken: challenge.token,
      verificationExpiresAt: challenge.expiresAt,
      ...(challenge.competing ? { preemption: true } : {}),
    })
  }
  // Stored claims arrive sorted by hostname; preemption entries are appended
  // after them, so sort the merged list for one deterministic order.
  hosts.sort((a, b) => String(a.hostname).localeCompare(String(b.hostname)))
  return hosts.map(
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
  )
}

function assertWorkerPlacementCellStatus(cellRow: Row | undefined): void {
  if (cellRow && String(cellRow.status) === 'DRAINING') {
    throw new OfControlError(
      409,
      'Cell is draining: new worker placement is refused until it is activated again',
      'OF_CELL_DRAINING'
    )
  }
  if (cellRow && String(cellRow.status) === 'LOST') {
    throw new OfControlError(
      409,
      'Cell is lost: new worker placement is refused until it is activated again',
      'OF_CELL_LOST'
    )
  }
}

export function registerWorkerLifecycleRoutes(app: Hono, deps: AdminDeps): void {
  app.get('/api/v1/cells/:cellId/workers', async (c) => {
    const cell = c.req.param('cellId')
    const team = c.req.query('teamId')
    const labelFilters = parseWorkerLabelFilters(c.req.queries('label') ?? [])
    const params: unknown[] = [cell, team ?? null]
    let labelSql = ''
    for (const filter of labelFilters) {
      const keyParam = params.push(filter.key)
      const valueParam = params.push(filter.value)
      labelSql += ` and w.labels->>$${keyParam} = $${valueParam}`
    }
    const list = await rows(
      deps,
      `select w.*, v.created_at as deployed_at
         from plane_workers w
         left join plane_versions v on v.worker_id=w.id and v.version_id=w.active_version_id
        where w.cluster_id=$1 and ($2::text is null or w.team_id=$2)${labelSql}
          and w.name not like 'sys-%'
          and w.name !~ '^pr-[0-9]+--'
          and w.name !~ '^vp-[a-z0-9-]*-[0-9a-f]{8}-'
        order by w.team_id, w.name`,
      params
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
    // The R2 template derives its bucket name as `<name>-bucket`, capped at
    // the 63-character bucket-name maximum.
    if (body.template === 'r2' && body.name.length > 56)
      throw new OfControlError(400, 'R2 Worker names must be at most 56 characters')
    // The queue template derives its queue name as `<name>-queue`, capped at
    // the 63-character queue-name maximum.
    if (body.template === 'queue' && body.name.length > 57)
      throw new OfControlError(400, 'Queue Worker names must be at most 57 characters')
    if (body.name.startsWith('sys-'))
      throw new OfControlError(400, 'The sys- name prefix is reserved')
    if (isAnyPreviewWorkerName(body.name))
      throw new OfControlError(400, 'The preview name prefix is reserved for previews')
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
      const missing = missingCapabilities(templateRequiredCapabilities(template), caps)
      if (missing.length > 0) throw cellCapabilityMissingError(cell, missing, caps)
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
    // Placement lifecycle fast path. A missing row is not an error: cells
    // spring into existence lazily on first publish, so only an explicitly
    // registered DRAINING or LOST cell refuses new workers. The creation
    // transaction below locks the row and repeats the status check before
    // insert; the version-skew gate stays an advisory pre-check.
    const [cellRow] = await rows(
      deps,
      'select status, capabilities from plane_cells where cell_id=$1',
      [cell]
    )
    assertWorkerPlacementCellStatus(cellRow)
    if (cellRow) {
      const gate = evaluateCellVersionGate(
        cellRow.capabilities as import('openflare-control').OfCellCapabilities | null
      )
      if (!gate.allowed) {
        throw new OfControlError(
          409,
          gate.reason ?? 'Cell is outside the version-skew window',
          'OF_CELL_VERSION_SKEW'
        )
      }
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
      // Serialize Worker creation per team before taking the cell row lock.
      // Container creation uses the same order (resource/team advisory lock,
      // then the cell lock); reversing it can deadlock the two placement
      // paths against each other.
      await lockTeamWorkerQuota(client, body.teamId)
      // A LOST declaration is a split-brain fence, so the placement decision
      // cannot remain only the advisory pre-check above. Lock the cell row in
      // the creation transaction and re-read the status before inserting.
      // Missing rows intentionally cannot be locked: cells still spring into
      // existence lazily, and a nonexistent cell cannot have been declared
      // lost before this transaction started.
      const [lockedCellRow] = await rows(
        client,
        'select status from plane_cells where cell_id=$1 for update',
        [cell]
      )
      assertWorkerPlacementCellStatus(lockedCellRow)
      // requireTeam ran before this transaction began; a team deletion that
      // committed in between must not leave this insert orphaned into a
      // team id a different owner can later recreate. The deletion holds
      // this same advisory lock while it recounts and removes the team, so
      // under the lock the team either still exists or never will again.
      const [teamStillThere] = (
        await client.query('select 1 as one from plane_teams where team_id=$1', [body.teamId])
      ).rows
      if (teamStillThere === undefined) {
        throw new OfControlError(404, 'Team not found', 'OF_TEAM_NOT_FOUND')
      }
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
              readBuildEnvironment(
                deps.secrets,
                first.rows[0]?.build_environment ?? null,
                secretContexts.gitDeploymentBuildEnvironment(
                  String(first.rows[0]?.deployment_id ?? '')
                )
              )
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
          buildEnvironment,
          deps.secrets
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
    const servingVersionId = worker.status === 'ACTIVE' ? activeVersionId : null
    const versionLimit = 50
    // Fetch two rows beyond the embedded page so one sentinel and an active
    // version appended outside the window can both be accounted for.
    const loadedVersions = await deps.store.listVersions(id, {
      limit: versionLimit + 2,
      alwaysIncludeVersionId: activeVersionId,
    })
    const versions = [...loadedVersions.slice(0, versionLimit)]
    if (activeVersionId && !versions.some((version) => version.versionId === activeVersionId)) {
      const active = loadedVersions.find((version) => version.versionId === activeVersionId)
      if (active) versions.push(active)
    }
    const versionsTruncated = loadedVersions.length > versions.length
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
    const hostnames = await listWorkerHostnames(deps, id)
    // Gradual deployment: every weighted member is actively serving,
    // not only the primary active_version_id pointer.
    const split = servingVersionId ? parseStoredTrafficSplit(worker.traffic_split) : null
    return c.json({
      data: {
        worker: mapWorker(worker),
        versions: versions.map((version) => {
          const wire = workerVersionWire(version, servingVersionId)
          if (split) wire.isActive = split.some((entry) => entry.versionId === version.versionId)
          return wire
        }),
        versionsTruncated,
        vars,
        varsRevision: Number(worker.vars_revision ?? 0),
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
        hostnames,
      },
    })
  })

  // Read-back for `POST .../hostnames` on the same path: the collection the
  // worker detail payload embeds, without the rest of the detail. Entries
  // are identical, including live preemption challenges.
  app.get('/api/v1/cells/:cellId/teams/:teamId/workers/:name/hostnames', async (c) => {
    const { cellId: cell, teamId: team, name } = c.req.param()
    const id = workerId(team, name)
    const [worker] = await rows(deps, 'select 1 from plane_workers where id=$1 and cluster_id=$2', [
      id,
      cell,
    ])
    if (!worker) throw new OfControlError(404, 'Worker not found', 'OF_WORKER_NOT_FOUND')
    return c.json({ data: { hostnames: await listWorkerHostnames(deps, id) } })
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
    assertNotSystemWorker(name)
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

  app.patch('/api/v1/workers/:workerId/labels', async (c) => {
    const id = c.req.param('workerId')
    const body = parse(workerLabelsPatchInput, await readJson(c))
    const client = await deps.pool.connect()
    let updated: Row
    try {
      await client.query('begin')
      const locked = await client.query('select * from plane_workers where id=$1 for update', [id])
      const current = locked.rows[0] as Row | undefined
      if (!current) throw new OfControlError(404, 'Worker not found', 'OF_WORKER_NOT_FOUND')
      assertNotSystemWorker(String(current.name))
      const before = parseWorkerLabels(current.labels)
      const after = applyWorkerLabelPatch(before, body)
      const result = await client.query(
        'update plane_workers set labels=$2::jsonb where id=$1 returning *',
        [id, JSON.stringify(after)]
      )
      await recordAudit(
        c,
        {
          action: 'worker.labels.updated',
          teamId: String(current.team_id),
          resourceKind: 'worker',
          resourceId: id,
          details: { before, after },
        },
        client
      )
      updated = result.rows[0] as Row
      await client.query('commit')
    } catch (error) {
      await client.query('rollback').catch(() => {})
      throw error
    } finally {
      client.release()
    }
    return c.json({
      data: { worker: mapWorker(updated), labels: parseWorkerLabels(updated.labels) },
    })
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
        beforeCellLock: lockWorkerEnvAndKeysBeforeCell(
          id,
          [doWorkerLockKey(id)],
          deps.advisoryLockTimeoutMs
        ),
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
    // The metrics store is not transactional with Postgres: drop the
    // worker's series once the delete has committed, and never fail a
    // committed delete on it. Left behind, they reattach to a recreated
    // worker carrying the same deterministic id.
    try {
      purgeWorkerMetrics(deps.metrics, cell, id)
    } catch (error) {
      console.warn('worker metrics cleanup failed', { cell, worker: id, error })
    }
    // Log rows key on the same deterministic worker id (`team:name`): left
    // behind, a same-name recreation would interleave the dead instance's
    // retained logs with its own. The delete transaction queued the purge; a
    // failure keeps that queue record for the retention sweep to retry.
    try {
      await purgeQueuedWorkerLogs(deps, cell, id)
    } catch (error) {
      console.warn('worker logs cleanup failed', { cell, worker: id, error })
    }
    return c.json({ data: { deleted: true, revision: mutation.revision } })
  })
}
