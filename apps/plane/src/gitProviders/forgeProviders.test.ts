import { createHmac } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import {
  getGitProvider,
  isBlockedForgeHost,
  isConnectionGitProviderId,
  validateForgeBaseUrl,
  type GitWebhookDelivery,
} from './index.js'

const sha = (c: string) => c.repeat(40)

function delivery(body: unknown, headers: Record<string, string>): GitWebhookDelivery {
  const rawBody = Buffer.from(typeof body === 'string' ? body : JSON.stringify(body))
  const lower = Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]))
  return { rawBody, header: (name) => lower[name.toLowerCase()] }
}

// Trimmed copies of real GitLab / Gitea webhook payloads.
const gitlabPush = {
  object_kind: 'push',
  event_name: 'push',
  before: sha('a'),
  after: sha('b'),
  ref: 'refs/heads/main',
  checkout_sha: sha('b'),
  user_username: 'jsmith',
  project_id: 15,
  project: {
    id: 15,
    name: 'Site',
    path_with_namespace: 'acme/platform/site',
    web_url: 'https://gitlab.example.com/acme/platform/site',
  },
  commits: [{ id: sha('b'), message: 'not copied' }],
}

const gitlabMergeRequest = {
  object_kind: 'merge_request',
  user: { username: 'jsmith' },
  project: { path_with_namespace: 'acme/site' },
  object_attributes: {
    iid: 3,
    action: 'open',
    source_branch: 'feature',
    target_branch: 'main',
    last_commit: { id: sha('c') },
  },
}

const giteaPush = {
  ref: 'refs/heads/main',
  before: sha('a'),
  after: sha('b'),
  compare_url: 'https://gitea.example.com/acme/site/compare/a...b',
  commits: [{ id: sha('b'), message: 'not copied' }],
  repository: {
    id: 1,
    name: 'site',
    full_name: 'acme/site',
    owner: { id: 1, login: 'acme', username: 'acme' },
  },
  pusher: { login: 'jsmith', username: 'jsmith' },
  sender: { login: 'jsmith', username: 'jsmith' },
}

const gitlabHeaders = (token: string | null, event = 'Push Hook') => ({
  ...(token === null ? {} : { 'x-gitlab-token': token }),
  'x-gitlab-event': event,
  'x-gitlab-event-uuid': 'c0a9f5d2-0000-4000-8000-000000000001',
})

function giteaSigned(secret: string, body: unknown, event = 'push') {
  const raw = Buffer.from(JSON.stringify(body))
  return delivery(body, {
    'x-gitea-signature': createHmac('sha256', secret).update(raw).digest('hex'),
    'x-gitea-event': event,
    'x-gitea-delivery': 'd2b1e4a0-0000-4000-8000-000000000002',
  })
}

describe('provider registry with self-hosted forges', () => {
  it('registers gitlab and gitea as connection-based providers', () => {
    expect(getGitProvider('gitlab').connectionBased).toBe(true)
    expect(getGitProvider('gitea').connectionBased).toBe(true)
    expect(getGitProvider('github').connectionBased).toBe(false)
    expect(isConnectionGitProviderId('gitlab')).toBe(true)
    expect(isConnectionGitProviderId('github')).toBe(false)
    expect(getGitProvider('gitlab').webhookPath).toBe(
      '/api/integrations/gitlab/webhook/:connectionId'
    )
  })
})

