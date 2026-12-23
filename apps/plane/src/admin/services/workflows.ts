import type { Hono } from 'hono'
import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import {
  MAX_WORKFLOWS_PER_WORKER,
  MAX_WORKFLOW_QUEUE_DEPTH,
  MAX_WORKFLOW_STEPS,
  WORKFLOW_ADMISSION_MODES,
  OfControlError,
  type OfCellCapabilities,
  WORKFLOW_IDENT_RE,
  WORKFLOW_NAME_RE,
  missingCapabilities,
  requiredCapabilities,
} from 'openflare-control'
import { lockWorkerEnvBeforeCell, mutateCellAndPublish } from '../../publish.js'
import {
  type AdminDeps,
  generatedId,
  mapOp,
  opExpiresAt,
  opStatusUrl,
  parse,
  readJson,
  rows,
  sha256,
  workerId,
} from '../context.js'
import { cellCapabilityMissingError } from '../../capabilityMissing.js'
import { filterOpsForApiKey, requireApiKeyOp } from '../apiKeys.js'

const workflowNameSchema = z.string().regex(WORKFLOW_NAME_RE)
const workflowInstanceId = z.string().regex(/^[A-Za-z0-9_:-]{1,100}$/)
const workflowEventType = z.string().regex(/^[A-Za-z0-9_.-]{1,128}$/)
const workflowEventPayload = z
  .unknown()
  .optional()
  .refine(
    (value) => value === undefined || Buffer.byteLength(JSON.stringify(value), 'utf8') <= 64 * 1024,
    'event payload is too large'
  )
const workflowObjectParams = z.record(z.string(), z.unknown())
const workflowActions = ['pause', 'resume', 'restart', 'terminate'] as const

export const createWorkflowInput = z
  .object({
    name: z.string().regex(WORKFLOW_NAME_RE),
    className: z.string().regex(WORKFLOW_IDENT_RE),
    binding: z.string().regex(WORKFLOW_IDENT_RE).optional(),
    limitsSteps: z.number().int().min(1).max(MAX_WORKFLOW_STEPS).nullable().optional(),
    scriptName: z
      .string()
      .regex(/^[a-z0-9][a-z0-9-]{0,62}$/)
      .optional(),
    defaultRetention: z
      .object({
        successRetention: z.union([z.number(), z.string()]).optional(),
        errorRetention: z.union([z.number(), z.string()]).optional(),
      })
      .strict()
      .optional(),
    concurrencyLimit: z.number().int().min(1).max(4_500).optional(),
    admissionMode: z.enum(WORKFLOW_ADMISSION_MODES).optional(),
    queueDepthLimit: z.number().int().min(1).max(MAX_WORKFLOW_QUEUE_DEPTH).optional(),
  })
  .strict()

export const workflowOpsInput = z.discriminatedUnion('kind', [
  z
    .object({
      kind: z.literal('WF_CREATE'),
      instanceId: workflowInstanceId.optional(),
      params: workflowObjectParams.optional(),
      expiresAt: opExpiresAt,
    })
    .strict(),
  z
    .object({
      kind: z.literal('WF_GET'),
      instanceId: workflowInstanceId,
      expiresAt: opExpiresAt,
    })
    .strict(),
  z
    .object({
      kind: z.literal('WF_ACTION'),
      instanceId: workflowInstanceId,
      action: z.enum(workflowActions),
      expiresAt: opExpiresAt,
    })
    .strict(),
  z
    .object({
      kind: z.literal('WF_EVENT'),
      instanceId: workflowInstanceId,
      eventType: workflowEventType,
      payload: workflowEventPayload,
      expiresAt: opExpiresAt,
    })
    .strict(),
  z
    .object({
      kind: z.literal('WF_DELETE'),
      instanceId: workflowInstanceId,
      expiresAt: opExpiresAt,
    })
    .strict(),
])
const MAX_RETENTION_MS = 30 * 24 * 60 * 60 * 1000
const RETENTION_UNITS: Record<string, number> = {
  ms: 1,
  millisecond: 1,
  milliseconds: 1,
  s: 1_000,
  second: 1_000,
  seconds: 1_000,
  m: 60_000,
  minute: 60_000,
  minutes: 60_000,
  h: 3_600_000,
  hour: 3_600_000,
  hours: 3_600_000,
  d: 86_400_000,
  day: 86_400_000,
  days: 86_400_000,
  w: 604_800_000,
  week: 604_800_000,
  weeks: 604_800_000,
}

