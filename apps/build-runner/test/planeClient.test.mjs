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

test('release uses the internal release route with attempt fencing', async () => {
  /** @type {{ url: string, init: RequestInit }[]} */
  const calls = []
  const client = new PlaneClient({
    baseUrl: 'http://plane.test/',
    token: TOKEN,
    fetchImpl: async (url, init = {}) => {
      calls.push({ url: String(url), init })
      return jsonResponse({ data: { job: leaseView({ status: 'QUEUED', runnerId: null }) } })
    },
  })

  const view = await client.releaseBuild(BUILD_ID, RUNNER_ID, 1)

  assert.equal(view.status, 'QUEUED')
  assert.equal(calls[0].url, `http://plane.test/api/internal/image-builds/jobs/${BUILD_ID}/release`)
  assert.equal(calls[0].init.method, 'POST')
  assert.deepEqual(JSON.parse(String(calls[0].init.body)), { runnerId: RUNNER_ID, attempt: 1 })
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

test('completion posts the digest and image with attempt fencing', async () => {
  /** @type {{ url: string, init: RequestInit }[]} */
  const calls = []
  const client = new PlaneClient({
    baseUrl: 'http://plane.test',
    token: TOKEN,
    fetchImpl: async (url, init = {}) => {
      calls.push({ url: String(url), init })
      return jsonResponse({ data: { job: leaseView({ status: 'SUCCEEDED' }) } })
    },
  })

  const completion = {
    attempt: 2,
    digest: `sha256:${'f'.repeat(64)}`,
    image: 'registry.example.test/team-a/api:build-bld_0123456789abcdef01234567',
  }
  const view = await client.completeBuild(BUILD_ID, RUNNER_ID, completion)

  assert.equal(view.status, 'SUCCEEDED')
  assert.equal(
    calls[0].url,
    `http://plane.test/api/internal/image-builds/jobs/${BUILD_ID}/complete`
  )
  assert.equal(calls[0].init.method, 'POST')
  // The plane completion schema is strict and names the field `imageRef`;
  // the client must translate the executor result's `image` at the wire.
  assert.deepEqual(JSON.parse(String(calls[0].init.body)), {
    runnerId: RUNNER_ID,
    attempt: completion.attempt,
    digest: completion.digest,
    imageRef: completion.image,
  })
})

test('completion retries a transient failure with the same payload and stops on a 4xx', async () => {
  const completion = {
    attempt: 1,
    digest: `sha256:${'e'.repeat(64)}`,
    image: 'registry.example.test/team-a/api:build-bld_0123456789abcdef01234567',
  }
  /** @type {string[]} */
  const bodies = []
  let calls = 0
  const flaky = new PlaneClient({
    baseUrl: 'http://plane.test',
    token: TOKEN,
    completeRetryDelayMs: 0,
    fetchImpl: async (_url, init = {}) => {
      bodies.push(String(init.body))
      calls += 1
      if (calls === 1) throw new TypeError('socket hang up')
      if (calls === 2) {
        return jsonResponse({ error: { code: 'PLANE_UNAVAILABLE', message: 'retry' } }, 502)
      }
      return jsonResponse({ data: { job: leaseView({ status: 'SUCCEEDED' }) } })
    },
  })
  const view = await flaky.completeBuild(BUILD_ID, RUNNER_ID, completion)
  assert.equal(view.status, 'SUCCEEDED')
  assert.equal(bodies.length, 3)
  assert.equal(new Set(bodies).size, 1)

  let fenced = 0
  const rejecting = new PlaneClient({
    baseUrl: 'http://plane.test',
    token: TOKEN,
    completeRetryDelayMs: 0,
    fetchImpl: async () => {
      fenced += 1
      return jsonResponse({ error: { code: 'OF_BUILD_ATTEMPT_FENCED', message: 'fenced' } }, 409)
    },
  })
  await assert.rejects(
    () => rejecting.completeBuild(BUILD_ID, RUNNER_ID, completion),
    (error) => error instanceof PlaneApiError && error.status === 409
  )
  assert.equal(fenced, 1)

  let down = 0
  const unavailable = new PlaneClient({
    baseUrl: 'http://plane.test',
    token: TOKEN,
    completeRetryDelayMs: 0,
    fetchImpl: async () => {
      down += 1
      return jsonResponse({ error: { code: 'PLANE_UNAVAILABLE', message: 'down' } }, 503)
    },
  })
  await assert.rejects(
    () => unavailable.completeBuild(BUILD_ID, RUNNER_ID, completion),
    (error) => error instanceof PlaneApiError && error.status === 503
  )
  assert.equal(down, 3)
})

test('context download uses attempt headers and streams the gzip body', async () => {
  /** @type {{ url: string, init: RequestInit }[]} */
  const calls = []
  const compressed = Buffer.from([0x1f, 0x8b, 0x08, 0x00])
  const client = new PlaneClient({
    baseUrl: 'http://plane.test',
    token: TOKEN,
    fetchImpl: async (url, init = {}) => {
      calls.push({ url: String(url), init })
      return new Response(compressed, {
        status: 200,
        headers: {
          'content-type': 'application/gzip',
          'content-length': String(compressed.byteLength),
          'x-openflare-context-sha256': 'a'.repeat(64),
        },
      })
    },
  })

  const download = await client.downloadContext(
    BUILD_ID,
    RUNNER_ID,
    3,
    new AbortController().signal
  )

  assert.equal(calls[0].url, `http://plane.test/api/internal/image-builds/jobs/${BUILD_ID}/context`)
  assert.equal(calls[0].init.method, 'GET')
  const headers = /** @type {Record<string, string>} */ (calls[0].init.headers)
  assert.equal(headers.accept, 'application/gzip')
  assert.equal(headers['x-openflare-runner-id'], RUNNER_ID)
  assert.equal(headers['x-openflare-build-attempt'], '3')
  assert.equal(download.sha256, 'a'.repeat(64))
  assert.equal(download.bytes, compressed.byteLength)
  const chunks = []
  for await (const chunk of download.stream) chunks.push(Buffer.from(chunk))
  assert.deepEqual(Buffer.concat(chunks), compressed)
})

test('context download keeps the first body read outstanding across the handoff', async () => {
  // Extraction can prepare its workspace before it consumes the download. A
  // small response may reach EOF in that gap, so the client must already hold
  // the first read instead of letting the web stream close before any consumer
  // has attached.
  let reads = 0
  const body = {
    [Symbol.asyncIterator]: () => ({
      next: async () => {
        reads += 1
        if (reads === 1) return { done: false, value: new Uint8Array([7]) }
        return { done: true, value: undefined }
      },
      return: async () => ({ done: true, value: undefined }),
    }),
  }
  const client = new PlaneClient({
    baseUrl: 'http://plane.test',
    token: TOKEN,
    fetchImpl: async () =>
      /** @type {Response} */ (
        /** @type {unknown} */ ({
          ok: true,
          status: 200,
          headers: new Map([['content-type', 'application/gzip']]),
          body,
        })
      ),
  })

  const download = await client.downloadContext(
    BUILD_ID,
    RUNNER_ID,
    1,
    new AbortController().signal
  )

  assert.equal(reads, 1)
  const chunks = []
  for await (const chunk of download.stream) chunks.push(Buffer.from(chunk))
  assert.deepEqual(chunks, [Buffer.from([7])])
})

test('context download surfaces the plane error envelope', async () => {
  const client = new PlaneClient({
    baseUrl: 'http://plane.test',
    token: TOKEN,
    fetchImpl: async () =>
      jsonResponse({ error: { code: 'OF_BUILD_CONTEXT_EXPIRED', message: 'upload expired' } }, 410),
  })
  await assert.rejects(
    () => client.downloadContext(BUILD_ID, RUNNER_ID, 1, new AbortController().signal),
    (error) =>
      error instanceof PlaneApiError &&
      error.status === 410 &&
      error.planeCode === 'OF_BUILD_CONTEXT_EXPIRED'
  )
})

function abortError() {
  const error = new Error('aborted')
  error.name = 'AbortError'
  return error
}

/**
 * A gzip-shaped response whose body can stall. Aborting the request signal
 * errors the stream, which is what undici does for a real connection.
 *
 * @param {number[]} chunks bytes to send before the stream goes quiet
 * @param {number | null} intervalMs delay before each chunk; null sends once and stalls
 * @param {number} [status]
 */
function stallingResponse(chunks, intervalMs, status = 200) {
  /** @type {typeof fetch} */
  return (_url, init = {}) => {
    const signal = init.signal
    let finished = false
    const body = new ReadableStream({
      start(controller) {
        let sent = 0
        /** @type {ReturnType<typeof setTimeout> | null} */
        let timer = null
        const send = () => {
          if (sent >= chunks.length) {
            if (intervalMs !== null) {
              finished = true
              controller.close()
            }
            return
          }
          controller.enqueue(new Uint8Array([chunks[sent]]))
          sent += 1
          if (intervalMs !== null) timer = setTimeout(send, intervalMs)
        }
        timer = setTimeout(send, intervalMs ?? 0)
        signal?.addEventListener('abort', () => {
          if (finished) return
          finished = true
          if (timer !== null) clearTimeout(timer)
          controller.error(abortError())
        })
      },
    })
    return Promise.resolve(
      new Response(body, { status, headers: { 'content-type': 'application/gzip' } })
    )
  }
}

test(
  'context download aborts a body that stalls after the headers',
  { timeout: 5_000 },
  async () => {
    const client = new PlaneClient({
      baseUrl: 'http://plane.test',
      token: TOKEN,
      timeoutMs: 60,
      fetchImpl: stallingResponse([1], null),
    })
    const download = await client.downloadContext(
      BUILD_ID,
      RUNNER_ID,
      1,
      new AbortController().signal
    )
    /** @type {Buffer[]} */
    const chunks = []
    await assert.rejects(
      async () => {
        for await (const chunk of download.stream) chunks.push(Buffer.from(chunk))
      },
      (error) =>
        error instanceof PlaneApiError &&
        error.status === 0 &&
        error.message === 'plane context download timed out'
    )
    assert.deepEqual(chunks, [Buffer.from([1])])
  }
)

test('context download re-arms the idle deadline on every chunk', { timeout: 5_000 }, async () => {
  // Twelve chunks 20 ms apart take 240 ms in total, longer than the 200 ms
  // timeout: only a deadline that resets per chunk lets this finish.
  const client = new PlaneClient({
    baseUrl: 'http://plane.test',
    token: TOKEN,
    timeoutMs: 200,
    fetchImpl: stallingResponse(
      Array.from({ length: 12 }, (_, index) => index + 1),
      20
    ),
  })
  const download = await client.downloadContext(
    BUILD_ID,
    RUNNER_ID,
    1,
    new AbortController().signal
  )
  /** @type {Buffer[]} */
  const chunks = []
  for await (const chunk of download.stream) chunks.push(Buffer.from(chunk))
  assert.deepEqual(
    chunks.map((chunk) => chunk[0]),
    Array.from({ length: 12 }, (_, index) => index + 1)
  )
})

test('context download aborts a stalled plane error body', { timeout: 5_000 }, async () => {
  const client = new PlaneClient({
    baseUrl: 'http://plane.test',
    token: TOKEN,
    timeoutMs: 60,
    fetchImpl: stallingResponse([], null, 502),
  })
  await assert.rejects(
    () => client.downloadContext(BUILD_ID, RUNNER_ID, 1, new AbortController().signal),
    (error) =>
      error instanceof PlaneApiError &&
      error.status === 0 &&
      error.message === 'plane context download timed out'
  )
})

test(
  'context download still reports the caller abort separately from a timeout',
  { timeout: 5_000 },
  async () => {
    const client = new PlaneClient({
      baseUrl: 'http://plane.test',
      token: TOKEN,
      timeoutMs: 5_000,
      fetchImpl: stallingResponse([1], null),
    })
    const controller = new AbortController()
    const download = await client.downloadContext(BUILD_ID, RUNNER_ID, 1, controller.signal)
    /** @type {Buffer[]} */
    const chunks = []
    await assert.rejects(
      async () => {
        for await (const chunk of download.stream) {
          chunks.push(Buffer.from(chunk))
          controller.abort()
        }
      },
      (error) => !(error instanceof PlaneApiError) || !error.message.includes('timed out')
    )
  }
)
