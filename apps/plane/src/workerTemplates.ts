import type { PoolClient } from 'pg'
import { randomUUID } from 'node:crypto'
import {
  MAX_WORKFLOWS_PER_WORKER,
  OfControlError,
  containerCapabilityNeeds,
  requiredCapabilities,
  type OfCellCapabilityKey,
} from 'openflare-control'
import { generatedId, sha256 } from './admin/context.js'
import { findD1DestinationConflict, lockD1Name } from './d1Names.js'

const sources = {
  hello:
    'export default {\n  fetch(req) {\n    return new Response(`hello from ${req.headers.get("host")}\\n`)\n  },\n}\n',
  'json-api':
    'export default {\n  async fetch(req) {\n    const url = new URL(req.url)\n    if (url.pathname === "/health") {\n      return Response.json({ ok: true })\n    }\n    if (url.pathname === "/echo" && req.method === "POST") {\n      return Response.json({ echo: await req.text() })\n    }\n    return Response.json({ error: "not found", routes: ["/health", "POST /echo"] }, { status: 404 })\n  },\n}\n',
  redirect:
    'const MAP = {\n  "/docs": "https://example.com/docs",\n  "/home": "/",\n}\nexport default {\n  fetch(req) {\n    const url = new URL(req.url)\n    const target = MAP[url.pathname]\n    if (target) return Response.redirect(new URL(target, url).href, 302)\n    return new Response(`no redirect for ${url.pathname}\\n`, { status: 404 })\n  },\n}\n',
  'kv-d1':
    'export default {\n  async fetch(req, env) {\n    const url = new URL(req.url)\n    if (url.pathname === "/visits") {\n      const n = Number((await env.KV.get("visits")) ?? 0) + 1\n      await env.KV.put("visits", String(n))\n      return Response.json({ visits: n })\n    }\n    if (url.pathname === "/notes") {\n      await env.DB.prepare(\n        "CREATE TABLE IF NOT EXISTS notes (id INTEGER PRIMARY KEY AUTOINCREMENT, body TEXT NOT NULL)"\n      ).run()\n      if (req.method === "POST") {\n        await env.DB.prepare("INSERT INTO notes (body) VALUES (?)").bind(await req.text()).run()\n      }\n      const { results } = await env.DB.prepare("SELECT * FROM notes ORDER BY id DESC LIMIT 20").all()\n      return Response.json({ notes: results })\n    }\n    return new Response("GET /visits \u00b7 GET|POST /notes\\n")\n  },\n}\n',
  cron: 'export default {\n  async scheduled(event, env, ctx) {\n    console.log(`cron ${event.cron} fired at ${new Date(event.scheduledTime).toISOString()}`)\n  },\n  fetch() {\n    return new Response("scheduled worker: a cron trigger runs every 5 minutes, see Logs\\n")\n  },\n}\n',
  'durable-object': [
    'export class Counter {',
    '  constructor(state) {',
    '    this.state = state',
    '  }',
    '  async fetch() {',
    '    const count = ((await this.state.storage.get("count")) ?? 0) + 1',
    '    await this.state.storage.put("count", count)',
    '    return Response.json({ count })',
    '  }',
    '}',
    'export default {',
    '  fetch(req, env) {',
    '    const stub = env.COUNTER.get(env.COUNTER.idFromName("global"))',
    '    return stub.fetch(req)',
    '  },',
    '}',
    '',
  ].join('\n'),
  container: [
    'import { DurableObject } from "cloudflare:workers"',
    '',
    '// Each Sandbox Durable Object owns one container (nginx on port 80).',
    '// start() is asynchronous, so poll the port until the container answers.',
    'async function startAndWaitForPort(container, port, timeoutMs = 15000) {',
    '  if (!container.running) container.start()',
    '  const deadline = Date.now() + timeoutMs',
    '  let lastError',
    '  while (Date.now() < deadline) {',
    '    try {',
    '      return await container.getTcpPort(port).fetch("http://container/")',
    '    } catch (error) {',
    '      lastError = error',
    '      await new Promise((resolve) => setTimeout(resolve, 250))',
    '    }',
    '  }',
    '  throw lastError ?? new Error("container port did not become ready")',
    '}',
    '',
    'export class Sandbox extends DurableObject {',
    '  async fetch(request) {',
    '    const url = new URL(request.url)',
    '    if (url.pathname === "/destroy") {',
    '      await this.ctx.container.destroy()',
    '      return Response.json({ destroyed: true })',
    '    }',
    '    const res = await startAndWaitForPort(this.ctx.container, 80)',
    '    const body = await res.text()',
    '    return Response.json({ status: res.status, nginx: body.includes("Welcome to nginx") })',
    '  }',
    '}',
    '',
    'export default {',
    '  fetch(req, env) {',
    '    // ?sandbox=<name> picks which container instance serves the request.',
    '    const name = new URL(req.url).searchParams.get("sandbox") ?? "default"',
    '    return env.SANDBOX.get(env.SANDBOX.idFromName(name)).fetch(req)',
    '  },',
    '}',
    '',
  ].join('\n'),
  'analytics-engine': [
    'export default {',
    '  async fetch(req, env) {',
    '    const startedAt = Date.now()',
    '    const url = new URL(req.url)',
    '    const status = 200',
    '    env.ANALYTICS.writeDataPoint({',
    '      blobs: [url.pathname, req.method],',
    '      doubles: [status, Date.now() - startedAt],',
    '      indexes: [url.pathname],',
    '    })',
    '    return new Response(`recorded ${req.method} ${url.pathname} (status ${status}); open Observability → Analytics in the console to query this dataset\\n`)',
    '  },',
    '}',
    '',
  ].join('\n'),
  r2: [
    'export default {',
    '  async fetch(req, env) {',
    '    const url = new URL(req.url)',
    '    if (url.pathname === "/objects" && req.method === "GET") {',
    '      const listed = await env.BUCKET.list({ limit: 50 })',
    '      return Response.json({ objects: listed.objects.map((o) => o.key), truncated: Boolean(listed.truncated) })',
    '    }',
    '    if (!url.pathname.startsWith("/objects/")) {',
    '      return Response.json({ error: "not found", routes: ["GET /objects", "PUT /objects/:key", "GET /objects/:key", "DELETE /objects/:key"] }, { status: 404 })',
    '    }',
    '    let key',
    '    try {',
    '      key = decodeURIComponent(url.pathname.slice("/objects/".length))',
    '    } catch {',
    '      return Response.json({ error: "invalid object key" }, { status: 400 })',
    '    }',
    '    if (!key) return Response.json({ error: "object key is required" }, { status: 400 })',
    '    if (req.method === "PUT") {',
    '      const body = await req.arrayBuffer()',
    '      const contentType = req.headers.get("content-type")',
    '      const object = await env.BUCKET.put(key, body, {',
    '        httpMetadata: contentType ? { contentType } : {},',
    '      })',
    '      return Response.json({ key, size: object?.size ?? body.byteLength, etag: object?.etag ?? null })',
    '    }',
    '    if (req.method === "GET") {',
    '      const object = await env.BUCKET.get(key)',
    '      if (!object) return Response.json({ error: "object not found", key }, { status: 404 })',
    '      const headers = new Headers()',
    '      const contentType = object.httpMetadata?.contentType',
    '      if (contentType) headers.set("content-type", contentType)',
    '      if (object.etag) headers.set("etag", object.etag)',
    '      return new Response(object.body, { headers })',
    '    }',
    '    if (req.method === "DELETE") {',
    '      await env.BUCKET.delete(key)',
    '      return Response.json({ deleted: true, key })',
    '    }',
    '    return Response.json({ error: "method not allowed" }, { status: 405, headers: { allow: "GET, PUT, DELETE" } })',
    '  },',
    '}',
    '',
  ].join('\n'),
  workflow: [
    'import { WorkflowEntrypoint } from "cloudflare:workers"',
    '',
    'export class OrderWorkflow extends WorkflowEntrypoint {',
    '  async run(event, step) {',
    '    const payload = event.payload ?? {}',
    '    const order = await step.do("create-order", async () => ({',
    '      id: String(payload.id ?? "order-1"),',
    '      item: String(payload.item ?? "book"),',
    '    }))',
    '    await step.sleep("wait-payment", "2 seconds")',
    '    return step.do("charge-order", async () => ({',
    '      orderId: order.id,',
    '      item: order.item,',
    '      total: 42,',
    '      charged: true,',
    '    }))',
    '  }',
    '}',
    '',
    'export default {',
    '  async fetch(req, env) {',
    '    const url = new URL(req.url)',
    '    if (url.pathname === "/start") {',
    '      if (req.method !== "POST") return Response.json({ error: "method not allowed" }, { status: 405, headers: { allow: "POST" } })',
    '      const text = await req.text()',
    '      let params = {}',
    '      if (text) {',
    '        try {',
    '          params = JSON.parse(text)',
    '        } catch {',
    '          return Response.json({ error: "request body must be JSON" }, { status: 400 })',
    '        }',
    '      }',
    '      const instance = await env.ORDER_WORKFLOW.create({ params })',
    '      return Response.json({ id: instance.id })',
    '    }',
    '    if (url.pathname === "/status") {',
    '      if (req.method !== "GET") return Response.json({ error: "method not allowed" }, { status: 405, headers: { allow: "GET" } })',
    '      const id = url.searchParams.get("id")',
    '      if (!id) return Response.json({ error: "id query parameter is required" }, { status: 400 })',
    '      try {',
    '        const instance = await env.ORDER_WORKFLOW.get(id)',
    '        return Response.json(await instance.status())',
    '      } catch (error) {',
    '        const message = error instanceof Error ? error.message : String(error)',
    '        if (message.includes("instance.not_found")) {',
    '          return Response.json({ error: "workflow instance not found", id }, { status: 404 })',
    '        }',
    '        throw error',
    '      }',
    '    }',
    '    return new Response("POST /start (JSON params) creates an order workflow instance; GET /status?id=<id> reports it\\n")',
    '  },',
    '}',
    '',
  ].join('\n'),
  queue: [
    'export default {',
    '  async fetch(req, env) {',
    '    const url = new URL(req.url)',
    '    if (url.pathname === "/enqueue") {',
    '      if (req.method !== "POST") return Response.json({ error: "method not allowed" }, { status: 405, headers: { allow: "POST" } })',
    '      const body = await req.text()',
    '      if (!body) return Response.json({ error: "message body is required" }, { status: 400 })',
    '      await env.QUEUE.send(body)',
    '      return Response.json({ queued: true })',
    '    }',
    '    if (url.pathname === "/" && req.method === "GET") {',
    '      return new Response("POST /enqueue sends the request body to this Worker queue; the queue handler logs each message - open Logs in the console to see them\\n")',
    '    }',
    '    return Response.json({ error: "not found", routes: ["GET /", "POST /enqueue"] }, { status: 404 })',
    '  },',
    '  async queue(batch, env) {',
    '    for (const message of batch.messages) {',
    '      const body = typeof message.body === "string" ? message.body : JSON.stringify(message.body)',
    '      console.log(`queue message ${message.id}: ${body}`)',
    '      message.ack()',
    '    }',
    '  },',
    '}',
    '',
  ].join('\n'),
} as const
export type TemplateName = keyof typeof sources
export const templateNames = Object.keys(sources) as [TemplateName, ...TemplateName[]]

