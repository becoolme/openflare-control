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
          code: 'OF_GIT_DEPLOYMENT_LEASE_EXPIRED',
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
    assert.equal(object.planeCode, 'OF_GIT_DEPLOYMENT_LEASE_EXPIRED')
  }
})

test('plane API errors expose status and plane code without copying the bearer token', async () => {
  const client = new PlaneClient({
    baseUrl: 'http://plane.test',
    token: testToken,
    fetchImpl: async () =>
      jsonResponse(409, {
        data: null,
        error: { code: 'OF_GIT_DEPLOYMENT_INVALID_TRANSITION', message: 'cannot transition' },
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
    assert.equal(object.planeCode, 'OF_GIT_DEPLOYMENT_INVALID_TRANSITION')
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
      const response = new Response(
        new ReadableStream({
          start(controller) {
            init?.signal?.addEventListener('abort', () => controller.error(new Error('aborted')))
          },
        }),
        { status: 200 }
      )
      return response
    },
  })
  await assert.rejects(() => client.claimJob('runner-test'), /plane request timed out/)
})

test('artifact object uploads PUT exact bytes with the runner identity header', async () => {
  /** @type {{ url: string, init: Record<string, unknown> }[]} */
  const calls = []
  const client = new PlaneClient({
    baseUrl: 'http://plane.test',
    token: testToken,
    fetchImpl: async (url, init) => {
      calls.push({ url: String(url), init: /** @type {Record<string, unknown>} */ (init) })
      return jsonResponse(200, { data: { digest: 'abc' } })
    },
  })
  const bytes = new Uint8Array([1, 2, 3, 4])
  const digest = 'a'.repeat(64)
  const data = await client.uploadArtifactObject(
    testDeploymentId,
    'runner-test',
    'bundles',
    digest,
    bytes
  )
  assert.equal(data.digest, 'abc')
  assert.equal(calls.length, 1)
  const call = calls[0]
  assert.equal(call?.init.method, 'PUT')
  assert.equal(
    call?.url,
    `http://plane.test/api/internal/git-deploy/jobs/${testDeploymentId}/artifacts/bundles/${digest}`
  )
  const headers = /** @type {Record<string, string>} */ (call?.init.headers)
  assert.equal(headers.authorization, `Bearer ${testToken}`)
  assert.equal(headers['x-git-runner-id'], 'runner-test')
  assert.equal(headers['content-type'], 'application/octet-stream')
  const bodyBytes = /** @type {Uint8Array} */ (call?.init.body)
  assert.deepEqual([...bodyBytes], [1, 2, 3, 4])
})

test('asset object and manifest uploads use their exact scoped paths', async () => {
  /** @type {string[]} */
  const urls = []
  const client = new PlaneClient({
    baseUrl: 'http://plane.test',
    token: testToken,
    fetchImpl: async (url) => {
      urls.push(String(url))
      return jsonResponse(200, { data: { digest: 'x' } })
    },
  })
  const digest = 'b'.repeat(64)
  await client.uploadArtifactObject(
    testDeploymentId,
    'runner-test',
    'assets/objects',
    digest,
    new Uint8Array(1)
  )
  await client.uploadArtifactObject(
    testDeploymentId,
    'runner-test',
    'assets/manifests',
    digest,
    new Uint8Array(1)
  )
  assert.deepEqual(urls, [
    `http://plane.test/api/internal/git-deploy/jobs/${testDeploymentId}/artifacts/assets/objects/${digest}`,
    `http://plane.test/api/internal/git-deploy/jobs/${testDeploymentId}/artifacts/assets/manifests/${digest}`,
  ])
})

test('resource resolution posts the exact logical artifact fields', async () => {
  /** @type {{ url: string, init: Record<string, unknown> }[]} */
  const calls = []
  const client = new PlaneClient({
    baseUrl: 'http://plane.test',
    token: testToken,
    fetchImpl: async (url, init) => {
      calls.push({ url: String(url), init: /** @type {Record<string, unknown>} */ (init) })
      return jsonResponse(200, {
        data: {
          jobId: testDeploymentId,
          bindings: [],
          queueConsumers: [],
          tailConsumers: [],
          streamingTailConsumers: [],
          resources: { created: [], existing: [] },
        },
      })
    },
  })
  const logical = {
    bindings: { kv: { CACHE: { nameOrId: 'cache' } } },
    queueConsumers: [{ queue: 'jobs' }],
    tailConsumers: [{ service: 'tail-worker' }],
    streamingTailConsumers: [],
  }
  await client.resolveJobResources(testDeploymentId, 'runner-test', logical)
  assert.equal(calls.length, 1)
  assert.equal(
    calls[0]?.url,
    `http://plane.test/api/internal/git-deploy/jobs/${testDeploymentId}/resources/resolve`
  )
  assert.equal(calls[0]?.init.method, 'POST')
  assert.deepEqual(JSON.parse(String(calls[0]?.init.body)), {
    runnerId: 'runner-test',
    bindings: logical.bindings,
    queueConsumers: logical.queueConsumers,
    tailConsumers: logical.tailConsumers,
    streamingTailConsumers: [],
  })
})

test('deploy posts the exact strict body to the scoped deploy endpoint', async () => {
  /** @type {{ url: string, init: Record<string, unknown> }[]} */
  const calls = []
  const client = new PlaneClient({
    baseUrl: 'http://plane.test',
    token: testToken,
    fetchImpl: async (url, init) => {
      calls.push({ url: String(url), init: /** @type {Record<string, unknown>} */ (init) })
      return jsonResponse(201, {
        data: { versionId: 'v1', artifactDigest: 'a'.repeat(64), planeRevision: 4, created: true },
      })
    },
  })
  const body = {
    runnerId: 'runner-test',
    artifactDigest: 'a'.repeat(64),
    version: { versionId: 'v1' },
    secretBindings: [],
  }
  const data = await client.deployJobArtifact(testDeploymentId, body)
  assert.equal(data.versionId, 'v1')
  assert.equal(
    calls[0]?.url,
    `http://plane.test/api/internal/git-deploy/jobs/${testDeploymentId}/deploy`
  )
  assert.deepEqual(JSON.parse(String(calls[0]?.init.body)), body)
})

test('an externally aborted signal reports runner abortion instead of a timeout or network error', async () => {
  const client = new PlaneClient({
    baseUrl: 'http://plane.test',
    token: testToken,
    timeoutMs: 10_000,
    fetchImpl: async (_url, init) => {
      // Never resolves on its own; only the composed abort ends the request.
      return await new Promise((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(new Error('aborted')))
      })
    },
  })
  const controller = new AbortController()
  const pending = client.uploadArtifactObject(
    testDeploymentId,
    'runner-test',
    'bundles',
    'a'.repeat(64),
    new Uint8Array(1),
    controller.signal
  )
  controller.abort()
  await assert.rejects(pending, (error) => {
    assert.match(/** @type {Error} */ (error).message, /plane request aborted by runner/)
    return true
  })
})

