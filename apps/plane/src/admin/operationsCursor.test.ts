/**
 * The operations list cursor is `<createdMicros>:<uuid>`. A micros prefix
 * above the i64 maximum (a 20-digit value) loses precision through `Number()`
 * and overflows the Postgres bigint cast, surfacing as a 500. It must be a
 * 400 at validation time, and in-range values must reach the query unmangled.
 */
import { Hono } from 'hono'
import { OfControlError } from 'openflare-control'
import { describe, expect, it } from 'vitest'
import type { AdminDeps } from './context.js'
import { registerObservability } from './observability.js'

const UUID = '12345678-1234-1234-1234-123456789012'

function harness() {
  const queries: { sql: string; values: unknown[] }[] = []
  const pool = {
    query: async (sql: string, values: unknown[] = []) => {
      queries.push({ sql, values })
      return { rows: [] }
    },
  }
  const app = new Hono()
  app.onError((error, c) => {
    if (!(error instanceof OfControlError)) throw error
    return c.json({ error: { code: error.errorCode, message: error.message } }, error.status as 400)
  })
  registerObservability(app, { pool } as unknown as AdminDeps)
  return { app, queries }
}

describe('operations cursor validation', () => {
  it('accepts a micros prefix at the i64 maximum and forwards it as a string', async () => {
    const { app, queries } = harness()
    const res = await app.request(
      `/api/v1/observability/operations?before=9223372036854775807:${UUID}`
    )
    expect(res.status).toBe(200)
    expect(queries).toHaveLength(1)
    expect(queries[0]!.values).toContain('9223372036854775807')
    expect(queries[0]!.values).not.toContain(Number(9223372036854775807n))
  })

  it('rejects a 20-digit micros prefix above the i64 maximum with a 400', async () => {
    const { app, queries } = harness()
    for (const micros of ['9223372036854775808', '99999999999999999999']) {
      const res = await app.request(`/api/v1/observability/operations?before=${micros}:${UUID}`)
      expect(res.status, micros).toBe(400)
    }
    expect(queries).toEqual([])
  })
})
