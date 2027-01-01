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
})
