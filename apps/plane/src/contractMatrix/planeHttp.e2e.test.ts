import { readFileSync } from 'node:fs'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { Pool } from 'pg'
import { createApp } from '../routes.js'
import { createPlaneStore } from '../store.js'
import { resolvePlaneSigningKey } from '../signing.js'
import { createSecretsCipher } from '../secretsCipher.js'
import { testMetricsStore } from '../metrics/testing.js'

const url = process.env.DATABASE_URL
const maybe = url ? describe : describe.skip
const TOKEN = 'contract-matrix-admin-token'

interface CaseDef {
  id: string
  kind: string
  layer: string
  operationId?: string | null
  path: string
  input: { kind: string; value?: unknown }
  expect: { outcome: string; presence?: string; value?: unknown }
  value?: number
  first?: number
  second?: number
  expectStatus?: number
  errorPath?: string
}

const plan = JSON.parse(
  readFileSync(new URL('../../../../contract/generated/plan.json', import.meta.url), 'utf8')
)
const fieldCases = (plan.cases as CaseDef[]).filter(
  (testCase) => testCase.layer === 'plane-http' && testCase.kind === 'field-input'
)
const stateCases = (plan.cases as CaseDef[]).filter(
  (testCase) => testCase.layer === 'plane-http' && testCase.kind !== 'field-input'
)

