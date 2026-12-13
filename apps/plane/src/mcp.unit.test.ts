import { describe, expect, it } from 'vitest'
import { Hono } from 'hono'
import { createAdminApp } from './admin/index.js'
import { registerVolumeBackups } from './admin/volumeBackups.js'
import { buildManagementCatalog } from './mcp/catalog.js'
import { classifyManagementCredential } from './mcp/principal.js'
import {
  MCP_OPERATION_DECISIONS,
  OPENAPI_EXCLUDED_EXTENSION,
  filterManagementCatalogForPrincipal,
  isMcpOperationDenied,
  mcpAccessPolicyFromOpenApi,
  resolveManagementRoute,
} from './mcp/access.js'
import { buildOpenApiDocument } from './openapi/document.js'
import { createCimdPinnedLookup, createOAuthApp } from './mcp/oauth.js'
import { truncateResponse } from './mcp/truncate.js'
import { runInQuickJsSandbox } from './mcp/sandbox.js'
import { SandboxConcurrencyLimiter } from './mcp/server.js'

const adminDeps = {
  pool: {} as never,
  secrets: { encrypt: (v: string) => v, decrypt: (v: string) => v },
}

describe('MCP credential classification', () => {
  it('does not accept member API keys as delegated MCP credentials', async () => {
    await expect(
      classifyManagementCredential(adminDeps as never, `ofp_${'0'.repeat(48)}`)
    ).resolves.toBeNull()
  })
})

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

  it('supports sequential and concurrent management request promises', async () => {
    const paths: string[] = []
    const result = await runInQuickJsSandbox({
      code: `async () => {
        const first = await openflare.request({ method: 'GET', path: '/first' })
        const second = await openflare.request({ method: 'GET', path: '/second' })
        const concurrent = await Promise.all([
          openflare.request({ method: 'GET', path: '/third' }),
          openflare.request({ method: 'GET', path: '/fourth' }),
        ])
        return [first.body, second.body, ...concurrent.map((entry) => entry.body)]
      }`,
      timeoutMs: 1000,
      openflareRequest: async (request) => {
        paths.push(request.path)
        await new Promise((resolve) => setTimeout(resolve, 2))
        return { status: 200, ok: true, headers: {}, body: request.path }
      },
    })
    expect(result).toEqual(['/first', '/second', '/third', '/fourth'])
    expect(paths.sort()).toEqual(['/first', '/fourth', '/second', '/third'])
  })

  it('cleans up fire-and-forget management requests before disposal', async () => {
    let calls = 0
    const result = await runInQuickJsSandbox({
      code: 'async () => { for (let i = 0; i < 8; i++) void openflare.request({ method: "GET", path: "/fire" }); return "done" }',
      timeoutMs: 1000,
      openflareRequest: async () => {
        calls += 1
        await new Promise((resolve) => setTimeout(resolve, 5))
        return { status: 200, ok: true, headers: {}, body: 'ok' }
      },
    })
    expect(result).toBe('done')
    expect(calls).toBe(8)
  })

  it('supports repeated and concurrent independent sandbox executions', async () => {
    const run = (index: number) =>
      runInQuickJsSandbox({
        code: `async () => {
          const first = await openflare.request({ method: 'GET', path: '/one' })
          const second = await openflare.request({ method: 'GET', path: '/two' })
          return [${index}, first.body, second.body]
        }`,
        timeoutMs: 1000,
        openflareRequest: async (request) => ({
          status: 200,
          ok: true,
          headers: {},
          body: `${request.path}:${index}`,
        }),
      })

    for (let index = 0; index < 8; index += 1) {
      await expect(run(index)).resolves.toEqual([index, `/one:${index}`, `/two:${index}`])
    }
    const concurrent = await Promise.all(Array.from({ length: 4 }, (_, index) => run(20 + index)))
    expect(concurrent).toEqual([
      [20, '/one:20', '/two:20'],
      [21, '/one:21', '/two:21'],
      [22, '/one:22', '/two:22'],
      [23, '/one:23', '/two:23'],
    ])
  })

  it('bounds concurrent host bridge operations outside the VM memory limit', async () => {
    await expect(
      runInQuickJsSandbox({
        code: 'async () => { for (let i = 0; i < 200; i++) void sleep(100); return "done" }',
        timeoutMs: 1000,
      })
    ).rejects.toThrow(/too many concurrent sandbox host operations/i)
  })

  it('times out a never-settling management request without corrupting disposal', async () => {
    await expect(
      runInQuickJsSandbox({
        code: 'async () => await openflare.request({ method: "GET", path: "/never" })',
        timeoutMs: 120,
        openflareRequest: () => new Promise(() => {}),
      })
    ).rejects.toThrow(/timed out|interrupted/i)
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

describe('sandbox concurrency limiter', () => {
  it('bounds queued waiters per principal independently of the global queue', async () => {
    const limiter = new SandboxConcurrencyLimiter(1, 1)
    const releaseFirst = await limiter.acquire('same-principal')
    const second = limiter.acquire('same-principal')
    const third = limiter.acquire('same-principal')
    await expect(limiter.acquire('same-principal')).rejects.toThrow(/full for this principal/i)

    releaseFirst()
    const releaseSecond = await second
    releaseSecond()
    const releaseThird = await third
    releaseThird()
  })

  it('does not waste free capacity behind waiters blocked by their own principal limit', async () => {
    const limiter = new SandboxConcurrencyLimiter(2, 1)
    const releaseA = await limiter.acquire('principal-a')
    const queuedA = limiter.acquire('principal-a')
    const releaseB = await limiter.acquire('principal-b')

    releaseB()
    releaseA()
    const releaseQueuedA = await queuedA
    releaseQueuedA()
  })
})

describe('MCP operation access policy', () => {
  const app = createAdminApp(adminDeps as never)
  const policy = mcpAccessPolicyFromOpenApi(
    app,
    buildOpenApiDocument(app, { includeExcluded: true })
  )

  it('is derived from x-mcp in the generated OpenAPI document', () => {
    for (const [method, path] of [
      ['POST', '/api/v1/api-keys'],
      ['PATCH', '/api/v1/api-keys/:id'],
      ['DELETE', '/api/v1/api-keys/:id'],
      ['POST', '/api/v1/cells/:cellId/token'],
      ['POST', '/api/v1/edge/tokens'],
      ['POST', '/api/v1/cells/:cellId/teams/:teamId/workers/:name/api-tokens'],
      ['POST', '/api/v1/members'],
      ['POST', '/api/v1/members/:login/rotate'],
      ['POST', '/api/v1/auth/sign-in'],
      ['POST', '/api/v1/auth/mfa/totp'],
      ['PUT', '/api/v1/auth/step-up/policy'],
      ['POST', '/api/v1/cli-auth/exchange'],
      ['GET', '/api/v1/cells/:cellId/render-inputs'],
      ['GET', '/api/v1/backups/:id/download'],
      ['GET', '/api/v1/backups/volumes/:volumeId/history'],
      ['POST', '/api/v1/backups'],
      ['POST', '/api/v1/backup-destinations'],
      ['PATCH', '/api/v1/backup-destinations/:id'],
      ['PATCH', '/api/v1/teams/:teamId'],
      ['POST', '/api/v1/audit-events'],
      ['POST', '/api/v1/cells/:cellId/d1/databases/:databaseId/exports/:opId/download-url'],
    ] as const) {
      expect(isMcpOperationDenied(policy, method, path), `${method} ${path}`).toBe(true)
    }
    expect(isMcpOperationDenied(policy, 'POST', '/api/v1/cells')).toBe(false)
    expect(isMcpOperationDenied(policy, 'GET', '/api/v1/cells')).toBe(false)
    expect(isMcpOperationDenied(policy, 'GET', '/api/v1/backups')).toBe(false)
  })

  it('never presigns a volume-backup download URL for an MCP-dispatched history request', async () => {
    // Defense in depth behind the route-level MCP denial above: even if a
    // history request is dispatched into the management app as an MCP call,
    // the handler must not mint the presigned bearer download URL (and must
    // not load the destination secrets needed to sign one).
    const queries: string[] = []
    const created = new Date('2026-01-01T00:00:00Z')
    const pool = {
      query: async (text: string) => {
        queries.push(text)
        if (text.includes('from plane_volume_backups')) {
          return {
            rows: [
              {
                id: 'vbk_dummy1',
                volume_id: 'vol_dummy1',
                team_id: 'dummy-team',
                cluster_id: 'dummy-cell',
                container_id: 'dummy-container',
                volume_name: 'data',
                container_name: 'app',
                op_id: 'dummy-op',
                kind: 'manual',
                status: 'DONE',
                destination_id: 'dummy-destination',
                object_key: 'prefix/volumes/dummy-team/vol_dummy1/backup.tar.zst.age',
                bytes: 123,
                sha256: 'a'.repeat(64),
                stopped_container: false,
                error: null,
                created_at: created,
                started_at: created,
                finished_at: created,
                deleted_at: null,
                protected: false,
                protected_at: null,
                protected_by: null,
              },
            ],
          }
        }
        if (text.includes('from plane_backup_destinations')) {
          return {
            rows: [
              {
                id: 'dummy-destination',
                name: 'dummy',
                endpoint: 'https://s3.example.invalid',
                bucket: 'dummy-bucket',
                access_key: 'dummy-access-key',
                secret_key: 'dummy-secret-key',
                region: 'auto',
                prefix: 'prefix',
              },
            ],
          }
        }
        return { rows: [] }
      },
    }
    const app = new Hono()
    registerVolumeBackups(app, {
      pool,
      secrets: { encrypt: (v: string) => v, decrypt: (v: string) => v },
    } as never)

    const historyBody = (body: unknown) =>
      body as { data: { backups: { status: string; downloadUrl: string | null }[] } }
    const direct = await app.request('/api/v1/backups/volumes/vol_dummy1/history')
    expect(direct.status).toBe(200)
    const directBody = historyBody(await direct.json())
    expect(directBody.data.backups[0]!.downloadUrl).toContain('X-Amz-Signature=')

    queries.length = 0
    const viaMcp = await app.request('/api/v1/backups/volumes/vol_dummy1/history', undefined, {
      auditVia: { kind: 'mcp', clientId: 'dummy-client', principal: 'api-key:dummy' },
    })
    expect(viaMcp.status).toBe(200)
    const viaMcpBody = historyBody(await viaMcp.json())
    expect(viaMcpBody.data.backups[0]).toMatchObject({ status: 'DONE', downloadUrl: null })
    expect(queries.some((text) => text.includes('plane_backup_destinations'))).toBe(false)
  })

  it('enforces every available:false decision at runtime, with no silent drops', () => {
    const deniedDecisions = Object.entries(MCP_OPERATION_DECISIONS).filter(
      ([, decision]) => !decision.available
    )
    expect(deniedDecisions.length).toBeGreaterThan(50)
    for (const [key] of deniedDecisions) {
      const separator = key.indexOf(' ')
      const method = key.slice(0, separator)
      const template = key.slice(separator + 1)
      expect(isMcpOperationDenied(policy, method, template), key).toBe(true)
      expect(policy.deniedOperations.has(key), key).toBe(true)
    }
    // Every excluded route carries an explicit decision, so the runtime deny
    // set is exactly the declared one: a template-conversion mismatch would
    // change the size.
    expect(policy.deniedOperations.size).toBe(deniedDecisions.length)
    for (const [key, decision] of Object.entries(MCP_OPERATION_DECISIONS)) {
      if (!decision.available) continue
      const separator = key.indexOf(' ')
      expect(
        isMcpOperationDenied(policy, key.slice(0, separator), key.slice(separator + 1)),
        key
      ).toBe(false)
    }
  })

  it('fails closed for excluded operations without x-mcp: true and for undocumented routes', () => {
    const synthetic = mcpAccessPolicyFromOpenApi(app, {
      openapi: '3.1.0',
      paths: {
        '/api/v1/cells': {
          get: {},
          post: { [OPENAPI_EXCLUDED_EXTENSION]: true },
        },
        '/api/v1/identity': { get: { [OPENAPI_EXCLUDED_EXTENSION]: true, 'x-mcp': true } },
        '/api/v1/cells/{cellId}': { get: { 'x-mcp': false } },
      },
    })
    expect(isMcpOperationDenied(synthetic, 'GET', '/api/v1/cells')).toBe(false)
    expect(isMcpOperationDenied(synthetic, 'POST', '/api/v1/cells')).toBe(true)
    expect(isMcpOperationDenied(synthetic, 'GET', '/api/v1/identity')).toBe(false)
    expect(isMcpOperationDenied(synthetic, 'GET', '/api/v1/cells/:cellId')).toBe(true)
    // Dispatchable but absent from the document: refused.
    expect(isMcpOperationDenied(synthetic, 'GET', '/api/v1/teams')).toBe(true)
  })

  it('resolves the serving route template after per-segment percent decoding', () => {
    for (const path of [
      '/api/v1/cells/a/token',
      '/api/v1/cells/%61/token',
      '/api/v1/cells/a/%74oken',
      '/%61pi/v1/cells/a/token',
    ]) {
      expect(resolveManagementRoute(policy.routes, 'POST', path), path).toEqual({
        method: 'POST',
        path: '/api/v1/cells/:cellId/token',
      })
    }
    // Encoded slashes remain inside one path parameter; they do not become a
    // traversal or an extra segment under Hono's matching semantics.
    expect(resolveManagementRoute(policy.routes, 'POST', '/api/v1/cells/a%2Fb/token')).toEqual({
      method: 'POST',
      path: '/api/v1/cells/:cellId/token',
    })
    expect(resolveManagementRoute(policy.routes, 'POST', '/api/v1//cells/a/token')).toBeNull()
    expect(resolveManagementRoute(policy.routes, 'POST', '/api/v1/cells/a/token/')).toBeNull()
  })

  it('removes denied operations for every principal and applies API-key scopes', async () => {
    const catalog = buildManagementCatalog(app)
    const pool = {
      query: async (text: string) => {
        if (text.includes('plane_api_keys')) return { rows: [{ scopes: ['cells:read'] }] }
        return { rows: [] }
      },
    }
    const principal = {
      type: 'api-key' as const,
      id: 'key-id',
      credentialFingerprint: 'fingerprint',
    }
    const filtered = await filterManagementCatalogForPrincipal(
      catalog,
      principal,
      { pool: pool as never },
      policy
    )
    const operations = new Set(
      filtered.operations.map((operation) => `${operation.method} ${operation.path}`)
    )
    expect(operations.has('POST /api/v1/api-keys')).toBe(false)
    expect(operations.has('POST /api/v1/auth/sign-in')).toBe(false)
    expect(operations.has('POST /api/v1/cells/:cellId/token')).toBe(false)
    expect(operations.has('GET /api/v1/cells')).toBe(true)
    expect(operations.has('POST /api/v1/cells')).toBe(false)
    expect(operations.has('GET /api/v1/identity')).toBe(true)
    expect(filtered.paths['/api/v1/api-keys']).toBeUndefined()
  })

  it('keeps only the narrow worker-token surface in the catalog', async () => {
    const catalog = buildManagementCatalog(app)
    const pool = {
      query: async (text: string) => {
        if (text.includes('plane_worker_tokens')) return { rows: [{ scopes: ['logs:read'] }] }
        return { rows: [] }
      },
    }
    const filtered = await filterManagementCatalogForPrincipal(
      catalog,
      { type: 'worker-token', id: 'token-id', credentialFingerprint: 'fingerprint' },
      { pool: pool as never },
      policy
    )
    expect(filtered.operations.map((operation) => `${operation.method} ${operation.path}`)).toEqual(
      ['GET /api/v1/cells/:cellId/logs']
    )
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
    hmacSha256Hex: () => '0'.repeat(64),
  }
  const config = {
    enabled: true,
    publicUrl: 'http://localhost/mcp',
    allowedOrigins: [],
    accessTokenTtlS: 3600,
    refreshTokenTtlS: 86400,
    dnsLookup: async () => [{ address: '93.184.216.34', family: 4 }],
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

  const appWithMetadata = (
    metadata: unknown,
    fetchImpl?: typeof fetch,
    dnsLookup?: typeof config.dnsLookup
  ) =>
    createOAuthApp(
      { pool: pool as never, adminToken: 'x'.repeat(32), secrets },
      {
        ...config,
        ...(dnsLookup ? { dnsLookup } : {}),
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
      jwks: { keys: [] },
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

    const missingName = appWithMetadata({
      client_id: clientId,
      redirect_uris: [redirectUri],
    })
    const missingNameResponse = await missingName.request(
      `/oauth/authorize?${authorizationQuery()}`
    )
    expect(missingNameResponse.status).toBe(400)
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
      'https://127.0.0.1/oauth/client.json',
      'https://[::1]/oauth/client.json',
      'https://localhost/oauth/client.json',
      'https://metadata.internal/oauth/client.json',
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

  it('rejects private DNS answers before fetching client metadata', async () => {
    let fetches = 0
    const countingFetch = (async () => {
      fetches += 1
      return new Response('{}', { status: 200 })
    }) as typeof fetch
    const app = appWithMetadata(
      {
        client_id: clientId,
        client_name: 'private DNS test client',
        redirect_uris: [redirectUri],
      },
      countingFetch,
      async () => [
        { address: '93.184.216.34', family: 4 },
        { address: '10.0.0.8', family: 4 },
      ]
    )
    const response = await app.request(`/oauth/authorize?${authorizationQuery()}`)
    expect(response.status).toBe(400)
    expect(fetches).toBe(0)
  })

  it('does not accept redirect responses as client metadata', async () => {
    const redirectingFetch = (async () =>
      new Response(null, {
        status: 302,
        headers: { location: 'https://client.example.com/elsewhere.json' },
      })) as typeof fetch
    const app = appWithMetadata({}, redirectingFetch)
    const response = await app.request(`/oauth/authorize?${authorizationQuery()}`)
    expect(response.status).toBe(400)
  })

  it('revalidates DNS answers inside the pinned connect-time lookup', async () => {
    const callLookup = (lookupFn: ReturnType<typeof createCimdPinnedLookup>) =>
      new Promise<{
        error: NodeJS.ErrnoException | null
        address: string | import('node:dns').LookupAddress[]
        family?: number
      }>((done) => {
        lookupFn('client.example.com', {}, (error, address, family) => {
          done({ error, address, family })
        })
      })

    const privateAnswer = await callLookup(
      createCimdPinnedLookup(async () => [{ address: '10.0.0.8', family: 4 }])
    )
    expect(privateAnswer.error?.message).toContain('non-public')

    const publicAnswer = await callLookup(
      createCimdPinnedLookup(async () => [{ address: '93.184.216.34', family: 4 }])
    )
    expect(publicAnswer.error).toBeNull()
    expect(publicAnswer.address).toBe('93.184.216.34')
    expect(publicAnswer.family).toBe(4)

    const mappedLoopback = await callLookup(
      createCimdPinnedLookup(async () => [{ address: '::ffff:127.0.0.1', family: 6 }])
    )
    expect(mappedLoopback.error?.message).toContain('non-public')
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
