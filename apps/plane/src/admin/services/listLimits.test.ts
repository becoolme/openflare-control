/**
 * KV_LIST / R2_LIST payloads are forwarded to the cell, which accepts
 * `limit` only as an integer in 1..=1000 and prefix/cursor strings of at most
 * 512 bytes. Out-of-bound values must be rejected synchronously with a 400
 * here instead of being enqueued as dead async cell ops that only fail when
 * the cell picks them up.
 */
import { Hono } from 'hono'
import { OfControlError } from 'openflare-control'
import { describe, expect, it } from 'vitest'
import type { AdminDeps } from '../context.js'
import { registerKvService } from './kv.js'
import { registerR2Service } from './r2.js'

const NAMESPACE_ID = 'a'.repeat(26)
const CELL = 'cell-1'

function harness(register: (app: Hono, deps: AdminDeps) => void) {
  const queries: { sql: string; values: unknown[] }[] = []
  const record = async (sql: string, values: unknown[] = []) => {
    queries.push({ sql, values })
    return { rows: [], rowCount: 1 }
  }
  // Op submission runs in a transaction behind the resource's lifecycle lock;
  // only the cell-op insert is interesting here, so transaction control and
  // the advisory lock are answered without being recorded.
  const client = {
    query: async (sql: string, values: unknown[] = []) =>
      /^(begin|commit|rollback)$|pg_advisory_xact_lock/.test(sql.trim())
        ? { rows: [], rowCount: 0 }
        : record(sql, values),
    release: () => {},
  }
  const pool = { query: record, connect: async () => client }
  const deps = { pool } as unknown as AdminDeps
  const app = new Hono()
  register(app, deps)
  app.onError((error, c) => {
    if (!(error instanceof OfControlError)) throw error
    return c.json({ error: { code: error.errorCode, message: error.message } }, error.status as 400)
  })
  return { app, queries }
}

const post = (path: string, kind: string, payload: Record<string, unknown>) => ({
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ kind, payload }),
})

describe('KV_LIST limit/prefix validation', () => {
  const path = `/api/v1/cells/${CELL}/kv/namespaces/${NAMESPACE_ID}/ops`

  it.each([0, 1001, 70000, 1.5, -1])(
    'rejects limit %s with a 400 before any cell op',
    async (limit) => {
      const { app, queries } = harness(registerKvService)
      const res = await app.request(path, post(path, 'KV_LIST', { limit }))
      expect(res.status).toBe(400)
      expect(queries).toEqual([])
    }
  )

  it.each([1, 1000])('accepts limit %s', async (limit) => {
    const { app, queries } = harness(registerKvService)
    const res = await app.request(path, post(path, 'KV_LIST', { limit }))
    expect(res.status).toBe(202)
    expect(queries).toHaveLength(1)
    const payload = queries[0]!.values[4] as Record<string, unknown>
    expect(payload).toEqual({ limit })
  })

  it('rejects a prefix over 512 bytes (counted in UTF-8 bytes, not characters)', async () => {
    const { app, queries } = harness(registerKvService)
    // 257 two-byte characters = 514 bytes.
    const res = await app.request(path, post(path, 'KV_LIST', { prefix: 'é'.repeat(257) }))
    expect(res.status).toBe(400)
    expect(queries).toEqual([])
  })

  it('accepts a prefix of exactly 512 bytes', async () => {
    const { app, queries } = harness(registerKvService)
    const prefix = 'é'.repeat(256)
    const res = await app.request(path, post(path, 'KV_LIST', { prefix }))
    expect(res.status).toBe(202)
    const payload = queries[0]!.values[4] as Record<string, unknown>
    expect(payload).toEqual({ prefix })
  })

  it('accepts a cell-issued cursor up to 4096 bytes and rejects longer ones', async () => {
    const { app, queries } = harness(registerKvService)
    const ok = await app.request(path, post(path, 'KV_LIST', { cursor: 'c'.repeat(4096) }))
    expect(ok.status).toBe(202)
    const tooLong = await app.request(path, post(path, 'KV_LIST', { cursor: 'c'.repeat(4097) }))
    expect(tooLong.status).toBe(400)
    expect(queries).toHaveLength(1)
  })

  it('rejects a non-number limit instead of silently dropping it', async () => {
    const { app, queries } = harness(registerKvService)
    const res = await app.request(path, post(path, 'KV_LIST', { limit: '100' }))
    expect(res.status).toBe(400)
    expect(queries).toEqual([])
  })
})

describe('R2_LIST limit/prefix validation', () => {
  const path = `/api/v1/cells/${CELL}/r2/buckets/my-bucket/ops`

  it.each([0, 1001, 70000])('rejects limit %s with a 400 before any cell op', async (limit) => {
    const { app, queries } = harness(registerR2Service)
    const res = await app.request(path, post(path, 'R2_LIST', { limit }))
    expect(res.status).toBe(400)
    expect(queries).toEqual([])
  })

  it.each([1, 1000])('accepts limit %s', async (limit) => {
    const { app, queries } = harness(registerR2Service)
    const res = await app.request(path, post(path, 'R2_LIST', { limit, delimiter: '/' }))
    expect(res.status).toBe(202)
    const payload = queries[0]!.values[4] as Record<string, unknown>
    expect(payload).toEqual({ limit, delimiter: '/' })
  })

  it('rejects a prefix over 512 bytes', async () => {
    const { app, queries } = harness(registerR2Service)
    const res = await app.request(path, post(path, 'R2_LIST', { prefix: 'a'.repeat(513) }))
    expect(res.status).toBe(400)
    expect(queries).toEqual([])
  })

  it('accepts a prefix of exactly 512 bytes', async () => {
    const { app } = harness(registerR2Service)
    const res = await app.request(path, post(path, 'R2_LIST', { prefix: 'a'.repeat(512) }))
    expect(res.status).toBe(202)
  })
})