export interface TemplateReceipt {
  versionId: string
  revision: number
}
export interface WorkerTemplatePlan {
  name: TemplateName
  attemptId: string
  source: string
  mainModule: string
  compatibilityDate: string
  receipt?: TemplateReceipt
}

export function planTemplate(
  name: TemplateName,
  mainModule: string,
  compatibilityDate: string
): WorkerTemplatePlan {
  return { name, attemptId: randomUUID(), source: sources[name], mainModule, compatibilityDate }
}

/** Durable Object classes a template declares (additive). A container needs SQLite. */
export function templateDurableObjects(plan: WorkerTemplatePlan) {
  if (plan.name === 'durable-object') return [{ className: 'Counter', enableSql: false }]
  if (plan.name === 'container') return [{ className: 'Sandbox', enableSql: true }]
  return []
}

/** Public, digest-pinned nginx: containers only accept digest-pinned images. */
export const TEMPLATE_CONTAINER_IMAGE =
  'nginx@sha256:7fc0fb4af7bf006aeb31aea88069976060f8f0a0a86b667126742cc17f4e31ae'

/** Containers a template declares; only `default` scheduling, so only the `containers` capability is needed. */
export function templateContainers(plan: WorkerTemplatePlan) {
  return plan.name === 'container'
    ? [
        {
          className: 'Sandbox',
          schedulingPolicy: 'default' as const,
          imageName: TEMPLATE_CONTAINER_IMAGE,
        },
      ]
    : []
}

