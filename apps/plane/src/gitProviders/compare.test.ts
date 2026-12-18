import { generateKeyPairSync } from 'node:crypto'
import { describe, expect, it, vi } from 'vitest'
import {
  createGitHubAppJwt,
  createPinnedForgeFetch,
  fetchGiteaCompare,
  fetchGitHubCompare,
  fetchGitLabCompare,
  type CompareFetch,
} from './compare.js'

const sha = (c: string) => c.repeat(40)

const { privateKey } = generateKeyPairSync('rsa', {
  modulusLength: 2048,
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  publicKeyEncoding: { type: 'spki', format: 'pem' },
})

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
  body: string | null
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
      body: typeof init?.body === 'string' ? init.body : null,
    }
    calls.push(call)
    return handler(call)
  }) as CompareFetch
  return { fetch: fetchImpl, calls }
}

describe('GitHub compare fallback', () => {
  it('mints an installation token and includes both sides of a rename', async () => {
    const { fetch, calls } = fakeFetch((call) => {
      if (call.url.endsWith('/access_tokens')) return jsonResponse({ token: 'installation-token' })
      return jsonResponse({
        files: [
          { filename: 'apps/web/new.ts', previous_filename: 'apps/web/old.ts', status: 'renamed' },
          { filename: 'apps/api/a.ts', status: 'modified' },
        ],
      })
    })
    const result = await fetchGitHubCompare(
      {
        owner: 'acme',
        name: 'site',
        base: sha('a'),
        head: sha('b'),
        appId: '123',
        privateKey,
        installationId: '7',
        apiBaseUrl: 'https://github.test',
      },
      { fetchImpl: fetch }
    )
    expect(result).toEqual({
      files: ['apps/web/new.ts', 'apps/web/old.ts', 'apps/api/a.ts'],
      incomplete: false,
    })
    expect(calls[0]).toMatchObject({
      url: 'https://github.test/app/installations/7/access_tokens',
      method: 'POST',
    })
    expect(calls[0]?.headers.authorization).toMatch(/^Bearer [^.]+\.[^.]+\.[^.]+$/)
    expect(calls[1]).toMatchObject({
      url: `https://github.test/repos/acme/site/compare/${sha('a')}...${sha('b')}`,
      method: 'GET',
    })
    expect(calls[1]?.headers.authorization).toBe('Bearer installation-token')
  })

  it('returns null when the token exchange or compare fails', async () => {
    const denied = fakeFetch(() => jsonResponse({ message: 'denied' }, 403))
    await expect(
      fetchGitHubCompare(
        {
          owner: 'acme',
          name: 'site',
          base: sha('a'),
          head: sha('b'),
          appId: '123',
          privateKey,
          installationId: '7',
          apiBaseUrl: 'https://github.test',
        },
        { fetchImpl: denied.fetch }
      )
    ).resolves.toBeNull()

    const noFiles = fakeFetch((call) =>
      call.url.endsWith('/access_tokens')
        ? jsonResponse({ token: 't' })
        : jsonResponse({ message: 'no files' })
    )
    await expect(
      fetchGitHubCompare(
        {
          owner: 'acme',
          name: 'site',
          base: sha('a'),
          head: sha('b'),
          appId: '123',
          privateKey,
          installationId: '7',
          apiBaseUrl: 'https://github.test',
        },
        { fetchImpl: noFiles.fetch }
      )
    ).resolves.toBeNull()
  })

  it('creates a bounded RS256 app JWT', () => {
    const jwt = createGitHubAppJwt('123', privateKey, () => 1_700_000_000_000)
    const [header, payload] = jwt.split('.')
    expect(JSON.parse(Buffer.from(header!, 'base64url').toString())).toEqual({
      alg: 'RS256',
      typ: 'JWT',
    })
    expect(JSON.parse(Buffer.from(payload!, 'base64url').toString())).toEqual({
      iss: '123',
      iat: 1_699_999_940,
      exp: 1_700_000_540,
    })
  })
})

