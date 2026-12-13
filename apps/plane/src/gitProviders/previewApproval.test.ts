import type { Pool } from 'pg'
import { describe, expect, it } from 'vitest'
import { createSecretsCipher } from '../secretsCipher.js'
import { TEST_GITHUB_PRIVATE_KEY } from './githubBindingTesting.js'
import {
  authorizePreviewLabelActor,
  needsLabelActorAuthorization,
  type PreviewLabelApprovalDeps,
} from './previewApproval.js'
import type { GitProviderId, GitWebhookEvent } from './types.js'

const secrets = createSecretsCipher('preview-approval-test-key-0001')
const sha = 'a'.repeat(40)

type QueryHandler = (sql: string, params: readonly unknown[]) => Record<string, unknown>[]

function poolFor(handler: QueryHandler): Pick<Pool, 'query'> {
  return {
    query: async (sql: string, params?: unknown[]) => ({
      rows: handler(sql, params ?? []),
      rowCount: 0,
    }),
  } as unknown as Pick<Pool, 'query'>
}

interface FetchCall {
  url: string
  headers: Record<string, string>
}

function fetchFor(handler: (url: string) => Response) {
  const calls: FetchCall[] = []
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input)
    calls.push({
      url,
      headers: Object.fromEntries(new Headers(init?.headers).entries()),
    })
    return handler(url)
  }) as typeof fetch
  return { fetchImpl, calls }
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

function event(overrides: Partial<GitWebhookEvent> = {}): GitWebhookEvent {
  return {
    provider: 'github',
    deliveryId: 'delivery-1',
    eventType: 'pull_request',
    installationId: '7',
    repositoryOwner: 'acme',
    repositoryName: 'site',
    ref: null,
    branch: null,
    commitSha: null,
    actorLogin: 'triage-user',
    pullRequest: {
      number: 4,
      action: 'labeled',
      kind: 'label',
      headBranch: 'feature',
      headCommitSha: sha,
      baseBranch: 'main',
      merged: false,
      isFork: true,
      labels: ['safe-to-preview'],
      addedLabels: ['safe-to-preview'],
    },
    ...overrides,
  }
}

const githubPool = poolFor((sql) => {
  if (sql.includes('i.private_key_secret_ref')) {
    return [{ private_key_secret_ref: 'env:TEST_GITHUB_KEY', private_key_enc: null }]
  }
  if (sql.includes('from plane_github_installations')) {
    return [
      {
        installation_id: '7',
        account_login: 'acme',
        status: 'ACTIVE',
        app_id: '123456',
        private_key_secret_ref: 'env:TEST_GITHUB_KEY',
      },
    ]
  }
  return []
})

function githubDeps(
  fetchImpl: typeof fetch,
  overrides: Partial<PreviewLabelApprovalDeps> = {}
): PreviewLabelApprovalDeps {
  return {
    pool: githubPool,
    secrets,
    readSecretReference: () => TEST_GITHUB_PRIVATE_KEY,
    githubApiBaseUrl: 'https://github.test',
    fetchImpl,
    ...overrides,
  }
}

function forgePool(provider: GitProviderId, token: string): Pick<Pool, 'query'> {
  return poolFor((sql, params) =>
    sql.includes('plane_git_connections') && params[1] === provider
      ? [{ base_url: 'https://forge.test', access_token: secrets.encrypt(token), status: 'ACTIVE' }]
      : []
  )
}

