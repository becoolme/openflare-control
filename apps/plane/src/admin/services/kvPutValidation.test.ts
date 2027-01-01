/**
 * KV_PUT / KV_BULK_PUT expiry options must be validated at the plane
 * boundary. The cell rejects bad options asynchronously with a FAILED op,
 * so accepting them here returns a 202 for work that can never succeed.
 */
import { readFileSync } from 'node:fs'
import { Hono } from 'hono'
import { OfControlError } from 'openflare-control'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AdminDeps } from '../context.js'
import { registerKvService } from './kv.js'

const NAMESPACE_ID = 'a'.repeat(26)
const CELL = 'cell-1'
const PATH = `/api/v1/cells/${CELL}/kv/namespaces/${NAMESPACE_ID}/ops`
const VALUE_BASE64 = Buffer.from('v', 'utf8').toString('base64')

interface AcceptedPutCase {
  name: string
  entry: Record<string, unknown>
  normalized: Record<string, unknown>
}
interface RejectedPutCase {
  name: string
  index: number
  entry: unknown
  mentions: string[]
  bulkOnly?: boolean
}
const putCases = JSON.parse(
  readFileSync(new URL('../../../test-fixtures/kv-bulk-put-cases.json', import.meta.url), 'utf8')
) as { accepted: AcceptedPutCase[]; rejected: RejectedPutCase[] }

function cellEntry(normalized: Record<string, unknown>): Record<string, unknown> {
  const { value, ...options } = normalized
  return {
    ...options,
    valueBase64: Buffer.from(String(value), 'utf8').toString('base64'),
  }
}

function harness() {
  // Only op inserts are recorded; transaction control and the namespace
  // advisory lock taken by the admission path are not part of the contract
  // under test.
  const queries: { sql: string; values: unknown[] }[] = []
  const query = async (sql: string, values: unknown[] = []) => {
    if (/insert into plane_cell_ops/i.test(sql)) queries.push({ sql, values })
    return { rows: [], rowCount: 1 }
  }
  const pool = {
    query,
    connect: async () => ({ query, release: () => undefined }),
  }
  const deps = { pool } as unknown as AdminDeps
  const app = new Hono()
  registerKvService(app, deps)
  app.onError((error, c) => {
    if (!(error instanceof OfControlError)) throw error
    return c.json({ error: { code: error.errorCode, message: error.message } }, error.status as 400)
  })
  return { app, queries }
}

const post = (kind: string, payload: unknown) => ({
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ kind, payload }),
})

function queuedPayload(queries: { values: unknown[] }[]): Record<string, unknown> {
  expect(queries).toHaveLength(1)
  return queries[0]!.values[4] as Record<string, unknown>
}

