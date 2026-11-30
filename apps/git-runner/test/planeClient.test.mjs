import test from 'node:test'
import assert from 'node:assert/strict'
import { PlaneClient } from '../lib/planeClient.mjs'
import { jsonResponse, sha256Hex, testDeploymentId, testToken } from './helpers.mjs'

test('plane client calls claim/state/complete/fail with bearer auth and exact bodies', async () => {
  /** @type {{ url: string, init: Record<string, unknown> }[]} */
  const calls = []
  const client = new PlaneClient({
    baseUrl: 'http://plane.test/',
    token: testToken,
    timeoutMs: 1000,
    fetchImpl: async (url, init) => {
      calls.push({ url: String(url), init: /** @type {Record<string, unknown>} */ (init) })
      return jsonResponse(200, { data: { job: null } })
    },
  })

  assert.equal(await client.claimJob('runner-test'), null)
  await client.transitionJob(testDeploymentId, 'runner-test', 'BUILDING', {
    step: 'build',
    message: 'build started',
  })
  await client.completeJob(testDeploymentId, 'runner-test', {
    versionId: 'version-1',
    artifactDigest: sha256Hex(),
    planeRevision: 42,
  })
  await client.failJob(testDeploymentId, 'runner-test', {
    errorCode: 'BUILD_FAILED',
    errorMessage: 'build failed',
    step: 'build',
  })

  assert.deepEqual(
    calls.map((call) => [call.init.method, call.url]),
    [
      ['POST', 'http://plane.test/api/internal/git-deploy/jobs/claim'],
      ['POST', `http://plane.test/api/internal/git-deploy/jobs/${testDeploymentId}/state`],
      ['POST', `http://plane.test/api/internal/git-deploy/jobs/${testDeploymentId}/complete`],
      ['POST', `http://plane.test/api/internal/git-deploy/jobs/${testDeploymentId}/fail`],
    ]
  )
  for (const call of calls) {
    const headers = /** @type {Record<string, string>} */ (call.init.headers)
    assert.equal(headers.authorization, `Bearer ${testToken}`)
    assert.equal(headers['content-type'], 'application/json')
  }
  assert.deepEqual(JSON.parse(String(calls[0]?.init.body)), { runnerId: 'runner-test' })
  assert.deepEqual(JSON.parse(String(calls[1]?.init.body)), {
    runnerId: 'runner-test',
    state: 'BUILDING',
    step: 'build',
    message: 'build started',
  })
  assert.deepEqual(JSON.parse(String(calls[2]?.init.body)), {
    runnerId: 'runner-test',
    versionId: 'version-1',
    artifactDigest: sha256Hex(),
    planeRevision: 42,
  })
  assert.deepEqual(JSON.parse(String(calls[3]?.init.body)), {
    runnerId: 'runner-test',
    errorCode: 'BUILD_FAILED',
    errorMessage: 'build failed',
    step: 'build',
  })
})

test('plane client heartbeat posts the owning runner and decodes the lease response', async () => {
  /** @type {{ url: string, init: Record<string, unknown> }[]} */
  const calls = []
  const jobDto = {
    deploymentId: testDeploymentId,
    status: 'BUILDING',
    leaseExpiresAt: '2026-01-01T00:15:00.000Z',
    heartbeatAt: '2026-01-01T00:00:10.000Z',
    cancelRequestedAt: null,
  }
  const client = new PlaneClient({
    baseUrl: 'http://plane.test',
    token: testToken,
    timeoutMs: 1000,
    fetchImpl: async (url, init) => {
      calls.push({ url: String(url), init: /** @type {Record<string, unknown>} */ (init) })
      return jsonResponse(200, { data: { job: jobDto } })
    },
  })

  const job = await client.heartbeatJob(testDeploymentId, 'runner-test')
  assert.deepEqual(job, jobDto)
  assert.equal(calls.length, 1)
  assert.equal(calls[0]?.init.method, 'POST')
  assert.equal(
    calls[0]?.url,
    `http://plane.test/api/internal/git-deploy/jobs/${testDeploymentId}/heartbeat`
  )
  assert.deepEqual(JSON.parse(String(calls[0]?.init.body)), { runnerId: 'runner-test' })
  const headers = /** @type {Record<string, string>} */ (calls[0]?.init.headers)
  assert.equal(headers.authorization, `Bearer ${testToken}`)
})

test('heartbeat fencing rejections surface the plane code for supervision decisions', async () => {
  const client = new PlaneClient({
    baseUrl: 'http://plane.test',
    token: testToken,
    fetchImpl: async () =>
      jsonResponse(409, {
        data: null,
        error: {
          code: 'VRT_GIT_DEPLOYMENT_LEASE_EXPIRED',
          message: 'deployment runner lease has expired',
        },
      }),
  })
  try {
    await client.heartbeatJob(testDeploymentId, 'runner-test')
    assert.fail('expected heartbeat rejection')
  } catch (error) {
    const object = /** @type {{ status?: number, planeCode?: string }} */ (error)
    assert.equal(object.status, 409)
    assert.equal(object.planeCode, 'VRT_GIT_DEPLOYMENT_LEASE_EXPIRED')
  }
})

test('plane API errors expose status and plane code without copying the bearer token', async () => {
  const client = new PlaneClient({
    baseUrl: 'http://plane.test',
    token: testToken,
    fetchImpl: async () =>
      jsonResponse(409, {
        data: null,
        error: { code: 'VRT_GIT_DEPLOYMENT_INVALID_TRANSITION', message: 'cannot transition' },
      }),
  })
  try {
    await client.claimJob('runner-test')
    assert.fail('expected plane failure')
  } catch (error) {
    const object =
      /** @type {{ code?: string, status?: number, planeCode?: string, message?: string }} */ (
        error
      )
    assert.equal(object.code, 'PLANE_API_ERROR')
    assert.equal(object.status, 409)
    assert.equal(object.planeCode, 'VRT_GIT_DEPLOYMENT_INVALID_TRANSITION')
    assert.match(String(object.message), /cannot transition/)
    assert.equal(String(object.message).includes(testToken), false)
  }
})

test('plane timeout also bounds a response body that never finishes', async () => {
  const client = new PlaneClient({
    baseUrl: 'http://plane.test',
    token: testToken,
    timeoutMs: 5,
    fetchImpl: async (_url, init) => {
      const response = new Response('', { status: 200 })
      response.json = () =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(new Error('aborted')))
        })
      return response
    },
  })
  await assert.rejects(() => client.claimJob('runner-test'), /plane request timed out/)
})
