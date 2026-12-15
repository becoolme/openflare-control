import { describe, it, expect } from 'vitest'
import { normalizeOfContainers, serializeBinding, type OfBindingRecord } from 'openflare-control'
import {
  templateNames,
  planTemplate,
  templateBindings,
  templateContainers,
  templateCrons,
  templateDurableObjects,
  templateCompatibilityFlags,
  templateRequiredCapabilities,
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
})
