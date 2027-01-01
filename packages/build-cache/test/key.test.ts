import { describe, expect, it } from 'vitest'
import {
  BuildCachePolicyError,
  buildCacheScope,
  canonicalJson,
  computeBuildCacheStorageId,
  computeSecretGeneration,
  deriveBuildCacheIdentity,
  hashBuildArgs,
  sha256Hex,
  type BuildCacheScopeInput,
} from '../src/index.js'
import {
  BUILDER,
  OTHER_OWNER,
  OTHER_RUNNER_KEY,
  OWNER,
  RUNNER_KEY,
  STRATEGY,
  scopeInput,
} from './fixtures.js'

function expectCode(fn: () => unknown, code: string): void {
  try {
    fn()
    throw new Error(`expected ${code}`)
  } catch (error) {
    expect(error).toBeInstanceOf(BuildCachePolicyError)
    expect((error as BuildCachePolicyError).code).toBe(code)
  }
}

describe('canonical JSON', () => {
  it('sorts object keys at every level and keeps array order', () => {
    const value = { z: 1, a: { b: [3, 2, 1], a: 'x' } }
    expect(canonicalJson(value)).toBe('{"a":{"a":"x","b":[3,2,1]},"z":1}')
  })

  it('rejects values without a JSON representation', () => {
    expectCode(() => canonicalJson(Number.NaN), 'INVALID_CANONICAL_VALUE')
    expectCode(() => canonicalJson(Number.POSITIVE_INFINITY), 'INVALID_CANONICAL_VALUE')
  })

  it('uses lower-case SHA-256 hex', () => {
    expect(sha256Hex('abc')).toMatch(/^[0-9a-f]{64}$/)
    expect(sha256Hex('abc')).toBe(
      'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad'
    )
  })
})

