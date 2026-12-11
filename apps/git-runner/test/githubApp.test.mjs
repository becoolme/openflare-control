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

test('app info reads the configured App slug with the App JWT', async () => {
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
      return jsonResponse(200, { id: 12345, slug: 'openflare-test-app' })
    },
  })
  assert.deepEqual(await client.appInfo(), { id: '12345', slug: 'openflare-test-app' })
  assert.equal(calls[0]?.url, 'https://github-api.test/app')
  const headers = /** @type {Record<string, string>} */ (calls[0]?.init.headers)
  const jwt = headers.authorization.replace(/^Bearer /, '')
  const [, payloadPart, signaturePart] = jwt.split('.')
  assert.equal(decodeJwtPart(payloadPart).iss, '12345')
  const verifier = createVerify('RSA-SHA256')
  verifier.update(jwt.slice(0, jwt.lastIndexOf('.')))
  verifier.end()
  assert.equal(verifier.verify(publicKey, Buffer.from(signaturePart, 'base64url')), true)
})

test('app info rejects a response for another App or with an unsafe slug', async () => {
  const { privateKey } = rsaFixture()
  for (const payload of [
    { id: 999, slug: 'openflare-test-app' },
    { id: 12345, slug: '../escape' },
    { id: 12345, slug: 'UPPER' },
    { id: 12345 },
  ]) {
    const client = new GitHubAppClient({
      appId: '12345',
      privateKey,
      apiBaseUrl: 'https://github-api.test',
      fetchImpl: async () => jsonResponse(200, payload),
    })
    await assert.rejects(() => client.appInfo(), /Invalid GitHub App response/)
  }
})

test('installation lookup confirms the App and reads the account from GitHub', async () => {
  const { privateKey } = rsaFixture()
  /** @type {{ url: string, init: Record<string, unknown> }[]} */
  const calls = []
  const client = new GitHubAppClient({
    appId: '12345',
    privateKey,
    apiBaseUrl: 'https://github-api.test',
    fetchImpl: async (url, init) => {
      calls.push({ url: String(url), init: /** @type {Record<string, unknown>} */ (init) })
      return jsonResponse(200, {
        id: 98765,
        app_id: 12345,
        account: { login: 'openflare-org', type: 'Organization' },
        suspended_at: null,
      })
    },
  })
  assert.deepEqual(await client.installation('98765'), {
    installationId: '98765',
    appId: '12345',
    accountLogin: 'openflare-org',
    accountType: 'Organization',
    status: 'ACTIVE',
  })
  assert.equal(calls[0]?.url, 'https://github-api.test/app/installations/98765')
})

test('installation lookup rejects another App and accepts a suspended installation', async () => {
  const { privateKey } = rsaFixture()
  /** @param {unknown} payload */
  const make = (payload) =>
    new GitHubAppClient({
      appId: '12345',
      privateKey,
      apiBaseUrl: 'https://github-api.test',
      fetchImpl: async () => jsonResponse(200, payload),
    })
  await assert.rejects(
    () =>
      make({
        id: 98765,
        app_id: 999,
        account: { login: 'openflare-org', type: 'Organization' },
      }).installation('98765'),
    /Invalid GitHub installation/
  )
  assert.equal(
    (
      await make({
        id: 98765,
        app_id: 12345,
        account: { login: 'openflare-org', type: 'User' },
        suspended_at: '2026-12-01T00:00:00Z',
      }).installation('98765')
    ).status,
    'SUSPENDED'
  )
  await assert.rejects(() => make({}).installation('../escape'), /installation id is invalid/)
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