export function templateCompatibilityFlags(plan: WorkerTemplatePlan) {
  return plan.name === 'container' ? ['containers_pid_namespace'] : []
}

/** Worker-name segment of a `team:name` worker id; resource names for the
 *  templates that derive them from the Worker name come from here. */
function templateWorkerName(workerId: string): string {
  return workerId.split(':').at(-1) ?? ''
}

export function templateBindings(plan: WorkerTemplatePlan, workerId: string) {
  if (plan.name === 'durable-object')
    return [{ name: 'COUNTER', type: 'DO', resourceId: `${workerId}:Counter` }]
  if (plan.name === 'container')
    return [{ name: 'SANDBOX', type: 'DO', resourceId: `${workerId}:Sandbox` }]
  if (plan.name === 'analytics-engine')
    // Datasets are write-created names with no `_`/`-` ambiguity: Worker
    // names cannot contain `_`, so mapping `-` to `_` stays injective.
    return [
      {
        name: 'ANALYTICS',
        type: 'ANALYTICS_ENGINE',
        resourceId: templateWorkerName(workerId).replace(/-/g, '_'),
      },
    ]
  if (plan.name === 'r2')
    return [{ name: 'BUCKET', type: 'R2', resourceId: `${templateWorkerName(workerId)}-bucket` }]
  if (plan.name === 'queue')
    return [{ name: 'QUEUE', type: 'QUEUE', resourceId: templateQueueId(plan) }]
  if (plan.name !== 'kv-d1') return []
  return [
    { name: 'KV', type: 'KV', resourceId: generatedId(plan.attemptId + ':kv') },
    { name: 'DB', type: 'D1', resourceId: generatedId(plan.attemptId + ':d1') },
  ]
}

