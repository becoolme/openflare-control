import { describe, it, expect, vi } from 'vitest'
import type { PoolClient } from 'pg'
import {
  MAX_WORKFLOWS_PER_WORKER,
  normalizeOfContainers,
  serializeBinding,
  type OfBindingRecord,
} from 'openflare-control'
import {
  templateNames,
  planTemplate,
  templateBindings,
  templateContainers,
  templateCrons,
  templateDurableObjects,
  templateCompatibilityFlags,
  provisionTemplateResources,
  templateQueueConsumers,
  templateRequiredCapabilities,
  templateWorkflows,
  type TemplateName,
} from './workerTemplates.js'

type TemplateModule = {
  fetch: (req: Request, env: Record<string, unknown>) => Promise<Response>
}

/** Instantiate a template source the way the parse check above does, so the
 *  behavior tests execute the exact code a tenant would receive. */
function loadTemplate(name: TemplateName): TemplateModule {
  const plan = planTemplate(name, 'main.js', '2025-01-01')
  const factory = new Function(
    plan.source.replace(/^import .*$/gm, '').replace('export default', 'return')
  )
  return factory() as TemplateModule
}

/** In-memory stand-in for the workerd R2 bucket binding surface the r2
 *  template uses: get/put/delete/list with etag + httpMetadata. */
class FakeR2Bucket {
  readonly objects = new Map<string, { body: Uint8Array; contentType?: string; etag: string }>()

  async put(key: string, value: unknown, opts?: { httpMetadata?: { contentType?: string } }) {
    let bytes: Uint8Array
    if (typeof value === 'string') bytes = new TextEncoder().encode(value)
    else if (value instanceof ArrayBuffer) bytes = new Uint8Array(value)
    else if (ArrayBuffer.isView(value))
      bytes = new Uint8Array(value.buffer, value.byteOffset, value.byteLength)
    else bytes = new Uint8Array(await new Response(value as BodyInit).arrayBuffer())
    const etag = `"fake-${bytes.byteLength}"`
    this.objects.set(key, { body: bytes, contentType: opts?.httpMetadata?.contentType, etag })
    return { key, size: bytes.byteLength, etag }
  }

  async get(key: string) {
    const found = this.objects.get(key)
    if (!found) return null
    return {
      key,
      body: new Response(found.body as BodyInit).body,
      size: found.body.byteLength,
      etag: found.etag,
      httpMetadata: { contentType: found.contentType },
    }
  }

  async delete(key: string) {
    this.objects.delete(key)
  }

  async list(opts: { limit?: number } = {}) {
    const keys = [...this.objects.keys()].sort()
    const limit = opts.limit ?? keys.length
    return {
      objects: keys.slice(0, limit).map((key) => ({ key })),
      truncated: keys.length > limit,
    }
  }
}

/* Every template ships source that tenants run verbatim — a syntax error
 * bricks the worker on the cell (config-load failure, rollout PARTIAL) and
 * only surfaces at runtime. Parse-check them all. */