maybe('contract matrix plane HTTP queue cases', () => {
  const suffix = Math.random().toString(16).slice(2, 10)
  const cell = `cm-cell-${suffix}`
  const team = `cm-team-${suffix}`
  const base = `/api/v1/cells/${cell}`
  const headers = { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' }
  let pool: Pool
  let app: ReturnType<typeof createApp>
  let sequence = 0

  beforeAll(async () => {
    pool = new Pool({ connectionString: url })
    await pool.query(await readFileSync(new URL('../schema.sql', import.meta.url), 'utf8'))
    app = createApp({
      metrics: testMetricsStore(),
      store: createPlaneStore(pool),
      pool,
      bundleStore: { put: async () => ({ key: 'x', sha256: 'x' }), get: async () => null } as never,
      adminToken: TOKEN,
      secrets: createSecretsCipher('contract-matrix-secrets-key'),
      signing: resolvePlaneSigningKey('contract-matrix-signing-secret-0123456789abcdef'),
    })
    await pool.query(
      'insert into plane_cells (cell_id, cluster_id) values ($1,$1) on conflict (cell_id) do nothing',
      [cell]
    )
    // Valid retention writes refuse with 409 without the cell bit; the
    // incapable-cell refusal itself is covered in queueRetention.e2e.test.ts.
    await pool.query('update plane_cells set capabilities=$2 where cluster_id=$1', [
      cell,
      JSON.stringify({ queue: true, queueMessageRetention: true }),
    ])
    const created = await call('POST', '/api/v1/teams', { teamId: team, name: 'Contract matrix' })
    expect(created.status).toBe(201)
  })
  afterAll(async () => {
    await pool.end()
  })

  async function call(method: string, path: string, body?: unknown) {
    const response = await app.request(path, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    const text = await response.text()
    return { status: response.status, body: text ? JSON.parse(text) : null }
  }

  const columnFor = (path: string): string => {
    const columns: Record<string, string> = {
      deliveryDelaySeconds: 'delivery_delay_seconds',
      messageRetentionPeriodSeconds: 'message_retention_period_seconds',
    }
    const column = columns[path]
    if (!column) throw new Error(`contract matrix plane HTTP executor does not know ${path}`)
    return column
  }

  function fieldInput(testCase: CaseDef): Record<string, unknown> {
    if (testCase.input.kind === 'omit') return {}
    if (testCase.input.kind === 'null') return { [testCase.path]: null }
    return { [testCase.path]: testCase.input.value }
  }

  async function createQueue(name: string, value?: number) {
    return call('POST', `${base}/queues`, {
      teamId: team,
      name,
      ...(value === undefined ? {} : { deliveryDelaySeconds: value }),
    })
  }

  async function listQueueCount(name: string): Promise<number> {
    const listed = await call('GET', `${base}/queues?teamId=${team}`)
    expect(listed.status).toBe(200)
    return listed.body.data.queues.filter((queue: { name: string }) => queue.name === name).length
  }

  function expectValidationError(
    response: { status: number; body: { data: unknown; error: { message?: string } } },
    path: string
  ) {
    expect(response.status).toBe(400)
    expect(response.body.data).toBeNull()
    expect(response.body.error.message).toContain(path)
  }

  for (const testCase of fieldCases) {
    it(testCase.id, async () => {
      const name = `q${++sequence}-${suffix}`
      if (testCase.operationId === 'queue.create') {
        const before = await pool.query(
          'select count(*)::int as n from plane_queues where team_id=$1',
          [team]
        )
        const response = await call('POST', `${base}/queues`, {
          teamId: team,
          name,
          ...fieldInput(testCase),
        })
        const column = columnFor(testCase.path)
        if (testCase.expect.outcome === 'reject') {
          expectValidationError(response, testCase.path)
        } else {
          expect(response.status).toBe(201)
          const queue = response.body.data.queue
          expect(queue).toMatchObject({
            http_pull: false,
            http_max_retries: 3,
            http_dead_letter_queue: null,
            http_dead_letter_queue_id: null,
          })
          expect(Object.keys(queue)).toContain('message_retention_period_seconds')
          if (testCase.expect.presence === 'store-null') {
            expect(queue[column]).toBeNull()
          } else {
            expect(queue[column]).toBe(testCase.input.value)
          }
        }
        const after = await pool.query(
          'select count(*)::int as n from plane_queues where team_id=$1',
          [team]
        )
        expect(after.rows[0].n - before.rows[0].n).toBe(
          testCase.expect.outcome === 'reject' ? 0 : 1
        )
        return
      }
      expect(testCase.operationId).toBe('queue.patch')
      const created = await createQueue(name, 17)
      expect(created.status).toBe(201)
      const id = created.body.data.queue.queue_id
      const column = columnFor(testCase.path)
      // The queue starts with delivery delay 17 and no retention; a rejected
      // patch must leave the addressed column untouched.
      const beforePatch: Record<string, unknown> = {
        delivery_delay_seconds: 17,
        message_retention_period_seconds: null,
      }
      const response = await call('PATCH', `${base}/queues/${id}`, fieldInput(testCase))
      if (testCase.expect.outcome === 'reject') expectValidationError(response, testCase.path)
      else {
        expect(response.status).toBe(200)
        expect(response.body.data.queue).toMatchObject({
          http_pull: false,
          http_max_retries: 3,
          http_dead_letter_queue: null,
          http_dead_letter_queue_id: null,
        })
        expect(Object.keys(response.body.data.queue)).toContain('message_retention_period_seconds')
      }
      const readback = await pool.query(
        'select delivery_delay_seconds, message_retention_period_seconds from plane_queues where queue_id=$1',
        [id]
      )
      expect(readback.rows[0][column]).toBe(
        testCase.expect.outcome === 'reject' ? beforePatch[column] : testCase.input.value
      )
    })
  }

  for (const testCase of stateCases) {
    it(testCase.id, async () => {
      const name = `qs${++sequence}-${suffix}`
      if (testCase.kind === 'queue-duplicate-create') {
        const first = await createQueue(name, testCase.first)
        const second = await createQueue(name, testCase.second)
        expect(first.status).toBe(201)
        expect(second.status).toBe(200)
        expect(second.body.data.queue.queue_id).toBe(first.body.data.queue.queue_id)
        expect(second.body.data.queue.delivery_delay_seconds).toBe(testCase.first)
        expect(await listQueueCount(name)).toBe(1)
        return
      }
      if (testCase.kind === 'queue-concurrent-create') {
        const [a, b] = await Promise.all([
          createQueue(name, testCase.first),
          createQueue(name, testCase.second),
        ])
        expect([a.status, b.status].sort()).toEqual([200, 201])
        const first = a.status === 201 ? a : b
        const second = a.status === 201 ? b : a
        expect(second.body.data.queue.queue_id).toBe(first.body.data.queue.queue_id)
        expect([testCase.first, testCase.second]).toContain(
          first.body.data.queue.delivery_delay_seconds
        )
        expect(await listQueueCount(name)).toBe(1)
        return
      }
      expect(testCase.kind).toBe('queue-patch-missing-resource')
      const missing = `9`.repeat(26)
      const response = await call('PATCH', `${base}/queues/${missing}`, {
        [testCase.path ?? 'deliveryDelaySeconds']: testCase.value,
      })
      expect(response.status).toBe(testCase.expectStatus)
      if (testCase.expectStatus === 400)
        expectValidationError(response, testCase.errorPath ?? 'deliveryDelaySeconds')
    })
  }
})