function retentionMs(value: unknown, field: string): number | undefined {
  if (value === undefined) return undefined
  let ms: number
  if (typeof value === 'number') ms = value
  else if (typeof value === 'string') {
    const m = /^(\d{1,9})\s*([a-z]+)$/i.exec(value.trim())
    const unit = m ? RETENTION_UNITS[m[2]!.toLowerCase()] : undefined
    if (!m || unit === undefined) throw new OfControlError(400, `Invalid ${field}`)
    ms = Number(m[1]) * unit
  } else throw new OfControlError(400, `Invalid ${field}`)
  if (!Number.isSafeInteger(ms) || ms < 0 || ms > MAX_RETENTION_MS) {
    throw new OfControlError(400, `Invalid ${field}`)
  }
  return ms
}

export type WorkflowDeclarationInput = z.output<typeof createWorkflowInput>

export interface PreparedWorkflowDeclaration {
  body: WorkflowDeclarationInput
  binding: string
  scriptName: string | null
  successRetentionMs: number | undefined
  errorRetentionMs: number | undefined
}

/** Pure validation shared by the management route and Git artifact deploys. */
export function prepareWorkflowDeclaration(
  body: WorkflowDeclarationInput
): PreparedWorkflowDeclaration {
  if (body.scriptName && body.defaultRetention) {
    throw new OfControlError(400, 'defaultRetention cannot be combined with scriptName')
  }
  const successRetentionMs = retentionMs(
    body.defaultRetention?.successRetention,
    'defaultRetention.successRetention'
  )
  const errorRetentionMs = retentionMs(
    body.defaultRetention?.errorRetention,
    'defaultRetention.errorRetention'
  )
  const binding = body.binding ?? body.name
  if (!WORKFLOW_IDENT_RE.test(binding)) {
    throw new OfControlError(400, 'Invalid workflow binding')
  }
  return {
    body,
    binding,
    scriptName: body.scriptName ?? null,
    successRetentionMs,
    errorRetentionMs,
  }
}

/** Cell capability gate for one workflow declaration. */
export function assertWorkflowCapabilities(
  cellId: string,
  capabilities: OfCellCapabilities | null,
  prepared: PreparedWorkflowDeclaration,
  workerName: string
): void {
  const crossWorker = prepared.scriptName !== null && prepared.scriptName !== workerName
  const required = requiredCapabilities({
    cronCount: 0,
    bindingTypes: [],
    queueConsumerCount: 0,
    workflowCount: 1,
    crossWorkerWorkflowCount: crossWorker ? 1 : 0,
    workflowQueueAdmissionDeclared:
      prepared.body.admissionMode !== undefined || prepared.body.queueDepthLimit !== undefined,
    serviceEntrypointCount: 0,
  })
  const missing = missingCapabilities(required, capabilities)
  if (missing.length > 0) {
    throw cellCapabilityMissingError(cellId, missing, capabilities)
  }
}

export async function loadCellCapabilities(
  client: { query: (sql: string, params?: unknown[]) => Promise<{ rows: unknown[] }> },
  cell: string
): Promise<OfCellCapabilities | null> {
  const result = await client.query('select capabilities from plane_cells where cluster_id=$1', [
    cell,
  ])
  const row = result.rows[0] as { capabilities?: unknown } | undefined
  return row?.capabilities && typeof row.capabilities === 'object'
    ? (row.capabilities as OfCellCapabilities)
    : null
}

/**
 * Parse and validate artifact workflow declarations with the same input
 * schema and cross-declaration uniqueness rules as the CLI normalizer.
 */