describe('worker templates', () => {
  for (const name of templateNames) {
    it(`${name} source parses as a valid es module body`, () => {
      const plan = planTemplate(name, 'main.js', '2025-01-01')
      expect(
        () =>
          new Function(
            plan.source
              .replace(/^import .*$/gm, '')
              .replace('export default', 'const __default =')
              .replace('export class', 'class')
          )
      ).not.toThrow()
    })
    it(`${name} source has no raw newline inside a string literal`, () => {
      // The classic template-escaping bug: "\n" intended as a two-character
      // escape in the worker source gets written as a real newline inside a
      // string literal — always a syntax error in single/double-quoted strings.
      const src = planTemplate(name, 'main.js', '2025-01-01').source
      let quote: string | null = null
      for (let i = 0; i < src.length; i++) {
        const ch = src[i]!
        if (quote) {
          if (ch === '\\') {
            i++
            continue
          }
          if (ch === quote) quote = null
          else if (ch === '\n' && quote !== '`') {
            throw new Error(`raw newline inside ${quote}-quoted string at offset ${i}`)
          }
        } else if (ch === '"' || ch === "'" || ch === '`') {
          quote = ch
        }
      }
    })
  }
  it('only the cron template ships a valid cron trigger', () => {
    for (const name of templateNames) {
      const crons = templateCrons(planTemplate(name, 'main.js', '2025-01-01'))
      expect(crons).toEqual(
        name === 'cron' ? [{ scheduleId: 'every-5-min', expression: '*/5 * * * *' }] : []
      )
    }
    expect(planTemplate('cron', 'main.js', '2025-01-01').source).toContain('async scheduled(')
  })
  it('the container template declares a SQLite DO class with a digest-pinned container', () => {
    for (const name of templateNames) {
      const plan = planTemplate(name, 'main.js', '2025-01-01')
      expect(templateCompatibilityFlags(plan)).toEqual(
        name === 'container' ? ['containers_pid_namespace'] : []
      )
      if (name !== 'container') {
        expect(templateContainers(plan)).toEqual([])
        continue
      }
      expect(templateDurableObjects(plan)).toEqual([{ className: 'Sandbox', enableSql: true }])
      expect(templateBindings(plan, 'team:box')).toEqual([
        { name: 'SANDBOX', type: 'DO', resourceId: 'team:box:Sandbox' },
      ])
      const containers = templateContainers(plan)
      const classes = new Map(templateDurableObjects(plan).map((d) => [d.className, d]))
      expect(normalizeOfContainers(containers, classes)).toEqual(containers)
      expect(plan.source).toContain('export class Sandbox')
      expect(plan.source).toContain('env.SANDBOX')
    }
  })
  it('the analytics-engine and r2 templates bind ANALYTICS/BUCKET and require their cell capabilities', () => {
    const analytics = planTemplate('analytics-engine', 'main.js', '2025-01-01')
    expect(templateBindings(analytics, 'team:my-box')).toEqual([
      { name: 'ANALYTICS', type: 'ANALYTICS_ENGINE', resourceId: 'my_box' },
    ])
    expect(templateRequiredCapabilities(analytics)).toEqual(['analyticsEngine'])
    expect(
      serializeBinding(
        templateBindings(analytics, 'team:my-box')[0] as OfBindingRecord,
        'team:my-box',
        null,
        []
      )
    ).toEqual({ type: 'analyticsEngine', name: 'ANALYTICS', dataset: 'my_box' })

    const r2 = planTemplate('r2', 'main.js', '2025-01-01')
    expect(templateBindings(r2, 'team:my-box')).toEqual([
      { name: 'BUCKET', type: 'R2', resourceId: 'my-box-bucket' },
    ])
    expect(templateRequiredCapabilities(r2)).toEqual(['r2'])
    expect(
      serializeBinding(
        {
          ...(templateBindings(r2, 'team:my-box')[0] as OfBindingRecord),
          permissionRead: true,
          permissionWrite: true,
        },
        'team:my-box',
        null,
        []
      )
    ).toEqual({
      type: 'r2',
      name: 'BUCKET',
      bucket: 'my-box-bucket',
      permissions: { read: true, write: true },
    })

    // No other template picks up the new capability requirements.
    for (const name of templateNames) {
      if (name === 'analytics-engine' || name === 'r2') continue
      const required = templateRequiredCapabilities(planTemplate(name, 'main.js', '2025-01-01'))
      expect(required, name).not.toContain('analyticsEngine')
      expect(required, name).not.toContain('r2')
    }
  })
  it('the analytics-engine template writes one data point per request', async () => {
    const mod = loadTemplate('analytics-engine')
    const points: unknown[] = []
    const env = {
      ANALYTICS: {
        writeDataPoint: (point: unknown) => {
          points.push(point)
        },
      },
    }
    const res = await mod.fetch(new Request('http://worker/some/path?x=1'), env)
    expect(res.status).toBe(200)
    await expect(res.text()).resolves.toContain('Observability → Analytics')
    expect(points).toHaveLength(1)
    expect(points[0]).toMatchObject({
      blobs: ['/some/path', 'GET'],
      indexes: ['/some/path'],
    })
    const doubles = (points[0] as { doubles: number[] }).doubles
    expect(doubles[0]).toBe(200)
    expect(doubles[1]).toBeGreaterThanOrEqual(0)
  })
  it('the r2 template stores, streams, lists and deletes objects', async () => {
    const mod = loadTemplate('r2')
    const env = { BUCKET: new FakeR2Bucket() }
    const put = await mod.fetch(
      new Request('http://worker/objects/greeting.txt', {
        method: 'PUT',
        body: 'abc',
        headers: { 'content-type': 'text/plain' },
      }),
      env
    )
    expect(put.status).toBe(200)
    const stored = (await put.json()) as { key: string; size: number; etag: string }
    expect(stored).toMatchObject({ key: 'greeting.txt', size: 3 })
    expect(stored.etag).toBeTruthy()

    const got = await mod.fetch(new Request('http://worker/objects/greeting.txt'), env)
    expect(got.status).toBe(200)
    expect(got.headers.get('etag')).toBe(stored.etag)
    expect(got.headers.get('content-type')).toContain('text/plain')
    await expect(got.text()).resolves.toBe('abc')

    expect((await mod.fetch(new Request('http://worker/objects/nope'), env)).status).toBe(404)
    await expect(
      (await mod.fetch(new Request('http://worker/objects'), env)).json()
    ).resolves.toEqual({ objects: ['greeting.txt'], truncated: false })

    const removed = await mod.fetch(
      new Request('http://worker/objects/greeting.txt', { method: 'DELETE' }),
      env
    )
    await expect(removed.json()).resolves.toEqual({ deleted: true, key: 'greeting.txt' })
    expect((await mod.fetch(new Request('http://worker/objects/greeting.txt'), env)).status).toBe(
      404
    )

    // Encoded keys round-trip; empty keys, wrong methods and unknown routes refuse.
    const nested = await mod.fetch(
      new Request('http://worker/objects/a%20b/c', { method: 'PUT', body: 'x' }),
      env
    )
    expect(nested.status).toBe(200)
    await expect(nested.json()).resolves.toMatchObject({ key: 'a b/c' })
    expect(
      (await mod.fetch(new Request('http://worker/objects/', { method: 'PUT', body: 'x' }), env))
        .status
    ).toBe(400)
    expect(
      (
        await mod.fetch(
          new Request('http://worker/objects/a%20b/c', { method: 'POST', body: 'x' }),
          env
        )
      ).status
    ).toBe(405)
    expect((await mod.fetch(new Request('http://worker/elsewhere'), env)).status).toBe(404)
  })
  it('the workflow and queue templates bind QUEUE/declare OrderWorkflow and require their cell capabilities', async () => {
    const workflow = planTemplate('workflow', 'main.js', '2025-01-01')
    // No version binding: the ORDER_WORKFLOW env name comes from the
    // worker-scoped workflow declaration the template provisions.
    expect(templateBindings(workflow, 'team:my-box')).toEqual([])
    expect(templateWorkflows(workflow)).toEqual([
      { name: 'order-workflow', binding: 'ORDER_WORKFLOW', className: 'OrderWorkflow' },
    ])
    expect(templateQueueConsumers(workflow, 'team:my-box')).toEqual([])
    expect(templateRequiredCapabilities(workflow)).toEqual(['workflows'])
    expect(workflow.source).toContain('class OrderWorkflow extends WorkflowEntrypoint')
    expect(workflow.source).toContain('env.ORDER_WORKFLOW.create({ params })')

    const queue = planTemplate('queue', 'main.js', '2025-01-01')
    const [binding] = templateBindings(queue, 'team:my-box')
    expect(binding).toMatchObject({ name: 'QUEUE', type: 'QUEUE' })
    expect(binding!.resourceId).toMatch(/^[a-f0-9]{26}$/)
    // The consumer registration names the same provisioned queue as the
    // producer binding, with the worker-derived queue name.
    expect(templateQueueConsumers(queue, 'team:my-box')).toEqual([
      { queueId: binding!.resourceId, queueName: 'my-box-queue' },
    ])
    expect(templateWorkflows(queue)).toEqual([])
    // A QUEUE binding is served by of-sql (`d1`) and the consumer needs the
    // `queue` dispatch capability.
    expect(templateRequiredCapabilities(queue)).toEqual(['d1', 'queue'])
    expect(
      serializeBinding(
        {
          ...(binding as OfBindingRecord),
          permissionRead: true,
          permissionWrite: true,
        },
        'team:my-box',
        null,
        []
      )
    ).toEqual({
      type: 'queue',
      name: 'QUEUE',
      queueId: binding!.resourceId,
      queueName: binding!.resourceId,
      permissions: { read: true, write: true },
    })

    // Provisioning a fresh workflow declaration respects the per-Worker cap
    // the workflows service enforces (adopting an identical one adds no row).
    const workflowClient = (existing: number, sameName: boolean) => {
      const queries: string[] = []
      const client = {
        query: async (sql: string) => {
          queries.push(sql)
          if (sql.includes('count(*)')) return { rows: [{ n: existing }] }
          if (sql.includes('select name from plane_workflows')) {
            return { rows: sameName ? [{ name: 'order-workflow' }] : [] }
          }
          return { rows: [], rowCount: 1 }
        },
      } as unknown as PoolClient
      return { client, queries }
    }
    const capped = workflowClient(MAX_WORKFLOWS_PER_WORKER, false)
    await expect(
      provisionTemplateResources(
        capped.client,
        planTemplate('workflow', 'main.js', '2025-01-01'),
        'team',
        'cell',
        'orders'
      )
    ).rejects.toMatchObject({ status: 409, errorCode: 'OF_TEMPLATE_RESOURCE_CONFLICT' })
    expect(capped.queries.some((q) => q.includes('insert into plane_workflows'))).toBe(false)
    const adopting = workflowClient(MAX_WORKFLOWS_PER_WORKER, true)
    await expect(
      provisionTemplateResources(
        adopting.client,
        planTemplate('workflow', 'main.js', '2025-01-01'),
        'team',
        'cell',
        'orders'
      )
    ).resolves.toBeUndefined()

    // No other template picks up the new hooks or capability requirements.
    for (const name of templateNames) {
      const plan = planTemplate(name, 'main.js', '2025-01-01')
      expect(templateWorkflows(plan), name).toEqual(
        name === 'workflow'
          ? [{ name: 'order-workflow', binding: 'ORDER_WORKFLOW', className: 'OrderWorkflow' }]
          : []
      )
      expect(templateQueueConsumers(plan, 'team:box'), name).toHaveLength(name === 'queue' ? 1 : 0)
      const required = templateRequiredCapabilities(plan)
      if (name !== 'workflow') expect(required, name).not.toContain('workflows')
      if (name !== 'queue') expect(required, name).not.toContain('queue')
    }
  })
  it('the workflow template runs durable steps and starts/reports instances over fetch', async () => {
    const plan = planTemplate('workflow', 'main.js', '2025-01-01')
    class FakeWorkflowEntrypoint {
      constructor(readonly env: unknown) {}
    }
    const factory = new Function(
      'WorkflowEntrypoint',
      plan.source
        .replace(/^import .*$/gm, '')
        .replace('export class OrderWorkflow', 'class OrderWorkflow')
        .replace('export default', 'const __default =') +
        '\nreturn { default: __default, OrderWorkflow }'
    )
    const loaded = factory(FakeWorkflowEntrypoint) as {
      default: TemplateModule
      OrderWorkflow: new (env: unknown) => {
        run: (event: { payload?: Record<string, unknown> }, step: unknown) => Promise<unknown>
      }
    }
    const calls: string[] = []
    const step = {
      do: async (name: string, fn: () => unknown) => {
        calls.push(`do:${name}`)
        return fn()
      },
      sleep: async (name: string, duration: string) => {
        calls.push(`sleep:${name}:${duration}`)
      },
    }
    const workflow = new loaded.OrderWorkflow({})
    await expect(workflow.run({ payload: { id: 'order-9', item: 'pen' } }, step)).resolves.toEqual({
      orderId: 'order-9',
      item: 'pen',
      total: 42,
      charged: true,
    })
    expect(calls).toEqual(['do:create-order', 'sleep:wait-payment:2 seconds', 'do:charge-order'])
    calls.length = 0
    await expect(workflow.run({ payload: {} }, step)).resolves.toMatchObject({
      orderId: 'order-1',
      item: 'book',
    })

    const createdWith: unknown[] = []
    const env = {
      ORDER_WORKFLOW: {
        create: async (opts: unknown) => {
          createdWith.push(opts)
          return { id: `instance-${createdWith.length}` }
        },
        get: async (id: string) => {
          if (id === 'missing') throw new Error('instance.not_found')
          return {
            status: async () => ({
              status: 'complete',
              output: { orderId: 'order-9', item: 'pen', total: 42, charged: true },
            }),
          }
        },
      },
    }
    const fetch = loaded.default.fetch
    const started = await fetch(
      new Request('http://worker/start', {
        method: 'POST',
        body: JSON.stringify({ id: 'order-9', item: 'pen' }),
      }),
      env
    )
    expect(started.status).toBe(200)
    await expect(started.json()).resolves.toEqual({ id: 'instance-1' })
    expect(createdWith).toEqual([{ params: { id: 'order-9', item: 'pen' } }])

    // An empty body starts with default params; malformed JSON refuses
    // without creating an instance.
    const defaulted = await fetch(new Request('http://worker/start', { method: 'POST' }), env)
    expect(defaulted.status).toBe(200)
    expect(createdWith[1]).toEqual({ params: {} })
    const malformed = await fetch(
      new Request('http://worker/start', { method: 'POST', body: '{nope' }),
      env
    )
    expect(malformed.status).toBe(400)
    expect(createdWith).toHaveLength(2)
    expect((await fetch(new Request('http://worker/start'), env)).status).toBe(405)

    const status = await fetch(new Request('http://worker/status?id=instance-1'), env)
    expect(status.status).toBe(200)
    await expect(status.json()).resolves.toMatchObject({
      status: 'complete',
      output: { total: 42 },
    })
    expect((await fetch(new Request('http://worker/status'), env)).status).toBe(400)
    expect((await fetch(new Request('http://worker/status?id=missing'), env)).status).toBe(404)
    expect(
      (await fetch(new Request('http://worker/status?id=instance-1', { method: 'POST' }), env))
        .status
    ).toBe(405)
    const index = await fetch(new Request('http://worker/'), env)
    expect(index.status).toBe(200)
    await expect(index.text()).resolves.toContain('POST /start')
  })
  it('the queue template enqueues over fetch and logs + acks each consumed message', async () => {
    type QueueModule = TemplateModule & {
      queue: (
        batch: { messages: { id: string; body: unknown; ack: () => void }[] },
        env: Record<string, unknown>
      ) => Promise<void>
    }
    const mod = loadTemplate('queue') as QueueModule
    const sent: unknown[] = []
    const env = {
      QUEUE: {
        send: async (body: unknown) => {
          sent.push(body)
        },
      },
    }
    const enqueued = await mod.fetch(
      new Request('http://worker/enqueue', { method: 'POST', body: 'hello queue' }),
      env
    )
    expect(enqueued.status).toBe(200)
    await expect(enqueued.json()).resolves.toEqual({ queued: true })
    expect(sent).toEqual(['hello queue'])

    expect(
      (await mod.fetch(new Request('http://worker/enqueue', { method: 'POST' }), env)).status
    ).toBe(400)
    expect(sent).toEqual(['hello queue'])
    expect((await mod.fetch(new Request('http://worker/enqueue'), env)).status).toBe(405)
    const index = await mod.fetch(new Request('http://worker/'), env)
    expect(index.status).toBe(200)
    await expect(index.text()).resolves.toContain('Logs')
    expect((await mod.fetch(new Request('http://worker/elsewhere'), env)).status).toBe(404)

    const logged: string[] = []
    const spy = vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
      logged.push(args.join(' '))
    })
    try {
      const acked: string[] = []
      const message = (id: string, body: unknown) => ({
        id,
        body,
        ack: () => {
          acked.push(id)
        },
      })
      await mod.queue({ messages: [message('m1', 'hello'), message('m2', { kind: 'job' })] }, env)
      expect(acked).toEqual(['m1', 'm2'])
      expect(logged).toEqual(['queue message m1: hello', 'queue message m2: {"kind":"job"}'])
    } finally {
      spy.mockRestore()
    }
  })
})