test('git build context upload streams gzip bytes and handoff posts the exact body', async () => {
  /** @type {{ url: string, init: Record<string, unknown> }[]} */
  const calls = []
  /** @type {Uint8Array[]} */
  const uploaded = []
  const client = new PlaneClient({
    baseUrl: 'http://plane.test',
    token: testToken,
    fetchImpl: async (url, init) => {
      calls.push({ url: String(url), init: /** @type {Record<string, unknown>} */ (init) })
      const method = /** @type {Record<string, unknown>} */ (init).method
      if (method === 'PUT') {
        const body = /** @type {ReadableStream<Uint8Array>} */ (
          /** @type {Record<string, unknown>} */ (init).body
        )
        const response = new Response(body)
        uploaded.push(new Uint8Array(await response.arrayBuffer()))
        return jsonResponse(201, {
          data: {
            uploadId: 'upl_' + 'a'.repeat(24),
            sha256: 'b'.repeat(64),
            bytes: 3,
            expiresAt: '2026-01-01T00:00:00.000Z',
          },
        })
      }
      return jsonResponse(202, { data: { buildId: 'bld_x', replayed: false } })
    },
  })
  const body = new ReadableStream({
    start(controller) {
      controller.enqueue(new Uint8Array([1, 2, 3]))
      controller.close()
    },
  })
  const stored = await client.putGitBuildContext(
    { teamId: 'team-a', cellId: 'cell-a', containerName: 'web', runnerId: 'runner-test' },
    body
  )
  assert.equal(stored.uploadId, 'upl_' + 'a'.repeat(24))
  assert.deepEqual(
    uploaded.map((chunk) => [...chunk]),
    [[1, 2, 3]]
  )
  assert.equal(calls[0]?.init.method, 'PUT')
  assert.equal(
    calls[0]?.url,
    'http://plane.test/api/internal/git-deploy/build-contexts/team-a/cell-a/web'
  )
  const putHeaders = /** @type {Record<string, string>} */ (calls[0]?.init.headers)
  assert.equal(putHeaders.authorization, `Bearer ${testToken}`)
  assert.equal(putHeaders['content-type'], 'application/gzip')
  assert.equal(putHeaders['x-git-runner-id'], 'runner-test')
  assert.equal(calls[0]?.init.duplex, 'half')

  const handoff = {
    teamId: 'team-a',
    cellId: 'cell-a',
    name: 'web',
    uploadId: 'upl_' + 'a'.repeat(24),
    commitSha: 'c'.repeat(40),
    dockerfile: 'Dockerfile',
    runnerId: 'runner-test',
  }
  const result = await client.handoffGitBuildContext(handoff)
  assert.equal(result.buildId, 'bld_x')
  assert.equal(calls[1]?.init.method, 'POST')
  assert.equal(calls[1]?.url, 'http://plane.test/api/internal/git-deploy/build-contexts/handoff')
  assert.deepEqual(JSON.parse(String(calls[1]?.init.body)), handoff)
})