export function normalizeArtifactWorkflowDeclarations(raw: unknown[]): WorkflowDeclarationInput[] {
  const names = new Set<string>()
  const bindings = new Set<string>()
  const out: WorkflowDeclarationInput[] = []
  for (const entry of raw) {
    const parsed = createWorkflowInput.safeParse(entry)
    if (!parsed.success) {
      const issue = parsed.error.issues[0]
      const path = issue?.path?.length ? issue.path.join('.') : 'workflow'
      throw new OfControlError(
        400,
        `Invalid workflow declaration ${path}: ${issue?.message ?? 'invalid'}`,
        'OF_GIT_RESOURCE_RESOLUTION_INVALID'
      )
    }
    const body = parsed.data
    // Artifact workflows always carry an explicit binding; createWorkflowInput
    // defaults it to name for the management API.
    const binding = body.binding ?? body.name
    if (!WORKFLOW_IDENT_RE.test(binding)) {
      throw new OfControlError(
        400,
        'Invalid workflow binding',
        'OF_GIT_RESOURCE_RESOLUTION_INVALID'
      )
    }
    if (names.has(body.name)) {
      throw new OfControlError(
        400,
        `workflow name '${body.name}' is declared more than once`,
        'OF_GIT_RESOURCE_RESOLUTION_INVALID'
      )
    }
    if (bindings.has(binding)) {
      throw new OfControlError(
        400,
        `workflow binding '${binding}' is declared more than once`,
        'OF_GIT_RESOURCE_RESOLUTION_INVALID'
      )
    }
    names.add(body.name)
    bindings.add(binding)
    // Validate retention/scriptName combination now so resolve and deploy
    // fail at the same boundary.
    prepareWorkflowDeclaration(body)
    out.push({ ...body, binding })
  }
  return out
}

/**
 * Insert/update one workflow declaration inside the caller's cell-locked
 * transaction. Shared by POST .../workflows and the Git artifact deploy path
 * so both enforce the same target, cycle, env-collision and cap rules.
 */
