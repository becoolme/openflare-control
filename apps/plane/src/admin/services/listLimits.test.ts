/**
 * KV_LIST / R2_LIST payloads are forwarded to the cell management operation
 * channel. The cell rejects unusable options only when it executes the op, so
 * the plane must apply the same bounds synchronously and answer 400 without
 * enqueueing anything. `contract/fixtures/storage-list-options.v1.json` is the
 * shared request corpus also replayed against the pinned cell executors.
 */
import { readFileSync } from 'node:fs'
import { Hono } from 'hono'
import { OfControlError } from 'openflare-control'
import { describe, expect, it } from 'vitest'
import type { AdminDeps } from '../context.js'
import { registerKvService } from './kv.js'
import { registerR2Service } from './r2.js'

const NAMESPACE_ID = 'a'.repeat(26)
const CELL = 'cell-1'

interface StorageListCase {
  id: string
  payload: Record<string, unknown>
  management: 'accept' | 'reject'
  cell: { status: 'DONE' | 'FAILED'; error?: string }
}

const shared = JSON.parse(
  readFileSync(
    new URL('../../../../../contract/fixtures/storage-list-options.v1.json', import.meta.url),
    'utf8'
  )
) as { kv: StorageListCase[]; r2: StorageListCase[] }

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

const OPERATIONS = [
  {
    label: 'KV_LIST',
    kind: 'KV_LIST',
    path: `/api/v1/cells/${CELL}/kv/namespaces/${NAMESPACE_ID}/ops`,
    register: registerKvService,
    cases: shared.kv,
  },
  {
    label: 'R2_LIST',
    kind: 'R2_LIST',
    path: `/api/v1/cells/${CELL}/r2/buckets/my-bucket/ops`,
    register: registerR2Service,
    cases: shared.r2,
  },
] as const

describe('shared storage list options contract', () => {
  for (const operation of OPERATIONS) {
    for (const entry of operation.cases) {
      it(`${operation.label} ${entry.id} matches the cell contract`, async () => {
        const { app, queries } = harness(operation.register)
        const res = await app.request(
          operation.path,
          post(operation.path, operation.kind, entry.payload)
        )
        if (entry.management === 'accept') {
          expect(entry.cell.status).toBe('DONE')
          expect(res.status).toBe(202)
          expect(queries).toHaveLength(1)
          expect(queries[0]!.values[4]).toEqual(entry.payload)
        } else {
          expect(entry.cell.status).toBe('FAILED')
          expect(entry.cell.error).toBeTruthy()
          expect(res.status).toBe(400)
          expect(queries).toEqual([])
        }
      })
    }
  }

  it('covers byte boundaries, multibyte prefixes, empty delimiters and R2 NUL checks', () => {
    const kvIds = shared.kv.map((entry) => entry.id)
    expect(new Set(kvIds).size).toBe(kvIds.length)
    expect(kvIds).toEqual(
      expect.arrayContaining([
        'kv-prefix-512-ascii',
        'kv-prefix-513-ascii',
        'kv-prefix-512-multibyte',
        'kv-cursor-512-ascii',
        'kv-cursor-513-ascii',
        'kv-cursor-512-multibyte',
        'kv-limit-u16-overflow',
      ])
    )
    const r2Ids = shared.r2.map((entry) => entry.id)
    expect(new Set(r2Ids).size).toBe(r2Ids.length)
    expect(r2Ids).toEqual(
      expect.arrayContaining([
        'r2-prefix-513-ascii',
        'r2-prefix-1024-multibyte',
        'r2-cursor-1024-ascii',
        'r2-cursor-1025-ascii',
        'r2-delimiter-empty',
        'r2-delimiter-16-multibyte',
        'r2-delimiter-17-ascii',
        'r2-prefix-nul',
        'r2-cursor-nul',
        'r2-cursor-nul-at-1024-bytes',
        'r2-delimiter-nul',
        'r2-limit-u16-overflow',
      ])
    )
  })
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

  it('accepts a returned cursor up to 512 bytes and rejects longer ones', async () => {
    const { app, queries } = harness(registerKvService)
    const ok = await app.request(path, post(path, 'KV_LIST', { cursor: 'c'.repeat(512) }))
    expect(ok.status).toBe(202)
    const tooLong = await app.request(path, post(path, 'KV_LIST', { cursor: 'c'.repeat(513) }))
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

  it('accepts a 513-byte prefix and rejects one over 1024 bytes with a NUL check', async () => {
    const { app, queries } = harness(registerR2Service)
    const supported = await app.request(path, post(path, 'R2_LIST', { prefix: 'a'.repeat(513) }))
    expect(supported.status).toBe(202)
    const tooLong = await app.request(path, post(path, 'R2_LIST', { prefix: 'a'.repeat(1025) }))
    expect(tooLong.status).toBe(400)
    const nul = await app.request(path, post(path, 'R2_LIST', { prefix: 'a\0b' }))
    expect(nul.status).toBe(400)
    expect(queries).toHaveLength(1)
  })

  it('accepts a prefix of exactly 1024 bytes', async () => {
    const { app } = harness(registerR2Service)
    const res = await app.request(path, post(path, 'R2_LIST', { prefix: 'a'.repeat(1024) }))
    expect(res.status).toBe(202)
  })

  it('accepts a returned cursor up to 1024 bytes and rejects longer or NUL cursors', async () => {
    const { app, queries } = harness(registerR2Service)
    const ok = await app.request(path, post(path, 'R2_LIST', { cursor: 'c'.repeat(1024) }))
    expect(ok.status).toBe(202)
    for (const cursor of ['c'.repeat(1025), 'a\0b']) {
      const res = await app.request(path, post(path, 'R2_LIST', { cursor }))
      expect(res.status).toBe(400)
    }
    expect(queries).toHaveLength(1)
  })

  it('requires a non-empty delimiter of at most 16 bytes with no NUL', async () => {
    const { app, queries } = harness(registerR2Service)
    const ok = await app.request(path, post(path, 'R2_LIST', { delimiter: 'é'.repeat(8) }))
    expect(ok.status).toBe(202)
    for (const delimiter of ['', 'a'.repeat(17), 'é'.repeat(9), 'a\0b']) {
      const res = await app.request(path, post(path, 'R2_LIST', { delimiter }))
      expect(res.status).toBe(400)
    }
    expect(queries).toHaveLength(1)
  })
})
