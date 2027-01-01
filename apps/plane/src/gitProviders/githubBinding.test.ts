import { describe, expect, it } from 'vitest'
import { assertGitHubRepositoryBinding } from './githubBinding.js'
import { TEST_GITHUB_PRIVATE_KEY } from './githubBindingTesting.js'
import type { CompareFetch } from './compare.js'

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

interface Call {
  url: string
  method: string
  headers: Record<string, string>
}

function fakeFetch(handler: (call: Call) => Response | Promise<Response>): {
  fetch: CompareFetch
  calls: Call[]
} {
  const calls: Call[] = []
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const call: Call = {
      url: String(input),
      method: init?.method ?? 'GET',
      headers: Object.fromEntries(new Headers(init?.headers).entries()),
    }
    calls.push(call)
    return handler(call)
  }) as CompareFetch
  return { fetch: fetchImpl, calls }
}

const input = {
  owner: 'acme',
  name: 'site',
  branch: 'feature/login',
  appId: '123',
  privateKey: TEST_GITHUB_PRIVATE_KEY,
  installationId: '7',
  apiBaseUrl: 'https://github.test',
}

const tokenResponse = () => jsonResponse({ token: 'installation-token' })

describe('GitHub bind-time repository check', () => {
  it('mints an installation token and checks the repository before the branch', async () => {
    const { fetch, calls } = fakeFetch((call) => {
      if (call.url.endsWith('/access_tokens')) return tokenResponse()
      return jsonResponse({})
    })
    await expect(assertGitHubRepositoryBinding(input, { fetchImpl: fetch })).resolves.toBeNull()
    expect(calls.map((call) => [call.method, call.url])).toEqual([
      ['POST', 'https://github.test/app/installations/7/access_tokens'],
      ['GET', 'https://github.test/repos/acme/site'],
      ['GET', 'https://github.test/repos/acme/site/branches/feature%2Flogin'],
    ])
    expect(calls[0]?.headers.authorization).toMatch(/^Bearer [^.]+\.[^.]+\.[^.]+$/)
    for (const call of calls.slice(1)) {
      expect(call.headers.authorization).toBe('Bearer installation-token')
      expect(call.headers['x-github-api-version']).toBe('2022-11-28')
    }
  })

  it('returns the branch head commit SHA from the branch payload', async () => {
    const sha = '0123456789abcdef0123456789abcdef01234567'
    const { fetch } = fakeFetch((call) => {
      if (call.url.endsWith('/access_tokens')) return tokenResponse()
      if (call.url.includes('/branches/')) return jsonResponse({ commit: { sha } })
      return jsonResponse({})
    })
    await expect(assertGitHubRepositoryBinding(input, { fetchImpl: fetch })).resolves.toBe(sha)

    const malformed = fakeFetch((call) => {
      if (call.url.endsWith('/access_tokens')) return tokenResponse()
      if (call.url.includes('/branches/')) return jsonResponse({ commit: { sha: 'not-a-sha' } })
      return jsonResponse({})
    })
    await expect(
      assertGitHubRepositoryBinding(input, { fetchImpl: malformed.fetch })
    ).resolves.toBeNull()
  })

  it('reports a repository outside the installation grant as not found', async () => {
    const { fetch } = fakeFetch((call) =>
      call.url.endsWith('/access_tokens') ? tokenResponse() : jsonResponse({}, 404)
    )
    await expect(assertGitHubRepositoryBinding(input, { fetchImpl: fetch })).rejects.toMatchObject({
      status: 404,
      errorCode: 'OF_GIT_REPOSITORY_NOT_FOUND',
    })
  })

  it('reports a missing branch separately from a missing repository', async () => {
    const { fetch } = fakeFetch((call) => {
      if (call.url.endsWith('/access_tokens')) return tokenResponse()
      if (call.url.endsWith('/branches/feature%2Flogin')) return jsonResponse({}, 404)
      return jsonResponse({})
    })
    await expect(assertGitHubRepositoryBinding(input, { fetchImpl: fetch })).rejects.toMatchObject({
      status: 404,
      errorCode: 'OF_GIT_BRANCH_NOT_FOUND',
    })
  })

  it('reports an unreadable repository as forbidden', async () => {
    const { fetch } = fakeFetch((call) =>
      call.url.endsWith('/access_tokens') ? tokenResponse() : jsonResponse({}, 403)
    )
    await expect(assertGitHubRepositoryBinding(input, { fetchImpl: fetch })).rejects.toMatchObject({
      status: 403,
      errorCode: 'OF_GITHUB_REPOSITORY_FORBIDDEN',
    })
  })

  it('fails clearly when the installation token cannot be minted', async () => {
    const { fetch } = fakeFetch(() => jsonResponse({ message: 'bad credentials' }, 401))
    await expect(assertGitHubRepositoryBinding(input, { fetchImpl: fetch })).rejects.toMatchObject({
      status: 502,
      errorCode: 'OF_GITHUB_INSTALLATION_TOKEN_FAILED',
    })
  })

  it('fails clearly when the GitHub API is unreachable', async () => {
    const fetch = (async (input: RequestInfo | URL) => {
      if (String(input).endsWith('/access_tokens')) return tokenResponse()
      throw new TypeError('fetch failed')
    }) as CompareFetch
    await expect(assertGitHubRepositoryBinding(input, { fetchImpl: fetch })).rejects.toMatchObject({
      status: 502,
      errorCode: 'OF_GITHUB_API_UNAVAILABLE',
    })
  })

  it('reports API rate limiting', async () => {
    const { fetch } = fakeFetch((call) =>
      call.url.endsWith('/access_tokens') ? tokenResponse() : jsonResponse({}, 429)
    )
    await expect(assertGitHubRepositoryBinding(input, { fetchImpl: fetch })).rejects.toMatchObject({
      status: 429,
      errorCode: 'OF_GITHUB_RATE_LIMITED',
    })
  })
})
