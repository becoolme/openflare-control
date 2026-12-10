import test from 'node:test'
import assert from 'node:assert/strict'
import { PlaneApiError } from 'openflare-runner-core'
import { PlaneClient } from '../lib/planeClient.mjs'
import { BUILD_ID, BUILD_SECRET, leaseView, RUNNER_ID } from './helpers.mjs'

const TOKEN = 'plane-build-runner-token-0123456789abcdef'

/** @param {unknown} body @param {number} [status] */
function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

test('claim and heartbeat use the internal image-build routes and attempt fencing', async () => {
  /** @type {{ url: string, init: RequestInit }[]} */
  const calls = []
  const client = new PlaneClient({
    baseUrl: 'http://plane.test/',
    token: TOKEN,
    fetchImpl: async (url, init = {}) => {
      calls.push({ url: String(url), init })
      if (String(url).endsWith('/jobs/claim')) {
        return jsonResponse({ data: { job: { buildId: BUILD_ID } } })
      }
      return jsonResponse({ data: { job: leaseView() } })
    },
  })

  const claimed = await client.claimBuild(RUNNER_ID)
  assert.equal(claimed?.buildId, BUILD_ID)
  assert.equal(calls[0].url, 'http://plane.test/api/internal/image-builds/jobs/claim')
  assert.equal(calls[0].init.method, 'POST')
  const headers = /** @type {Record<string, string>} */ (calls[0].init.headers)
  assert.equal(headers.authorization, `Bearer ${TOKEN}`)
  assert.equal(headers['user-agent'], 'openflare-build-runner')
  assert.deepEqual(JSON.parse(String(calls[0].init.body)), { runnerId: RUNNER_ID })

  const view = await client.heartbeatBuild(BUILD_ID, RUNNER_ID, 2)
  assert.equal(view.buildId, BUILD_ID)
  assert.equal(
    calls[1].url,
    `http://plane.test/api/internal/image-builds/jobs/${BUILD_ID}/heartbeat`
  )
  assert.deepEqual(JSON.parse(String(calls[1].init.body)), { runnerId: RUNNER_ID, attempt: 2 })
})

test('stage logs retry once on a transient plane failure with the same bytes', async () => {
  /** @type {{ url: string, init: RequestInit }[]} */
  const calls = []
  let attempts = 0
  const client = new PlaneClient({
    baseUrl: 'http://plane.test',
    token: TOKEN,
    fetchImpl: async (url, init = {}) => {
      calls.push({ url: String(url), init })
      attempts += 1
      if (attempts === 1) {
        return jsonResponse({ error: { code: 'PLANE_UNAVAILABLE', message: 'try again' } }, 503)
      }
      return jsonResponse({ data: { stage: 'build', attempt: 1 } })
    },
  })

  await client.putStageLog(
    BUILD_ID,
    'build',
    { runnerId: RUNNER_ID, attempt: 1, stdout: 'out', stderr: '', truncated: false },
    new AbortController().signal
  )
  assert.equal(calls.length, 2)
  assert.equal(
    calls[0].url,
    `http://plane.test/api/internal/image-builds/jobs/${BUILD_ID}/logs/build`
  )
  assert.deepEqual(JSON.parse(String(calls[0].init.body)), JSON.parse(String(calls[1].init.body)))
})

test('plane errors stay typed and never add the bearer token themselves', async () => {
  const client = new PlaneClient({
    baseUrl: 'http://plane.test',
    token: TOKEN,
    fetchImpl: async () =>
      jsonResponse(
        {
          error: {
            code: 'OF_BUILD_ATTEMPT_FENCED',
            message: 'attempt is no longer owned by this runner',
          },
        },
        409
      ),
  })

  await assert.rejects(
    () => client.failBuild(BUILD_ID, RUNNER_ID, { attempt: 1, errorCode: 'FAILED' }),
    (error) =>
      error instanceof PlaneApiError &&
      error.status === 409 &&
      error.planeCode === 'OF_BUILD_ATTEMPT_FENCED' &&
      !error.message.includes(TOKEN) &&
      !error.message.includes(BUILD_SECRET)
  )
})