export async function writeWorkflowDeclaration(
  client: import('pg').PoolClient,
  input: {
    cell: string
    team: string
    workerName: string
    workerId: string
    prepared: PreparedWorkflowDeclaration
    ifNoneMatch?: string
    ifMatch?: string
  }
): Promise<Record<string, unknown>> {
  const { cell, team, workerName, prepared } = input
  const id = input.workerId
  const body = prepared.body
  const binding = prepared.binding
  const serviceWorkerId =
    prepared.scriptName && prepared.scriptName !== workerName
      ? workerId(team, prepared.scriptName)
      : null
  const [worker] = await rows(
    client,
    'select id from plane_workers where id=$1 and cluster_id=$2',
    [id, cell]
  )
  if (!worker) throw new OfControlError(404, 'Worker not found')
  if (serviceWorkerId) {
    const [targetWorker] = await rows(
      client,
      `select id from plane_workers where id=$1 and team_id=$2 and cluster_id=$3 and runtime='OF' and status='ACTIVE' and active_version_id is not null`,
      [serviceWorkerId, team, cell]
    )
    if (!targetWorker) throw new OfControlError(404, 'scriptName worker not found')
  }
  const target = serviceWorkerId ?? id
  const [collisionTarget] = await rows(
    client,
    `select 1 from plane_workflows
        where cluster_id=$1 and name=$2 and worker_id<>$3
          and coalesce(service_worker_id, worker_id)=$4
        limit 1`,
    [cell, body.name, id, target]
  )
  if (collisionTarget) {
    throw new OfControlError(
      409,
      'Another worker already defines this workflow for the same target'
    )
  }

  // Cycle check on the cross-worker workflow graph (worker -> defining worker).
  const edges = await rows(
    client,
    `select worker_id, coalesce(service_worker_id, worker_id) as target
         from plane_workflows
        where cluster_id=$1 and not (worker_id=$2 and name=$3)`,
    [cell, id, body.name]
  )
  const graph = new Map<string, string[]>()
  for (const edge of edges) {
    const from = String(edge.worker_id)
    const to = String(edge.target)
    if (from === to) continue
    const list = graph.get(from) ?? []
    list.push(to)
    graph.set(from, list)
  }
  if (target !== id) {
    const list = graph.get(id) ?? []
    list.push(target)
    graph.set(id, list)
    const seen = new Set<string>()
    const stack = [target]
    while (stack.length > 0) {
      const node = stack.pop()!
      if (node === id) throw new OfControlError(409, 'Workflow bindings form a cycle')
      if (seen.has(node)) continue
      seen.add(node)
      for (const next of graph.get(node) ?? []) stack.push(next)
    }
  }

  const [count] = await rows(
    client,
    'select count(*)::int as n from plane_workflows where worker_id=$1',
    [id]
  )
  const [existing] = await rows(
    client,
    'select config_etag from plane_workflows where worker_id=$1 and name=$2',
    [id, body.name]
  )
  if (input.ifNoneMatch === '*' && existing) {
    throw new OfControlError(412, 'Workflow already exists')
  }
  const expected = input.ifMatch
  if (expected !== undefined && (!existing || expected !== '"' + existing.config_etag + '"')) {
    throw new OfControlError(412, 'Workflow changed. Reload before saving.')
  }
  if (!existing && Number(count?.n ?? 0) >= MAX_WORKFLOWS_PER_WORKER) {
    throw new OfControlError(409, 'Too many workflows for this worker')
  }
  const [collision] = await rows(
    client,
    `select 1 from plane_workers w
        join plane_versions v on v.worker_id=w.id and v.version_id=w.active_version_id
       where w.id=$1
         and (
           exists (
             select 1 from jsonb_array_elements(
               case when jsonb_typeof(v.row->'bindings')='array'
                 then v.row->'bindings' else '[]'::jsonb end
             ) b where b->>'name'=$2
           )
           or (case when jsonb_typeof(v.row->'jsonVars')='object'
             then v.row->'jsonVars' else '{}'::jsonb end) ? $2
           or v.row->>'versionMetadata'=$2
         )
       union all
       select 1 from plane_vars where worker_id=$1 and key=$2
       union all
       select 1 from plane_secrets where worker_id=$1 and key=$2
       union all
       select 1 from plane_workflows where worker_id=$1 and binding=$2 and name<>$3
       limit 1`,
    [id, binding, body.name]
  )
  if (collision) {
    throw new OfControlError(409, `Workflow binding "${binding}" collides with another env name`)
  }
  const workflowId = generatedId(`${cell}:${id}:workflow:${body.name}`)
  const uniqueKey = sha256(`${id}:workflow:${body.name}`)
  const [workflow] = await rows(
    client,
    `insert into plane_workflows
         (workflow_id, worker_id, team_id, cluster_id, name, class_name, binding,
          unique_key, limits_steps, service_worker_id, success_retention_ms,
          error_retention_ms, concurrency_limit, admission_mode, queue_depth_limit)
       values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)
       on conflict (worker_id, name) do update set
         class_name=excluded.class_name,
         binding=excluded.binding,
         unique_key=excluded.unique_key,
         limits_steps=excluded.limits_steps,
         service_worker_id=excluded.service_worker_id,
         success_retention_ms=excluded.success_retention_ms,
         error_retention_ms=excluded.error_retention_ms,
         concurrency_limit=excluded.concurrency_limit,
         admission_mode=excluded.admission_mode,
         queue_depth_limit=excluded.queue_depth_limit,
         config_etag=gen_random_uuid() returning *`,
    [
      workflowId,
      id,
      team,
      cell,
      body.name,
      body.className,
      binding,
      uniqueKey,
      body.limitsSteps ?? null,
      serviceWorkerId,
      prepared.successRetentionMs ?? null,
      prepared.errorRetentionMs ?? null,
      body.concurrencyLimit ?? null,
      body.admissionMode ?? null,
      body.queueDepthLimit ?? null,
    ]
  )
  return workflow!
}

