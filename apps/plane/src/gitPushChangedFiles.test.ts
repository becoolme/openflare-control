import { generateKeyPairSync } from 'node:crypto'
import { describe, expect, it, vi } from 'vitest'
import { resolvePushChangedFiles, readSecretReference } from './gitPushChangedFiles.js'
import type { GitWebhookEvent } from './gitProviders/types.js'

const sha = (c: string) => c.repeat(40)

const { privateKey } = generateKeyPairSync('rsa', {
  modulusLength: 2048,
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  publicKeyEncoding: { type: 'spki', format: 'pem' },
})
const privateKeyPem = String(privateKey)

const githubEvent = (extra: Partial<GitWebhookEvent> = {}): GitWebhookEvent => ({
  provider: 'github',
  deliveryId: 'd1',
  eventType: 'push',
  installationId: '7',
  repositoryOwner: 'acme',
  repositoryName: 'site',
  ref: 'refs/heads/main',
  branch: 'main',
  commitSha: sha('b'),
  beforeCommitSha: sha('a'),
  changedFiles: { files: ['apps/web/a.ts'], incomplete: true },
  ...extra,
})

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

function poolWith(rows: Record<string, unknown>[]): {
  query: ReturnType<typeof vi.fn>
} {
  return { query: vi.fn(async () => ({ rows })) }
}

describe('resolvePushChangedFiles', () => {
  it('leaves a complete payload untouched', async () => {
    const pool = poolWith([])
    const event = githubEvent({ changedFiles: { files: ['a.ts'], incomplete: false } })
    await expect(resolvePushChangedFiles(pool as never, event)).resolves.toBe(event)
    expect(pool.query).not.toHaveBeenCalled()
  })

  it('replaces an incomplete set with the GitHub compare result', async () => {
    const pool = poolWith([
      { app_id: '123', private_key_secret_ref: 'env-file:GITHUB_APP_PRIVATE_KEY_FILE' },
    ])
    const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
      if (String(input).endsWith('/access_tokens')) return jsonResponse({ token: 'token' })
      return jsonResponse({ files: [{ filename: 'apps/api/a.ts' }] })
    })
    const event = await resolvePushChangedFiles(pool as never, githubEvent(), {
      fetchImpl: fetchImpl as typeof fetch,
      readSecretReference: () => privateKeyPem,
      githubApiBaseUrl: 'https://github.test',
    })
    expect(event.changedFiles).toEqual({ files: ['apps/api/a.ts'], incomplete: false })
  })

  it('clears the set when the compare result is itself incomplete', async () => {
    // A diff at or beyond the provider cap is indistinguishable from a
    // truncated one: treating it as authoritative would skip every service
    // whose changed files sit beyond the cap. Routing must deploy everything.
    const pool = poolWith([
      { app_id: '123', private_key_secret_ref: 'env-file:GITHUB_APP_PRIVATE_KEY_FILE' },
    ])
    const capped = Array.from({ length: 300 }, (_, i) => ({ filename: `apps/web/f${i}.ts` }))
    const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
      if (String(input).endsWith('/access_tokens')) return jsonResponse({ token: 'token' })
      return jsonResponse({ files: capped })
    })
    const event = await resolvePushChangedFiles(pool as never, githubEvent(), {
      fetchImpl: fetchImpl as typeof fetch,
      readSecretReference: () => privateKeyPem,
      githubApiBaseUrl: 'https://github.test',
    })
    expect(event.changedFiles).toBeUndefined()
  })

  it('keeps a complete compare result as the routing filter', async () => {
    const pool = poolWith([
      { app_id: '123', private_key_secret_ref: 'env-file:GITHUB_APP_PRIVATE_KEY_FILE' },
    ])
    const underCap = Array.from({ length: 299 }, (_, i) => ({ filename: `apps/web/f${i}.ts` }))
    const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
      if (String(input).endsWith('/access_tokens')) return jsonResponse({ token: 'token' })
      return jsonResponse({ files: underCap })
    })
    const event = await resolvePushChangedFiles(pool as never, githubEvent(), {
      fetchImpl: fetchImpl as typeof fetch,
      readSecretReference: () => privateKeyPem,
      githubApiBaseUrl: 'https://github.test',
    })
    expect(event.changedFiles).toEqual({
      files: underCap.map((f) => f.filename),
      incomplete: false,
    })
  })

  it('clears the set when the compare fails', async () => {
    const pool = poolWith([
      { app_id: '123', private_key_secret_ref: 'env-file:GITHUB_APP_PRIVATE_KEY_FILE' },
    ])
    const fetchImpl = vi.fn(async () => jsonResponse({ message: 'denied' }, 403))
    const event = await resolvePushChangedFiles(pool as never, githubEvent(), {
      fetchImpl: fetchImpl as typeof fetch,
      readSecretReference: () => privateKeyPem,
      githubApiBaseUrl: 'https://github.test',
    })
    expect(event.changedFiles).toBeUndefined()
  })

  it('clears the set when the previous commit is unknown', async () => {
    const pool = poolWith([])
    const event = await resolvePushChangedFiles(
      pool as never,
      githubEvent({ beforeCommitSha: null })
    )
    expect(event.changedFiles).toBeUndefined()
    expect(pool.query).not.toHaveBeenCalled()
  })

  it('uses a GitLab connection token from the plane cipher', async () => {
    const pool = poolWith([{ base_url: 'https://gitlab.test', access_token: 'enc:v1:x' }])
    const fetchImpl = vi.fn(async () =>
      jsonResponse({ diffs: [{ old_path: 'apps/api/a.ts', new_path: 'apps/api/a.ts' }] })
    )
    const event = await resolvePushChangedFiles(
      pool as never,
      githubEvent({
        provider: 'gitlab',
        installationId: null,
        connectionId: 'gc000000000000000000000001',
      }),
      {
        fetchImpl: fetchImpl as typeof fetch,
        secrets: { decrypt: () => 'plain-token' } as never,
      }
    )
    expect(event.changedFiles).toEqual({ files: ['apps/api/a.ts'], incomplete: false })
    expect(pool.query).toHaveBeenCalledWith(expect.stringContaining('plane_git_connections'), [
      'gc000000000000000000000001',
      'gitlab',
    ])
  })

  it('does not treat an empty compare result as complete', async () => {
    const pool = poolWith([{ base_url: 'https://gitea.test', access_token: 'enc:v1:x' }])
    const fetchImpl = vi.fn(async () => jsonResponse({ files: [] }))
    const event = await resolvePushChangedFiles(
      pool as never,
      githubEvent({
        provider: 'gitea',
        installationId: null,
        connectionId: 'gc000000000000000000000001',
      }),
      {
        fetchImpl: fetchImpl as typeof fetch,
        secrets: { decrypt: () => 'plain-token' } as never,
      }
    )
    expect(event.changedFiles).toBeUndefined()
  })
})

describe('readSecretReference', () => {
  it('rejects unsupported shapes instead of reading arbitrary values', () => {
    expect(() => readSecretReference('plaintext')).toThrow('unsupported secret reference')
    expect(() => readSecretReference('env-file:OPENFLARE_TEST_UNSET_SECRET_PATH_9F3C')).toThrow(
      'unset environment variable'
    )
  })
})
