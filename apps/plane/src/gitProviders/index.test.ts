import { createHmac } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { OfControlError } from 'openflare-control'
import {
  DEFAULT_GIT_PROVIDER,
  GIT_PROVIDER_IDS,
  getGitProvider,
  isGitProviderId,
  listGitProviders,
  type GitWebhookDelivery,
} from './index.js'

const sha = (c: string) => c.repeat(40)

function delivery(body: unknown, headers: Record<string, string>): GitWebhookDelivery {
  const rawBody = Buffer.from(JSON.stringify(body))
  const lower = Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]))
  return { rawBody, header: (name) => lower[name.toLowerCase()] }
}

function githubSigned(secret: string, body: unknown, event: string, id = 'delivery-1') {
  const raw = Buffer.from(JSON.stringify(body))
  const signature = `sha256=${createHmac('sha256', secret).update(raw).digest('hex')}`
  return delivery(body, {
    'x-hub-signature-256': signature,
    'x-github-event': event,
    'x-github-delivery': id,
  })
}

const pushPayload = {
  ref: 'refs/heads/main',
  before: sha('a'),
  after: sha('b'),
  repository: { name: 'site', full_name: 'acme/site', owner: { login: 'acme' } },
  installation: { id: 42 },
  sender: { login: 'octo' },
  head_commit: { id: sha('b'), message: 'not copied' },
}

describe('git provider registry', () => {
  it('defaults to GitHub for legacy rows and omitted input', () => {
    expect(DEFAULT_GIT_PROVIDER).toBe('github')
    expect(getGitProvider(undefined).id).toBe('github')
    expect(getGitProvider(null).id).toBe('github')
    expect(getGitProvider('github').id).toBe('github')
  })

  it('rejects unknown providers instead of falling back', () => {
    expect(isGitProviderId('bitbucket')).toBe(false)
    expect(isGitProviderId(1)).toBe(false)
    expect(() => getGitProvider('bitbucket')).toThrow(OfControlError)
    try {
      getGitProvider('bitbucket')
    } catch (error) {
      expect((error as OfControlError).status).toBe(400)
      expect((error as OfControlError).errorCode).toBe('OF_GIT_PROVIDER_UNSUPPORTED')
    }
  })

  it('lists every registered provider in id order with a unique webhook path', () => {
    const providers = listGitProviders()
    expect(providers.map((p) => p.id)).toEqual([...GIT_PROVIDER_IDS])
    expect(new Set(providers.map((p) => p.webhookPath)).size).toBe(providers.length)
  })
})

