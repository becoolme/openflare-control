import { describe, expect, it } from 'vitest'
import { decideGitPushOrdering, type GitPushOrderingFacts } from './gitWebhookIntake.js'

const SHA_A = 'a'.repeat(40)
const SHA_B = 'b'.repeat(40)
const SHA_C = 'c'.repeat(40)

function facts(overrides: Partial<GitPushOrderingFacts> = {}): GitPushOrderingFacts {
  return {
    queuedDeploymentId: null,
    queuedStatus: null,
    exactDeploymentId: null,
    exactStatus: null,
    exactIsStaleRecord: false,
    commitDeploymentId: null,
    commitIsBefore: false,
    beforeIsKnown: false,
    headCommitSha: null,
    headDeploymentId: null,
    commitSha: SHA_B,
    beforeCommitSha: SHA_A,
    ...overrides,
  }
}

describe('git push ordering decision', () => {
  it('enqueues the first push and an in-order push from the current head', () => {
    expect(decideGitPushOrdering(facts())).toEqual({ kind: 'enqueue' })
    expect(
      decideGitPushOrdering(
        facts({
          beforeIsKnown: true,
          headCommitSha: SHA_A,
          headDeploymentId: 'gd-head',
        })
      )
    ).toEqual({ kind: 'enqueue' })
  })

  it('deduplicates a commit that is already queued', () => {
    expect(
      decideGitPushOrdering(facts({ queuedDeploymentId: 'gd-queued', queuedStatus: 'QUEUED' }))
    ).toEqual({ kind: 'duplicate', deploymentId: 'gd-queued', status: 'QUEUED' })
  })

  it('deduplicates an exact redelivery of an already-processed push under a new delivery id', () => {
    expect(
      decideGitPushOrdering(
        facts({
          exactDeploymentId: 'gd-done',
          exactStatus: 'SUCCEEDED',
          headCommitSha: SHA_B,
          headDeploymentId: 'gd-done',
        })
      )
    ).toEqual({ kind: 'duplicate', deploymentId: 'gd-done', status: 'SUCCEEDED' })
  })

  it('references the stale record instead of inserting a second one on replay', () => {
    expect(
      decideGitPushOrdering(
        facts({
          exactDeploymentId: 'gd-stale',
          exactStatus: 'SUPERSEDED',
          exactIsStaleRecord: true,
        })
      )
    ).toMatchObject({ kind: 'stale', deploymentId: 'gd-stale', reason: 'exact-stale-record' })
  })

  it('marks a known commit with a different before as stale, without a new record', () => {
    expect(
      decideGitPushOrdering(
        facts({ commitDeploymentId: 'gd-old', headCommitSha: SHA_C, headDeploymentId: 'gd-head' })
      )
    ).toEqual({
      kind: 'stale',
      deploymentId: 'gd-old',
      headDeploymentId: 'gd-head',
      headCommitSha: SHA_C,
      reason: 'known-commit',
    })
  })

  it('marks a delayed ancestor whose commit is the current head before-tip as stale', () => {
    // Push B (before=A, after=B) was processed first; A arrives afterwards.
    expect(
      decideGitPushOrdering(
        facts({
          commitSha: SHA_A,
          beforeCommitSha: SHA_C,
          commitIsBefore: true,
          headCommitSha: SHA_B,
          headDeploymentId: 'gd-head',
        })
      )
    ).toEqual({
      kind: 'stale',
      deploymentId: null,
      headDeploymentId: 'gd-head',
      headCommitSha: SHA_B,
      reason: 'known-before',
    })
  })

  it('marks a push generated before the current head as stale even if its commit is unknown', () => {
    // A later push jumped over this commit, so it never became a processed
    // tip, but its before tip is known and is no longer the head.
    expect(
      decideGitPushOrdering(
        facts({
          beforeIsKnown: true,
          headCommitSha: SHA_C,
          headDeploymentId: 'gd-head',
        })
      )
    ).toEqual({
      kind: 'stale',
      deploymentId: null,
      headDeploymentId: 'gd-head',
      headCommitSha: SHA_C,
      reason: 'ancestor-before',
    })
  })

  it('enqueues a force-push rollback to an earlier commit from the current head', () => {
    // Head is C; the branch is force-pushed back to the already-deployed B.
    expect(
      decideGitPushOrdering(
        facts({
          commitSha: SHA_B,
          beforeCommitSha: SHA_C,
          commitDeploymentId: 'gd-b',
          commitIsBefore: true,
          headCommitSha: SHA_C,
          headDeploymentId: 'gd-c',
        })
      )
    ).toEqual({ kind: 'enqueue' })
    // Replaying that same rollback is still an exact duplicate.
    expect(
      decideGitPushOrdering(
        facts({
          commitSha: SHA_B,
          beforeCommitSha: SHA_C,
          exactDeploymentId: 'gd-rollback',
          exactStatus: 'SUCCEEDED',
          commitDeploymentId: 'gd-b',
          headCommitSha: SHA_B,
          headDeploymentId: 'gd-rollback',
        })
      )
    ).toEqual({ kind: 'duplicate', deploymentId: 'gd-rollback', status: 'SUCCEEDED' })
  })

  it('enqueues a push whose before tip is unknown (recreated branch or new history)', () => {
    expect(
      decideGitPushOrdering(
        facts({ beforeIsKnown: false, headCommitSha: SHA_C, headDeploymentId: 'gd-head' })
      )
    ).toEqual({ kind: 'enqueue' })
  })
})
