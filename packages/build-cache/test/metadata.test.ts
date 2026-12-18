import { describe, expect, it } from 'vitest'
import {
  deriveBuildCacheIdentity,
  validateBuildCacheMetadata,
  type BuildCacheMetadata,
} from '../src/index.js'
import {
  BUILDER,
  OTHER_OWNER,
  RUNNER_KEY,
  expectationFor,
  metadataFor,
  scopeInput,
} from './fixtures.js'

const identity = deriveBuildCacheIdentity(scopeInput(), RUNNER_KEY, null)

function json(metadata: BuildCacheMetadata): string {
  return JSON.stringify(metadata)
}

describe('metadata validation', () => {
  it('attaches matching metadata with no lease or its own lease', () => {
    const metadata = metadataFor(identity)
    expect(validateBuildCacheMetadata(json(metadata), expectationFor(identity))).toEqual({
      status: 'attach',
      metadata,
    })

    const leased = metadataFor(identity, {
      lease: { buildId: 'bld_1', expiresAt: '2026-12-08T02:00:00.000Z' },
    })
    expect(validateBuildCacheMetadata(json(leased), expectationFor(identity))).toEqual({
      status: 'attach',
      metadata: leased,
    })
  })

  it('treats missing metadata as a cold cache, not a secret change', () => {
    for (const raw of [null, undefined, '']) {
      const result = validateBuildCacheMetadata(raw, expectationFor(identity))
      expect(result).toEqual({
        status: 'cold',
        reason: 'missing',
        secretGenerationChanged: false,
        previous: null,
      })
    }
  })

  it('quarantines unreadable or impossible metadata', () => {
    expect(validateBuildCacheMetadata('{', expectationFor(identity))).toEqual({
      status: 'quarantine',
      reason: 'unreadable',
      metadata: null,
    })

    const cases: readonly [string, unknown, string][] = [
      ['version', { ...metadataFor(identity), version: 2 }, 'version-mismatch'],
      ['owner', { ...metadataFor(identity), owner: OTHER_OWNER }, 'foreign-owner'],
      ['storage id', { ...metadataFor(identity), storageId: 'e'.repeat(64) }, 'storage-mismatch'],
      ['state', { ...metadataFor(identity), state: 'quarantined' }, 'quarantined'],
      [
        'malformed lease',
        { ...metadataFor(identity), lease: { buildId: 'bld_1' } },
        'malformed-lease',
      ],
      ['timestamp', { ...metadataFor(identity), lastUsedAt: 'not-a-date' }, 'invalid'],
      ['negative size', { ...metadataFor(identity), sizeBytes: -1 }, 'invalid'],
      ['bad scope', { ...metadataFor(identity), cacheScope: 'not-hex' }, 'invalid'],
      ['unknown state', { ...metadataFor(identity), state: 'running' }, 'invalid'],
    ]
    for (const [label, value, reason] of cases) {
      const result = validateBuildCacheMetadata(JSON.stringify(value), expectationFor(identity))
      expect(result, label).toMatchObject({ status: 'quarantine', reason })
    }
  })

  it.each([
    ['scope', { cacheScope: 'b'.repeat(64) }, 'scope-mismatch'],
    ['dockerfile path', { dockerfilePath: 'deploy/Dockerfile' }, 'dockerfile-path-mismatch'],
    ['target', { target: 'runner' }, 'target-mismatch'],
    ['platform', { platform: 'linux/arm64' }, 'platform-mismatch'],
    ['build args', { buildArgsHash: 'c'.repeat(64) }, 'build-args-mismatch'],
    [
      'strategy',
      { strategy: { kind: 'generated', version: 'generated-v1', templateId: 'nuxt@1' } },
      'strategy-mismatch',
    ],
    ['builder', { builder: { ...BUILDER, buildkitVersion: 'v0.20.0' } }, 'builder-mismatch'],
  ] as const)('treats a %s mismatch as cold', (_label, override, reason) => {
    const metadata = metadataFor(identity, override as Partial<BuildCacheMetadata>)
    const result = validateBuildCacheMetadata(json(metadata), expectationFor(identity))
    expect(result).toMatchObject({
      status: 'cold',
      reason,
      secretGenerationChanged: false,
      previous: metadata,
    })
  })

  it('reports a secret generation change only when previous metadata exists', () => {
    const oldIdentity = deriveBuildCacheIdentity(scopeInput(), RUNNER_KEY, { TOKEN: 'one' })
    const newIdentity = deriveBuildCacheIdentity(scopeInput(), RUNNER_KEY, { TOKEN: 'two' })
    const metadata = metadataFor(oldIdentity)
    const expectation = expectationFor(newIdentity, {
      storageId: oldIdentity.storageId,
      cacheScope: oldIdentity.cacheScope,
      secretGeneration: newIdentity.secretGeneration,
    })
    expect(validateBuildCacheMetadata(json(metadata), expectation)).toMatchObject({
      status: 'cold',
      reason: 'secret-generation-changed',
      secretGenerationChanged: true,
      previous: metadata,
    })

    expect(validateBuildCacheMetadata(null, expectation)).toMatchObject({
      status: 'cold',
      reason: 'missing',
      secretGenerationChanged: false,
    })
  })

  it('refuses a lease held by another build', () => {
    const metadata = metadataFor(identity, {
      lease: { buildId: 'bld_other', expiresAt: '2026-12-08T02:00:00.000Z' },
    })
    expect(validateBuildCacheMetadata(json(metadata), expectationFor(identity))).toMatchObject({
      status: 'cold',
      reason: 'leased',
      previous: metadata,
    })
  })

  it('treats an evicting state as cold while it is removed', () => {
    const metadata = metadataFor(identity, { state: 'evicting' })
    expect(validateBuildCacheMetadata(json(metadata), expectationFor(identity))).toMatchObject({
      status: 'cold',
      reason: 'evicting',
    })
  })

  it('ignores a generated template id on a user Dockerfile', () => {
    const metadata = metadataFor(identity, {
      strategy: { kind: 'dockerfile', version: 'dockerfile-v1', templateId: 'ignored' },
    })
    expect(validateBuildCacheMetadata(json(metadata), expectationFor(identity))).toEqual({
      status: 'attach',
      metadata: {
        ...metadata,
        strategy: { kind: 'dockerfile', version: 'dockerfile-v1' },
      },
    })
  })

  it('does not compare provenance fields that are not cache identity inputs', () => {
    const metadata = metadataFor(identity, { lastDeploymentId: 'dep_other' })
    expect(validateBuildCacheMetadata(json(metadata), expectationFor(identity)).status).toBe(
      'attach'
    )
  })
})
