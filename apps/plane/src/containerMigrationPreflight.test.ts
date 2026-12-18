import { describe, expect, it } from 'vitest'
import type { ContainerRollbackFacts, ContainerRollbackTarget } from './containerRollbackPlanner.js'
import { preflightContainerMigration } from './containerMigrationPreflight.js'

const DIGEST = `sha256:${'a'.repeat(64)}`
const target = {
  status: 'ACTIVE' as const,
  hasSpec: true,
  frozen: true,
  imageDigest: DIGEST,
  sourceCommit: '0123456789abcdef0123456789abcdef01234567',
}
const noSourceContainer: ContainerRollbackFacts = {
  containerPresent: false,
  imageCached: false,
  registryDigestAvailable: false,
}
const sourceOnline = { containerPresent: true, imageCached: false, registryDigestAvailable: false }
const targetDigestPullable = {
  containerPresent: false,
  imageCached: false,
  registryDigestAvailable: true,
}

const input = (
  overrides: {
    sourceTarget?: Partial<ContainerRollbackTarget>
    sourceFacts?: ContainerRollbackFacts
    targetTarget?: Partial<ContainerRollbackTarget>
    targetFacts?: ContainerRollbackFacts
  } = {}
) => ({
  source: {
    target: { ...target, ...overrides.sourceTarget },
    facts: overrides.sourceFacts ?? sourceOnline,
  },
  target: {
    target: { ...target, ...overrides.targetTarget },
    facts: overrides.targetFacts ?? targetDigestPullable,
  },
})

describe('container migration preflight', () => {
  it('approves an in-place source and a target that can re-pull the frozen digest', () => {
    const result = preflightContainerMigration(input())
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.source).toMatchObject({ rollbackable: true, mode: 'in-place' })
    expect(result.target).toMatchObject({ rollbackable: true, mode: 're-pull-digest' })
  })

  it('approves a target that must rebuild the image from the frozen commit', () => {
    const result = preflightContainerMigration(
      input({
        targetTarget: { imageDigest: null },
        targetFacts: noSourceContainer,
      })
    )
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.target).toMatchObject({ rollbackable: true, mode: 'rebuild-from-commit' })
  })

  it('refuses when the source has no container to restart in place', () => {
    const result = preflightContainerMigration(input({ sourceFacts: { ...targetDigestPullable } }))
    expect(result).toMatchObject({
      ok: false,
      side: 'source',
      reason: 'source-not-in-place',
      source: { rollbackable: true, mode: 're-pull-digest' },
    })
    if (result.ok) return
    expect(result.explanation).toContain('Pull the frozen image digest')
  })

  it('refuses with the planner reason when the target image is unreachable', () => {
    const result = preflightContainerMigration(
      input({
        targetTarget: { sourceCommit: null },
        targetFacts: noSourceContainer,
      })
    )
    expect(result).toMatchObject({
      ok: false,
      side: 'target',
      reason: 'image-unavailable',
      target: { rollbackable: false, mode: null },
    })
    if (result.ok) return
    expect(result.explanation).toContain('registry no longer serves it')
  })

  it('refuses with the planner reason when the source has no rollback mode', () => {
    const result = preflightContainerMigration(
      input({
        sourceTarget: { imageDigest: null, sourceCommit: null },
        sourceFacts: noSourceContainer,
      })
    )
    expect(result).toMatchObject({
      ok: false,
      side: 'source',
      reason: 'missing-image-digest',
      source: { rollbackable: false, mode: null },
    })
  })

  it('refuses a legacy target row with the planner reason', () => {
    const result = preflightContainerMigration(input({ targetTarget: { frozen: false } }))
    expect(result).toMatchObject({
      ok: false,
      side: 'target',
      reason: 'legacy-deployment',
    })
  })

  it('refuses a target deployment that is no longer active', () => {
    const result = preflightContainerMigration(input({ targetTarget: { status: 'SUPERSEDED' } }))
    expect(result).toMatchObject({
      ok: false,
      side: 'target',
      reason: 'deployment-not-active',
    })
  })

  it('refuses a pre-existing target container as not deployable', () => {
    const result = preflightContainerMigration(
      input({ targetFacts: { ...targetDigestPullable, containerPresent: true } })
    )
    expect(result).toMatchObject({
      ok: false,
      side: 'target',
      reason: 'target-not-deployable',
      target: { rollbackable: true, mode: 'in-place' },
    })
  })
})