describe('GitHub provider through the interface', () => {
  const github = getGitProvider('github')

  it('keeps the existing public webhook path', () => {
    expect(github.webhookPath).toBe('/api/integrations/github/webhook')
  })

  it('verifies valid, invalid and missing signatures', () => {
    const signed = githubSigned('s3cret', pushPayload, 'push')
    expect(github.verifyWebhookSignature('s3cret', signed)).toBe(true)
    expect(github.verifyWebhookSignature('other', signed)).toBe(false)
    expect(github.verifyWebhookSignature('s3cret', delivery(pushPayload, {}))).toBe(false)
  })

  it('parses a push into the provider-neutral event with bounded commit provenance', () => {
    const event = github.parseWebhookEvent(githubSigned('s', pushPayload, 'push'))
    expect(event).toEqual({
      provider: 'github',
      deliveryId: 'delivery-1',
      eventType: 'push',
      installationId: '42',
      repositoryOwner: 'acme',
      repositoryName: 'site',
      ref: 'refs/heads/main',
      branch: 'main',
      commitSha: sha('b'),
      beforeCommitSha: sha('a'),
      actorLogin: 'octo',
      commitMessage: 'not copied',
      commitAuthorLogin: null,
      metadata: {},
    })
  })

  it('summarizes pull requests leniently and ignores other events', () => {
    const pr = github.parseWebhookEvent(
      githubSigned(
        's',
        {
          action: 'opened',
          number: 7,
          pull_request: {
            head: { ref: 'feature', sha: sha('c') },
            base: { ref: 'main' },
          },
          repository: { full_name: 'acme/site' },
          installation: { id: '42' },
          sender: { login: 'octo' },
        },
        'pull_request'
      )
    )
    expect(pr.eventType).toBe('pull_request')
    expect(pr.branch).toBeNull()
    expect(pr.actorLogin).toBe('octo')
    expect(pr.pullRequest).toEqual({
      number: 7,
      action: 'opened',
      kind: 'upsert',
      headBranch: 'feature',
      headCommitSha: sha('c'),
      baseBranch: 'main',
      merged: false,
      isFork: true,
      labels: [],
      addedLabels: [],
    })
    const ping = github.parseWebhookEvent(githubSigned('s', { zen: 'hi' }, 'ping'))
    expect(ping).toMatchObject({ eventType: 'ping', repositoryOwner: null, installationId: null })
    expect(ping.pullRequest).toBeUndefined()
  })

  it('rejects missing headers and malformed push payloads with 400', () => {
    expect(() => github.parseWebhookEvent(delivery(pushPayload, {}))).toThrow(
      'Missing or invalid GitHub webhook headers'
    )
    expect(() =>
      github.parseWebhookEvent(
        githubSigned('s', { ...pushPayload, repository: { name: 'x', full_name: 'a/b/c' } }, 'push')
      )
    ).toThrow('Invalid GitHub push webhook payload')
    const bad = { rawBody: Buffer.from('{'), header: () => 'push' }
    expect(() => github.parseWebhookEvent(bad)).toThrow('Invalid JSON')
  })

  it('validates repository owner and name with GitHub rules', () => {
    expect(github.isValidRepositoryOwner('acme-co')).toBe(true)
    expect(github.isValidRepositoryOwner('-bad')).toBe(false)
    expect(github.isValidRepositoryName('site.js')).toBe(true)
    expect(github.isValidRepositoryName('..')).toBe(false)
  })
})

describe('GitHub pull request preview facts', () => {
  const github = getGitProvider('github')
  const event = (
    action: string,
    extra: Record<string, unknown> = {},
    prExtra: Record<string, unknown> = {}
  ) =>
    github.parseWebhookEvent(
      githubSigned(
        's',
        {
          action,
          number: 12,
          pull_request: {
            head: { ref: 'feature', sha: sha('e'), repo: { full_name: 'Acme/Site' } },
            base: { ref: 'main', repo: { full_name: 'acme/site' } },
            labels: [{ name: 'preview' }, { name: 'bug' }],
            ...prExtra,
          },
          repository: { full_name: 'acme/site' },
          installation: { id: '42' },
          ...extra,
        },
        'pull_request'
      )
    ).pullRequest

  it('maps actions to preview event kinds', () => {
    expect(event('opened')?.kind).toBe('upsert')
    expect(event('reopened')?.kind).toBe('upsert')
    expect(event('synchronize')?.kind).toBe('upsert')
    expect(event('closed', {}, { merged: true })).toMatchObject({ kind: 'close', merged: true })
    expect(event('edited')?.kind).toBe('other')
    expect(event('labeled', { label: { name: 'preview' } })).toMatchObject({
      kind: 'label',
      addedLabels: ['preview'],
      labels: ['preview', 'bug'],
    })
  })

  it('detects forks by head repository and fails closed when it is unknown', () => {
    expect(event('opened')?.isFork).toBe(false)
    expect(
      event(
        'opened',
        {},
        { head: { ref: 'f', sha: sha('e'), repo: { full_name: 'mallory/site' } } }
      )?.isFork
    ).toBe(true)
    expect(event('opened', {}, { head: { ref: 'f', sha: sha('e'), repo: null } })?.isFork).toBe(
      true
    )
  })
})