test('external signal is optional and upload endpoints reject non-object data envelopes', async () => {
  const client = new PlaneClient({
    baseUrl: 'http://plane.test',
    token: testToken,
    fetchImpl: async () => jsonResponse(200, { data: null }),
  })
  await assert.rejects(
    client.uploadArtifactObject(
      testDeploymentId,
      'runner-test',
      'bundles',
      'a'.repeat(64),
      new Uint8Array(1)
    ),
    /missing data/
  )
})

test('plane client exchanges a job repository for a short-lived installation token', async () => {
  /** @type {{ url: string, init: Record<string, unknown> }[]} */
  const calls = []
  const client = new PlaneClient({
    baseUrl: 'http://plane.test',
    token: testToken,
    timeoutMs: 1000,
    fetchImpl: async (url, init) => {
      calls.push({ url: String(url), init: /** @type {Record<string, unknown>} */ (init) })
      return jsonResponse(200, {
        data: { token: 'ghs_job_scoped_token', expiresAt: '2030-01-01T00:00:00Z' },
      })
    },
  })
  assert.deepEqual(
    await client.createInstallationToken({
      jobId: 'gd0123456789abcdef01234567',
      runnerId: 'runner-test',
      installationId: '123456',
      repositoryName: 'site',
    }),
    {
      token: 'ghs_job_scoped_token',
      expiresAt: '2030-01-01T00:00:00Z',
    }
  )
  assert.equal(calls[0].url, 'http://plane.test/api/internal/git-deploy/installations/123456/token')
  assert.equal(calls[0].init.method, 'POST')
  assert.deepEqual(JSON.parse(String(calls[0].init.body)), {
    jobId: 'gd0123456789abcdef01234567',
    runnerId: 'runner-test',
    repositoryName: 'site',
  })
})

