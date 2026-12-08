import { describe, expect, it, vi } from 'vitest'
import { Hono } from 'hono'
import { Pool } from 'pg'
import type { BundleStore, OfControlStore } from 'openflare-control'
import { createErrorExporter, parseErrorExportUrl } from './errorExporter.js'
import {
  buildErrorReport,
  errorIdentityMiddleware,
  requestObservabilityMiddleware,
  runWithJobContext,
  runWithObservabilityContext,
  currentObservabilityContext,
  type ErrorReport,
} from './observability.js'
import { createApp } from './routes.js'
import { createSecretsCipher } from './secretsCipher.js'
import { testMetricsStore } from './metrics/testing.js'

const report = (id = 'err_test'): ErrorReport => ({
  ...buildErrorReport(new Error('boom')),
  errorId: id,
})

function testApp(errorExporter?: { enqueue(report: ErrorReport): void }) {
  return createApp({
    metrics: testMetricsStore(),
    store: {} as OfControlStore,
    pool: { query: vi.fn() } as unknown as Pool,
    bundleStore: {} as BundleStore,
    secrets: createSecretsCipher('error-reporting-test-key'),
    ...(errorExporter ? { errorExporter } : {}),
  })
}

describe('request correlation and error identity', () => {
  it('never adopts an inbound x-request-id and returns errorId with the typed error', async () => {
    const exporter = { enqueue: vi.fn() }
    const app = testApp(exporter)
    const res = await app.request('/api/v1/cells', {
      headers: { 'x-request-id': 'client-chosen-id' },
    })
    expect(res.status).toBe(401)
    const requestId = res.headers.get('x-request-id')
    expect(requestId).toMatch(/^[0-9a-f]{24}$/)
    expect(requestId).not.toBe('client-chosen-id')
    const body = (await res.json()) as {
      error: { code: string }
      errorId: string
    }
    expect(body.errorId).toMatch(/^err_[0-9a-f]{24}$/)
    expect(exporter.enqueue).toHaveBeenCalledOnce()
    const exported = exporter.enqueue.mock.calls[0]?.[0] as ErrorReport
    expect(exported).toMatchObject({
      errorId: body.errorId,
      requestId,
      parentRequestId: 'client-chosen-id',
      routeTemplate: '/api/v1/cells',
    })
    expect(exported.eventId).toMatch(/^evt_[0-9a-f]{24}$/)
  })

  it('returns an errorId for unknown API routes instead of the plain-text fallback', async () => {
    const exporter = { enqueue: vi.fn() }
    const res = await testApp(exporter).request('/definitely-not-a-route')
    expect(res.status).toBe(404)
    const body = (await res.json()) as { error?: unknown; errorId?: string }
    expect(body.error).toMatchObject({ code: 'REQUEST_REJECTED', message: 'Not found' })
    expect(body.errorId).toMatch(/^err_[0-9a-f]{24}$/)
    expect(exporter.enqueue).toHaveBeenCalledOnce()
  })

  it('decorates direct JSON error responses without buffering successful responses', async () => {
    const exporter = { enqueue: vi.fn() }
    const app = new Hono()
    app.use('*', requestObservabilityMiddleware())
    app.use('*', errorIdentityMiddleware({ exporter }))
    app.get('/direct', (c) => c.json({ error: { code: 'X', message: 'direct failure' } }, 418))
    app.get('/ok', (c) => c.json({ ok: true }))
    const res = await app.request('/direct', { headers: { 'x-request-id': 'parent-1' } })
    expect(res.status).toBe(418)
    const body = (await res.json()) as { errorId?: string }
    expect(body.errorId).toMatch(/^err_[0-9a-f]{24}$/)
    expect(exporter.enqueue).toHaveBeenCalledOnce()
    expect(((await (await app.request('/ok')).json()) as { ok: boolean }).ok).toBe(true)
  })

  it('keeps malformed inbound ids out of even the parent correlation field', async () => {
    const app = new Hono()
    app.use('*', requestObservabilityMiddleware())
    app.get('/ok', (c) => c.json({ ok: true }))
    const res = await app.request('/ok', { headers: { 'x-request-id': 'bad id with spaces' } })
    expect(res.headers.get('x-request-id')).toMatch(/^[0-9a-f]{24}$/)
    expect(res.status).toBe(200)
  })

  it('gives every job invocation a fresh isolated correlation context', async () => {
    const first = await runWithJobContext('test-job', async () => {
      await new Promise((resolve) => setTimeout(resolve, 1))
      return currentObservabilityContext()
    })
    const second = await runWithJobContext('test-job', async () => currentObservabilityContext())
    expect(first.jobName).toBe('test-job')
    expect(first.requestId).toMatch(/^[0-9a-f]{24}$/)
    expect(second.requestId).toMatch(/^[0-9a-f]{24}$/)
    expect(second.requestId).not.toBe(first.requestId)
    expect(currentObservabilityContext()).toEqual({})
  })
})

