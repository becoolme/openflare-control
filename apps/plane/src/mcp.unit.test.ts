import { describe, expect, it } from 'vitest'
import { createAdminApp } from './admin/index.js'
import { buildManagementCatalog } from './mcp/catalog.js'
import { createOAuthApp } from './mcp/oauth.js'
import { truncateResponse } from './mcp/truncate.js'
import { runInQuickJsSandbox } from './mcp/sandbox.js'

const adminDeps = {
  pool: {} as never,
  secrets: { encrypt: (v: string) => v, decrypt: (v: string) => v },
}

describe('MCP management catalog', () => {
  it('is generated from the real Hono management routes', () => {
    const catalog = buildManagementCatalog(createAdminApp(adminDeps as never))
    expect(catalog.operations.length).toBeGreaterThan(100)
    expect(catalog.paths['/api/v1/cells']?.post?.operationId).toBe('post_cells')
    expect(catalog.paths['/api/v1/cells/:cellId']?.get?.parameters[0]).toMatchObject({
      name: 'cellId',
      in: 'path',
      required: true,
    })
    expect(catalog.operations.some((operation) => operation.tags.includes('workers'))).toBe(true)
    expect(catalog.documentation.markdown).toContain('Management API')
  })
})

describe('QuickJS MCP sandbox', () => {
  it('evaluates async arrow functions and exposes the injected catalog', async () => {
    const result = await runInQuickJsSandbox({
      code: 'async () => spec.operations.filter((op) => op.method === "GET").length',
      catalogJson: JSON.stringify({ operations: [{ method: 'GET' }, { method: 'POST' }] }),
      timeoutMs: 1000,
    })
    expect(result).toBe(1)
  })

  it('has no Node or network ambient capabilities', async () => {
    const result = await runInQuickJsSandbox({
      code: 'async () => ({ process: typeof process, require: typeof require, fetch: typeof fetch })',
      timeoutMs: 1000,
    })
    expect(result).toEqual({ process: 'undefined', require: 'undefined', fetch: 'undefined' })
  })

  it('bridges only the explicit management request capability', async () => {
    const result = await runInQuickJsSandbox({
      code: 'async () => (await openflare.request({ method: "GET", path: "/api/v1/cells" })).body.answer',
      timeoutMs: 1000,
      openflareRequest: async (request) => {
        expect(request.path).toBe('/api/v1/cells')
        return { status: 200, ok: true, headers: {}, body: { answer: 42 } }
      },
    })
    expect(result).toBe(42)
  })

  it('interrupts unbounded guest loops', async () => {
    await expect(
      runInQuickJsSandbox({ code: 'async () => { while (true) {} }', timeoutMs: 150 })
    ).rejects.toThrow(/interrupted|timed out/i)
  })

  it('times out a guest promise that never settles', async () => {
    await expect(
      runInQuickJsSandbox({ code: 'async () => new Promise(() => {})', timeoutMs: 150 })
    ).rejects.toThrow(/timed out|interrupted/i)
  })

  it('does not expose the catalog unless explicitly injected', async () => {
    const result = await runInQuickJsSandbox({
      code: 'async () => ({ spec: typeof spec, openflare: typeof openflare })',
      timeoutMs: 1000,
    })
    expect(result).toEqual({ spec: 'undefined', openflare: 'undefined' })
  })

  it('serializes arrays, typed arrays and plain objects without host handles', async () => {
    const result = await runInQuickJsSandbox({
      code: 'async () => ({ list: [1, {x: 2}], bytes: new Uint8Array([65,66]), nested: {ok: true} })',
      timeoutMs: 1000,
    })
    expect(result).toEqual({
      list: [1, { x: 2 }],
      bytes: { __type: 'Uint8Array', byteLength: 2, base64: 'QUI=' },
      nested: { ok: true },
    })
  })
})

