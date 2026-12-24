import { describeLimits } from '../workerLimits.js'
import {
  templateBindings,
  templateCrons,
  templateDurableObjects,
  templateContainers,
  templateCompatibilityFlags,
  templateQueueConsumers,
  templateRequiredCapabilities,
  provisionTemplateResources,
  TemplateReplay,
  type TemplateReceipt,
  type WorkerTemplatePlan,
} from '../workerTemplates.js'
import { nextCronTimes } from '../cronPreview.js'
import { randomBytes } from 'node:crypto'
import type { Hono } from 'hono'
import type { PoolClient } from 'pg'
import { z } from 'zod'
import {
  assertWorkerCompatibility,
  assertSecretsStoreBindings,
  workerCompatibilityPolicy,
  buildRuntimeBundle,
  verifyRuntimeBundle,
  missingCapabilities,
  OfControlError,
  validOfCronExpression,
  bundleKeyFor,
  parseStoredTrafficSplit,
  type OfQuotasRecord,
  type OfCellCapabilities,
} from 'openflare-control'
import { mutateCellAndPublish } from '../publish.js'
import { deleteFailedDeployBytes } from '../bundleRetention.js'
import { claimTeamBundle, effectiveTeamBundleQuotaBytes } from '../teamBundleQuotas.js'
import {
  type AdminDeps,
  parse,
  readJson,
  readJsonOrEmpty,
  readBoundedStream,
  rows,
  workerDeploymentStatePointer,
  workerId,
} from './context.js'
import {
  activateVersionInTransaction,
  activateVersionSetWithVarsAndPublish,
  activateVersionWithVarsAndPublish,
  createVersion,
  createVersionInTransaction,
  lockWorkerEnvAndKeysBeforeCell,
  versionAdmissionLockKeys,
  type ActivatableVersion,
  type CreateVersionResult,
  type DeployMutationResult,
} from './workerVersions.js'
import {
  activateVersionInput,
  normalizeTrafficSplit,
  resolveTrafficSplitMembers,
} from './workerTrafficSplit.js'
import { auditHint } from '../audit.js'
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
import { assertNotSystemWorker } from './workerGuards.js'
import {
  BASE_VERSION_IDENTIFIER_EXPECTATION,
  baseVersionNotFoundError,
  resolveVersionByIdentifier,
  versionNotFoundError,
  workerVersionWire,
} from './workerVersionIdentifiers.js'
import { cellCapabilityMissingError } from '../capabilityMissing.js'
import { registerWorkerLifecycleRoutes } from './workerLifecycleRoutes.js'
import { MAX_SOURCE_MAP_BYTES, MAX_VERSION_BODY_BYTES } from '../sourceMaps.js'
import {
  activationPublicationView,
  describeActivationFailure,
  waitForActivationAck,
} from '../workerActivationAck.js'

/** `parse()` reduces a schema failure to its field path, which would hide the
 * guidance for a string submitted to `jsonVars` (the schema message names the
 * text-variable endpoint). Re-run the map schema on failure so that custom
 * issue message reaches the caller; failures in other fields keep the generic
 * path-only error. */
function jsonVariableMapFailure(value: unknown, prefix: string): OfControlError | null {
  const result = jsonVariableMap.safeParse(value)
  if (result.success) return null
  const issue = result.error.issues[0]
  const path = [prefix, ...(issue?.path ?? [])].filter(Boolean).join('.')
  return new OfControlError(
    400,
    `Invalid request: ${path}: ${issue?.message ?? 'invalid JSON variables'}`
  )
}

function parseJsonVariableMap(
  value: unknown,
  prefix: string
): ReturnType<typeof jsonVariableMap.parse> {
  const failure = jsonVariableMapFailure(value, prefix)
  if (failure) throw failure
  return jsonVariableMap.parse(value)
}

export const templateDeploymentBody = z.object({ attemptId: z.string().uuid() }).strict()

/** Body of `POST .../workers/{name}/json-vars`: snapshot the active version's
 * configuration under a new version carrying these JSON variables. */
