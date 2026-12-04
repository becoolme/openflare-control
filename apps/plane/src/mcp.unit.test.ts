import { describe, expect, it } from 'vitest'
import { createAdminApp } from './admin/index.js'
import { buildManagementCatalog } from './mcp/catalog.js'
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
