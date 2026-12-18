import test from 'node:test'
import assert from 'node:assert/strict'
import { RunnerError } from 'openflare-runner-core'
import { parseBearerChallenge, registryBaseUrl, RegistryClient } from '../lib/registryClient.mjs'

const DIGEST = `sha256:${'a'.repeat(64)}`
const CONFIG_DIGEST = `sha256:${'b'.repeat(64)}`
const SECRET = 'build-secret-0123456789abcdef'

/** @param {number} status @param {string} body @param {Record<string, string>} [headers] */
function response(status, body, headers = {}) {
  return new Response(body, { status, headers })
}

/** @param {string} value */
function basic(value) {
  return `Basic ${Buffer.from(value, 'utf8').toString('base64')}`
}

test('Bearer challenges and loopback registry URLs are parsed exactly', () => {
  assert.deepEqual(
    parseBearerChallenge(
      'Bearer realm="https://registry.example.test/token",service="registry",scope="repository:team-a/api:pull"'
    ),
    {
      realm: 'https://registry.example.test/token',
      service: 'registry',
      scope: 'repository:team-a/api:pull',
    }
  )
  assert.equal(parseBearerChallenge('Basic realm="registry"'), null)
  assert.equal(parseBearerChallenge(null), null)
  assert.equal(registryBaseUrl('localhost:5000'), 'http://localhost:5000')
  assert.equal(registryBaseUrl('127.0.0.1:5000'), 'http://127.0.0.1:5000')
  assert.equal(registryBaseUrl('[::1]:5000'), 'http://[::1]:5000')
  assert.equal(registryBaseUrl('registry.example.test'), 'https://registry.example.test')
})

test('reads the manifest and image configuration with the claim credential', async () => {
  /** @type {{ url: string, init: RequestInit | undefined }[]} */
  const calls = []
  const imageConfig = {
    architecture: 'amd64',
    os: 'linux',
    config: { Env: ['PATH=/usr/bin'] },
    history: [],
  }
  const client = new RegistryClient({
    async fetchImpl(url, init) {
      calls.push({ url, init })
      assert.equal(
        /** @type {Record<string, string>} */ (init?.headers ?? {}).authorization,
        basic('builder:push-password')
      )
      if (url.endsWith(`/manifests/build-bld_0123456789abcdef01234567`)) {
        return response(
          200,
          JSON.stringify({
            schemaVersion: 2,
            mediaType: 'application/vnd.oci.image.manifest.v1+json',
            config: {
              mediaType: 'application/vnd.oci.image.config.v1+json',
              digest: CONFIG_DIGEST,
              size: 100,
            },
          }),
          { 'docker-content-digest': DIGEST }
        )
      }
      if (url.endsWith(`/blobs/${CONFIG_DIGEST}`)) {
        return response(200, JSON.stringify(imageConfig))
      }
      throw new Error(`unexpected URL ${url}`)
    },
  })

  const result = await client.readImageConfiguration({
    registry: 'registry.example.test',
    repository: 'team-a/api',
    reference: 'build-bld_0123456789abcdef01234567',
    username: 'builder',
    password: 'push-password',
  })
  assert.deepEqual(result.imageConfig, imageConfig)
  assert.equal(result.configDigest, CONFIG_DIGEST)
  assert.equal(result.manifestDigest, DIGEST)
  assert.deepEqual(
    calls.map((call) => new URL(call.url).pathname),
    [
      '/v2/team-a/api/manifests/build-bld_0123456789abcdef01234567',
      `/v2/team-a/api/blobs/${CONFIG_DIGEST}`,
    ]
  )
})

