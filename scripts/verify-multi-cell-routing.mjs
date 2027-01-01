import assert from 'node:assert/strict'

/**
 * Multi-cell edge routing end-to-end — the only coverage of the join that
 * makes multi-server real: a worker placed in a NON-local cell must appear
 * in the edge route index, and the cell-router must resolve it per-cell
 * instead of falling through to the fallback cell. Everywhere else the
 * layers are tested at their own boundary: the plane e2e reads the
 * route-index SQL directly, the cell-router unit tests resolve against
 * synthetic indexes and stub upstreams. Neither notices when the live
 * join breaks — a route-index query regression, a poll wire mismatch, or
 * a resolution-order bug silently degrades multi-cell routing to
 * fallback answering "unknown worker" for everything off-local.
 *
 * No second cell stack is required for the interesting half of the
 * contract, because the honest failure taxonomy IS the contract:
 *
 *   worker in a registered cell with no endpoint -> 503 "no endpoint registered"
 *   endpoint registered but dead                 -> 502 bad upstream, or
 *                                                   503 + Retry-After once an
 *                                                   upgrade hold expires
 *   draining cell                                -> 409 OF_CELL_DRAINING on create
 *
 * A worker served BY a remote cell is the remaining uncovered half; it is
 * a property of of-host's cell-agnostic serving (already proven by the
 * local cell) plus the node-install path, which only a two-machine drill
 * exercises honestly — documented in docs/multi-server.zh-CN.md.
 */
/**
 * A dead upstream as cell-router reports it: 502 when it does not hold
 * (EDGE_UPSTREAM_HOLD_MS=0), otherwise the expired hold's 503 + Retry-After.
 * Since #2018 the body is the fixed "upstream unavailable" line, with no
 * endpoint or hold detail, so the response leaks no topology. Both stay
 * distinct from the unwired 503 ("no endpoint registered").
 * @param {{ status: number, body?: string, headers?: Record<string, unknown> }} res
 */
export function isDeadUpstream(res) {
  const body = res.body ?? ''
  if (body.trimEnd() !== 'cell-router: upstream unavailable') return false
  if (res.status === 502) return true
  return res.status === 503 && res.headers?.['retry-after'] !== undefined
}

export async function verifyMultiCellRouting({ api, waitFor, throughCellRouter, team, name }) {
  const cellB = 'msb-' + name
  const rootB = '/api/v1/cells/' + cellB

  async function call(method, url, body) {
    const response = await api(method, url, body)
    return { status: response.status, body: response.body }
  }
  async function data(method, url, body) {
    const response = await call(method, url, body)
    assert.ok([200, 201, 202].includes(response.status), JSON.stringify(response.body?.error))
    return response.body.data
  }

  // A registered cell deliberately left without any edge endpoint.
  await data('POST', '/api/v1/cells', { cellId: cellB })
  await data('POST', rootB + '/workers', { teamId: team, name })
  const detail = await data('GET', rootB + '/teams/' + team + '/workers/' + name)
  const host = detail.hostnames.find((h) => h.kind === 'MANAGED').hostname
  assert.ok(host, 'managed hostname must exist at creation time')

  // Until the index poll picks the placement up, the host misses the index
  // entirely and falls through to the fallback cell (404 unknown worker).
  // The transition to 503 — the router affirmatively resolving the worker
  // to cell B and reporting it unwired — is the end-to-end proof that
  // hostnames ⋈ placement ⋈ endpoints propagated through the live chain.
  let last = 'none'
  await waitFor(
    async () => {
      const res = await throughCellRouter(host)
      last = `${res.status} ${res.body?.slice(0, 120)}`
      // "no edge endpoint" must stay distinguishable from the dead-upstream
      // 503 below: an unwired cell was never given an endpoint, a dead one
      // has an endpoint that does not answer. Collapsing both into one body
      // makes the operator unable to tell them apart.
      return (
        res.status === 503 &&
        res.body.includes('no endpoint registered') &&
        !res.body.includes('upstream unavailable')
      )
    },
    'unwired cell resolved through cell-router',
    60000
  ).catch((e) => {
    throw new Error(`${e.message} (last: ${last})`)
  })

  // Wire the endpoint to an address that resolves inside the compose
  // network but refuses the connection: the router must report a dead
  // upstream, distinctly from both the unwired 503 and the fallback 404.
  await data('PUT', rootB + '/endpoint', { endpoints: ['of-host:9999'] })
  await waitFor(
    async () => {
      const res = await throughCellRouter(host)
      last = `${res.status} ${res.body?.slice(0, 120)}`
      return isDeadUpstream(res)
    },
    'dead upstream reported through cell-router',
    60000
  ).catch((e) => {
    throw new Error(`${e.message} (last: ${last})`)
  })

  // Placement lifecycle through the real API: DRAINING refuses new worker
  // creation in the cell while the existing worker keeps its route.
  await data('PUT', rootB + '/status', { status: 'DRAINING' })
  const refused = await call('POST', rootB + '/workers', { teamId: team, name: name + '-x' })
  assert.equal(refused.status, 409, JSON.stringify(refused.body?.error))
  assert.equal(refused.body?.error?.code, 'OF_CELL_DRAINING')
  const stillRouted = await throughCellRouter(host)
  assert.ok(
    isDeadUpstream(stillRouted),
    `draining must not disturb existing routes (got ${stillRouted.status} ${stillRouted.body?.slice(0, 120)})`
  )
  await data('PUT', rootB + '/status', { status: 'ACTIVE' })

  console.log('multi-cell routing: unwired 503 + dead upstream + draining lifecycle OK')
}