describe('KV_PUT expiration validation', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  it.each([0, 1, 59, 60.5, '60', null])(
    'rejects expirationTtl %s before enqueueing',
    async (expirationTtl) => {
      const { app, queries } = harness()
      const res = await app.request(PATH, post('KV_PUT', { key: 'k', value: 'v', expirationTtl }))
      expect(res.status).toBe(400)
      expect(queries).toEqual([])
    }
  )

  it('forwards a plain put without injecting expiry options', async () => {
    const { app, queries } = harness()
    const res = await app.request(PATH, post('KV_PUT', { key: 'k', value: 'v' }))
    expect(res.status).toBe(202)
    expect(queuedPayload(queries)).toEqual({ key: 'k', valueBase64: VALUE_BASE64 })
  })

  it('accepts expirationTtl of exactly 60 seconds and forwards it', async () => {
    const { app, queries } = harness()
    const res = await app.request(
      PATH,
      post('KV_PUT', { key: 'k', value: 'v', expirationTtl: 60, metadata: { m: 1 } })
    )
    expect(res.status).toBe(202)
    expect(queuedPayload(queries)).toEqual({
      key: 'k',
      valueBase64: VALUE_BASE64,
      expirationTtl: 60,
      metadata: { m: 1 },
    })
  })

  it('rejects choosing expiration and expirationTtl together', async () => {
    const { app, queries } = harness()
    const expiration = Math.floor(Date.now() / 1000) + 3600
    const res = await app.request(
      PATH,
      post('KV_PUT', { key: 'k', value: 'v', expiration, expirationTtl: 60 })
    )
    expect(res.status).toBe(400)
    expect(queries).toEqual([])
  })

  it('rejects an absolute expiration less than 60 seconds in the future', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2030-01-01T00:00:00.000Z'))
    const nowSeconds = Math.floor(Date.now() / 1000)
    for (const expiration of [1, nowSeconds - 1, nowSeconds, nowSeconds + 59]) {
      const { app, queries } = harness()
      const res = await app.request(PATH, post('KV_PUT', { key: 'k', value: 'v', expiration }))
      expect(res.status, `expiration ${expiration}`).toBe(400)
      expect(queries).toEqual([])
    }
  })

  it('accepts an absolute expiration at least 60 seconds in the future and forwards it', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2030-01-01T00:00:00.000Z'))
    const expiration = Math.floor(Date.now() / 1000) + 60
    const { app, queries } = harness()
    const res = await app.request(PATH, post('KV_PUT', { key: 'k', value: 'v', expiration }))
    expect(res.status).toBe(202)
    expect(queuedPayload(queries)).toEqual({
      key: 'k',
      valueBase64: VALUE_BASE64,
      expiration,
    })
  })

  for (const testCase of putCases.accepted) {
    it(`normalizes KV_PUT options: ${testCase.name}`, async () => {
      const { app, queries } = harness()
      const res = await app.request(PATH, post('KV_PUT', testCase.entry))
      expect(res.status).toBe(202)
      expect(queuedPayload(queries)).toEqual(cellEntry(testCase.normalized))
    })
  }

  for (const testCase of putCases.rejected.filter((candidate) => !candidate.bulkOnly)) {
    it(`rejects KV_PUT options: ${testCase.name}`, async () => {
      const { app, queries } = harness()
      const res = await app.request(PATH, post('KV_PUT', testCase.entry))
      expect(res.status).toBe(400)
      expect(queries).toEqual([])
      const body = (await res.json()) as { error: { message: string } }
      const message = body.error.message.toLowerCase()
      for (const mention of testCase.mentions) {
        expect(message).toContain(mention.toLowerCase())
      }
    })
  }
})

describe('KV_BULK_PUT expiration validation', () => {
  for (const testCase of putCases.rejected) {
    it(`rejects the whole batch with the entry index: ${testCase.name}`, async () => {
      const { app, queries } = harness()
      const entries =
        testCase.index === 0 ? [testCase.entry] : [{ key: 'good', value: 'v' }, testCase.entry]
      const res = await app.request(PATH, post('KV_BULK_PUT', { entries }))
      expect(res.status).toBe(400)
      expect(queries).toEqual([])
      const body = (await res.json()) as { error: { message: string } }
      expect(body.error.message).toContain(`entries[${testCase.index}]`)
      const message = body.error.message.toLowerCase()
      for (const mention of testCase.mentions) {
        expect(message).toContain(mention.toLowerCase())
      }
    })
  }

  it('normalizes aliases and preserves valid entries for the Cell', async () => {
    const { app, queries } = harness()
    const res = await app.request(
      PATH,
      post('KV_BULK_PUT', {
        entries: putCases.accepted.map((testCase) => testCase.entry),
      })
    )
    expect(res.status).toBe(202)
    const payload = queuedPayload(queries)
    expect(payload).toEqual({
      entries: putCases.accepted.map((testCase) => cellEntry(testCase.normalized)),
    })
    expect(JSON.stringify(payload)).not.toContain('expiration_ttl')
  })

  it('forwards per-entry TTL options', async () => {
    const expiration = Math.floor(Date.now() / 1000) + 3600
    const { app, queries } = harness()
    const res = await app.request(
      PATH,
      post('KV_BULK_PUT', {
        entries: [
          { key: 'ttl', value: 'v', expirationTtl: 120 },
          { key: 'absolute', value: 'v', expiration, metadata: { m: 1 } },
        ],
      })
    )
    expect(res.status).toBe(202)
    expect(queuedPayload(queries)).toEqual({
      entries: [
        { key: 'ttl', valueBase64: VALUE_BASE64, expirationTtl: 120 },
        {
          key: 'absolute',
          valueBase64: VALUE_BASE64,
          expiration,
          metadata: { m: 1 },
        },
      ],
    })
  })
})