test('follows the Bearer token flow when the registry challenges the Basic credential', async () => {
  /** @type {string[]} */
  const urls = []
  const imageConfig = { architecture: 'amd64', os: 'linux', config: {}, history: [] }
  let manifestAttempts = 0
  const client = new RegistryClient({
    async fetchImpl(url, init) {
      urls.push(url)
      const headers = /** @type {Record<string, string>} */ (init?.headers)
      if (url.startsWith('https://registry.example.test/token?')) {
        assert.equal(headers.authorization, basic('builder:push-password'))
        const parsed = new URL(url)
        assert.equal(parsed.searchParams.get('service'), 'registry')
        assert.equal(parsed.searchParams.get('scope'), 'repository:team-a/api:pull')
        return response(200, JSON.stringify({ token: 'registry-token' }))
      }
      if (url.endsWith('/manifests/build-1')) {
        manifestAttempts += 1
        if (manifestAttempts === 1) {
          return response(401, '', {
            'www-authenticate':
              'Bearer realm="https://registry.example.test/token",service="registry",scope="repository:team-a/api:pull"',
          })
        }
        assert.equal(headers.authorization, 'Bearer registry-token')
        return response(
          200,
          JSON.stringify({
            schemaVersion: 2,
            mediaType: 'application/vnd.oci.image.manifest.v1+json',
            config: { digest: CONFIG_DIGEST, size: 100 },
          })
        )
      }
      if (url.endsWith(`/blobs/${CONFIG_DIGEST}`)) {
        assert.equal(headers.authorization, basic('builder:push-password'))
        return response(200, JSON.stringify(imageConfig))
      }
      throw new Error(`unexpected URL ${url}`)
    },
  })
  const result = await client.readImageConfiguration({
    registry: 'registry.example.test',
    repository: 'team-a/api',
    reference: 'build-1',
    username: 'builder',
    password: 'push-password',
  })
  assert.deepEqual(result.imageConfig, imageConfig)
  assert.equal(manifestAttempts, 2)
  assert.equal(
    urls.some((url) => url.includes('/token?')),
    true
  )
})

test('the token realm must stay on the registry origin and scheme', async () => {
  for (const realm of [
    'https://auth.example.test/token',
    'http://registry.example.test/token',
    'https://registry.example.test:8443/token',
  ]) {
    /** @type {{ url: string, init: RequestInit | undefined }[]} */
    const calls = []
    const client = new RegistryClient({
      async fetchImpl(url, init) {
        calls.push({ url, init })
        return response(200, JSON.stringify({ token: 'registry-token' }))
      },
    })
    await assert.rejects(
      () =>
        client.requestToken({ realm, service: null, scope: null }, 'repository:team-a/api:pull', {
          registry: 'registry.example.test',
          repository: 'team-a/api',
          reference: 'build-realm',
          username: 'builder',
          password: 'push-password',
        }),
      (error) =>
        error instanceof RunnerError &&
        error.code === 'BUILD_SECRET_SCAN_FAILED' &&
        error.message.includes('token realm')
    )
    assert.deepEqual(calls, [])
  }
})

test('a Bearer challenge with an untrusted realm fails closed before any token request', async () => {
  /** @type {{ url: string, authorization: string | undefined }[]} */
  const calls = []
  const client = new RegistryClient({
    async fetchImpl(url, init) {
      const headers = /** @type {Record<string, string>} */ (init?.headers ?? {})
      calls.push({ url, authorization: headers.authorization })
      if (url.endsWith('/manifests/build-untrusted-realm')) {
        return response(401, '', {
          'www-authenticate':
            'Bearer realm="https://auth.example.test/token",service="registry",scope="repository:team-a/api:pull"',
        })
      }
      if (url.startsWith('https://auth.example.test/')) {
        return response(200, JSON.stringify({ token: 'registry-token' }))
      }
      throw new Error(`unexpected URL ${url}`)
    },
  })

  await assert.rejects(
    () =>
      client.readManifest(
        {
          registry: 'registry.example.test',
          repository: 'team-a/api',
          reference: 'build-untrusted-realm',
          username: 'builder',
          password: 'push-password',
        },
        'build-untrusted-realm'
      ),
    (error) =>
      error instanceof RunnerError &&
      error.code === 'BUILD_SECRET_SCAN_FAILED' &&
      error.message.includes('untrusted token realm')
  )
  assert.deepEqual(
    calls.map((call) => new URL(call.url).origin),
    ['https://registry.example.test']
  )
  assert.equal(calls[0]?.authorization, basic('builder:push-password'))
})