describe('GitLab provider', () => {
  const gitlab = getGitProvider('gitlab')

  it('verifies X-Gitlab-Token: valid, invalid and missing', () => {
    expect(gitlab.verifyWebhookSignature('tok', delivery(gitlabPush, gitlabHeaders('tok')))).toBe(
      true
    )
    expect(gitlab.verifyWebhookSignature('tok', delivery(gitlabPush, gitlabHeaders('tok2')))).toBe(
      false
    )
    expect(gitlab.verifyWebhookSignature('tok', delivery(gitlabPush, gitlabHeaders('to')))).toBe(
      false
    )
    expect(gitlab.verifyWebhookSignature('tok', delivery(gitlabPush, gitlabHeaders(null)))).toBe(
      false
    )
    expect(gitlab.verifyWebhookSignature('tok', delivery(gitlabPush, gitlabHeaders('')))).toBe(
      false
    )
    expect(gitlab.verifyWebhookSignature('', delivery(gitlabPush, gitlabHeaders('')))).toBe(false)
  })

  it('parses a nested-group push into the neutral event', () => {
    expect(gitlab.parseWebhookEvent(delivery(gitlabPush, gitlabHeaders('t')))).toEqual({
      provider: 'gitlab',
      deliveryId: 'c0a9f5d2-0000-4000-8000-000000000001',
      eventType: 'push',
      installationId: null,
      repositoryOwner: 'acme/platform',
      repositoryName: 'site',
      ref: 'refs/heads/main',
      branch: 'main',
      commitSha: sha('b'),
      beforeCommitSha: sha('a'),
      actorLogin: 'jsmith',
      metadata: {},
    })
  })

  it('summarizes merge requests and ignores other hooks', () => {
    const mr = gitlab.parseWebhookEvent(
      delivery(gitlabMergeRequest, gitlabHeaders('t', 'Merge Request Hook'))
    )
    expect(mr).toMatchObject({
      eventType: 'merge_request',
      repositoryOwner: 'acme',
      repositoryName: 'site',
      branch: null,
      actorLogin: 'jsmith',
      pullRequest: {
        number: 3,
        action: 'open',
        headBranch: 'feature',
        headCommitSha: sha('c'),
        baseBranch: 'main',
      },
    })
    const tag = gitlab.parseWebhookEvent(delivery(gitlabPush, gitlabHeaders('t', 'Tag Push Hook')))
    expect(tag.eventType).toBe('tag_push')
    expect(tag.branch).toBeNull()
    const note = gitlab.parseWebhookEvent(delivery({}, gitlabHeaders('t', 'Note Hook')))
    expect(note.eventType).toBe('note_hook')
  })

  it('rejects missing headers and malformed pushes', () => {
    expect(() =>
      gitlab.parseWebhookEvent(delivery(gitlabPush, { 'x-gitlab-event': 'Push Hook' }))
    ).toThrow('Missing or invalid GitLab webhook headers')
    for (const bad of [
      { ...gitlabPush, after: 'nope' },
      { ...gitlabPush, object_kind: 'tag_push' },
      { ...gitlabPush, project: { path_with_namespace: 'no-namespace' } },
      { ...gitlabPush, project: { path_with_namespace: 'acme/../site' } },
      { ...gitlabPush, project: { path_with_namespace: 'acme/site.git' } },
    ]) {
      expect(() => gitlab.parseWebhookEvent(delivery(bad, gitlabHeaders('t')))).toThrow(
        'Invalid GitLab push webhook payload'
      )
    }
    expect(() => gitlab.parseWebhookEvent(delivery('{', gitlabHeaders('t')))).toThrow(
      'Invalid JSON'
    )
  })

  it('validates nested namespaces and project paths', () => {
    expect(gitlab.isValidRepositoryOwner('group/sub/team')).toBe(true)
    expect(gitlab.isValidRepositoryOwner('group//team')).toBe(false)
    expect(gitlab.isValidRepositoryOwner('-group')).toBe(false)
    expect(gitlab.isValidRepositoryName('my.project_1')).toBe(true)
    expect(gitlab.isValidRepositoryName('a/b')).toBe(false)
    expect(gitlab.isValidRepositoryName('..')).toBe(false)
  })
})

