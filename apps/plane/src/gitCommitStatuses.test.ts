import { describe, expect, it } from 'vitest'
import { GIT_DEPLOYMENT_STATUSES, type GitDeploymentStatus } from './gitDeployments.js'
import {
  GIT_COMMIT_STATUS_STATES,
  GIT_DEPLOYMENT_COMMIT_STATUS,
  GIT_PREVIEW_COMMIT_STATUS,
  commitStatusBackoffSeconds,
  commitStatusExternalId,
  commitStatusPayloadDigest,
  deploymentCommitStatus,
  deploymentCommitStatusInput,
  previewCommitStatus,
  summarizeGitCommitStatuses,
} from './gitCommitStatuses.js'

const SHA = '0123456789abcdef0123456789abcdef01234567'

describe('deployment commit status mapping', () => {
  it('covers every deployment state with a valid forge state and description', () => {
    expect(Object.keys(GIT_DEPLOYMENT_COMMIT_STATUS).sort()).toEqual(
      [...GIT_DEPLOYMENT_STATUSES].sort()
    )
    for (const status of GIT_DEPLOYMENT_STATUSES) {
      const mapping = GIT_DEPLOYMENT_COMMIT_STATUS[status]
      expect(GIT_COMMIT_STATUS_STATES).toContain(mapping.state)
      expect(mapping.description.length).toBeGreaterThan(0)
      expect(mapping.description.length).toBeLessThanOrEqual(140)
    }
  })

  it('maps queued and executing states to pending and terminals to a result', () => {
    const pending: GitDeploymentStatus[] = [
      'QUEUED',
      'CLONING',
      'BUILDING',
      'UPLOADING',
      'DEPLOYING',
      'VERIFYING',
    ]
    for (const status of pending) {
      expect(deploymentCommitStatus(status).state, status).toBe('pending')
    }
    expect(deploymentCommitStatus('SUCCEEDED')).toEqual({
      state: 'success',
      description: 'deployment succeeded',
    })
    expect(deploymentCommitStatus('SUPERSEDED').state).toBe('failure')
    expect(deploymentCommitStatus('CANCELED').state).toBe('failure')
    expect(deploymentCommitStatus('FAILED', 'BUILD_FAILED')).toEqual({
      state: 'failure',
      description: 'deployment failed: BUILD_FAILED',
    })
    expect(deploymentCommitStatus('FAILED', 'RUNNER_INTERNAL_ERROR')).toEqual({
      state: 'error',
      description: 'deployment failed: RUNNER_INTERNAL_ERROR',
    })
  })

  it('covers preview states that never create a deployment row', () => {
    expect(GIT_PREVIEW_COMMIT_STATUS.AWAITING_APPROVAL.state).toBe('pending')
    expect(GIT_PREVIEW_COMMIT_STATUS.QUOTA_BLOCKED.state).toBe('failure')
    expect(GIT_PREVIEW_COMMIT_STATUS.BLOCKED.state).toBe('failure')
    expect(previewCommitStatus('BLOCKED', 'Production Worker not found')).toEqual({
      state: 'failure',
      description: 'preview blocked: Production Worker not found',
    })
  })

  it('keeps the context and target URL deterministic for the outbox', () => {
    const row = {
      deployment_id: 'gd0123456789abcdef01234567',
      provider: 'github',
      repo_owner: 'acme',
      repo_name: 'site',
      commit_sha: SHA,
      ref: 'refs/heads/main',
      worker_name: 'site',
      status: 'SUCCEEDED',
      error_code: null,
      metadata: {},
      installation_id: '123456',
      connection_id: null,
      team_id: 'team',
    }
    expect(deploymentCommitStatusInput(row)).toMatchObject({
      context: 'openflare/git-deploy',
      state: 'success',
      targetUrl: null,
    })
    const preview = deploymentCommitStatusInput({
      ...row,
      ref: 'refs/pull/7/head',
      worker_name: 'pr-7--site',
      metadata: {
        preview: { previewId: 'pv0123456789abcdefghijklmn', url: 'https://pr-7--site.example/' },
      },
    })
    expect(preview.context).toBe('openflare/preview')
    expect(preview.previewId).toBe('pv0123456789abcdefghijklmn')
    expect(preview.targetUrl).toBe('https://pr-7--site.example/')
    expect(
      deploymentCommitStatusInput(row, { consoleBaseUrl: 'https://console.example/' }).targetUrl
    ).toBeNull()
  })
})

describe('commit status idempotency inputs', () => {
  it('builds one external id per provider, repository, commit and context', () => {
    const base = {
      provider: 'github',
      repoOwner: 'acme',
      repoName: 'site',
      commitSha: SHA,
      context: 'openflare/git-deploy' as const,
    }
    const id = commitStatusExternalId(base)
    expect(id).toMatch(/^[0-9a-f]{64}$/)
    expect(commitStatusExternalId(base)).toBe(id)
    expect(commitStatusExternalId({ ...base, context: 'openflare/preview' })).not.toBe(id)
    expect(commitStatusExternalId({ ...base, provider: 'gitlab' })).not.toBe(id)
  })

  it('changes the digest only when the delivered payload changes', () => {
    const base = { state: 'pending' as const, description: 'deployment queued', targetUrl: null }
    expect(commitStatusPayloadDigest(base)).toBe(commitStatusPayloadDigest({ ...base }))
    expect(commitStatusPayloadDigest({ ...base, state: 'success' })).not.toBe(
      commitStatusPayloadDigest(base)
    )
    expect(commitStatusPayloadDigest({ ...base, description: 'build started' })).not.toBe(
      commitStatusPayloadDigest(base)
    )
  })

  it('backs off exponentially with a cap', () => {
    expect(commitStatusBackoffSeconds(1)).toBe(30)
    expect(commitStatusBackoffSeconds(2)).toBe(60)
    expect(commitStatusBackoffSeconds(20)).toBe(3600)
  })

  it('summarises delivery states for the deployment detail metric', () => {
    expect(
      summarizeGitCommitStatuses([
        { status: 'pending' },
        { status: 'sending' },
        { status: 'delivered' },
        { status: 'delivered' },
        { status: 'failed' },
      ])
    ).toEqual({ total: 5, pending: 1, sending: 1, delivered: 2, failed: 1 })
  })
})