export const workerJsonVarsInput = z
  .object({
    baseVersionId: z.string().min(1).max(128),
    jsonVars: jsonVariableMap,
    activate: z.boolean().default(true),
  })
  .strict()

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

  registerWorkerLifecycleRoutes(app, deps)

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
    const [worker] = await rows(
      deps,
      'select active_version_id,status,traffic_split from plane_workers where id=$1 and cluster_id=$2',
      [id, cell]
    )
    if (!worker) throw new OfControlError(404, 'Worker not found', 'OF_WORKER_NOT_FOUND')
    const activeVersionId = (worker.active_version_id as string | null) ?? null
    const servingVersionId = worker.status === 'ACTIVE' ? activeVersionId : null
    const versionLimit = 100
    // Fetch two rows beyond the page: one sentinel and one slot for an active
    // version that may be appended outside the newest-100 window. Comparing
    // the loaded rows with the final page tells us whether anything is hidden.
    const loaded = await deps.store.listVersions(id, {
      limit: versionLimit + 2,
      alwaysIncludeVersionId: activeVersionId,
    })
    const versions = [...loaded.slice(0, versionLimit)]
    if (activeVersionId && !versions.some((version) => version.versionId === activeVersionId)) {
      const active = loaded.find((version) => version.versionId === activeVersionId)
      if (active) versions.push(active)
    }
    const truncated = loaded.length > versions.length
    // Gradual deployment: every weighted member is actively serving,
    // not only the primary active_version_id pointer.
    const split = servingVersionId ? parseStoredTrafficSplit(worker.traffic_split) : null
    return c.json({
      data: {
        versions: versions.map((version) => {
          const wire = workerVersionWire(version, servingVersionId)
          if (split) wire.isActive = split.some((entry) => entry.versionId === version.versionId)
          return wire
        }),
        truncated,
      },
    })
  })

  app.post('/api/v1/cells/:cellId/teams/:teamId/workers/:name/versions', async (c) => {
    const { cellId: cell, teamId: team, name } = c.req.param()
    assertNotSystemWorker(name)
    const id = workerId(team, name)
    const [worker] = await rows(deps, 'select * from plane_workers where id=$1 and cluster_id=$2', [
      id,
      cell,
    ])
    if (!worker) throw new OfControlError(404, 'Worker not found')
    const body = parse(versionBody, await readJson(c, MAX_VERSION_BODY_BYTES))
    const { version, created } = await createVersion(deps, id, body)
    return c.json({ data: { version: workerVersionWire(version), created } }, created ? 201 : 200)
  })

  // JSON bindings belong to a version. Copy its immutable configuration and
  // bundle reference, then snapshot the live text vars under the env lock.
  app.post('/api/v1/cells/:cellId/teams/:teamId/workers/:name/json-vars', async (c) => {
    const { cellId: cell, teamId: team, name } = c.req.param()
    assertNotSystemWorker(name)
    const id = workerId(team, name)
    const raw = await readJson(c)
    let request: z.infer<typeof workerJsonVarsInput>
    try {
      request = parse(workerJsonVarsInput, raw)
    } catch (error) {
      if (raw !== null && typeof raw === 'object' && 'jsonVars' in raw) {
        const failure = jsonVariableMapFailure((raw as { jsonVars: unknown }).jsonVars, 'jsonVars')
        if (failure) throw failure
      }
      throw error
    }
    const [base] = await rows(
      deps,
      'select active_version_id from plane_workers where cluster_id=$1 and id=$2',
      [cell, id]
    )
    if (!base) throw new OfControlError(404, 'Worker not found')
    const baseVersion = await resolveVersionByIdentifier(deps, id, request.baseVersionId)
    if (!baseVersion) throw baseVersionNotFoundError()
    if (base.active_version_id !== baseVersion.versionId) {
      throw new OfControlError(
        409,
        `Active version changed. Reload JSON variables. ${BASE_VERSION_IDENTIFIER_EXPECTATION}.`
      )
    }
    const version = baseVersion as unknown as Record<string, unknown>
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
        beforeCellLock: lockWorkerEnvAndKeysBeforeCell(
          id,
          versionAdmissionLockKeys(id, body),
          deps.advisoryLockTimeoutMs
        ),
      },
      async (client, tx) => {
        const current = await client.query(
          'select active_version_id,status from plane_workers where id=$1 and cluster_id=$2 for update',
          [id, cell]
        )
        if (current.rows[0]?.active_version_id !== baseVersion.versionId) {
          throw new OfControlError(
            409,
            `Active version changed. Reload JSON variables. ${BASE_VERSION_IDENTIFIER_EXPECTATION}.`
          )
        }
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
          [id, baseVersion.versionId, result.version.versionId]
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
    assertNotSystemWorker(name)
    const id = workerId(team, name)
    const [worker] = await rows(
      deps,
      'select id from plane_workers where id=$1 and cluster_id=$2',
      [id, cell]
    )
    if (!worker) throw new OfControlError(404, 'Worker not found')
    const body = parse(deployBody, await readJson(c, MAX_VERSION_BODY_BYTES))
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
        beforeCellLock: lockWorkerEnvAndKeysBeforeCell(
          id,
          admissionKeys,
          deps.advisoryLockTimeoutMs
        ),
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
      {
        data: {
          ...mutation.result,
          version: workerVersionWire(mutation.result.version),
          revision: mutation.revision,
          ...(mutation.revision === null || !mutation.result.activated
            ? {}
            : {
                deploymentState: workerDeploymentStatePointer(cell, team, name, mutation.revision),
              }),
        },
      },
      mutation.result.created ? 201 : 200
    )
  })

  app.post(
    '/api/v1/cells/:cellId/teams/:teamId/workers/:name/versions/:versionId/activate',
    async (c) => {
      const { cellId: cell, teamId: team, name, versionId } = c.req.param()
      assertNotSystemWorker(name)
      const id = workerId(team, name)
      const [worker] = await rows(
        deps,
        'select id from plane_workers where id=$1 and cluster_id=$2',
        [id, cell]
      )
      if (!worker) throw new OfControlError(404, 'Worker not found')
      const input = parse(activateVersionInput, await readJsonOrEmpty(c))
      const version = await resolveVersionByIdentifier(deps, id, versionId)
      if (!version) throw versionNotFoundError()
      // Gradual deployment: a weighted set activates several versions at
      // once; a single 100% entry (or no `versions` at all) is the plain
      // activation — also the rollback path, since it always clears any
      // persisted split in the same transaction.
      const requested = input.versions ?? null
      // Membership is enforced before normalization: a weighted set (even a
      // single 100% entry) that does not contain the path version is a
      // client error, never a silent activation of the path version.
      const resolved = requested
        ? await resolveTrafficSplitMembers(deps, id, version, requested)
        : null
      const members = requested && normalizeTrafficSplit(requested) ? resolved : null
      const trafficSplit =
        members?.map((member) => ({
          versionId: member.version.versionId,
          percentage: member.percentage,
        })) ?? null
      auditHint(c, {
        teamId: team,
        resourceId: `${cell}/${name}`,
        details: { versionId: version.versionId, trafficSplit },
      })
      const revision = members
        ? await activateVersionSetWithVarsAndPublish(deps, cell, team, id, members)
        : await activateVersionWithVarsAndPublish(deps, cell, team, id, version)
      if (revision === null) {
        return c.json({
          data: {
            workerId: id,
            versionId: version.versionId,
            activated: true,
            trafficSplit,
            revision,
          },
        })
      }
      const outcome = await waitForActivationAck(deps.store, cell, revision, team, id, {
        timeoutMs: deps.activationAckTimeoutMs,
        signal: c.req.raw.signal,
      })
      if (outcome.classification.state === 'rejected') {
        throw new OfControlError(
          409,
          describeActivationFailure(version.versionId, revision, outcome.classification),
          'OF_ACTIVATION_REJECTED'
        )
      }
      return c.json(
        {
          data: {
            workerId: id,
            versionId: version.versionId,
            activated: outcome.classification.state === 'applied',
            trafficSplit,
            revision,
            publication: activationPublicationView(outcome.publication, team, id),
            deploymentState: workerDeploymentStatePointer(cell, team, name, revision),
          },
        },
        outcome.classification.state === 'pending' ? 202 : 200
      )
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
    const input = await readJson(c, fromTemplate ? 1024 : editorLimit + MAX_SOURCE_MAP_BYTES)
    const templateReceiptData = (receipt: TemplateReceipt) => ({
      ...receipt,
      deploymentState: workerDeploymentStatePointer(cell, team, name, receipt.revision),
    })
    let template: WorkerTemplatePlan | undefined
    if (fromTemplate) {
      const { attemptId } = parse(templateDeploymentBody, input)
      const plan = worker.creation_template as WorkerTemplatePlan | null
      if (!plan || plan.attemptId !== attemptId)
        throw new OfControlError(409, 'Template attempt no longer matches this Worker')
      if (plan.receipt) return c.json({ data: templateReceiptData(plan.receipt) })
      template = plan
      // Re-check at deployment time, not only at Worker creation: version
      // creation re-checks bindings/crons/containers, but a workflow
      // declaration is worker-scoped and would otherwise be provisioned
      // onto a cell that no longer reports the capability.
      const caps = await deps.store.cellCapabilities(cell)
      const missing = missingCapabilities(templateRequiredCapabilities(template), caps)
      if (missing.length > 0) throw cellCapabilityMissingError(cell, missing, caps)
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
          ...(templateQueueConsumers(template, id).length
            ? { queueConsumers: templateQueueConsumers(template, id) }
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
        'sourceMap',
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
    let baseId = baseVersionId === undefined ? undefined : parse(baseVersionSchema, baseVersionId)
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
      const baseVersion = await resolveVersionByIdentifier(deps, id, baseId)
      if (!baseVersion) throw baseVersionNotFoundError()
      baseId = baseVersion.versionId
      const previous = baseVersion as unknown as Record<string, unknown>
      for (const field of configFields)
        if (previous[field] != null) defaults[field] = previous[field]
      defaults.mainModule = previous.mainModule
      jsonVars = (previous.jsonVars ?? {}) as Record<string, unknown>
    }
    if (jsonPatch !== undefined) {
      jsonVars = parseJsonVariableMap(jsonPatch, '')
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
        beforeCellLock: lockWorkerEnvAndKeysBeforeCell(
          id,
          admissionKeys,
          deps.advisoryLockTimeoutMs
        ),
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
               and t.team_id=$3 and t.role in ('deployer','owner') for share of m,t`,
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
              `Active version changed. Reopen the editor to load the current version. ${BASE_VERSION_IDENTIFIER_EXPECTATION}.`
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
        // The bundle is persisted only now — after the grant, concurrency
        // and variable checks that reject most failing deploys — because
        // the byte write is outside the transaction's rollback: an aborted
        // deploy must not grow the shared store. Registration is
        // transactional and rolls back with a failure; the catch outside
        // reclaims the bytes when nothing committed references them.
        // The team's bundle quota is charged before the write for the same
        // reason: a team at its limit is refused before its bytes land,
        // and repeated successful deploys of distinct sources cannot grow
        // the shared store without bound. The claim rolls back with the
        // transaction on any later failure; version creation consumes the
        // claim proof returned here and skips a duplicate claim (and its
        // history/usage work) only for this exact team, digest and byte
        // count. Independent admission paths claim on their own.
        const teamBundleClaim = await claimTeamBundle(
          client,
          team,
          bundle.digest,
          bytes.byteLength,
          effectiveTeamBundleQuotaBytes(deps.teamBundleQuotaBytes)
        )
        await (
          deps.store as unknown as {
            registerBundleObject(
              input: { digest: string; bytes: number; createdById?: string | null },
              client?: PoolClient
            ): Promise<void>
          }
        ).registerBundleObject(
          { digest: bundle.digest, bytes: bytes.byteLength, createdById: actor ?? 'plane-api' },
          client
        )
        await deps.bundleStore.put(bundleKeyFor(bundle.digest), bytes)
        const { version, created } = await createVersion(deps, id, versionInput, {
          client,
          createdById: actor,
          teamBundleClaimProof: teamBundleClaim.proof,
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
    ).catch(async (error: unknown) => {
      if (error instanceof TemplateReplay) return error
      // A deploy that aborts after its in-transaction byte write must not
      // grow the shared store: the registry row rolled back with the
      // transaction, so reclaim the bytes unless a committed row, version or
      // publication names the digest. Best-effort — the retention sweep is the
      // backstop for anything this misses (a crash, a backend without delete).
      await deleteFailedDeployBytes(deps.pool, deps.bundleStore, bundle.digest).catch(() => false)
      throw error
    })
    if (mutation instanceof TemplateReplay)
      return c.json({ data: templateReceiptData(mutation.receipt) })
    if (template) {
      if (mutation.revision === null) throw new Error('template deployment did not publish')
      return c.json(
        {
          data: templateReceiptData({
            versionId: mutation.result.version.versionId,
            revision: mutation.revision,
          }),
        },
        201
      )
    }
    return c.json(
      {
        data: {
          ...mutation.result,
          version: workerVersionWire(mutation.result.version),
          ...(actor ? { version: { versionId: mutation.result.version.versionId } } : {}),
          revision: mutation.revision,
          ...(mutation.revision === null || !mutation.result.activated
            ? {}
            : {
                deploymentState: workerDeploymentStatePointer(cell, team, name, mutation.revision),
              }),
          bundleDigest: bundle.digest,
        },
      },
      mutation.result.created ? 201 : 200
    )
  })
}