it('redacts credential-shaped text and only exports stacks for server faults', () => {
  const secret = 'super-secret-password-123'
  const server = new Error(`password=${secret} Bearer abcdefabcdefabcdef`)
  server.stack = `${server.stack}\n token=abcdefabcdefabcdef`
  Object.assign(server, { status: 500 })
  const serverReport = buildErrorReport(server)
  const serialized = JSON.stringify(serverReport)
  expect(serialized).not.toContain(secret)
  expect(serialized).not.toContain('abcdefabcdefabcdef')
  expect(serverReport.error.stack).toBeDefined()

  const client = new Error('client rejected')
  client.stack = 'stack must stay internal'
  Object.assign(client, { status: 400 })
  const clientReport = buildErrorReport(client)
  expect(clientReport.level).toBe('warn')
  expect(clientReport.error.stack).toBeUndefined()
})

describe('error exporter', () => {
  it('validates the configured sink URL', () => {
    expect(parseErrorExportUrl(undefined)).toBeNull()
    expect(parseErrorExportUrl('https://errors.example/ingest')?.toString()).toBe(
      'https://errors.example/ingest'
    )
    expect(() => parseErrorExportUrl('https://u:p@errors.example/ingest')).toThrow(
      /must not embed credentials/
    )
    expect(() => parseErrorExportUrl('file:///tmp/errors')).toThrow(/http or https/)
  })

  it('bounds the queue and counts overflow without throwing into the caller', async () => {
    const pending = new Promise<Response>(() => {})
    const exporter = createErrorExporter({
      sinkUrl: 'https://errors.example/ingest',
      maxQueue: 2,
      fetchFn: () => pending,
    })
    let overflow = 0
    const withOverflow = createErrorExporter({
      sinkUrl: 'https://errors.example/ingest',
      maxQueue: 2,
      fetchFn: () => pending,
      onOverflow: (total) => {
        overflow = total
      },
    })
    for (let i = 0; i < 5; i++) withOverflow.enqueue(report(`err_${i}`))
    expect(withOverflow.depth).toBe(2)
    expect(withOverflow.overflowed).toBe(3)
    expect(overflow).toBe(3)
    expect(() => exporter.enqueue(report())).not.toThrow()
  })

  it('drains in its own job context while preserving the report request context', async () => {
    const drainContexts: Array<ReturnType<typeof currentObservabilityContext>> = []
    const bodies: ErrorReport[] = []
    const exporter = createErrorExporter({
      sinkUrl: 'https://errors.example/ingest',
      fetchFn: async (_url, init) => {
        drainContexts.push(currentObservabilityContext())
        bodies.push(JSON.parse(String(init?.body)) as ErrorReport)
        return new Response(null, { status: 204 })
      },
    })
    runWithObservabilityContext({ requestId: 'a'.repeat(24), routeTemplate: '/request' }, () =>
      exporter.enqueue(report())
    )
    await exporter.idle()
    expect(drainContexts[0]?.jobName).toBe('error-exporter')
    expect(drainContexts[0]?.requestId).toMatch(/^[0-9a-f]{24}$/)
    expect(drainContexts[0]?.requestId).not.toBe('a'.repeat(24))
    expect(bodies[0]?.requestId).toBe('a'.repeat(24))
    expect(currentObservabilityContext()).toEqual({})
    await exporter.stop()
  })

  it('contains sink failures in the background drain and drops the failed report', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const exporter = createErrorExporter({
      sinkUrl: 'https://errors.example/ingest',
      maxQueue: 2,
      fetchFn: async () => new Response(null, { status: 503 }),
    })
    exporter.enqueue(report())
    await exporter.idle()
    expect(exporter.depth).toBe(0)
    await exporter.stop()
    warn.mockRestore()
  })

  it('does not make the request path await a slow export POST', async () => {
    let release!: (response: Response) => void
    const gate = new Promise<Response>((resolve) => {
      release = resolve
    })
    const fetchFn = vi.fn<(input: RequestInfo | URL, init?: RequestInit) => Promise<Response>>(
      () => gate
    )
    const exporter = createErrorExporter({
      sinkUrl: 'https://errors.example/ingest',
      maxQueue: 4,
      fetchFn,
    })
    const app = testApp(exporter)
    const response = await Promise.race([
      app.request('/api/v1/cells'),
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error('request blocked')), 200)
      ),
    ])
    expect(response.status).toBe(401)
    expect(fetchFn).toHaveBeenCalledOnce()
    const init = fetchFn.mock.calls[0]?.[1]
    expect(init?.method).toBe('POST')
    expect((init?.headers as Record<string, string>)['content-type']).toBe('application/json')
    const exported = JSON.parse(String(init?.body)) as ErrorReport
    expect(exported.errorId).toMatch(/^err_[0-9a-f]{24}$/)
    expect(exported.requestId).toBe(response.headers.get('x-request-id'))
    release(new Response(null, { status: 204 }))
    await exporter.idle()
    await exporter.stop()
  })
})
