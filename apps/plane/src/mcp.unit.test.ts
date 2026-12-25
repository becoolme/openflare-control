import { createServer, type AddressInfo } from 'node:net'
import { describe, expect, it, vi } from 'vitest'
import { createAdminApp } from './admin/index.js'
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
import {
  CimdClientCache,
  createCimdPinnedLookup,
  createOAuthApp,
  runWithRollback,
} from './mcp/oauth.js'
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

  it('aborts an in-flight management dispatch at the sandbox deadline instead of abandoning it', async () => {
    let dispatchAborted = false
    const startedAt = Date.now()
    await expect(
      runInQuickJsSandbox({
        // Start the dispatch late, so a fresh per-request timeout would let
        // it outlive the reported sandbox timeout and still commit.
        code: 'async () => { await sleep(80); return await openflare.request({ method: "POST", path: "/api/v1/cells" }) }',
        timeoutMs: 150,
        openflareRequest: (_request, signal) =>
          new Promise((_resolve, reject) => {
            signal.addEventListener(
              'abort',
              () => {
                dispatchAborted = true
                reject(new Error('dispatch aborted'))
              },
              { once: true }
            )
          }),
      })
    ).rejects.toThrow(/timed out|aborted/i)
    expect(dispatchAborted).toBe(true)
    expect(Date.now() - startedAt).toBeLessThan(2_000)
  })

  it('aborts execution and its dispatch when the caller signal fires', async () => {
    const controller = new AbortController()
    let dispatchAborted = false
    let dispatchStarted!: () => void
    const dispatching = new Promise<void>((resolve) => (dispatchStarted = resolve))
    const run = runInQuickJsSandbox({
      code: 'async () => await openflare.request({ method: "GET", path: "/api/v1/cells" })',
      timeoutMs: 5_000,
      signal: controller.signal,
      openflareRequest: (_request, signal) =>
        new Promise((_resolve, reject) => {
          dispatchStarted()
          signal.addEventListener(
            'abort',
            () => {
              dispatchAborted = true
              reject(new Error('dispatch aborted'))
            },
            { once: true }
          )
        }),
    })
    const rejection = expect(run).rejects.toThrow(/aborted/i)
    // Abort only once the guest has reached the dispatch: a fixed sleep raced
    // sandbox startup on loaded runners and aborted before any dispatch ran.
    await dispatching
    controller.abort()
    await rejection
    expect(dispatchAborted).toBe(true)
  })

  it('does not execute guest code or dispatch when the caller signal is already aborted', async () => {
    const controller = new AbortController()
    controller.abort()
    let dispatches = 0
    await expect(
      runInQuickJsSandbox({
        code: 'async () => await openflare.request({ method: "POST", path: "/api/v1/cells" })',
        timeoutMs: 1_000,
        signal: controller.signal,
        openflareRequest: async () => {
          dispatches += 1
          return { status: 200, ok: true, headers: {}, body: 'ok' }
        },
      })
    ).rejects.toThrow(/aborted/i)
    expect(dispatches).toBe(0)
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

  it('expires queued waiters at the overall deadline and never runs their operation', async () => {
    const limiter = new SandboxConcurrencyLimiter(1, 1)
    const releaseFirst = await limiter.acquire('principal-a')
    const operation = vi.fn(async () => 'ran')
    await expect(limiter.run('principal-b', operation, { timeoutMs: 30 })).rejects.toThrow(
      /timed out while queued/i
    )
    expect(operation).not.toHaveBeenCalled()
    releaseFirst()
    // Even after a slot frees, the expired waiter must not run.
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(operation).not.toHaveBeenCalled()
  })

  it('removes queued waiters when the caller aborts and frees their queue slot', async () => {
    const limiter = new SandboxConcurrencyLimiter(1, 1)
    const releaseFirst = await limiter.acquire('same-principal')
    const controller = new AbortController()
    const queued = limiter.acquire('same-principal', { signal: controller.signal })
    const rejection = expect(queued).rejects.toThrow(/cancelled while queued/i)
    controller.abort()
    await rejection
    // The aborted waiter freed the per-principal queue slot (limit 2 queued
    // for a limit-1 principal): a fresh waiter queues instead of being
    // refused as full, and runs once the slot frees.
    const next = limiter.acquire('same-principal')
    releaseFirst()
    const releaseNext = await next
    releaseNext()
  })

  it('rejects immediately when the caller signal is already aborted', async () => {
    const limiter = new SandboxConcurrencyLimiter(1, 1)
    const controller = new AbortController()
    controller.abort()
    await expect(limiter.acquire('principal-a', { signal: controller.signal })).rejects.toThrow(
      /cancelled before it started/i
    )
  })

  it('deducts queue wait from the budget handed to the operation', async () => {
    const limiter = new SandboxConcurrencyLimiter(1, 1)
    const releaseFirst = await limiter.acquire('principal-a')
    let remaining: number | undefined
    const run = limiter.run(
      'principal-b',
      async (remainingMs) => {
        remaining = remainingMs
        return 'done'
      },
      { timeoutMs: 150 }
    )
    await new Promise((resolve) => setTimeout(resolve, 40))
    releaseFirst()
    await expect(run).resolves.toBe('done')
    expect(remaining).toBeDefined()
    expect(remaining!).toBeGreaterThan(0)
    expect(remaining!).toBeLessThan(150)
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

  it('refuses the volume backup history whose rows carry presigned download URLs', () => {
    // Regression: the history response presigns a bearer downloadUrl for
    // every DONE backup — an archive export capability — while the route was
    // classified as reviewed bookkeeping and dispatchable via MCP.
    const concrete = resolveManagementRoute(
      policy.routes,
      'GET',
      '/api/v1/backups/volumes/vol-1/history'
    )
    expect(concrete).toEqual({
      method: 'GET',
      path: '/api/v1/backups/volumes/:volumeId/history',
    })
    expect(isMcpOperationDenied(policy, concrete!.method, concrete!.path)).toBe(true)
  })

  it('refuses the container preview link that decrypts the access token', () => {
    // Regression: the Worker sibling preview-link was denied while the
    // container twin stayed dispatchable, handing the agent the decrypted
    // preview bearer token inside accessUrl.
    const concrete = resolveManagementRoute(
      policy.routes,
      'POST',
      '/api/v1/cells/cell-1/teams/team-1/containers/app-1/git-deploy/previews/prev-1/link'
    )
    expect(concrete).toEqual({
      method: 'POST',
      path: '/api/v1/cells/:cellId/teams/:teamId/containers/:name/git-deploy/previews/:previewId/link',
    })
    expect(isMcpOperationDenied(policy, concrete!.method, concrete!.path)).toBe(true)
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

  it('applies vectorize scopes to vectorize operations and purge polling', async () => {
    const catalog = buildManagementCatalog(app)
    const filterFor = async (scopes: string[]) => {
      const pool = {
        query: async (text: string) => {
          if (text.includes('plane_api_keys')) return { rows: [{ scopes }] }
          return { rows: [] }
        },
      }
      const filtered = await filterManagementCatalogForPrincipal(
        catalog,
        { type: 'api-key', id: 'key-id', credentialFingerprint: 'fingerprint' },
        { pool: pool as never },
        policy
      )
      return new Set(
        filtered.operations.map((operation) => `${operation.method} ${operation.path}`)
      )
    }
    const list = 'GET /api/v1/cells/:cellId/vectorize/indexes'
    const create = 'POST /api/v1/cells/:cellId/vectorize/indexes'
    const remove = 'DELETE /api/v1/cells/:cellId/vectorize/indexes/:indexId'
    const binding = 'GET /api/v1/cells/:cellId/vectorize/indexes/:indexId/binding'
    const poll = 'GET /api/v1/cells/:cellId/ops/:id'

    const cellsRead = await filterFor(['cells:read'])
    for (const key of [list, create, remove, binding]) expect(cellsRead.has(key), key).toBe(false)

    const reader = await filterFor(['vectorize:read'])
    expect(reader.has(list)).toBe(true)
    expect(reader.has(binding)).toBe(true)
    expect(reader.has(create)).toBe(false)
    expect(reader.has(remove)).toBe(false)
    // The purge op is write-scoped, so a read-only delegated key cannot poll it.
    expect(reader.has(poll)).toBe(false)

    const writer = await filterFor(['vectorize:write'])
    expect(writer.has(create)).toBe(true)
    expect(writer.has(remove)).toBe(true)
    expect(writer.has(poll)).toBe(true)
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

  it('applies member team grants to the route classes those grants can satisfy', async () => {
    const catalog = buildManagementCatalog(app)
    const fixtureKeys = [
      'GET /api/v1/identity',
      'GET /api/v1/teams/:teamId/usage',
      'GET /api/v1/teams/:teamId/projects',
      'POST /api/v1/teams/:teamId/projects',
      'GET /api/v1/cells/:cellId/teams/:teamId/containers',
      'DELETE /api/v1/cells/:cellId/teams/:teamId/containers/:name',
      'GET /api/v1/cells/:cellId/teams/:teamId/containers/git-deploy/installations',
      'GET /api/v1/cells/:cellId/logs',
      'GET /api/v1/cells/:cellId/teams/:teamId/workers/:name/metrics',
      'POST /api/v1/cells/:cellId/teams/:teamId/workers/:name/deploy-source',
    ]
    const allKeys = new Set(
      catalog.operations.map((operation) => `${operation.method} ${operation.path}`)
    )
    for (const key of fixtureKeys) expect(allKeys.has(key), `fixture route ${key}`).toBe(true)

    const filterFor = async (rows: Record<string, unknown>[]) => {
      let memberLookupValues: unknown[] | undefined
      const pool = {
        query: async (text: string, values?: unknown[]) => {
          if (text.includes('plane_team_members')) {
            memberLookupValues = values
            return { rows }
          }
          return { rows: [] }
        },
      }
      const filtered = await filterManagementCatalogForPrincipal(
        catalog,
        { type: 'member', id: 'member-login', credentialFingerprint: 'fingerprint' },
        { pool: pool as never },
        policy
      )
      expect(memberLookupValues).toEqual(['member-login'])
      return new Set(
        filtered.operations.map((operation) => `${operation.method} ${operation.path}`)
      )
    }

    const noGrants = await filterFor([])
    expect(noGrants.has('GET /api/v1/identity')).toBe(true)
    expect(noGrants.has('GET /api/v1/teams/:teamId/usage')).toBe(false)
    expect(noGrants.has('GET /api/v1/cells/:cellId/logs')).toBe(false)

    const viewer = await filterFor([
      { team_id: 'team-a', role: 'viewer', allow_member_container_deploy: true },
    ])
    expect(viewer.has('GET /api/v1/teams/:teamId/usage')).toBe(true)
    expect(viewer.has('GET /api/v1/teams/:teamId/projects')).toBe(true)
    expect(viewer.has('POST /api/v1/teams/:teamId/projects')).toBe(false)
    expect(viewer.has('GET /api/v1/cells/:cellId/teams/:teamId/containers')).toBe(true)
    expect(viewer.has('DELETE /api/v1/cells/:cellId/teams/:teamId/containers/:name')).toBe(false)
    expect(
      viewer.has('GET /api/v1/cells/:cellId/teams/:teamId/containers/git-deploy/installations')
    ).toBe(false)
    expect(viewer.has('GET /api/v1/cells/:cellId/logs')).toBe(true)
    expect(viewer.has('GET /api/v1/cells/:cellId/teams/:teamId/workers/:name/metrics')).toBe(true)
    expect(viewer.has('POST /api/v1/cells/:cellId/teams/:teamId/workers/:name/deploy-source')).toBe(
      false
    )

    const deployerWithoutContainerGrant = await filterFor([
      { team_id: 'team-a', role: 'deployer', allow_member_container_deploy: false },
    ])
    expect(deployerWithoutContainerGrant.has('POST /api/v1/teams/:teamId/projects')).toBe(true)
    expect(
      deployerWithoutContainerGrant.has(
        'DELETE /api/v1/cells/:cellId/teams/:teamId/containers/:name'
      )
    ).toBe(false)
    expect(
      deployerWithoutContainerGrant.has(
        'POST /api/v1/cells/:cellId/teams/:teamId/workers/:name/deploy-source'
      )
    ).toBe(true)

    const deployerWithContainerGrant = await filterFor([
      { team_id: 'team-a', role: 'deployer', allow_member_container_deploy: true },
    ])
    expect(
      deployerWithContainerGrant.has('DELETE /api/v1/cells/:cellId/teams/:teamId/containers/:name')
    ).toBe(true)
    expect(
      deployerWithContainerGrant.has(
        'GET /api/v1/cells/:cellId/teams/:teamId/containers/git-deploy/installations'
      )
    ).toBe(true)
  })
})

describe('OAuth transaction rollback release', () => {
  function fakeConnection({ failRollback = false }: { failRollback?: boolean } = {}) {
    const released: Array<Error | undefined> = []
    const queries: string[] = []
    const connection = {
      query: async (text: string) => {
        queries.push(text)
        if (text === 'rollback' && failRollback) throw new Error('connection dropped')
        return { rows: [], rowCount: 1 }
      },
      release: (error?: Error) => {
        released.push(error)
      },
    }
    return { connection: connection as never, released, queries }
  }

  it('releases the client for reuse when rollback succeeds', async () => {
    const { connection, released } = fakeConnection()
    await expect(
      runWithRollback(connection, async () => {
        throw new Error('work failed')
      })
    ).rejects.toThrow('work failed')
    expect(released).toEqual([undefined])
  })

  it('destroys the client when rollback fails, preserving the original error', async () => {
    const { connection, released } = fakeConnection({ failRollback: true })
    await expect(
      runWithRollback(connection, async () => {
        throw new Error('work failed')
      })
    ).rejects.toThrow('work failed')
    expect(released).toHaveLength(1)
    expect(released[0]).toBeInstanceOf(Error)
    expect(released[0]?.message).toBe('connection dropped')
  })

  it('releases without error and without rollback on success', async () => {
    const { connection, released, queries } = fakeConnection({ failRollback: true })
    await expect(runWithRollback(connection, async () => 42)).resolves.toBe(42)
    expect(released).toEqual([undefined])
    expect(queries).not.toContain('rollback')
  })
})

describe('CIMD client metadata cache', () => {
  const clientFor = (id: string) => ({ clientId: id }) as never

  it('caches positive results until the TTL expires', async () => {
    let now = 1_000
    let fetches = 0
    const cache = new CimdClientCache({ ttlMs: 1_000, negativeTtlMs: 100, now: () => now })
    const fetchClient = async () => {
      fetches += 1
      return clientFor('https://client.example.com/meta.json')
    }
    const first = await cache.resolve('https://client.example.com/meta.json', fetchClient)
    const second = await cache.resolve('https://client.example.com/meta.json', fetchClient)
    expect(second).toBe(first)
    expect(fetches).toBe(1)
    now += 1_001
    await cache.resolve('https://client.example.com/meta.json', fetchClient)
    expect(fetches).toBe(2)
  })

  it('caches failures only briefly and treats fetcher rejection as a failure', async () => {
    let now = 0
    let fetches = 0
    const cache = new CimdClientCache({ ttlMs: 60_000, negativeTtlMs: 100, now: () => now })
    const fetchClient = async () => {
      fetches += 1
      throw new Error('metadata host down')
    }
    await expect(
      cache.resolve('https://down.example.com/meta.json', fetchClient)
    ).resolves.toBeNull()
    await expect(
      cache.resolve('https://down.example.com/meta.json', fetchClient)
    ).resolves.toBeNull()
    expect(fetches).toBe(1)
    now += 101
    await expect(
      cache.resolve('https://down.example.com/meta.json', fetchClient)
    ).resolves.toBeNull()
    expect(fetches).toBe(2)
  })

  it('coalesces concurrent resolutions of one client onto a single fetch', async () => {
    let fetches = 0
    let releaseFetch: (() => void) | undefined
    const gate = new Promise<void>((resolve) => {
      releaseFetch = resolve
    })
    const cache = new CimdClientCache()
    const pending = Array.from({ length: 5 }, () =>
      cache.resolve('https://client.example.com/meta.json', async () => {
        fetches += 1
        await gate
        return clientFor('https://client.example.com/meta.json')
      })
    )
    expect(fetches).toBe(1)
    releaseFetch?.()
    const results = await Promise.all(pending)
    expect(new Set(results).size).toBe(1)
    expect(fetches).toBe(1)
  })

  it('caps concurrent fetches across distinct clients without caching refusals', async () => {
    let fetches = 0
    const releases = new Map<string, () => void>()
    const cache = new CimdClientCache({ maxConcurrent: 2 })
    const fetchFor = (id: string) => async () => {
      fetches += 1
      await new Promise<void>((resolve) => releases.set(id, resolve))
      return clientFor(id)
    }
    const first = cache.resolve(
      'https://a.example.com/meta.json',
      fetchFor('https://a.example.com/meta.json')
    )
    const second = cache.resolve(
      'https://b.example.com/meta.json',
      fetchFor('https://b.example.com/meta.json')
    )
    // At the cap: a third distinct client is refused immediately, not queued
    // behind (or pile onto) the two outbound fetches.
    await expect(
      cache.resolve('https://c.example.com/meta.json', fetchFor('https://c.example.com/meta.json'))
    ).resolves.toBeNull()
    expect(fetches).toBe(2)
    releases.get('https://a.example.com/meta.json')?.()
    await first
    // The refusal was not cached: retrying now fetches for real.
    const third = cache.resolve(
      'https://c.example.com/meta.json',
      fetchFor('https://c.example.com/meta.json')
    )
    releases.get('https://b.example.com/meta.json')?.()
    releases.get('https://c.example.com/meta.json')?.()
    await expect(third).resolves.toMatchObject({ clientId: 'https://c.example.com/meta.json' })
    await second
    expect(fetches).toBe(3)
  })

  it('evicts the oldest entries past the size bound', async () => {
    const counts = new Map<string, number>()
    const cache = new CimdClientCache({ maxEntries: 2 })
    const fetchFor = (id: string) => async () => {
      counts.set(id, (counts.get(id) ?? 0) + 1)
      return clientFor(id)
    }
    await cache.resolve('a', fetchFor('a'))
    await cache.resolve('b', fetchFor('b'))
    await cache.resolve('c', fetchFor('c'))
    await cache.resolve('b', fetchFor('b'))
    await cache.resolve('a', fetchFor('a'))
    expect(counts.get('a')).toBe(2)
    expect(counts.get('b')).toBe(1)
  })
})

describe('OAuth client ID metadata documents', () => {
  const pool = {
    query: async () => ({ rows: [], rowCount: 0 }),
  }
  const secrets = {
    encrypt: (value: string) => value,
    decrypt: (value: string) => value,
    encryptBytes: (value: Uint8Array) => Buffer.from(value),
    decryptBytes: (value: Uint8Array) => Buffer.from(value),
    isEncrypted: () => false,
    decryptLegacyForMigration: (value: string) => value,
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

  it('fetches CIMD metadata once across authorize requests, coalescing concurrent ones', async () => {
    let fetches = 0
    let releaseFetch: (() => void) | undefined
    const gate = new Promise<void>((resolve) => {
      releaseFetch = resolve
    })
    const countingFetch = (async () => {
      fetches += 1
      await gate
      return new Response(
        JSON.stringify({
          client_id: clientId,
          client_name: 'CIMD cached client',
          redirect_uris: [redirectUri],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      )
    }) as typeof fetch
    const app = appWithMetadata({}, countingFetch)
    const pending = Array.from({ length: 5 }, () =>
      app.request(`/oauth/authorize?${authorizationQuery()}`)
    )
    await vi.waitFor(() => expect(fetches).toBe(1))
    // Give every request a chance to reach client resolution while the one
    // fetch is still in flight; they must join it, not start their own.
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(fetches).toBe(1)
    releaseFetch?.()
    const responses = await Promise.all(pending)
    for (const response of responses) expect(response.status).toBe(200)
    expect(fetches).toBe(1)

    const again = await app.request(`/oauth/authorize?${authorizationQuery()}`)
    expect(again.status).toBe(200)
    expect(fetches).toBe(1)
  })

  it('caches failed CIMD metadata resolutions briefly', async () => {
    let fetches = 0
    const failingFetch = (async () => {
      fetches += 1
      return new Response(
        JSON.stringify({
          client_id: 'https://other.example.com/oauth/client.json',
          client_name: 'wrong client',
          redirect_uris: [redirectUri],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      )
    }) as typeof fetch
    const app = appWithMetadata({}, failingFetch)
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const response = await app.request(`/oauth/authorize?${authorizationQuery()}`)
      expect(response.status).toBe(400)
    }
    expect(fetches).toBe(1)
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

  it('rejects a loopback IP literal before the production transport connects', async () => {
    let connections = 0
    const server = createServer((socket) => {
      connections += 1
      socket.destroy()
    })
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject)
      server.listen(0, '127.0.0.1', () => resolve())
    })
    try {
      const port = (server.address() as AddressInfo).port
      const app = createOAuthApp(
        { pool: pool as never, adminToken: 'x'.repeat(32), secrets },
        config
      )
      const response = await app.request(
        `/oauth/authorize?${authorizationQuery(`https://127.0.0.1:${port}/oauth/client.json`)}`
      )
      expect(response.status).toBe(400)
      expect(connections).toBe(0)
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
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

  it('falls back to text slicing for deeply nested results instead of walking them', () => {
    // A few hundred levels around a large leaf was the pathological case:
    // re-serializing the leaf once per level blocked the event loop.
    let input: unknown = 'x'.repeat(64 * 1024)
    for (let depth = 0; depth < 400; depth += 1) input = [input]
    const output = truncateResponse(input, 4_000)
    expect(output.length).toBeLessThanOrEqual(4_000)
    expect(output).toContain('--- TRUNCATED ---')
    expect(output).toContain('Response was ~')
    expect(output.startsWith('[[[')).toBe(true)
  })

  it('falls back to text slicing for enormously oversized results', () => {
    const input = { data: 'y'.repeat(9 * 1024 * 1024) }
    const output = truncateResponse(input, 4_000)
    expect(output.length).toBeLessThanOrEqual(4_000)
    expect(output).toContain('--- TRUNCATED ---')
    expect(output).toContain('Response was ~')
  })

  it('falls back to text slicing when the node count is enormous', () => {
    const input = Array.from({ length: 100_001 }, () => 0)
    const output = truncateResponse(input, 4_000)
    expect(output.length).toBeLessThanOrEqual(4_000)
    expect(output).toContain('Response was ~')
  })

  it('keeps the whole management catalog as valid JSON within the budget', () => {
    const catalog = buildManagementCatalog(createAdminApp(adminDeps as never))
    expect(JSON.stringify(catalog).length).toBeGreaterThan(256 * 1024)
    const output = truncateResponse(catalog, 24_000)
    expect(output.length).toBeLessThanOrEqual(24_000)
    expect(output).toContain('--- TRUNCATED ---')
    expect(() => JSON.parse(output)).not.toThrow()
  })

  it('structurally truncates a string that itself contains JSON', () => {
    const input = JSON.stringify({ items: Array.from({ length: 200 }, (_, i) => ({ i })) })
    const output = truncateResponse(input, 4_000)
    expect(output.length).toBeLessThanOrEqual(4_000)
    expect(() => JSON.parse(output)).not.toThrow()
  })
})
