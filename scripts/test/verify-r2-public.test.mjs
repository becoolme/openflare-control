import { test } from 'node:test'
import assert from 'node:assert/strict'
import { verifyR2Public } from '../verify-r2-public.mjs'

test('r2 public verifier drives enable -> serve -> disable against the admin API', async () => {
  let enabled = false
  let objectBody = null
  let lastKind = null
  const calls = []
  const api = async (method, path, body) => {
    calls.push({ method, path, body })
    const ok = (data) => ({ status: 200, body: { data } })
    if (path === '/api/v1/teams') return ok({})
    if (path.endsWith('/r2/buckets') && method === 'POST') return ok({})
    if (path.endsWith('/ops') && method === 'POST') {
      lastKind = body.kind
      if (body.kind === 'R2_PUT') objectBody = body.payload.body
      return { status: 202, body: { data: { opId: 'op-1' } } }
    }
    if (path.includes('/ops/op-1')) {
      return ok({
        op: {
          status: 'DONE',
          result: lastKind === 'R2_GET' ? { found: true } : { ok: true },
        },
      })
    }
    if (path.endsWith('/public-access')) {
      enabled = body.enabled
      return ok({ enabled })
    }
    if (path.includes('/r2/buckets?')) {
      return ok({
        buckets: [
          {
            bucket_name: 'pub-api',
            public_access: enabled,
            domains: enabled ? ['pub-api.workers.local'] : [],
          },
        ],
      })
    }
    throw new Error(`unexpected ${method} ${path}`)
  }
  const waitFor = async (fn) => fn()
  const ingress = async (_host, pathname, options = {}) => {
    if (!enabled) return { status: 404, body: '', headers: {} }
    if (options.method === 'POST') return { status: 405, body: '', headers: { allow: 'GET, HEAD' } }
    if (pathname === '/no-such-key') return { status: 404, body: '', headers: {} }
    return {
      status: 200,
      body: objectBody,
      headers: { 'content-type': 'text/plain' },
    }
  }

  await verifyR2Public({
    api,
    waitFor,
    ingress,
    cell: 'cell-1',
    team: 'team-1',
    name: 'api',
  })

  assert.deepEqual(
    calls.filter((call) => call.path.endsWith('/public-access')).map((call) => call.body.enabled),
    [true, false]
  )
  assert.ok(calls.some((call) => call.path.endsWith('/ops') && call.body.kind === 'R2_PUT'))
})