export function registerWorkflowService(app: Hono, deps: AdminDeps): void {
  const base = '/api/v1/cells/:cellId/teams/:teamId/workers/:name/workflows'

  app.get(base, async (c) => {
    const list = await rows(
      deps,
      `select workflow_id, worker_id, team_id, cluster_id, name, class_name, binding,
              unique_key, limits_steps, service_worker_id, success_retention_ms,
              error_retention_ms, concurrency_limit, admission_mode, queue_depth_limit,
              created_at
         from plane_workflows where worker_id=$1 and cluster_id=$2 order by name`,
      [workerId(c.req.param('teamId'), c.req.param('name')), c.req.param('cellId')]
    )
    return c.json({ data: { workflows: list } })
  })

  app.post(base, async (c) => {
    const cell = c.req.param('cellId')
    const team = c.req.param('teamId')
    const name = c.req.param('name')
    const id = workerId(team, name)
    const [owner] = await rows(deps, 'select 1 from plane_workers where id=$1 and cluster_id=$2', [
      id,
      cell,
    ])
    if (!owner) throw new OfControlError(404, 'Worker not found')
    const body = parse(createWorkflowInput, await readJson(c))
    const prepared = prepareWorkflowDeclaration(body)
    const capabilities = await deps.store.cellCapabilities(cell)
    assertWorkflowCapabilities(cell, capabilities, prepared, name)

    const { result: workflow, revision } = await mutateCellAndPublish(
      deps,
      {
        cellId: cell,
        cause: 'CONFIG',
        target: { workerId: id, requestTeamId: team },
        beforeCellLock: lockWorkerEnvBeforeCell(id),
      },
      async (client) =>
        writeWorkflowDeclaration(client, {
          cell,
          team,
          workerName: name,
          workerId: id,
          prepared,
          ...(c.req.header('if-none-match') !== undefined
            ? { ifNoneMatch: c.req.header('if-none-match') }
            : {}),
          ...(c.req.header('if-match') !== undefined ? { ifMatch: c.req.header('if-match') } : {}),
        })
    )
    c.header('ETag', '"' + workflow.config_etag + '"')
    return c.json({ data: { workflow, revision } }, 201)
  })

  app.delete(`${base}/:workflowName`, async (c) => {
    const cell = c.req.param('cellId')
    const team = c.req.param('teamId')
    const id = workerId(team, c.req.param('name'))
    const wfName = parse(workflowNameSchema, c.req.param('workflowName'))
    const { revision } = await mutateCellAndPublish(
      deps,
      {
        cellId: cell,
        cause: 'CONFIG',
        target: { workerId: id, requestTeamId: team },
        allocateRevisionFirst: true,
        beforeCellLock: lockWorkerEnvBeforeCell(id),
      },
      async (client, _tx, publicationRevision) => {
        if (publicationRevision === null) {
          throw new Error('workflow deletion requires a publication revision')
        }
        const expected = c.req.header('if-match')
        const deleted = await client.query(
          `delete from plane_workflows where worker_id=$1 and name=$2 and cluster_id=$3
          and ($4::text is null or '"' || config_etag::text || '"' = $4)
          returning unique_key`,
          [id, wfName, cell, expected ?? null]
        )
        if (deleted.rowCount === 0) {
          if (expected !== undefined)
            throw new OfControlError(412, 'Workflow changed. Reload before deleting.')
          throw new OfControlError(404, 'Workflow not found')
        }
        const uniqueKey = deleted.rows[0]!.unique_key as string | null
        if (uniqueKey !== null) {
          await client.query(
            `insert into plane_do_tombstones
               (id, cell_id, tenant_id, worker_id, class_key, revision, created_by_id)
             values ($1,$2,$3,$4,$5,$6,$7)`,
            [randomUUID(), cell, team, id, uniqueKey, publicationRevision, 'plane-admin']
          )
        }
        // Workflow ops carry worker_id + resource_key — a re-created workflow
        // must not inherit ops minted against the deleted one.
        await client.query(
          `delete from plane_cell_ops
          where cell_id=$1 and worker_id=$2 and resource_key=$3 and kind like 'WF\\_%'`,
          [cell, id, wfName]
        )
      }
    )
    return c.json({ data: { deleted: true, revision } })
  })

  app.post(`${base}/:workflowName/ops`, async (c) => {
    const cell = c.req.param('cellId')
    const id = workerId(c.req.param('teamId'), c.req.param('name'))
    const workflowName = parse(workflowNameSchema, c.req.param('workflowName'))
    const body = parse(workflowOpsInput, await readJson(c))
    requireApiKeyOp(c, { channel: 'cell', kind: body.kind })
    const [workflow] = await rows(
      deps,
      'select 1 from plane_workflows where worker_id=$1 and name=$2 and cluster_id=$3',
      [id, workflowName, cell]
    )
    if (!workflow) throw new OfControlError(404, 'Workflow not found')
    const payload: Record<string, unknown> = { workflow: workflowName }
    if (body.instanceId !== undefined) payload.instanceId = body.instanceId
    switch (body.kind) {
      case 'WF_CREATE':
        if (body.params !== undefined) payload.params = body.params
        break
      case 'WF_ACTION':
        payload.action = body.action
        break
      case 'WF_EVENT':
        payload.eventType = body.eventType
        if (body.payload !== undefined) payload.payload = body.payload
        break
    }
    const opId = randomUUID()
    await deps.pool.query(
      `insert into plane_cell_ops (id, cell_id, worker_id, resource_key, kind, payload, expires_at)
       values ($1,$2,$3,$4,$5,$6,coalesce(to_timestamp($7::double precision), now() + interval '1 hour'))`,
      [opId, cell, id, workflowName, body.kind, payload, body.expiresAt ?? null]
    )
    return c.json({ data: { opId, channel: 'cell', statusUrl: opStatusUrl(cell, opId) } }, 202)
  })

  app.get(`${base}/:workflowName/instances`, async (c) => {
    const cell = c.req.param('cellId')
    const worker = workerId(c.req.param('teamId'), c.req.param('name'))
    const name = parse(workflowNameSchema, c.req.param('workflowName'))
    const status = parse(z.string().max(64).optional(), c.req.query('status'))
    const [workflow] = await rows(
      deps,
      'select 1 from plane_workflows where cluster_id=$1 and worker_id=$2 and name=$3',
      [cell, worker, name]
    )
    if (!workflow) throw new OfControlError(404, 'Workflow not found')
    // A storage file stem may be an engine hash. Only return logical IDs
    // observed in successful operations, which WF_GET can address directly.
    const instances = await rows(
      deps,
      `with events as (
      select coalesce(result->>'instanceId',payload->>'instanceId') as id,
        case when jsonb_typeof(result->'status')='string' then result->>'status'
          else result->'status'->>'status' end as status, kind, created_at, seq
      from plane_cell_ops where cell_id=$1 and worker_id=$2 and resource_key=$3
        and kind in ('WF_CREATE','WF_GET','WF_ACTION','WF_DELETE') and status='DONE'
    ), latest as (select distinct on (id) id, status, kind, created_at as "lastSeen"
      from events where id is not null order by id, seq desc)
    select id,status,"lastSeen" from latest where kind<>'WF_DELETE'
      and ($4::text is null or status=$4) order by "lastSeen" desc,id limit 101`,
      [cell, worker, name, status ?? null]
    )
    const truncated = instances.length > 100
    const page = truncated ? instances.slice(0, 100) : instances
    return c.json({ data: { instances: page, truncated } })
  })

  app.get(`${base}/:workflowName/ops`, async (c) => {
    const list = await rows(
      deps,
      `select id, seq, worker_id, resource_key, kind, status, result, error, expires_at, created_at
         from plane_cell_ops
        where cell_id=$1 and worker_id=$2 and resource_key=$3 and kind like 'WF\\_%'
        order by seq desc limit 101`,
      [
        c.req.param('cellId'),
        workerId(c.req.param('teamId'), c.req.param('name')),
        parse(workflowNameSchema, c.req.param('workflowName')),
      ]
    )
    const truncated = list.length > 100
    const page = truncated ? list.slice(0, 100) : list
    return c.json({ data: { ops: filterOpsForApiKey(c, 'cell', page).map(mapOp), truncated } })
  })
}
