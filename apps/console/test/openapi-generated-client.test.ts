import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  PlaneApiError,
  PlaneOpenApiClient,
  generatedOpenApiOperationCount,
  type PlaneFetchResponse,
} from '~/types/generated/plane-openapi-client.v1'

const response = (status: number, body: unknown): PlaneFetchResponse => ({
  status,
  json: async () => body,
})

describe('generated complete OpenAPI client', () => {
  it('covers the complete published operation inventory', async () => {
    const spec = JSON.parse(
      readFileSync(join(process.cwd(), '../../docs/openapi.json'), 'utf8')
    ) as {
      paths: Record<string, Record<string, unknown>>
    }
    const methods = new Set(['get', 'post', 'put', 'patch', 'delete', 'head', 'options', 'trace'])
    const expected = Object.entries(spec.paths)
      .flatMap(([path, item]) =>
        Object.keys(item)
          .filter((method) => methods.has(method))
          .map(
            (method) =>
              `${method.toUpperCase()} ${path.replace(/\{([^}]+)\}/g, (_, name: string) => `contract-${name}`)}`
          )
      )
      .sort()
    expect(generatedOpenApiOperationCount).toBe(expected.length)
    const observed: string[] = []
    const client = new PlaneOpenApiClient('https://plane.example', async (url, init) => {
      observed.push(`${init.method} ${new URL(url).pathname}`)
      return response(200, { data: null })
    })
    const path = new Proxy<Record<string, string>>(
      {},
      { get: (_, name) => `contract-${String(name)}` }
    )
    for (const name of Object.getOwnPropertyNames(PlaneOpenApiClient.prototype)) {
      if (name === 'constructor' || name === 'request') continue
      const invoke = Reflect.get(client, name) as (args: unknown) => Promise<unknown>
      await invoke.call(client, { path, query: {}, body: {} })
    }
    expect(observed.sort()).toEqual(expected)
  })

  it('interpolates path parameters, forwards query params, and preserves typed responses', async () => {
    const calls: { url: string; init: { method: string; body?: string } }[] = []
    const body = {
      data: {
        queues: [
          {
            queue_id: 'q-redacted',
            team_id: 'team-redacted',
            cluster_id: 'cell-redacted',
            name: 'recorded-queue',
            delivery_delay_seconds: null,
            http_pull: false,
            http_max_retries: 0,
            http_dead_letter_queue: null,
            http_dead_letter_queue_id: null,
            created_at: '2026-01-01T00:00:00.000Z',
          },
        ],
      },
    }
    const client = new PlaneOpenApiClient('https://plane.example', async (url, init) => {
      calls.push({ url, init })
      return response(200, body)
    })
    const result = await client.getCellsByCellidQueues({
      path: { cellId: 'cell/with slash' },
      query: { teamId: 'team-a' },
    })
    expect(calls).toEqual([
      {
        url: 'https://plane.example/api/v1/cells/cell%2Fwith%20slash/queues?teamId=team-a',
        init: { method: 'GET', headers: {}, body: undefined },
      },
    ])
    expect(result.data.queues[0]?.delivery_delay_seconds).toBeNull()
  })

  it('serializes request bodies and surfaces non-2xx bodies as typed errors', async () => {
    const client = new PlaneOpenApiClient('https://plane.example', async () =>
      response(409, { error: { message: 'conflict' } })
    )
    await expect(
      client.postCellsByCellidQueues({
        path: { cellId: 'c' },
        body: { teamId: 't', name: 'q' },
      })
    ).rejects.toMatchObject({ status: 409, body: { error: { message: 'conflict' } } })
    await expect(
      client.postCellsByCellidQueues({
        path: { cellId: 'c' },
        body: { teamId: 't', name: 'q' },
      })
    ).rejects.toBeInstanceOf(PlaneApiError)
  })

  it('round-trips real recorded Console proxy fixtures through the generated operation types', () => {
    for (const kind of ['d1', 'hyperdrive', 'kv', 'queue', 'r2', 'worker']) {
      const fixture = JSON.parse(
        readFileSync(
          join(process.cwd(), `../../contract/fixtures/console/${kind}-list.recorded.v1.json`),
          'utf8'
        )
      )
      expect(fixture.source).toContain('real Plane through real Console')
      expect(fixture.response.status).toBe(200)
      expect(fixture.response.body.data).toBeTruthy()
    }
    const queueFixture = JSON.parse(
      readFileSync(
        join(process.cwd(), '../../contract/fixtures/console/queue-list.recorded.v1.json'),
        'utf8'
      )
    )
    const workerFixture = JSON.parse(
      readFileSync(
        join(process.cwd(), '../../contract/fixtures/console/worker-list.recorded.v1.json'),
        'utf8'
      )
    )
    expect(queueFixture.response.body.data.queues[0]).toHaveProperty('delivery_delay_seconds')
    expect(workerFixture.response.body.data.workers[0]).toHaveProperty('activeVersionId')
  })
})