test('same-origin token realms keep working without following redirects', async () => {
  for (const input of [
    {
      registry: 'registry.example.test',
      realm: 'https://registry.example.test/token',
    },
    {
      registry: 'localhost:5000',
      realm: 'http://localhost:5000/token',
    },
  ]) {
    /** @type {{ url: string, init: RequestInit | undefined }[]} */
    const calls = []
    const client = new RegistryClient({
      async fetchImpl(url, init) {
        calls.push({ url, init })
        return response(200, JSON.stringify({ token: 'registry-token' }))
      },
    })
    const token = await client.requestToken(
      { realm: input.realm, service: 'registry', scope: null },
      'repository:team-a/api:pull',
      {
        registry: input.registry,
        repository: 'team-a/api',
        reference: 'build-realm',
        username: 'builder',
        password: 'push-password',
      }
    )
    assert.equal(token, 'registry-token')
    assert.equal(calls.length, 1)
    assert.equal(
      /** @type {Record<string, string>} */ (calls[0].init?.headers ?? {}).authorization,
      basic('builder:push-password')
    )
    assert.equal(calls[0].init?.redirect, 'manual')
  }
})

test('a redirected token request fails as a scan error', async () => {
  const client = new RegistryClient({
    async fetchImpl() {
      return response(302, '', { location: 'https://registry.example.test/other-token' })
    },
  })
  await assert.rejects(
    () =>
      client.requestToken(
        { realm: 'https://registry.example.test/token', service: null, scope: null },
        'repository:team-a/api:pull',
        {
          registry: 'registry.example.test',
          repository: 'team-a/api',
          reference: 'build-realm',
          username: 'builder',
          password: 'push-password',
        }
      ),
    (error) =>
      error instanceof RunnerError &&
      error.code === 'BUILD_SECRET_SCAN_FAILED' &&
      error.message.includes('tried to redirect')
  )
})

test('an image index selects a non-attestation Linux manifest', async () => {
  const childDigest = `sha256:${'c'.repeat(64)}`
  const imageConfig = { architecture: 'amd64', os: 'linux', config: {}, history: [] }
  const client = new RegistryClient({
    async fetchImpl(url) {
      if (url.endsWith('/manifests/build-2')) {
        return response(
          200,
          JSON.stringify({
            schemaVersion: 2,
            mediaType: 'application/vnd.oci.image.index.v1+json',
            manifests: [
              {
                digest: `sha256:${'d'.repeat(64)}`,
                platform: { os: 'unknown', architecture: 'unknown' },
                annotations: { 'vnd.docker.reference.type': 'attestation-manifest' },
              },
              { digest: childDigest, platform: { os: 'linux', architecture: 'amd64' } },
            ],
          })
        )
      }
      if (url.endsWith(`/manifests/${childDigest}`)) {
        return response(
          200,
          JSON.stringify({
            schemaVersion: 2,
            mediaType: 'application/vnd.oci.image.manifest.v1+json',
            config: { digest: CONFIG_DIGEST, size: 100 },
          })
        )
      }
      if (url.endsWith(`/blobs/${CONFIG_DIGEST}`)) {
        return response(200, JSON.stringify(imageConfig))
      }
      throw new Error(`unexpected URL ${url}`)
    },
  })
  const result = await client.readImageConfiguration({
    registry: 'registry.example.test',
    repository: 'team-a/api',
    reference: 'build-2',
    username: 'builder',
    password: 'push-password',
  })
  assert.deepEqual(result.imageConfig, imageConfig)
})

test('deletes the candidate tag, falling back to the digest when the tag delete is refused', async () => {
  /** @type {{ method: string | undefined, path: string }[]} */
  const calls = []
  const client = new RegistryClient({
    async fetchImpl(url, init) {
      calls.push({ method: init?.method, path: new URL(url).pathname })
      if (init?.method === 'DELETE' && url.endsWith('/manifests/build-3')) {
        return response(404, '')
      }
      if (init?.method === 'DELETE' && url.endsWith(`/manifests/${DIGEST}`)) {
        return response(202, '')
      }
      throw new Error(`unexpected URL ${url}`)
    },
  })
  const result = await client.deleteCandidateTag({
    registry: 'registry.example.test',
    repository: 'team-a/api',
    tag: 'build-3',
    digest: DIGEST,
    username: 'builder',
    password: 'push-password',
  })
  assert.equal(result, 'digest')
  assert.deepEqual(
    calls.map((call) => call.path),
    ['/v2/team-a/api/manifests/build-3', `/v2/team-a/api/manifests/${DIGEST}`]
  )
  assert.deepEqual(
    calls.map((call) => call.method),
    ['DELETE', 'DELETE']
  )
})