describe('Gitea provider', () => {
  const gitea = getGitProvider('gitea')

  it('verifies X-Gitea-Signature: valid, invalid and missing', () => {
    const signed = giteaSigned('s3cret', giteaPush)
    expect(gitea.verifyWebhookSignature('s3cret', signed)).toBe(true)
    expect(gitea.verifyWebhookSignature('other', signed)).toBe(false)
    expect(gitea.verifyWebhookSignature('', signed)).toBe(false)
    expect(gitea.verifyWebhookSignature('s3cret', delivery(giteaPush, {}))).toBe(false)
    const prefixed = delivery(giteaPush, {
      'x-gitea-signature': `sha256=${signed.header('x-gitea-signature')}`,
    })
    expect(gitea.verifyWebhookSignature('s3cret', prefixed)).toBe(false)
    // Signature is over the exact raw body: a reformatted body fails.
    const tampered = delivery(`${JSON.stringify(giteaPush)} `, {
      'x-gitea-signature': signed.header('x-gitea-signature') ?? '',
    })
    expect(gitea.verifyWebhookSignature('s3cret', tampered)).toBe(false)
  })

  it('parses a push into the neutral event', () => {
    expect(gitea.parseWebhookEvent(giteaSigned('s', giteaPush))).toEqual({
      provider: 'gitea',
      deliveryId: 'd2b1e4a0-0000-4000-8000-000000000002',
      eventType: 'push',
      installationId: null,
      repositoryOwner: 'acme',
      repositoryName: 'site',
      ref: 'refs/heads/main',
      branch: 'main',
      commitSha: sha('b'),
      beforeCommitSha: sha('a'),
      actorLogin: 'jsmith',
      metadata: {},
    })
  })

  it('summarizes pull requests and rejects malformed pushes', () => {
    const pr = gitea.parseWebhookEvent(
      giteaSigned(
        's',
        {
          action: 'opened',
          number: 9,
          pull_request: { head: { ref: 'feat', sha: sha('d') }, base: { ref: 'main' } },
          repository: { full_name: 'acme/site' },
          sender: { login: 'jsmith' },
        },
        'pull_request'
      )
    )
    expect(pr.pullRequest).toEqual({
      number: 9,
      action: 'opened',
      kind: 'upsert',
      headBranch: 'feat',
      headCommitSha: sha('d'),
      baseBranch: 'main',
      merged: false,
      isFork: true,
      labels: [],
      addedLabels: [],
    })
    for (const bad of [
      { ...giteaPush, after: 'x' },
      { ...giteaPush, repository: { ...giteaPush.repository, full_name: 'a/b/c' } },
      { ...giteaPush, repository: { ...giteaPush.repository, name: 'other' } },
      { ...giteaPush, repository: { ...giteaPush.repository, owner: { login: 'mallory' } } },
    ]) {
      expect(() => gitea.parseWebhookEvent(giteaSigned('s', bad))).toThrow(
        'Invalid Gitea push webhook payload'
      )
    }
    expect(() => gitea.parseWebhookEvent(delivery(giteaPush, {}))).toThrow(
      'Missing or invalid Gitea webhook headers'
    )
  })
})

describe('forge base URL validation', () => {
  it('accepts https origins with optional sub-paths and normalizes them', () => {
    expect(validateForgeBaseUrl('https://gitlab.example.com')).toEqual({
      ok: true,
      baseUrl: 'https://gitlab.example.com',
    })
    expect(validateForgeBaseUrl('https://code.example.com:8443/gitea/')).toEqual({
      ok: true,
      baseUrl: 'https://code.example.com:8443/gitea',
    })
    expect(validateForgeBaseUrl('https://GitLab.Example.com:443/')).toEqual({
      ok: true,
      baseUrl: 'https://gitlab.example.com',
    })
    // Private networks are a legitimate home for a self-hosted forge.
    expect(validateForgeBaseUrl('https://10.0.0.5').ok).toBe(true)
    expect(validateForgeBaseUrl('https://192.168.1.20/git').ok).toBe(true)
  })

  it.each([
    ['http://gitlab.example.com', 'https'],
    ['ftp://gitlab.example.com', 'https'],
    ['gitlab.example.com', 'valid URL'],
    ['https://user:pw@gitlab.example.com', 'credentials'],
    ['https://token@gitlab.example.com', 'credentials'],
    ['https://gitlab.example.com/?a=1', 'query'],
    ['https://gitlab.example.com/#x', 'query'],
    ['https://gitlab.example.com/a/../b', 'dot segments'],
    ['https://gitlab.example.com/%2e%2e/', 'escaped'],
    ['https://gitlab.example.com/a b', 'whitespace'],
    ['https://localhost', 'not allowed'],
    ['https://foo.localhost', 'not allowed'],
    ['https://127.0.0.1', 'not allowed'],
    ['https://2130706433', 'not allowed'],
    ['https://0x7f.1', 'not allowed'],
    ['https://0.0.0.0', 'not allowed'],
    ['https://169.254.169.254', 'not allowed'],
    ['https://100.100.100.200', 'not allowed'],
    ['https://metadata.google.internal', 'not allowed'],
    ['https://[::1]', 'not allowed'],
    ['https://[::]', 'not allowed'],
    ['https://[fe80::1]', 'not allowed'],
    ['https://[::ffff:169.254.169.254]', 'not allowed'],
    ['https://[::ffff:127.0.0.1]', 'not allowed'],
    ['https://[fd00:ec2::254]', 'not allowed'],
    ['https://224.0.0.1', 'not allowed'],
    ['https://255.255.255.255', 'not allowed'],
  ])('rejects %s', (input, reason) => {
    const result = validateForgeBaseUrl(input)
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.reason).toContain(reason)
  })

  it('rejects non-strings and oversized input', () => {
    expect(validateForgeBaseUrl(undefined).ok).toBe(false)
    expect(validateForgeBaseUrl(`https://a.example.com/${'x'.repeat(2048)}`).ok).toBe(false)
  })

  it('classifies IPv6 literals by expanded value', () => {
    expect(isBlockedForgeHost('[0:0:0:0:0:0:0:1]')).toBe(true)
    expect(isBlockedForgeHost('[::ffff:7f00:1]')).toBe(true)
    // Shared outboundUrl policy: deprecated IPv4-compatible and documentation
    // ranges are not dialable destinations either.
    expect(isBlockedForgeHost('::1.2.3.4')).toBe(true)
    expect(isBlockedForgeHost('[2001:db8::1]')).toBe(true)
    expect(isBlockedForgeHost('[2606:4700::1111]')).toBe(false)
    expect(isBlockedForgeHost('[fd12:3456::1]')).toBe(false)
    expect(isBlockedForgeHost('[ff02::1]')).toBe(true)
    expect(isBlockedForgeHost('[fe80::1%25eth0]')).toBe(true)
    expect(isBlockedForgeHost('100.64.1.2')).toBe(false)
    expect(isBlockedForgeHost('172.16.0.9')).toBe(false)
    expect(isBlockedForgeHost('192.0.2.10')).toBe(true)
    expect(isBlockedForgeHost('localhost.')).toBe(true)
    expect(isBlockedForgeHost('git.corp.internal')).toBe(false)
  })
})