describe('cache scope', () => {
  it('is stable across build-argument and object property order', () => {
    const first = buildCacheScope(scopeInput({ buildArgs: { B: '2', A: '1' } }))
    const second = buildCacheScope(
      scopeInput({
        owner: {
          containerId: OWNER.containerId,
          environmentId: OWNER.environmentId,
          projectId: OWNER.projectId,
          teamId: OWNER.teamId,
        },
        buildArgs: { A: '1', B: '2' },
      })
    )
    expect(first).toBe(second)
    expect(first).toMatch(/^[0-9a-f]{64}$/)
  })

  it('never includes commit, ref, context digest or build id', () => {
    const base = scopeInput()
    const withUntrustedExtras = {
      ...base,
      commitSha: 'f'.repeat(40),
      branch: 'main',
      ref: 'refs/heads/main',
      contextDigest: 'e'.repeat(64),
      buildId: 'bld_123',
      attempt: 7,
    } as BuildCacheScopeInput
    expect(buildCacheScope(withUntrustedExtras)).toBe(buildCacheScope(base))
  })

  it('changes with every documented input', () => {
    const base = buildCacheScope(scopeInput())
    const variants: readonly [string, BuildCacheScopeInput][] = [
      ['owner', scopeInput({ owner: OTHER_OWNER })],
      ['dockerfile path', scopeInput({ dockerfilePath: 'deploy/Dockerfile' })],
      ['target', scopeInput({ target: 'runner' })],
      ['platform', scopeInput({ platform: 'linux/arm64' })],
      ['build argument name', scopeInput({ buildArgs: { OTHER: 'production' } })],
      ['build argument value', scopeInput({ buildArgs: { NODE_ENV: 'staging' } })],
      [
        'strategy version',
        scopeInput({ strategy: { kind: 'dockerfile', version: 'dockerfile-v2' } }),
      ],
      [
        'generated template',
        scopeInput({
          strategy: { kind: 'generated', version: 'generated-v1', templateId: 'nuxt@1' },
        }),
      ],
      ['builder version', scopeInput({ builder: { ...BUILDER, buildkitVersion: 'v0.20.0' } })],
      ['frontend', scopeInput({ builder: { ...BUILDER, frontend: 'dockerfile.v1' } })],
    ]
    for (const [label, variant] of variants) expect(buildCacheScope(variant), label).not.toBe(base)
  })

  it('changes when a generated template id changes', () => {
    const nuxt = buildCacheScope(
      scopeInput({ strategy: { kind: 'generated', version: 'generated-v1', templateId: 'nuxt@1' } })
    )
    const next = buildCacheScope(
      scopeInput({ strategy: { kind: 'generated', version: 'generated-v1', templateId: 'next@1' } })
    )
    expect(nuxt).not.toBe(next)
  })

  it('hashes build argument values and stays stable', () => {
    const first = hashBuildArgs({ TOKEN: 'value-one', OTHER: 'x' })
    const second = hashBuildArgs({ OTHER: 'x', TOKEN: 'value-one' })
    expect(first).toBe(second)
    expect(first).not.toContain('value-one')
    expect(hashBuildArgs({ TOKEN: 'value-two' })).not.toBe(hashBuildArgs({ TOKEN: 'value-one' }))
  })

  it('rejects invalid identity inputs', () => {
    expectCode(
      () => buildCacheScope(scopeInput({ owner: { ...OWNER, teamId: '' } })),
      'INVALID_OWNER'
    )
    expectCode(
      () => buildCacheScope(scopeInput({ dockerfilePath: './Dockerfile' })),
      'INVALID_DOCKERFILE_PATH'
    )
    expectCode(
      () => buildCacheScope(scopeInput({ dockerfilePath: '../Dockerfile' })),
      'INVALID_DOCKERFILE_PATH'
    )
    expectCode(
      () => buildCacheScope(scopeInput({ dockerfilePath: 'a//b' })),
      'INVALID_DOCKERFILE_PATH'
    )
    expectCode(() => buildCacheScope(scopeInput({ platform: 'linux' })), 'INVALID_PLATFORM')
    expectCode(() => buildCacheScope(scopeInput({ target: 'bad\nstage' })), 'INVALID_TARGET')
    expectCode(
      () => buildCacheScope(scopeInput({ buildArgs: { 'BAD NAME': 'x' } })),
      'INVALID_BUILD_ARGS'
    )
    expectCode(
      () =>
        buildCacheScope(scopeInput({ strategy: { kind: 'generated', version: 'generated-v1' } })),
      'INVALID_STRATEGY'
    )
    expectCode(
      () => buildCacheScope(scopeInput({ builder: { ...BUILDER, frontend: '' } })),
      'INVALID_BUILDER'
    )
  })
})

describe('secret generation', () => {
  it('is none without secrets', () => {
    expect(computeSecretGeneration(RUNNER_KEY, null)).toBe('none')
    expect(computeSecretGeneration(RUNNER_KEY, {})).toBe('none')
    expect(computeSecretGeneration(RUNNER_KEY, [])).toBe('none')
  })

  it('is stable for the same secret set in any order', () => {
    const first = computeSecretGeneration(RUNNER_KEY, { B: 'two', A: 'one' })
    const second = computeSecretGeneration(RUNNER_KEY, [
      ['A', 'one'],
      ['B', 'two'],
    ])
    expect(first).toBe(second)
    expect(first).toMatch(/^[0-9a-f]{64}$/)
  })

  it('changes when a value, name or the runner key changes', () => {
    const base = computeSecretGeneration(RUNNER_KEY, { TOKEN: 'one' })
    expect(computeSecretGeneration(RUNNER_KEY, { TOKEN: 'two' })).not.toBe(base)
    expect(computeSecretGeneration(RUNNER_KEY, { TOKEN: 'one', EXTRA: 'x' })).not.toBe(base)
    expect(computeSecretGeneration(RUNNER_KEY, { OTHER: 'one' })).not.toBe(base)
    expect(computeSecretGeneration(OTHER_RUNNER_KEY, { TOKEN: 'one' })).not.toBe(base)
  })

  it('never returns the raw secret value', () => {
    const generation = computeSecretGeneration(RUNNER_KEY, { TOKEN: 'super-secret-value' })
    expect(generation).not.toContain('super-secret-value')
    expect(generation).not.toContain('TOKEN')
  })

  it('handles empty secret values as real secrets', () => {
    expect(computeSecretGeneration(RUNNER_KEY, { TOKEN: '' })).not.toBe('none')
  })

  it('rejects an invalid runner key or secret set', () => {
    expectCode(
      () => computeSecretGeneration(new Uint8Array(31), { TOKEN: 'x' }),
      'INVALID_RUNNER_KEY'
    )
    expectCode(() => computeSecretGeneration(new Uint8Array(31), null), 'INVALID_RUNNER_KEY')
    expectCode(
      () =>
        computeSecretGeneration(RUNNER_KEY, [
          ['A', 'one'],
          ['A', 'two'],
        ]),
      'INVALID_SECRETS'
    )
    expectCode(() => computeSecretGeneration(RUNNER_KEY, { '': 'x' }), 'INVALID_SECRETS')
    expectCode(
      () => computeSecretGeneration(RUNNER_KEY, { TOKEN: 1 as unknown as string }),
      'INVALID_SECRETS'
    )
  })
})