test('a nested image index stops at the scan depth limit', async () => {
  const client = new RegistryClient({
    async fetchImpl(url) {
      if (url.includes('/manifests/')) {
        const childDigest = `sha256:${'e'.repeat(64)}`
        return response(
          200,
          JSON.stringify({
            schemaVersion: 2,
            mediaType: 'application/vnd.oci.image.index.v1+json',
            manifests: [{ digest: childDigest, platform: { os: 'linux', architecture: 'amd64' } }],
          })
        )
      }
      throw new Error(`unexpected URL ${url}`)
    },
  })
  await assert.rejects(
    () =>
      client.readImageConfiguration({
        registry: 'registry.example.test',
        repository: 'team-a/api',
        reference: 'build-6',
        username: 'builder',
        password: 'push-password',
      }),
    (error) => error instanceof RunnerError && error.code === 'BUILD_SECRET_SCAN_FAILED'
  )
})

test('registry status and malformed documents fail with a redacted scan error', async () => {
  const denied = new RegistryClient({
    async fetchImpl() {
      return response(403, `denied ${SECRET}`)
    },
  })
  await assert.rejects(
    () =>
      denied.readImageConfiguration({
        registry: 'registry.example.test',
        repository: 'team-a/api',
        reference: 'build-4',
        username: 'builder',
        password: 'push-password',
      }),
    (error) => {
      assert.ok(error instanceof RunnerError)
      assert.equal(error.code, 'BUILD_SECRET_SCAN_FAILED')
      assert.equal(error.message.includes(SECRET), false)
      assert.equal(error.message.includes('403'), true)
      return true
    }
  )

  const malformed = new RegistryClient({
    async fetchImpl(url) {
      if (url.endsWith('/manifests/build-5')) return response(200, 'not json')
      throw new Error(`unexpected URL ${url}`)
    },
  })
  await assert.rejects(
    () =>
      malformed.readImageConfiguration({
        registry: 'registry.example.test',
        repository: 'team-a/api',
        reference: 'build-5',
        username: 'builder',
        password: 'push-password',
      }),
    (error) => error instanceof RunnerError && error.code === 'BUILD_SECRET_SCAN_FAILED'
  )
})

function abortError() {
  const error = new Error('aborted')
  error.name = 'AbortError'
  return error
}

/**
 * A response whose body records whether it was cancelled, so a test can
 * prove an unconsumed body is released instead of leaking its connection.
 *
 * @param {string} body
 * @param {number} status
 * @param {Record<string, string>} [headers]
 */
function trackingResponse(body, status, headers = {}) {
  /** @type {{ cancelled: boolean }} */
  const state = { cancelled: false }
  const response = new Response(
    new ReadableStream({
      start(controller) {
        controller.enqueue(Buffer.from(body, 'utf8'))
      },
      cancel() {
        state.cancelled = true
      },
    }),
    { status, headers }
  )
  return { response, state }
}

test('the 401 challenge body and error bodies are cancelled, not leaked', async () => {
  const challenge = trackingResponse('', 401, {
    'www-authenticate':
      'Bearer realm="https://registry.example.test/token",service="registry",scope="repository:team-a/api:pull"',
  })
  let manifestAttempts = 0
  const client = new RegistryClient({
    async fetchImpl(url) {
      if (url.startsWith('https://registry.example.test/token?')) {
        return response(200, JSON.stringify({ token: 'registry-token' }))
      }
      if (url.endsWith('/manifests/build-1')) {
        manifestAttempts += 1
        if (manifestAttempts === 1) return challenge.response
        return response(
          200,
          JSON.stringify({
            schemaVersion: 2,
            mediaType: 'application/vnd.oci.image.manifest.v1+json',
            config: { digest: CONFIG_DIGEST, size: 100 },
          })
        )
      }
      throw new Error(`unexpected URL ${url}`)
    },
  })
  const result = await client.readManifest(
    {
      registry: 'registry.example.test',
      repository: 'team-a/api',
      reference: 'build-1',
      username: 'builder',
      password: 'push-password',
    },
    'build-1'
  )
  assert.equal(result.manifest.schemaVersion, 2)
  assert.equal(manifestAttempts, 2)
  assert.equal(challenge.state.cancelled, true)
})