describe('forge pull/merge request preview facts', () => {
  const gitlab = getGitProvider('gitlab')
  const gitea = getGitProvider('gitea')
  const mr = (attributes: Record<string, unknown>, extra: Record<string, unknown> = {}) =>
    gitlab.parseWebhookEvent(
      delivery(
        {
          ...gitlabMergeRequest,
          ...extra,
          object_attributes: {
            ...gitlabMergeRequest.object_attributes,
            source_project_id: 5,
            target_project_id: 5,
            ...attributes,
          },
        },
        gitlabHeaders('t', 'Merge Request Hook')
      )
    ).pullRequest

  it('maps GitLab merge request actions, pushes and label changes', () => {
    expect(mr({})).toMatchObject({ kind: 'upsert', isFork: false })
    expect(mr({ action: 'reopen' })?.kind).toBe('upsert')
    expect(mr({ action: 'update', oldrev: sha('a') })?.kind).toBe('upsert')
    expect(mr({ action: 'update' })?.kind).toBe('other')
    expect(mr({ action: 'close' })?.kind).toBe('close')
    expect(mr({ action: 'merge' })).toMatchObject({ kind: 'close', merged: true })
    expect(
      mr(
        { action: 'update' },
        {
          changes: {
            labels: {
              previous: [{ title: 'bug' }],
              current: [{ title: 'bug' }, { title: 'preview' }],
            },
          },
        }
      )
    ).toMatchObject({ kind: 'label', addedLabels: ['preview'] })
    expect(mr({ source_project_id: 9 })?.isFork).toBe(true)
    expect(mr({ source_project_id: undefined })?.isFork).toBe(true)
  })

  const giteaPr = (action: string, pr: Record<string, unknown> = {}, event = 'pull_request') =>
    gitea.parseWebhookEvent(
      giteaSigned(
        's',
        {
          action,
          number: 4,
          pull_request: {
            head: { ref: 'feat', sha: sha('d'), repo: { id: 1 } },
            base: { ref: 'main', repo: { id: 1 } },
            labels: [{ name: 'preview' }],
            ...pr,
          },
          repository: { full_name: 'acme/site' },
          sender: { login: 'jsmith' },
        },
        event
      )
    ).pullRequest

  it('maps Gitea pull request actions, forks and label updates', () => {
    expect(giteaPr('opened')).toMatchObject({ kind: 'upsert', isFork: false })
    expect(giteaPr('synchronized')?.kind).toBe('upsert')
    expect(giteaPr('closed', { merged: true })).toMatchObject({ kind: 'close', merged: true })
    expect(giteaPr('edited')?.kind).toBe('other')
    expect(giteaPr('label_updated')).toMatchObject({ kind: 'label', addedLabels: ['preview'] })
    expect(giteaPr('label_updated', {}, 'pull_request_label')?.kind).toBe('label')
    expect(
      giteaPr('opened', { head: { ref: 'feat', sha: sha('d'), repo: { id: 2 } } })?.isFork
    ).toBe(true)
    expect(giteaPr('opened', { head: { ref: 'feat', sha: sha('d') } })?.isFork).toBe(true)
  })
})
