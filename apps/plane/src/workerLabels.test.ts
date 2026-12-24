import { describe, expect, it } from 'vitest'
import { OfControlError } from 'openflare-control'
import {
  applyWorkerLabelPatch,
  parseWorkerLabelFilter,
  parseWorkerLabelFilters,
  parseWorkerLabels,
  validateWorkerLabelKey,
  validateWorkerLabelValue,
} from './workerLabels.js'

function errorMessage(fn: () => void): string {
  try {
    fn()
  } catch (error) {
    // ignore: the test intentionally captures the typed rejection for assertions
    expect(error).toBeInstanceOf(OfControlError)
    expect((error as OfControlError).status).toBe(400)
    return (error as OfControlError).message
  }
  throw new Error('expected validation to fail')
}

describe('worker labels validation', () => {
  it('accepts Kubernetes-style names, prefixes and values', () => {
    for (const key of [
      'tier',
      'app.kubernetes.io/name',
      'example.com/a_b.c-1',
      'a',
      'openflare.app',
      'k'.repeat(63),
    ])
      expect(() => validateWorkerLabelKey(key), key).not.toThrow()
    for (const [key, value] of [
      ['tier', 'critical'],
      ['example.com/owner', 'team_1'],
      ['env', 'Production-1'],
      ['empty', ''],
      ['long', 'v'.repeat(63)],
    ] as const)
      expect(() => validateWorkerLabelValue(key, value), key).not.toThrow()
  })

  it('rejects invalid keys and values and names the offending key', () => {
    expect(errorMessage(() => validateWorkerLabelKey('Bad Key'))).toContain('Bad Key')
    expect(errorMessage(() => validateWorkerLabelKey('Upper'))).toContain('Upper')
    expect(errorMessage(() => validateWorkerLabelKey('k'.repeat(64)))).toContain('k'.repeat(64))
    expect(errorMessage(() => validateWorkerLabelKey('a/b/c'))).toContain('a/b/c')
    expect(errorMessage(() => validateWorkerLabelKey('/name'))).toContain('/name')
    expect(errorMessage(() => validateWorkerLabelKey('prefix/'))).toContain('prefix/')
    expect(errorMessage(() => validateWorkerLabelKey('BAD.example/name'))).toContain(
      'BAD.example/name'
    )
    expect(errorMessage(() => validateWorkerLabelValue('env', 'has space'))).toContain('env')
    expect(errorMessage(() => validateWorkerLabelValue('env', 'v'.repeat(64)))).toContain('env')
    expect(errorMessage(() => validateWorkerLabelValue('env', '-bad'))).toContain('env')
    expect(errorMessage(() => validateWorkerLabelKey('openflare.app/tier'))).toContain(
      'openflare.app/tier'
    )
  })

  it('applies set and remove idempotently and enforces the label count', () => {
    expect(applyWorkerLabelPatch({}, { set: { env: 'prod' } })).toEqual({ env: 'prod' })
    expect(applyWorkerLabelPatch({ env: 'prod' }, { set: { env: 'prod' } })).toEqual({
      env: 'prod',
    })
    expect(applyWorkerLabelPatch({ env: 'prod', tier: 'critical' }, { remove: ['env'] })).toEqual({
      tier: 'critical',
    })
    expect(applyWorkerLabelPatch({ env: 'prod' }, { remove: ['missing'] })).toEqual({
      env: 'prod',
    })
    // A key in both set and remove ends with the set value.
    expect(
      applyWorkerLabelPatch({ env: 'prod' }, { set: { env: 'staging' }, remove: ['env'] })
    ).toEqual({ env: 'staging' })

    const many = Object.fromEntries(Array.from({ length: 32 }, (_, i) => [`k${i}`, 'v']))
    expect(Object.keys(applyWorkerLabelPatch(many, {}))).toHaveLength(32)
    expect(errorMessage(() => applyWorkerLabelPatch(many, { set: { extra: 'v' } }))).toContain('32')
    expect(
      errorMessage(() => applyWorkerLabelPatch({}, { remove: ['openflare.app/tier'] }))
    ).toContain('openflare.app/tier')
  })

  it('parses filters and stored jsonb defensively', () => {
    expect(parseWorkerLabelFilter('app.example.com/tier=critical')).toEqual({
      key: 'app.example.com/tier',
      value: 'critical',
    })
    expect(errorMessage(() => parseWorkerLabelFilter('env'))).toContain('env')
    expect(errorMessage(() => parseWorkerLabelFilter('Bad=value'))).toContain('Bad')
    expect(errorMessage(() => parseWorkerLabelFilter('openflare.app/tier=x'))).toContain(
      'openflare.app/tier'
    )
    expect(parseWorkerLabelFilters(['env=prod'])).toEqual([{ key: 'env', value: 'prod' }])
    expect(errorMessage(() => parseWorkerLabelFilters(Array(33).fill('env=prod')))).toContain('32')
    expect(parseWorkerLabels(null)).toEqual({})
    expect(parseWorkerLabels(['a'])).toEqual({})
    expect(parseWorkerLabels({ b: '2', a: '1', n: 3 })).toEqual({ a: '1', b: '2' })
  })
})
