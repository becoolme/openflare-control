import { describe, expect, it } from 'vitest'
import { planContainerRollback } from './containerRollbackPlanner.js'

const DIGEST = `sha256:${'a'.repeat(64)}`
const target = { status: 'ACTIVE' as const, hasSpec: true, frozen: true, imageDigest: DIGEST }
const facts = { containerPresent: false, imageCached: false, registryDigestAvailable: false }

describe('container rollback planner', () => {
  it('prefers in-place restart when the deployment container is still present', () => {
    const plan = planContainerRollback(target, {
      containerPresent: true,
      imageCached: true,
      registryDigestAvailable: true,
    })
    expect(plan).toMatchObject({ rollbackable: true, mode: 'in-place', reason: null })
  })

  it('redeploys the pinned digest when the image is still cached locally', () => {
    const plan = planContainerRollback(target, {
      ...facts,
      imageCached: true,
      registryDigestAvailable: true,
    })
    expect(plan).toMatchObject({ rollbackable: true, mode: 'redeploy-pinned' })
  })

  it('re-pulls the same digest when the local cache lost it', () => {
    const plan = planContainerRollback(target, {
      ...facts,
      registryDigestAvailable: true,
    })
    expect(plan).toMatchObject({ rollbackable: true, mode: 're-pull-digest' })
  })

  it('rebuilds a git-sourced image from its frozen commit as the last fallback', () => {
    const plan = planContainerRollback(
      { ...target, sourceCommit: '0123456789abcdef0123456789abcdef01234567' },
      facts
    )
    expect(plan).toMatchObject({ rollbackable: true, mode: 'rebuild-from-commit' })
    expect(plan.explanation).toContain('0123456789ab')
  })

  it('reports a GC-collected digest as image-gone instead of a registry re-pull', () => {
    const plan = planContainerRollback(target, {
      ...facts,
      registryDigestAvailable: true,
      imageCollected: true,
    })
    expect(plan).toMatchObject({ rollbackable: false, mode: null, reason: 'image-gone' })
    expect(plan.explanation).toContain('collected')
  })

  it('still restarts in place or rebuilds when the digest was collected', () => {
    // A present container and a rebuildable source commit never touch the
    // deleted registry tag, so collection must not block those modes.
    expect(
      planContainerRollback(target, {
        containerPresent: true,
        imageCached: false,
        registryDigestAvailable: false,
        imageCollected: true,
      })
    ).toMatchObject({ rollbackable: true, mode: 'in-place' })
    expect(
      planContainerRollback(
        { ...target, sourceCommit: '0123456789abcdef0123456789abcdef01234567' },
        { ...facts, registryDigestAvailable: true, imageCollected: true }
      )
    ).toMatchObject({ rollbackable: true, mode: 'rebuild-from-commit' })
  })

  it('reports an impossible rollback when no mode can restore the image', () => {
    const plan = planContainerRollback(target, facts)
    expect(plan).toMatchObject({ rollbackable: false, mode: null, reason: 'image-unavailable' })
  })

  it('refuses legacy rows whose digest and resolved config were not frozen', () => {
    const plan = planContainerRollback(
      { ...target, frozen: false, imageDigest: null },
      { containerPresent: true, imageCached: true, registryDigestAvailable: true }
    )
    expect(plan).toMatchObject({ rollbackable: false, reason: 'legacy-deployment' })
  })

  it('reports a frozen row whose sealed snapshot cannot be decrypted as corrupt', () => {
    // Distinguishable from legacy state: the deployment did freeze a
    // snapshot, but the plane cannot read it with the current secrets key.
    const plan = planContainerRollback(
      { ...target, snapshotCorrupt: true },
      { containerPresent: true, imageCached: true, registryDigestAvailable: true }
    )
    expect(plan).toMatchObject({ rollbackable: false, mode: null, reason: 'snapshot-corrupt' })
    expect(plan.explanation).toContain('cannot be decrypted')
  })

  it('reports a frozen row with no usable digest', () => {
    const plan = planContainerRollback({ ...target, imageDigest: null }, facts)
    expect(plan).toMatchObject({ rollbackable: false, reason: 'missing-image-digest' })
  })

  it('refuses a deployment that is not active even when its image facts look usable', () => {
    const plan = planContainerRollback(
      { ...target, status: 'BUILDING' },
      { containerPresent: true, imageCached: true, registryDigestAvailable: true }
    )
    expect(plan).toMatchObject({ rollbackable: false, reason: 'deployment-not-active' })
  })

  it('refuses an active row without a deployable spec', () => {
    const plan = planContainerRollback(
      { ...target, hasSpec: false },
      {
        containerPresent: true,
        imageCached: true,
        registryDigestAvailable: true,
      }
    )
    expect(plan).toMatchObject({ rollbackable: false, reason: 'missing-deployment-spec' })
  })
})