describe('label-based preview approval authorization', () => {
  it('only targets fork label events that added at least one label', () => {
    expect(needsLabelActorAuthorization(event())).toBe(true)
    expect(
      needsLabelActorAuthorization(
        event({
          pullRequest: {
            ...event().pullRequest!,
            kind: 'upsert',
          },
        })
      )
    ).toBe(false)
    expect(
      needsLabelActorAuthorization(
        event({
          pullRequest: {
            ...event().pullRequest!,
            isFork: false,
          },
        })
      )
    ).toBe(false)
    expect(
      needsLabelActorAuthorization(
        event({
          pullRequest: {
            ...event().pullRequest!,
            addedLabels: [],
          },
        })
      )
    ).toBe(false)
  })

  it('denies a missing actor without calling the forge', async () => {
    const { fetchImpl, calls } = fetchFor(() => json({}))
    await expect(
      authorizePreviewLabelActor(event({ actorLogin: null }), githubDeps(fetchImpl))
    ).resolves.toBe(false)
    expect(calls).toHaveLength(0)
  })

  it('allows GitHub write and admin, and denies read or a failed lookup', async () => {
    for (const permission of ['write', 'maintain', 'admin']) {
      const { fetchImpl, calls } = fetchFor((url) =>
        url.endsWith('/access_tokens')
          ? json({ token: 'installation-token' })
          : json({ permission })
      )
      await expect(authorizePreviewLabelActor(event(), githubDeps(fetchImpl))).resolves.toBe(true)
      expect(calls.at(-1)?.url).toBe(
        'https://github.test/repos/acme/site/collaborators/triage-user/permission'
      )
      expect(calls.at(-1)?.headers.authorization).toBe('Bearer installation-token')
    }

    const read = fetchFor((url) =>
      url.endsWith('/access_tokens')
        ? json({ token: 'installation-token' })
        : json({ permission: 'read' })
    )
    await expect(authorizePreviewLabelActor(event(), githubDeps(read.fetchImpl))).resolves.toBe(
      false
    )

    const missing = fetchFor((url) =>
      url.endsWith('/access_tokens') ? json({ token: 'installation-token' }) : json({}, 404)
    )
    await expect(authorizePreviewLabelActor(event(), githubDeps(missing.fetchImpl))).resolves.toBe(
      false
    )
  })

  it('uses the user permission flags when the legacy permission field is absent', async () => {
    const { fetchImpl } = fetchFor((url) =>
      url.endsWith('/access_tokens')
        ? json({ token: 'installation-token' })
        : json({ user: { permissions: { push: true } } })
    )
    await expect(authorizePreviewLabelActor(event(), githubDeps(fetchImpl))).resolves.toBe(true)
  })

  it('allows GitLab Developer and above, and denies Reporter', async () => {
    const allowed = fetchFor(() =>
      json([
        { username: 'triage-user', access_level: 30 },
        { username: 'other', access_level: 50 },
      ])
    )
    await expect(
      authorizePreviewLabelActor(
        event({
          provider: 'gitlab',
          installationId: null,
          connectionId: 'gc0123456789abcdef01234567',
        }),
        {
          pool: forgePool('gitlab', 'gl-token'),
          secrets,
          fetchImpl: allowed.fetchImpl,
        }
      )
    ).resolves.toBe(true)
    expect(allowed.calls[0]?.headers['private-token']).toBe('gl-token')

    const denied = fetchFor(() => json([{ username: 'triage-user', access_level: 20 }]))
    await expect(
      authorizePreviewLabelActor(
        event({
          provider: 'gitlab',
          installationId: null,
          connectionId: 'gc0123456789abcdef01234567',
        }),
        {
          pool: forgePool('gitlab', 'gl-token'),
          secrets,
          fetchImpl: denied.fetchImpl,
        }
      )
    ).resolves.toBe(false)
  })

  it('allows Gitea write and owner, and denies read', async () => {
    for (const permission of ['write', 'admin', 'owner']) {
      const { fetchImpl, calls } = fetchFor(() => json({ permission }))
      await expect(
        authorizePreviewLabelActor(
          event({
            provider: 'gitea',
            installationId: null,
            connectionId: 'gc0123456789abcdef01234567',
          }),
          {
            pool: forgePool('gitea', 'gt-token'),
            secrets,
            fetchImpl,
          }
        )
      ).resolves.toBe(true)
      expect(calls[0]?.headers.authorization).toBe('token gt-token')
    }

    const denied = fetchFor(() => json({ permission: 'read' }))
    await expect(
      authorizePreviewLabelActor(
        event({
          provider: 'gitea',
          installationId: null,
          connectionId: 'gc0123456789abcdef01234567',
        }),
        {
          pool: forgePool('gitea', 'gt-token'),
          secrets,
          fetchImpl: denied.fetchImpl,
        }
      )
    ).resolves.toBe(false)
  })

  it('fails closed when the connection or credential is unavailable', async () => {
    const { fetchImpl, calls } = fetchFor(() => json({ permission: 'write' }))
    await expect(
      authorizePreviewLabelActor(
        event({
          provider: 'gitea',
          installationId: null,
          connectionId: 'gc0123456789abcdef01234567',
        }),
        {
          pool: poolFor(() => []),
          secrets,
          fetchImpl,
        }
      )
    ).resolves.toBe(false)
    expect(calls).toHaveLength(0)
  })
})
