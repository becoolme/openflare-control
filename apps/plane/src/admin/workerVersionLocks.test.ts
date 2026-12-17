import { describe, expect, it } from 'vitest'
import { versionActivationLockKeys, versionAdmissionLockKeys } from './workerVersionLocks.js'

describe('version lock keys', () => {
  it('takes the team flagship lock for a FLAGSHIP binding', () => {
    const bindings = [{ type: 'FLAGSHIP', resourceId: 'checkout' }]
    expect(versionAdmissionLockKeys('team-a:worker', { bindings })).toContain('flagship:team-a')
    expect(versionActivationLockKeys('team-a', { bindings })).toContain('flagship:team-a')
  })

  it('does not take the flagship lock without a FLAGSHIP binding', () => {
    const bindings = [{ type: 'KV', resourceId: 'namespace' }]
    expect(versionAdmissionLockKeys('team-a:worker', { bindings })).not.toContain('flagship:team-a')
    expect(versionActivationLockKeys('team-a', { bindings })).not.toContain('flagship:team-a')
  })

  it('takes the spelling-independent catalog lock for an R2 binding', () => {
    const keys = versionAdmissionLockKeys('team-a:worker', {
      bindings: [{ type: 'R2', resourceId: 'of-physical-id' }],
    })
    expect(keys).toContain('r2-catalog')
    expect(keys).toContain('r2:of-physical-id')
    expect(keys.indexOf('r2-catalog')).toBeLessThan(keys.indexOf('r2:of-physical-id'))
  })
})
