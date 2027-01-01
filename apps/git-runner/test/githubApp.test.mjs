import test from 'node:test'
import assert from 'node:assert/strict'
import { createVerify, generateKeyPairSync } from 'node:crypto'
import { createGitHubAppJwt, GitHubAppClient } from '../lib/githubApp.mjs'
import { jsonResponse, testCommitSha, testInstallationToken } from './helpers.mjs'

function rsaFixture() {
  return generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  })
}

/** @param {string} part */
function decodeJwtPart(part) {
  return JSON.parse(Buffer.from(part, 'base64url').toString('utf8'))
}

test('GitHub App JWT uses RS256, backdated iat, bounded exp, and a valid signature', () => {
  const { privateKey, publicKey } = rsaFixture()
  const now = 1_700_000_000_000
  const jwt = createGitHubAppJwt({ appId: '12345', privateKey, now: () => now })
  const [headerPart, payloadPart, signaturePart] = jwt.split('.')
  assert.ok(headerPart && payloadPart && signaturePart)
  assert.deepEqual(decodeJwtPart(headerPart), { alg: 'RS256', typ: 'JWT' })
  assert.deepEqual(decodeJwtPart(payloadPart), {
    iss: '12345',
    iat: Math.floor(now / 1000) - 60,
    exp: Math.floor(now / 1000) + 540,
  })
  const verifier = createVerify('RSA-SHA256')
  verifier.update(`${headerPart}.${payloadPart}`)
  verifier.end()
  assert.equal(
    verifier.verify(publicKey, Buffer.from(signaturePart, 'base64url')),
    true,
    'JWT signature must verify with the app public key'
  )
})

test('installation token exchange sends a bearer JWT and returns memory-only token data', async () => {
  const { privateKey, publicKey } = rsaFixture()
  /** @type {{ url: string, init: Record<string, unknown> }[]} */
  const calls = []
  const client = new GitHubAppClient({
    appId: '12345',
    privateKey,
    apiBaseUrl: 'https://github-api.test',
    now: () => 1_700_000_000_000,
    fetchImpl: async (url, init) => {
      calls.push({ url: String(url), init: /** @type {Record<string, unknown>} */ (init) })
      return jsonResponse(201, {
        token: testInstallationToken,
        expires_at: '2024-01-01T00:10:00Z',
      })
    },
  })
  const first = await client.createInstallationToken('123456')
  assert.deepEqual(first, { token: testInstallationToken, expiresAt: '2024-01-01T00:10:00Z' })
  assert.equal(calls.length, 1)
  assert.equal(calls[0]?.url, 'https://github-api.test/app/installations/123456/access_tokens')
  assert.equal(calls[0]?.init.method, 'POST')
  const headers = /** @type {Record<string, string>} */ (calls[0]?.init.headers)
  assert.equal(headers['x-github-api-version'], '2022-11-28')
  const authorization = headers.authorization
  assert.match(authorization, /^Bearer eyJ/)
  const jwt = authorization.slice('Bearer '.length)
  const [headerPart, payloadPart, signaturePart] = jwt.split('.')
  assert.equal(decodeJwtPart(payloadPart).iss, '12345')
  const verifier = createVerify('RSA-SHA256')
  verifier.update(`${headerPart}.${payloadPart}`)
  verifier.end()
  assert.equal(verifier.verify(publicKey, Buffer.from(signaturePart, 'base64url')), true)

  await client.createInstallationToken('123456')
  assert.equal(calls.length, 2, 'tokens are not cached beyond the caller memory lifetime')
})

test('GitHub API failures do not copy response bodies or token material into errors', async () => {
  const { privateKey } = rsaFixture()
  const sensitive = 'ghs_response_secret_1234567890abcdef'
  const client = new GitHubAppClient({
    appId: '12345',
    privateKey,
    apiBaseUrl: 'https://github-api.test',
    fetchImpl: async () =>
      jsonResponse(403, { message: `bad token ${sensitive}`, token: sensitive }),
  })
  try {
    await client.createInstallationToken('123456')
    assert.fail('expected token exchange failure')
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    assert.match(message, /HTTP 403/)
    assert.equal(message.includes(sensitive), false)
  }
})