describe('GitLab compare fallback', () => {
  it('sends the private token and includes old and new paths', async () => {
    const { fetch, calls } = fakeFetch(() =>
      jsonResponse({
        diffs: [
          { old_path: 'apps/api/old.ts', new_path: 'apps/api/new.ts', renamed_file: true },
          { old_path: 'apps/api/a.ts', new_path: 'apps/api/a.ts', new_file: false },
        ],
      })
    )
    const result = await fetchGitLabCompare(
      {
        baseUrl: 'https://gitlab.test',
        token: 'gl-token',
        owner: 'acme/platform',
        name: 'site',
        base: sha('a'),
        head: sha('b'),
      },
      { fetchImpl: fetch }
    )
    expect(result).toEqual({
      files: ['apps/api/old.ts', 'apps/api/new.ts', 'apps/api/a.ts'],
      incomplete: false,
    })
    expect(calls[0]?.url).toBe(
      `https://gitlab.test/api/v4/projects/${encodeURIComponent('acme/platform/site')}` +
        `/repository/compare?from=${sha('a')}&to=${sha('b')}`
    )
    expect(calls[0]?.headers['private-token']).toBe('gl-token')
  })

  it('marks a timed-out compare incomplete', async () => {
    const { fetch } = fakeFetch(() => jsonResponse({ diffs: [], compare_timeout: true }))
    await expect(
      fetchGitLabCompare(
        {
          baseUrl: 'https://gitlab.test',
          token: 't',
          owner: 'acme',
          name: 'site',
          base: sha('a'),
          head: sha('b'),
        },
        { fetchImpl: fetch }
      )
    ).resolves.toEqual({ files: [], incomplete: true })
  })
})

describe('Gitea compare fallback', () => {
  it('sends the token and includes both sides of a rename', async () => {
    const { fetch, calls } = fakeFetch(() =>
      jsonResponse({
        files: [
          { filename: 'svc/new.ts', previous_filename: 'svc/old.ts', status: 'renamed' },
          { filename: 'svc/a.ts', status: 'modified' },
        ],
      })
    )
    const result = await fetchGiteaCompare(
      {
        baseUrl: 'https://gitea.test',
        token: 'gitea-token',
        owner: 'acme',
        name: 'site',
        base: sha('a'),
        head: sha('b'),
      },
      { fetchImpl: fetch }
    )
    expect(result).toEqual({
      files: ['svc/new.ts', 'svc/old.ts', 'svc/a.ts'],
      incomplete: false,
    })
    expect(calls[0]?.url).toBe(
      `https://gitea.test/api/v1/repos/acme/site/compare/${sha('a')}...${sha('b')}`
    )
    expect(calls[0]?.headers.authorization).toBe('token gitea-token')
  })

  it('marks a full provider file cap incomplete', async () => {
    const files = Array.from({ length: 300 }, (_, index) => ({ filename: `f${index}.ts` }))
    const { fetch } = fakeFetch(() => jsonResponse({ files }))
    const result = await fetchGiteaCompare(
      {
        baseUrl: 'https://gitea.test',
        token: 't',
        owner: 'acme',
        name: 'site',
        base: sha('a'),
        head: sha('b'),
      },
      { fetchImpl: fetch }
    )
    expect(result?.files).toHaveLength(300)
    expect(result?.incomplete).toBe(true)
  })

  it('returns null for a failed or malformed response', async () => {
    const { fetch } = fakeFetch(() => jsonResponse({ message: 'nope' }, 500))
    await expect(
      fetchGiteaCompare(
        {
          baseUrl: 'https://gitea.test',
          token: 't',
          owner: 'acme',
          name: 'site',
          base: sha('a'),
          head: sha('b'),
        },
        { fetchImpl: fetch }
      )
    ).resolves.toBeNull()
  })
})

describe('createPinnedForgeFetch', () => {
  it('refuses a forge host that resolves to loopback before sending the token', async () => {
    const fetchImpl = createPinnedForgeFetch(async () => [{ address: '127.0.0.1', family: 4 }])
    await expect(
      fetchImpl('https://forge.example.test/api/v4/projects', {
        headers: { authorization: 'Bearer secret' },
      })
    ).rejects.toThrow()
  })

  it('refuses a metadata IP literal', async () => {
    const fetchImpl = createPinnedForgeFetch(async () => [])
    await expect(fetchImpl('https://169.254.169.254/latest')).rejects.toThrow(/not allowed/)
  })

  it('refuses plain http', async () => {
    const fetchImpl = createPinnedForgeFetch(async () => [{ address: '10.0.0.5', family: 4 }])
    await expect(fetchImpl('http://forge.internal/api')).rejects.toThrow(/https/)
  })

  it('does not reject an internal forge hostname before DNS resolution', async () => {
    const resolve = vi.fn(async () => [{ address: '127.0.0.1', family: 4 }])
    const fetchImpl = createPinnedForgeFetch(resolve)
    await expect(fetchImpl('https://git.corp.internal/api')).rejects.toThrow(/non-public/)
    expect(resolve).toHaveBeenCalledWith('git.corp.internal', { all: true, verbatim: true })
  })
})