test('plane client scopes a commit-status installation token to the delivery', async () => {
  /** @type {{ url: string, init: Record<string, unknown> }[]} */
  const calls = []
  const client = new PlaneClient({
    baseUrl: 'http://plane.test',
    token: testToken,
    timeoutMs: 1000,
    fetchImpl: async (url, init) => {
      calls.push({ url: String(url), init: /** @type {Record<string, unknown>} */ (init) })
      return jsonResponse(200, {
        data: { token: 'ghs_delivery_scoped_token', expiresAt: '2030-01-01T00:00:00Z' },
      })
    },
  })
  await client.createInstallationToken({
    statusId: 'cs0123456789abcdef01234567',
    runnerId: 'runner-test',
    installationId: '123456',
    repositoryName: 'site',
  })
  assert.deepEqual(JSON.parse(String(calls[0].init.body)), {
    statusId: 'cs0123456789abcdef01234567',
    runnerId: 'runner-test',
    repositoryName: 'site',
  })
})

test('stage log replay waits a bounded jittered backoff after a plane 5xx', async () => {
  let attempts = 0
  const client = new PlaneClient({
    baseUrl: 'http://plane.test',
    token: testToken,
    stageLogRetryDelayMs: 40,
    // Deterministic jitter: base 40ms + 0.5 * 40ms = 60ms before the replay.
    randomImpl: () => 0.5,
    fetchImpl: async () => {
      attempts += 1
      return attempts === 1
        ? jsonResponse(503, {
            data: null,
            error: { code: 'OF_PLANE_UNAVAILABLE', message: 'down' },
          })
        : jsonResponse(200, { data: {} })
    },
  })
  const started = Date.now()
  await client.putStageLog(
    testDeploymentId,
    'build',
    { stdout: 'out' },
    new AbortController().signal
  )
  const elapsed = Date.now() - started
  assert.equal(attempts, 2)
  assert.equal(elapsed >= 40, true, `replay must wait for its backoff (took ${elapsed}ms)`)
  assert.equal(elapsed < 5000, true, `backoff must stay bounded (took ${elapsed}ms)`)
})

test('stage log replay is cancelled promptly when the signal aborts during backoff', async () => {
  let attempts = 0
  /** @type {() => void} */
  let notifyFirstAttempt = () => {}
  const firstAttempt = new Promise((resolve) => {
    notifyFirstAttempt = () => resolve(undefined)
  })
  const client = new PlaneClient({
    baseUrl: 'http://plane.test',
    token: testToken,
    stageLogRetryDelayMs: 30_000,
    randomImpl: () => 0,
    fetchImpl: async () => {
      attempts += 1
      notifyFirstAttempt()
      return jsonResponse(503, {
        data: null,
        error: { code: 'OF_PLANE_UNAVAILABLE', message: 'down' },
      })
    },
  })
  const controller = new AbortController()
  const started = Date.now()
  const pending = client.putStageLog(
    testDeploymentId,
    'build',
    { stdout: 'out' },
    controller.signal
  )
  await firstAttempt
  controller.abort()
  await assert.rejects(pending, (error) => {
    const object = /** @type {{ status?: number }} */ (error)
    assert.equal(object.status, 503, 'the original failure surfaces when the replay is aborted')
    return true
  })
  assert.equal(attempts, 1, 'no replay is sent after abort')
  assert.equal(Date.now() - started < 5000, true, 'abort must not wait out the backoff')
})

test('completeJob retries a transient plane 5xx with backoff and then succeeds', async () => {
  let attempts = 0
  const client = new PlaneClient({
    baseUrl: 'http://plane.test',
    token: testToken,
    completeRetryDelayMs: 1,
    fetchImpl: async () => {
      attempts += 1
      return attempts === 1
        ? jsonResponse(503, {
            data: null,
            error: { code: 'OF_PLANE_UNAVAILABLE', message: 'down' },
          })
        : jsonResponse(200, {
            data: { job: { deploymentId: testDeploymentId, status: 'SUCCEEDED' } },
          })
    },
  })
  const job = await client.completeJob(testDeploymentId, 'runner-test', {
    versionId: 'version-1',
    artifactDigest: sha256Hex(),
    planeRevision: 42,
  })
  assert.equal(/** @type {{ status?: string }} */ (job).status, 'SUCCEEDED')
  assert.equal(attempts, 2)
})

