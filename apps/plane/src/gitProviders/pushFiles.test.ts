import { createHmac } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { getGitProvider, type GitWebhookDelivery } from './index.js'

const sha = (c: string) => c.repeat(40)

function delivery(body: unknown, headers: Record<string, string>): GitWebhookDelivery {
  const rawBody = Buffer.from(JSON.stringify(body))
  const lower = Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]))
  return { rawBody, header: (name) => lower[name.toLowerCase()] }
}

function githubSigned(body: unknown) {
  const raw = Buffer.from(JSON.stringify(body))
  return delivery(body, {
    'x-hub-signature-256': `sha256=${createHmac('sha256', 'secret').update(raw).digest('hex')}`,
    'x-github-event': 'push',
    'x-github-delivery': 'delivery-1',
  })
}

const githubPush = (extra: Record<string, unknown> = {}) => ({
  ref: 'refs/heads/main',
  before: sha('a'),
  after: sha('b'),
  repository: { name: 'site', full_name: 'acme/site', owner: { login: 'acme' } },
  installation: { id: 7 },
  sender: { login: 'octo' },
  head_commit: { id: sha('b'), message: 'fix: deploy' },
  commits: [
    { id: sha('c'), added: ['apps/web/new.ts'], modified: [], removed: [] },
    { id: sha('b'), added: [], modified: ['apps/web/a.ts'], removed: ['apps/web/old.ts'] },
  ],
  ...extra,
})

const gitlabPush = (extra: Record<string, unknown> = {}) => ({
  object_kind: 'push',
  ref: 'refs/heads/main',
  before: sha('a'),
  after: sha('b'),
  total_commits_count: 1,
  commits: [{ id: sha('b'), added: ['apps/api/a.ts'], modified: [], removed: [] }],
  project: { path_with_namespace: 'acme/site' },
  user_username: 'dev',
  ...extra,
})

const gitlabDelivery = (body: unknown) =>
  delivery(body, {
    'x-gitlab-token': 'token',
    'x-gitlab-event': 'Push Hook',
    'x-gitlab-event-uuid': 'delivery-1',
  })

function giteaSigned(body: unknown) {
  const raw = Buffer.from(JSON.stringify(body))
  return delivery(body, {
    'x-gitea-signature': createHmac('sha256', 'secret').update(raw).digest('hex'),
    'x-gitea-event': 'push',
    'x-gitea-delivery': 'delivery-1',
  })
}

const giteaPush = (extra: Record<string, unknown> = {}) => ({
  ref: 'refs/heads/main',
  before: sha('a'),
  after: sha('b'),
  total_commits: 1,
  commits: [{ id: sha('b'), added: ['svc/a.ts'], modified: ['svc/b.ts'], removed: [] }],
  repository: {
    id: 1,
    name: 'site',
    full_name: 'acme/site',
    owner: { id: 1, login: 'acme', username: 'acme' },
  },
  pusher: { login: 'dev', username: 'dev' },
  ...extra,
})

describe('push changed files from webhook payloads', () => {
  it('collects GitHub added, modified and removed paths', () => {
    const event = getGitProvider('github').parseWebhookEvent(githubSigned(githubPush()))
    expect(event.changedFiles).toEqual({
      files: ['apps/web/new.ts', 'apps/web/a.ts', 'apps/web/old.ts'],
      incomplete: false,
    })
  })

  it('marks a truncated GitHub commit list incomplete', () => {
    const event = getGitProvider('github').parseWebhookEvent(githubSigned(githubPush({ size: 3 })))
    expect(event.changedFiles?.incomplete).toBe(true)
  })

  it('marks a forced GitHub push incomplete', () => {
    const event = getGitProvider('github').parseWebhookEvent(
      githubSigned(githubPush({ forced: true }))
    )
    expect(event.changedFiles?.incomplete).toBe(true)
  })

  it('detects the redeploy-all tag and keeps only bounded commit provenance', () => {
    const event = getGitProvider('github').parseWebhookEvent(
      githubSigned(githubPush({ head_commit: { id: sha('b'), message: 'chore: [Redeploy-All]' } }))
    )
    expect(event.redeployAll).toBe(true)
    expect(event.commitMessage).toBe('chore: [Redeploy-All]')
    expect(event.metadata).toEqual({})
  })

  it('treats a commit list without file arrays as unknown, not empty', () => {
    const event = getGitProvider('github').parseWebhookEvent(
      githubSigned(githubPush({ commits: [{ id: sha('b'), message: 'no file lists' }] }))
    )
    expect(event.changedFiles).toBeUndefined()
  })

  it('collects GitLab paths and detects a truncated commit list', () => {
    const complete = getGitProvider('gitlab').parseWebhookEvent(gitlabDelivery(gitlabPush()))
    expect(complete.changedFiles).toEqual({
      files: ['apps/api/a.ts'],
      incomplete: false,
    })
    const truncated = getGitProvider('gitlab').parseWebhookEvent(
      gitlabDelivery(gitlabPush({ total_commits_count: 2 }))
    )
    expect(truncated.changedFiles?.incomplete).toBe(true)
  })

  it('collects Gitea paths and detects a truncated commit list', () => {
    const complete = getGitProvider('gitea').parseWebhookEvent(giteaSigned(giteaPush()))
    expect(complete.changedFiles).toEqual({
      files: ['svc/a.ts', 'svc/b.ts'],
      incomplete: false,
    })
    const truncated = getGitProvider('gitea').parseWebhookEvent(
      giteaSigned(giteaPush({ total_commits: 5 }))
    )
    expect(truncated.changedFiles?.incomplete).toBe(true)
  })

  it('detects the redeploy-all tag on GitLab and Gitea heads', () => {
    const gitlab = getGitProvider('gitlab').parseWebhookEvent(
      gitlabDelivery(
        gitlabPush({ commits: [{ id: sha('b'), message: '[redeploy-all]', added: ['a'] }] })
      )
    )
    expect(gitlab.redeployAll).toBe(true)
    const gitea = getGitProvider('gitea').parseWebhookEvent(
      giteaSigned(giteaPush({ head_commit: { id: sha('b'), message: '[redeploy-all]' } }))
    )
    expect(gitea.redeployAll).toBe(true)
  })
})