/** Cron triggers a template ships with; the `cron` template fires every 5 minutes. */
export function templateCrons(plan: WorkerTemplatePlan) {
  return plan.name === 'cron' ? [{ scheduleId: 'every-5-min', expression: '*/5 * * * *' }] : []
}

/** Deterministic per-attempt queue id, so the QUEUE binding and the queue
 *  consumer registration name the same provisioned queue on every replay. */
function templateQueueId(plan: WorkerTemplatePlan): string {
  return generatedId(plan.attemptId + ':queue')
}

/** Queue consumer registrations a template ships on its first version; the
 *  `queue` template both produces into and consumes its provisioned queue. */
export function templateQueueConsumers(plan: WorkerTemplatePlan, workerId: string) {
  if (plan.name !== 'queue') return []
  return [
    {
      queueId: templateQueueId(plan),
      queueName: `${templateWorkerName(workerId)}-queue`,
    },
  ]
}

/** Workflow declarations a template ships; the `workflow` template declares
 *  its single engine class so the first version's `ORDER_WORKFLOW` binding
 *  resolves. Workflow declarations are worker-scoped rows, not version
 *  fields, so provisioning inserts them (see provisionTemplateResources). */
export function templateWorkflows(plan: WorkerTemplatePlan) {
  return plan.name === 'workflow'
    ? [{ name: 'order-workflow', binding: 'ORDER_WORKFLOW', className: 'OrderWorkflow' }]
    : []
}

/** Cell capabilities the template's first version needs. Checked when the
 * Worker is created, so a cell that cannot run the template refuses up front
 * instead of leaving a Worker with no deployable version behind. */
export function templateRequiredCapabilities(plan: WorkerTemplatePlan): OfCellCapabilityKey[] {
  return requiredCapabilities({
    cronCount: templateCrons(plan).length,
    bindingTypes: templateBindings(plan, '').map((b) => b.type),
    queueConsumerCount: templateQueueConsumers(plan, '').length,
    workflowCount: templateWorkflows(plan).length,
    crossWorkerWorkflowCount: 0,
    serviceEntrypointCount: 0,
    ...containerCapabilityNeeds(templateContainers(plan)),
  })
}