test('completeJob retries a network failure (status 0) so a lost success response settles on the replayed result', async () => {
  let attempts = 0
  const client = new PlaneClient({
    baseUrl: 'http://plane.test',
    token: testToken,
    completeRetryDelayMs: 1,
    fetchImpl: async () => {
      attempts += 1
      if (attempts === 1) throw new Error('socket hang up')
      return jsonResponse(200, {
        data: { job: { deploymentId: testDeploymentId, status: 'SUCCEEDED' } },
      })
    },
  })
  const job = await client.completeJob(testDeploymentId, 'runner-test', {
    versionId: 'version-1',
    artifactDigest: sha256Hex(),
    planeRevision: 42,
  })
  assert.equal(/** @type {{ status?: string }} */ (job).status, 'SUCCEEDED')
  assert.equal(attempts, 2)
})

test('completeJob does not retry a deterministic 4xx fence rejection', async () => {
  let attempts = 0
  const client = new PlaneClient({
    baseUrl: 'http://plane.test',
    token: testToken,
    completeRetryDelayMs: 1,
    fetchImpl: async () => {
      attempts += 1
      return jsonResponse(409, {
        data: null,
        error: { code: 'OF_GIT_DEPLOYMENT_RESULT_MISMATCH', message: 'mismatch' },
      })
    },
  })
  await assert.rejects(
    () =>
      client.completeJob(testDeploymentId, 'runner-test', {
        versionId: 'version-1',
        artifactDigest: sha256Hex(),
        planeRevision: 42,
      }),
    (error) => /** @type {{ status?: number }} */ (error).status === 409
  )
  assert.equal(attempts, 1)
})

test('completeJob gives up after the bounded attempt budget on persistent transient failures', async () => {
  let attempts = 0
  const client = new PlaneClient({
    baseUrl: 'http://plane.test',
    token: testToken,
    completeRetryDelayMs: 1,
    fetchImpl: async () => {
      attempts += 1
      return jsonResponse(503, {
        data: null,
        error: { code: 'OF_PLANE_UNAVAILABLE', message: 'down' },
      })
    },
  })
  await assert.rejects(
    () =>
      client.completeJob(testDeploymentId, 'runner-test', {
        versionId: 'version-1',
        artifactDigest: sha256Hex(),
        planeRevision: 42,
      }),
    (error) => /** @type {{ status?: number }} */ (error).status === 503
  )
  assert.equal(attempts, 3)
})

test('stage log failures that are not plane 5xx or network errors are not replayed', async () => {
  let attempts = 0
  const client = new PlaneClient({
    baseUrl: 'http://plane.test',
    token: testToken,
    stageLogRetryDelayMs: 1,
    randomImpl: () => 0,
    fetchImpl: async () => {
      attempts += 1
      return jsonResponse(400, {
        data: null,
        error: { code: 'OF_BAD_LOG', message: 'bad request' },
      })
    },
  })
  await assert.rejects(
    client.putStageLog(testDeploymentId, 'build', { stdout: 'out' }, new AbortController().signal),
    (error) => /** @type {{ status?: number }} */ (error).status === 400
  )
  assert.equal(attempts, 1)
})

test('finishCommitStatus sends the claim identity with the result', async () => {
  /** @type {{ url: string, init: Record<string, unknown> }[]} */
  const calls = []
  const client = new PlaneClient({
    baseUrl: 'http://plane.test',
    token: testToken,
    timeoutMs: 1000,
    fetchImpl: async (url, init) => {
      calls.push({ url: String(url), init: /** @type {Record<string, unknown>} */ (init) })
      return jsonResponse(200, { data: { status: 'delivered', recorded: true } })
    },
  })
  await client.finishCommitStatus(
    'cs0123456789abcdef01234567',
    'cl0123456789abcdef0123456789abcdef',
    'runner-test',
    { delivered: true }
  )
  assert.equal(
    calls[0]?.url,
    'http://plane.test/api/internal/git-deploy/commit-statuses/cs0123456789abcdef01234567/result'
  )
  assert.deepEqual(JSON.parse(String(calls[0]?.init.body)), {
    claimId: 'cl0123456789abcdef0123456789abcdef',
    runnerId: 'runner-test',
    delivered: true,
  })
})
