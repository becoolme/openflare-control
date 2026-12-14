import test from 'node:test'
import assert from 'node:assert/strict'
import { createHmac } from 'node:crypto'
import { GitHubApiError } from 'openflare-runner-core'
import { createCatalogServer } from '../lib/catalogServer.mjs'
import { memoryLogger, testToken } from './helpers.mjs'

function authorization() {
  const digest = createHmac('sha256', testToken).update('openflare/git-catalog/v1').digest('hex')
  return `Bearer ${digest}`
}

/**
 * @param {import('node:test').TestContext} t
 * @param {Record<string, unknown>} github
 * @param {{ logger?: { warn(message: string): void }, deadlineMs?: number }} [options]
 */
async function listenCatalog(t, github, options = {}) {
  const server = createCatalogServer(/** @type {never} */ (github), testToken, options)
  await new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(undefined)))
  t.after(
    () =>
      new Promise((resolve) => {
        server.close(() => resolve(undefined))
      })
  )
  const address = server.address()
  assert.ok(address)
  return `http://127.0.0.1:${address.port}/catalog`
}

test('catalog overall deadline aborts the in-flight GitHub chain', async (t) => {
  /** @type {AbortSignal | undefined} */
  let observedSignal
  const github = {
    appId: '12345',
    async listInstallations() {
      return { installations: [], nextPage: null }
    },
    /**
     * @param {string} _installation
     * @param {number} _page
     * @param {number | null} _repo
     * @param {AbortSignal} [signal]
     */
    async catalog(_installation, _page, _repo, signal) {
      observedSignal = signal
      return await new Promise((resolve, reject) => {
        const fallback = setTimeout(() => resolve({ repositories: [], nextPage: null }), 250)
        signal?.addEventListener(
          'abort',
          () => {
            clearTimeout(fallback)
            reject(new Error('aborted'))
          },
          { once: true }
        )
      })
    },
  }
  const url = await listenCatalog(t, github, { deadlineMs: 10 })
  const response = await fetch(`${url}?appId=12345&installationId=123456`, {
    headers: { authorization: authorization() },
  })
  assert.equal(response.status, 502)
  assert.equal(observedSignal?.aborted, true)
})

test('client disconnect aborts in-flight catalog work', async (t) => {
  /** @type {AbortSignal | undefined} */
  let observedSignal
  /** @type {() => void} */
  let markAbortSeen = () => {}
  const abortSeen = new Promise((resolve) => {
    markAbortSeen = () => resolve(undefined)
  })
  /** @type {() => void} */
  let markEntered = () => {}
  const entered = new Promise((resolve) => {
    markEntered = () => resolve(undefined)
  })
  const github = {
    appId: '12345',
    async listInstallations() {
      return { installations: [], nextPage: null }
    },
    /**
     * @param {string} _installation
     * @param {number} _page
     * @param {number | null} _repo
     * @param {AbortSignal} [signal]
     */
    async catalog(_installation, _page, _repo, signal) {
      observedSignal = signal
      markEntered()
      return await new Promise((resolve) => {
        const fallback = setTimeout(() => resolve({ repositories: [], nextPage: null }), 150)
        signal?.addEventListener(
          'abort',
          () => {
            markAbortSeen()
            clearTimeout(fallback)
            resolve({ repositories: [], nextPage: null })
          },
          { once: true }
        )
      })
    },
  }
  const url = await listenCatalog(t, github, { deadlineMs: 1000 })
  const client = new AbortController()
  const request = fetch(`${url}?appId=12345&installationId=123456`, {
    headers: { authorization: authorization() },
    signal: client.signal,
  })
  await entered
  client.abort()
  await assert.rejects(request)
  const sawAbort = await Promise.race([
    abortSeen.then(() => true),
    new Promise((resolve) => setTimeout(() => resolve(false), 250)),
  ])
  assert.equal(sawAbort, true)
  assert.equal(observedSignal?.aborted, true)
})

test('catalog rate-limit and server failures are logged with concise typed detail', async (t) => {
  for (const scenario of [
    {
      name: 'rate limit',
      error: new GitHubApiError(
        'GITHUB_CATALOG_FAILED',
        429,
        'GitHub request rejected with HTTP 429'
      ),
      response: 429,
      logStatus: 'status=429',
      logDetail: /HTTP 429/,
    },
    {
      name: 'network failure',
      error: new GitHubApiError('GITHUB_CATALOG_FAILED', 0, 'GitHub request failed'),
      response: 502,
      logStatus: 'status=0 response=502',
      logDetail: /GitHub request failed/,
    },
  ]) {
    const logger = memoryLogger()
    const github = {
      appId: '12345',
      async listInstallations() {
        return { installations: [], nextPage: null }
      },
      async catalog() {
        throw scenario.error
      },
    }
    const url = await listenCatalog(t, github, { logger })
    const response = await fetch(`${url}?appId=12345&installationId=123456`, {
      headers: { authorization: authorization() },
    })
    assert.equal(response.status, scenario.response, scenario.name)
    assert.equal(logger.entries.length, 1, scenario.name)
    assert.equal(logger.entries[0]?.level, 'warn', scenario.name)
    assert.match(logger.entries[0]?.message ?? '', new RegExp(scenario.logStatus))
    assert.match(logger.entries[0]?.message ?? '', /code=GITHUB_CATALOG_FAILED/)
    assert.match(logger.entries[0]?.message ?? '', scenario.logDetail)
  }
})

test('installation listing receives the request cancellation signal', async (t) => {
  /** @type {AbortSignal | undefined} */
  let observedSignal
  const github = {
    appId: '12345',
    /**
     * @param {number} _page
     * @param {AbortSignal} [signal]
     */
    async listInstallations(_page, signal) {
      observedSignal = signal
      return { installations: [], nextPage: null }
    },
    async catalog() {
      return { repositories: [], nextPage: null }
    },
  }
  const url = await listenCatalog(t, github)
  const response = await fetch(`${url}?scope=installations&page=1`, {
    headers: { authorization: authorization() },
  })
  assert.equal(response.status, 200)
  assert.deepEqual(await response.json(), { installations: [], nextPage: null })
  assert.equal(observedSignal?.aborted, false)
})