test('commit status API uses installation token and constrained status payload', async () => {
  const { privateKey } = rsaFixture()
  /** @type {{ url: string, init: Record<string, unknown> }[]} */
  const calls = []
  const client = new GitHubAppClient({
    appId: '12345',
    privateKey,
    apiBaseUrl: 'https://github-api.test',
    fetchImpl: async (url, init) => {
      calls.push({ url: String(url), init: /** @type {Record<string, unknown>} */ (init) })
      return jsonResponse(201, { id: 1 })
    },
  })
  await client.createCommitStatus({
    token: testInstallationToken,
    owner: 'octo-org',
    repo: 'worker-repo',
    sha: testCommitSha,
    state: 'pending',
    context: 'openflare/git-deploy',
    description: 'deployment started',
    targetUrl: 'https://console.example.test/workers/demo-worker',
  })
  assert.equal(
    calls[0]?.url,
    `https://github-api.test/repos/octo-org/worker-repo/statuses/${testCommitSha}`
  )
  const headers = /** @type {Record<string, string>} */ (calls[0]?.init.headers)
  assert.equal(headers.authorization, `Bearer ${testInstallationToken}`)
  assert.deepEqual(JSON.parse(String(calls[0]?.init.body)), {
    state: 'pending',
    context: 'openflare/git-deploy',
    description: 'deployment started',
    target_url: 'https://console.example.test/workers/demo-worker',
  })
})

test('token-only GitHub client delivers commit statuses but cannot sign App requests', async () => {
  /** @type {{ url: string, init: Record<string, unknown> }[]} */
  const calls = []
  const client = new GitHubAppClient({
    appId: null,
    privateKey: null,
    apiBaseUrl: 'https://github-api.test',
    fetchImpl: async (url, init) => {
      calls.push({ url: String(url), init: /** @type {Record<string, unknown>} */ (init) })
      return jsonResponse(201, { id: 1 })
    },
  })
  await client.createCommitStatus({
    token: testInstallationToken,
    owner: 'octo-org',
    repo: 'worker-repo',
    sha: testCommitSha,
    state: 'success',
    context: 'openflare/git-deploy',
    description: 'deployment succeeded',
    targetUrl: null,
  })
  assert.equal(calls.length, 1)
  const headers = /** @type {Record<string, string>} */ (calls[0]?.init.headers)
  assert.equal(headers.authorization, `Bearer ${testInstallationToken}`)

  await assert.rejects(
    client.createInstallationToken('123456'),
    (error) =>
      /** @type {{ code?: string }} */ (error).code === 'GITHUB_APP_CREDENTIALS_UNAVAILABLE'
  )
  await assert.rejects(
    client.listInstallations(1),
    (error) =>
      /** @type {{ code?: string }} */ (error).code === 'GITHUB_APP_CREDENTIALS_UNAVAILABLE'
  )
  await assert.rejects(
    client.catalog('123456', 1, null),
    (error) =>
      /** @type {{ code?: string }} */ (error).code === 'GITHUB_APP_CREDENTIALS_UNAVAILABLE'
  )
  assert.equal(calls.length, 1, 'signing paths fail before any request is sent')
})

test('GitHub client requires App id and private key together', () => {
  const { privateKey } = rsaFixture()
  assert.throws(
    () => new GitHubAppClient({ appId: '12345', privateKey: null }),
    /must be set together/
  )
  assert.throws(() => new GitHubAppClient({ appId: null, privateKey }), /must be set together/)
})