test('non-200 manifest, configuration and delete bodies are cancelled', async () => {
  const manifestError = trackingResponse('denied', 500)
  const configError = trackingResponse('denied', 403)
  const denied = new RegistryClient({
    async fetchImpl(url) {
      if (url.endsWith('/manifests/build-2')) return manifestError.response
      throw new Error(`unexpected URL ${url}`)
    },
  })
  await assert.rejects(
    () =>
      denied.readImageConfiguration({
        registry: 'registry.example.test',
        repository: 'team-a/api',
        reference: 'build-2',
        username: 'builder',
        password: 'push-password',
      }),
    (error) => error instanceof RunnerError && error.code === 'BUILD_SECRET_SCAN_FAILED'
  )
  assert.equal(manifestError.state.cancelled, true)

  const badConfig = new RegistryClient({
    async fetchImpl(url) {
      if (url.endsWith('/manifests/build-3')) {
        return response(
          200,
          JSON.stringify({
            schemaVersion: 2,
            mediaType: 'application/vnd.oci.image.manifest.v1+json',
            config: { digest: CONFIG_DIGEST, size: 100 },
          })
        )
      }
      if (url.endsWith(`/blobs/${CONFIG_DIGEST}`)) return configError.response
      throw new Error(`unexpected URL ${url}`)
    },
  })
  await assert.rejects(
    () =>
      badConfig.readImageConfiguration({
        registry: 'registry.example.test',
        repository: 'team-a/api',
        reference: 'build-3',
        username: 'builder',
        password: 'push-password',
      }),
    (error) => error instanceof RunnerError && error.code === 'BUILD_SECRET_SCAN_FAILED'
  )
  assert.equal(configError.state.cancelled, true)

  const tagError = trackingResponse('', 404)
  const digestError = trackingResponse('', 500)
  const deletes = new RegistryClient({
    async fetchImpl(url) {
      if (url.endsWith('/manifests/build-4')) return tagError.response
      if (url.endsWith(`/manifests/${DIGEST}`)) return digestError.response
      throw new Error(`unexpected URL ${url}`)
    },
  })
  assert.equal(
    await deletes.deleteCandidateTag({
      registry: 'registry.example.test',
      repository: 'team-a/api',
      tag: 'build-4',
      digest: DIGEST,
      username: 'builder',
      password: 'push-password',
    }),
    null
  )
  assert.equal(tagError.state.cancelled, true)
  assert.equal(digestError.state.cancelled, true)
})

