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
