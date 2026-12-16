import { describe, expect, it } from 'vitest'
import { createSecretsCipher } from './secretsCipher.js'
import {
  buildEnvSnapshot,
  currentEnvSnapshot,
  decryptEnvSnapshot,
  diffEnvironment,
  encryptEnvSnapshot,
  specWithFrozenEnv,
} from './containerRollbackState.js'
import type { ContainerSpec } from './containerSpec.js'

const cipher = createSecretsCipher('rollback-state-test-key')
const spec = {
  image: 'example.com/app@sha256:' + 'a'.repeat(64),
  env: [
    { name: 'MODE', value: 'prod' },
    { name: 'CHANGED', value: 'before' },
    { name: 'REMOVED', value: 'back' },
  ],
  ports: [],
  instance: { vcpuMicros: 1, memoryMib: 256, diskMb: 2000 },
  replicas: 1,
  volumes: [],
  restartPolicy: 'always',
} satisfies ContainerSpec

describe('container rollback environment state', () => {
  it('seals and restores the frozen var/secret values', () => {
    const frozen = buildEnvSnapshot(spec, [{ name: 'TOKEN', value: 'secret-before', asFile: true }])
    const sealed = encryptEnvSnapshot(cipher, frozen, 'env_test_snapshot')
    expect(sealed).not.toContain('secret-before')
    expect(decryptEnvSnapshot(cipher, sealed, 'env_test_snapshot')).toEqual(frozen)
  })

  it('diffs changed, removed and added keys without exposing values', () => {
    const frozen = buildEnvSnapshot(spec, [
      { name: 'SECRET_CHANGED', value: 'before', asFile: false },
      { name: 'SECRET_REMOVED', value: 'before', asFile: false },
    ])
    const current = currentEnvSnapshot(
      {
        ...spec,
        env: [
          { name: 'MODE', value: 'prod' },
          { name: 'CHANGED', value: 'after' },
          { name: 'ADDED', value: 'new' },
        ],
      },
      [
        { name: 'SECRET_CHANGED', value: 'after', asFile: false },
        { name: 'SECRET_ADDED', value: 'new', asFile: true },
      ]
    )
    expect(diffEnvironment(frozen, current)).toEqual({
      frozenWins: ['CHANGED', 'SECRET_CHANGED'],
      removedSince: ['REMOVED', 'SECRET_REMOVED'],
      addedSince: ['ADDED', 'SECRET_ADDED'],
    })
    expect(JSON.stringify(diffEnvironment(frozen, current))).not.toContain('after')
  })

  it('treats a var/secret kind change as changed even when the value matches', () => {
    const frozen = buildEnvSnapshot(spec, [{ name: 'MODE', value: 'prod', asFile: false }])
    // Invalid in a real deployment because the namespace cannot overlap; the
    // fixture models pre/post states rather than one simultaneously-valid state.
    frozen.vars = frozen.vars.filter((entry) => entry.name !== 'MODE')
    const current = buildEnvSnapshot(spec, [])
    expect(diffEnvironment(frozen, current).frozenWins).toContain('MODE')
  })

  it('materializes the frozen spec with the snapshot var list', () => {
    const frozen = buildEnvSnapshot(spec, [])
    const restored = specWithFrozenEnv({ ...spec, env: [] }, frozen)
    expect(restored.env).toEqual([...spec.env].sort((a, b) => a.name.localeCompare(b.name)))
    expect(restored.image).toBe(spec.image)
  })
})