test('an oversized manifest without a Content-Length is cancelled at the cap', async () => {
  /** @type {{ cancelled: boolean }} */
  const state = { cancelled: false }
  const chunk = new Uint8Array(1024 * 1024)
  const client = new RegistryClient({
    async fetchImpl() {
      return new Response(
        new ReadableStream({
          start(controller) {
            for (let index = 0; index < 5; index += 1) controller.enqueue(chunk)
          },
          cancel() {
            state.cancelled = true
          },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      )
    },
  })
  await assert.rejects(
    () =>
      client.readImageConfiguration({
        registry: 'registry.example.test',
        repository: 'team-a/api',
        reference: 'build-5',
        username: 'builder',
        password: 'push-password',
      }),
    (error) =>
      error instanceof RunnerError &&
      error.code === 'BUILD_SECRET_SCAN_FAILED' &&
      error.message.includes('exceeds the scan size limit')
  )
  assert.equal(state.cancelled, true)
})

test('an oversized token response is bounded before it is buffered', async () => {
  const chunk = new Uint8Array(1024 * 1024)
  const client = new RegistryClient({
    async fetchImpl() {
      return new Response(
        new ReadableStream({
          start(controller) {
            for (let index = 0; index < 5; index += 1) controller.enqueue(chunk)
          },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      )
    },
  })
  await assert.rejects(
    () =>
      client.requestToken(
        { realm: 'https://registry.example.test/token', service: null, scope: null },
        'repository:team-a/api:pull',
        {
          registry: 'registry.example.test',
          repository: 'team-a/api',
          reference: 'build-5',
          username: 'builder',
          password: 'push-password',
        }
      ),
    (error) =>
      error instanceof RunnerError &&
      error.code === 'BUILD_SECRET_SCAN_FAILED' &&
      error.message.includes('exceeds the scan size limit')
  )
})

test('a registry that stalls the headers or the body times out', { timeout: 5_000 }, async () => {
  const stalledHeaders = new RegistryClient({
    timeoutMs: 40,
    fetchImpl: (_url, init = {}) =>
      new Promise((_resolve, reject) => {
        init.signal?.addEventListener('abort', () => reject(abortError()))
      }),
  })
  await assert.rejects(
    () =>
      stalledHeaders.readManifest(
        {
          registry: 'registry.example.test',
          repository: 'team-a/api',
          reference: 'build-6',
          username: 'builder',
          password: 'push-password',
        },
        'build-6'
      ),
    (error) =>
      error instanceof RunnerError &&
      error.code === 'BUILD_SECRET_SCAN_FAILED' &&
      error.message.includes('timed out')
  )

  const stalledBody = new RegistryClient({
    timeoutMs: 40,
    async fetchImpl(_url, init = {}) {
      return new Response(
        new ReadableStream({
          start(controller) {
            init.signal?.addEventListener('abort', () => controller.error(abortError()))
          },
        }),
        { status: 200 }
      )
    },
  })
  await assert.rejects(
    () =>
      stalledBody.readManifest(
        {
          registry: 'registry.example.test',
          repository: 'team-a/api',
          reference: 'build-7',
          username: 'builder',
          password: 'push-password',
        },
        'build-7'
      ),
    (error) =>
      error instanceof RunnerError &&
      error.code === 'BUILD_SECRET_SCAN_FAILED' &&
      error.message.includes('timed out')
  )
})

test('a caller abort is not reported as a registry timeout', { timeout: 5_000 }, async () => {
  const controller = new AbortController()
  controller.abort()
  const client = new RegistryClient({
    timeoutMs: 5_000,
    fetchImpl: (_url, init = {}) =>
      new Promise((_resolve, reject) => {
        const abort = () => reject(abortError())
        if (init.signal?.aborted) return abort()
        init.signal?.addEventListener('abort', abort)
      }),
  })
  await assert.rejects(
    () =>
      client.readManifest(
        {
          registry: 'registry.example.test',
          repository: 'team-a/api',
          reference: 'build-8',
          username: 'builder',
          password: 'push-password',
          signal: controller.signal,
        },
        'build-8'
      ),
    (error) =>
      error instanceof Error && !(error instanceof RunnerError) && error.name === 'AbortError'
  )
})

test('trustRegistryCa adds every PEM certificate on top of the default trust', async () => {
  const { trustRegistryCa } = await import('../lib/registryClient.mjs')
  const pem = (/** @type {string} */ n) =>
    `-----BEGIN CERTIFICATE-----\nMII${n}\n-----END CERTIFICATE-----`
  /** @type {string[] | null} */
  let installed = null
  const tls = {
    getCACertificates: (/** @type {string} */ kind) => {
      assert.equal(kind, 'default')
      return ['system-root']
    },
    setDefaultCACertificates: (/** @type {string[]} */ certs) => {
      installed = certs
    },
  }
  const added = trustRegistryCa('/etc/ca.pem', {
    readFile: () => `# lane CA\n${pem('A')}\n${pem('B')}\n`,
    tls,
  })
  assert.equal(added, 2)
  assert.deepEqual(installed, ['system-root', pem('A'), pem('B')])

  assert.throws(
    () => trustRegistryCa('/etc/ca.pem', { readFile: () => 'not a certificate', tls }),
    /contains no PEM certificate/
  )
  assert.throws(
    () => trustRegistryCa('/etc/ca.pem', { readFile: () => pem('A'), tls: {} }),
    /tls\.setDefaultCACertificates/
  )
})