describe('storage id and combined identity', () => {
  it('is scoped by both the public scope and secret generation', () => {
    const scope = 'a'.repeat(64)
    const generation = 'b'.repeat(64)
    const base = computeBuildCacheStorageId(scope, generation)
    expect(base).toMatch(/^[0-9a-f]{64}$/)
    expect(computeBuildCacheStorageId('c'.repeat(64), generation)).not.toBe(base)
    expect(computeBuildCacheStorageId(scope, 'd'.repeat(64))).not.toBe(base)
    expect(computeBuildCacheStorageId(scope, 'none')).not.toBe(base)
  })

  it('rejects a path or an unsupported digest', () => {
    expectCode(() => computeBuildCacheStorageId('not-a-scope', 'none'), 'INVALID_SCOPE')
    expectCode(() => computeBuildCacheStorageId('A'.repeat(64), 'none'), 'INVALID_SCOPE')
    expectCode(() => computeBuildCacheStorageId('a'.repeat(64), 'raw-secret'), 'INVALID_SCOPE')
  })

  it('derives the same values as the individual helpers', () => {
    const input = scopeInput()
    const identity = deriveBuildCacheIdentity(input, RUNNER_KEY, { TOKEN: 'value' })
    expect(identity.cacheScope).toBe(buildCacheScope(input))
    expect(identity.buildArgsHash).toBe(hashBuildArgs(input.buildArgs))
    expect(identity.secretGeneration).toBe(computeSecretGeneration(RUNNER_KEY, { TOKEN: 'value' }))
    expect(identity.storageId).toBe(
      computeBuildCacheStorageId(identity.cacheScope, identity.secretGeneration)
    )
  })

  it('different owners cannot collide even with the same inputs', () => {
    const first = deriveBuildCacheIdentity(scopeInput(), RUNNER_KEY, { TOKEN: 'value' })
    const second = deriveBuildCacheIdentity(scopeInput({ owner: OTHER_OWNER }), RUNNER_KEY, {
      TOKEN: 'value',
    })
    expect(first.storageId).not.toBe(second.storageId)
  })

  it('different secrets select a different state for the same scope', () => {
    const first = deriveBuildCacheIdentity(scopeInput(), RUNNER_KEY, { TOKEN: 'one' })
    const second = deriveBuildCacheIdentity(scopeInput(), RUNNER_KEY, { TOKEN: 'two' })
    expect(first.cacheScope).toBe(second.cacheScope)
    expect(first.storageId).not.toBe(second.storageId)
  })

  it('records the configured strategy separately from the builder', () => {
    const input = scopeInput({ strategy: STRATEGY })
    expect(buildCacheScope(input)).toBe(buildCacheScope(scopeInput({ strategy: STRATEGY })))
  })
})