test('catalog caller cancellation stops the sequential token and repository chain', async () => {
  const { privateKey } = rsaFixture()
  /** @type {string[]} */
  const calls = []
  const client = new GitHubAppClient({
    appId: '12345',
    privateKey,
    apiBaseUrl: 'https://github-api.test',
    fetchImpl: async (url) => {
      calls.push(String(url))
      if (String(url).includes('/access_tokens')) {
        return jsonResponse(201, {
          token: testInstallationToken,
          expires_at: '2024-01-01T00:10:00Z',
        })
      }
      return jsonResponse(200, { repositories: [] })
    },
  })
  const controller = new AbortController()
  controller.abort()
  await assert.rejects(
    client.catalog('123456', 1, null, controller.signal),
    /GitHub request canceled/
  )
  assert.equal(calls.length, 0, 'no token or repository request starts after cancellation')
})

test('catalog repositories carry the last push time, falling back to updated_at or null', async () => {
  const { privateKey } = rsaFixture()
  const client = new GitHubAppClient({
    appId: '12345',
    privateKey,
    apiBaseUrl: 'https://github-api.test',
    fetchImpl: async (url) => {
      if (String(url).includes('/access_tokens')) {
        return jsonResponse(201, {
          token: testInstallationToken,
          expires_at: '2024-01-01T00:10:00Z',
        })
      }
      /** @param {number} id @param {Record<string, unknown>} extra */
      const repo = (id, extra) => ({
        id,
        name: 'repo-' + id,
        owner: { login: 'acme' },
        default_branch: 'main',
        ...extra,
      })
      return jsonResponse(200, {
        repositories: [
          repo(1, { pushed_at: '2026-12-01T10:00:00Z', updated_at: '2026-01-01T00:00:00Z' }),
          repo(2, { updated_at: '2026-11-01T00:00:00Z' }),
          repo(3, { pushed_at: 'not a date' }),
          repo(4, {}),
        ],
      })
    },
  })
  const result = await client.catalog('123456', 1, null)
  assert.deepEqual(
    (result.repositories ?? []).map((repo) => [repo.name, repo.pushedAt]),
    [
      ['acme/repo-1', '2026-12-01T10:00:00Z'],
      ['acme/repo-2', '2026-11-01T00:00:00Z'],
      ['acme/repo-3', null],
      ['acme/repo-4', null],
    ]
  )
})

test('catalog caller cancellation aborts the in-flight fetch transport', async () => {
  const { privateKey } = rsaFixture()
  let transportAbortObserved = false
  const client = new GitHubAppClient({
    appId: '12345',
    privateKey,
    apiBaseUrl: 'https://github-api.test',
    fetchImpl: async (_url, init) =>
      await new Promise((resolve, reject) => {
        const fallback = setTimeout(
          () =>
            resolve(
              jsonResponse(201, {
                token: testInstallationToken,
                expires_at: '2024-01-01T00:10:00Z',
              })
            ),
          100
        )
        init?.signal?.addEventListener(
          'abort',
          () => {
            transportAbortObserved = true
            clearTimeout(fallback)
            reject(new Error('fetch transport aborted'))
          },
          { once: true }
        )
      }),
  })
  const controller = new AbortController()
  setTimeout(() => controller.abort(), 5)
  await assert.rejects(
    client.createInstallationToken('123456', undefined, controller.signal),
    /GitHub request canceled/
  )
  assert.equal(transportAbortObserved, true)
})

test('GitHub timeout also bounds a response body that never finishes', async () => {
  const { privateKey } = rsaFixture()
  const client = new GitHubAppClient({
    appId: '12345',
    privateKey,
    apiBaseUrl: 'https://github-api.test',
    timeoutMs: 5,
    fetchImpl: async (_url, init) => {
      const response = new Response(
        new ReadableStream({
          start(controller) {
            init?.signal?.addEventListener('abort', () => controller.error(new Error('aborted')))
          },
        }),
        { status: 201 }
      )
      return response
    },
  })
  await assert.rejects(() => client.createInstallationToken('123456'), /GitHub request timed out/)
})