export async function provisionTemplateResources(
  client: PoolClient,
  plan: WorkerTemplatePlan,
  team: string,
  cell: string,
  name: string
) {
  // ANALYTICS_ENGINE needs no row: the dataset is a write-created name the
  // binding itself declares, so there is nothing to provision or conflict.
  for (const b of templateBindings(plan, `${team}:${name}`).filter(
    (x) => x.type !== 'DO' && x.type !== 'ANALYTICS_ENGINE'
  )) {
    const kv = b.type === 'KV'
    const title =
      b.type === 'R2'
        ? b.resourceId
        : b.type === 'QUEUE'
          ? `${name}-queue`
          : name + (kv ? '-kv' : '-db')
    let inserted
    if (kv) {
      inserted = await client.query(
        `insert into plane_kv_namespaces(namespace_id,physical_id,team_id,cluster_id,title,shared_storage)
          values($1,'ofkv_'||$1,$2,$3,$4,true) on conflict do nothing`,
        [b.resourceId, team, cell, title]
      )
    } else if (b.type === 'R2') {
      inserted = await client.query(
        `insert into plane_r2_buckets(bucket_name,bucket_id,team_id,cluster_id,shared_storage)
            values($1,$2,$3,$4,true) on conflict do nothing`,
        [title, 'of-' + generatedId(plan.attemptId + ':r2'), team, cell]
      )
    } else if (b.type === 'QUEUE') {
      inserted = await client.query(
        `insert into plane_queues (queue_id,team_id,cluster_id,name)
         values ($1,$2,$3,$4) on conflict do nothing`,
        [b.resourceId, team, cell, title]
      )
    } else {
      await lockD1Name(client, team, cell, title)
      const reserved = await findD1DestinationConflict(client, {
        teamId: team,
        cellId: cell,
        name: title,
      })
      if (reserved?.kind === 'takeover') {
        throw new OfControlError(
          409,
          `D1 database name is reserved by an active takeover on this cell: ${title}`,
          'OF_TEMPLATE_RESOURCE_CONFLICT'
        )
      }
      inserted = await client.query(
        `insert into plane_d1_databases(database_id,team_id,cluster_id,name)
            values($1,$2,$3,$4) on conflict do nothing`,
        [b.resourceId, team, cell, title]
      )
    }
    if (!inserted.rowCount)
      throw new OfControlError(
        409,
        `${b.type} resource already exists: ${title}`,
        'OF_TEMPLATE_RESOURCE_CONFLICT'
      )
  }
  // Workflow declarations are worker-scoped rows published with the first
  // version, so they are provisioned here in the same transaction. The
  // workflow id and unique key derive deterministically (the same formulas
  // the workflows service uses), so a retry after a rollback — or a manual
  // declaration of exactly this workflow — adopts the row instead of
  // duplicating it; any other name/binding collision conflicts.
  const worker = `${team}:${name}`
  for (const wf of templateWorkflows(plan)) {
    const uniqueKey = sha256(`${worker}:workflow:${wf.name}`)
    const conflict = () =>
      new OfControlError(
        409,
        `Workflow resource already exists: ${wf.name}`,
        'OF_TEMPLATE_RESOURCE_CONFLICT'
      )
    const [collision] = (
      await client.query(
        `select 1 from plane_workflows
          where worker_id=$1
            and ((name=$2 and (class_name is distinct from $3 or binding is distinct from $4
                                or unique_key is distinct from $5 or service_worker_id is not null))
                 or (name<>$2 and binding=$4))`,
        [worker, wf.name, wf.className, wf.binding, uniqueKey]
      )
    ).rows
    const [targetCollision] = (
      await client.query(
        `select 1 from plane_workflows
          where worker_id<>$1 and coalesce(service_worker_id,worker_id)=$1 and name=$2`,
        [worker, wf.name]
      )
    ).rows
    if (collision || targetCollision) throw conflict()
    // Adopting an identical declaration adds no row; a fresh one must keep
    // the per-Worker cap the workflows service enforces.
    const [sameName] = (
      await client.query('select name from plane_workflows where worker_id=$1 and name=$2', [
        worker,
        wf.name,
      ])
    ).rows
    if (!sameName) {
      const [count] = (
        await client.query('select count(*)::int as n from plane_workflows where worker_id=$1', [
          worker,
        ])
      ).rows
      if (Number(count?.n ?? 0) >= MAX_WORKFLOWS_PER_WORKER) {
        throw new OfControlError(
          409,
          'Too many workflows for this worker',
          'OF_TEMPLATE_RESOURCE_CONFLICT'
        )
      }
    }
    await client.query(
      `insert into plane_workflows
       (workflow_id,worker_id,team_id,cluster_id,name,class_name,binding,unique_key)
       values ($1,$2,$3,$4,$5,$6,$7,$8) on conflict (worker_id,name) do nothing`,
      [
        generatedId(`${cell}:${worker}:workflow:${wf.name}`),
        worker,
        team,
        cell,
        wf.name,
        wf.className,
        wf.binding,
        uniqueKey,
      ]
    )
  }
}

export class TemplateReplay extends Error {
  constructor(readonly receipt: TemplateReceipt) {
    super('Template was already published')
  }
}