describe('OAuth client ID metadata documents', () => {
  const pool = {
    query: async () => ({ rows: [], rowCount: 0 }),
  }
  const secrets = {
    encrypt: (value: string) => value,
    decrypt: (value: string) => value,
    isEncrypted: () => false,
  }
  const config = {
    enabled: true,
    publicUrl: 'http://localhost/mcp',
    allowedOrigins: [],
    accessTokenTtlS: 3600,
    refreshTokenTtlS: 86400,
  }
  const clientId = 'https://client.example.com/oauth/client.json'
  const redirectUri = 'http://127.0.0.1:39200/callback'
  const authorizationQuery = (id = clientId) =>
    new URLSearchParams({
      response_type: 'code',
      client_id: id,
      redirect_uri: redirectUri,
      code_challenge: 'vabcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQ',
      code_challenge_method: 'S256',
      resource: 'http://localhost/mcp',
    })

  const appWithMetadata = (metadata: unknown, fetchImpl?: typeof fetch) =>
    createOAuthApp(
      { pool: pool as never, adminToken: 'x'.repeat(32), secrets },
      {
        ...config,
        fetch:
          fetchImpl ??
          ((async () =>
            new Response(JSON.stringify(metadata), {
              status: 200,
              headers: { 'content-type': 'application/json' },
            })) as typeof fetch),
      }
    )

  it('requires the fetched client_id to exactly match the client identifier URL', async () => {
    const valid = appWithMetadata({
      client_id: clientId,
      client_name: 'CIMD test client',
      redirect_uris: [redirectUri],
    })
    const response = await valid.request(`/oauth/authorize?${authorizationQuery()}`)
    expect(response.status).toBe(200)
    expect(await response.text()).toContain('CIMD test client')

    const mismatched = appWithMetadata({
      client_id: 'https://other.example.com/oauth/client.json',
      client_name: 'wrong client',
      redirect_uris: [redirectUri],
    })
    const rejected = await mismatched.request(`/oauth/authorize?${authorizationQuery()}`)
    expect(rejected.status).toBe(400)
  })

  it('does not fetch invalid or oversized client metadata documents', async () => {
    let fetches = 0
    const countingFetch = (async () => {
      fetches += 1
      return new Response('{}', { status: 200 })
    }) as typeof fetch
    const app = appWithMetadata({}, countingFetch)
    for (const id of [
      'https://client.example.com/oauth/../client.json',
      'https://client.example.com/oauth/client.json?version=1',
      'http://client.example.com/oauth/client.json',
    ]) {
      const response = await app.request(`/oauth/authorize?${authorizationQuery(id)}`)
      expect(response.status).toBe(400)
    }
    expect(fetches).toBe(0)

    const oversized = appWithMetadata({}, (async () => {
      const body = new Uint8Array(17 * 1024)
      body.fill(32)
      return new Response(body, { status: 200, headers: { 'content-type': 'application/json' } })
    }) as typeof fetch)
    const response = await oversized.request(`/oauth/authorize?${authorizationQuery()}`)
    expect(response.status).toBe(400)
  })
})

describe('tool result truncation', () => {
  it('keeps oversized JSON structurally valid within the character budget', () => {
    const input = {
      arr: Array.from({ length: 1000 }, (_, i) => ({ i, text: 'x'.repeat(200) })),
      note: 'hello',
    }
    const output = truncateResponse(input, 24_000)
    expect(output.length).toBeLessThanOrEqual(24_000)
    expect(output).toContain('--- TRUNCATED ---')
    const parsed = JSON.parse(output) as { arr: unknown[]; note: string }
    expect(parsed.arr.length).toBeGreaterThan(0)
    expect(parsed.note).toBe('hello')
  })

  it('structurally truncates a string that itself contains JSON', () => {
    const input = JSON.stringify({ items: Array.from({ length: 200 }, (_, i) => ({ i })) })
    const output = truncateResponse(input, 4_000)
    expect(output.length).toBeLessThanOrEqual(4_000)
    expect(() => JSON.parse(output)).not.toThrow()
  })
})
