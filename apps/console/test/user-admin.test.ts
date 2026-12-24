import { describe, expect, it } from 'vitest'
import { isLastEnabledOwner, isSelfUser, roleRank, userDetailsPatch } from '~/utils/userAdmin'

describe('user administration helpers', () => {
  it('ranks roles so the console can spot a self-demotion', () => {
    expect(roleRank('owner')).toBeGreaterThan(roleRank('admin'))
    expect(roleRank('admin')).toBeGreaterThan(roleRank('member'))
  })

  it('recognizes the signed-in user only when the login matches', () => {
    expect(isSelfUser({ login: 'alice' }, 'alice')).toBe(true)
    expect(isSelfUser({ login: 'alice' }, 'bob')).toBe(false)
    expect(isSelfUser({ login: 'alice' }, null)).toBe(false)
  })

  it('treats an owner as the last enabled owner unless another enabled owner exists', () => {
    const sole = { login: 'a', role: 'owner' as const }
    const member = { login: 'b', role: 'member' as const }
    const disabledOwner = { login: 'c', role: 'owner' as const, disabled: true }
    const enabledOwner = { login: 'd', role: 'owner' as const, disabled: false }
    expect(isLastEnabledOwner(sole, [{ ...sole, disabled: false }, member])).toBe(true)
    expect(isLastEnabledOwner(sole, [{ ...sole, disabled: false }, disabledOwner])).toBe(true)
    expect(isLastEnabledOwner(sole, [{ ...sole, disabled: false }, enabledOwner])).toBe(false)
    expect(isLastEnabledOwner(member, [sole, member])).toBe(false)
  })

  it('sends only changed detail fields and uses null to clear them', () => {
    const current = { email: 'a@example.com', displayName: 'Alice' }
    expect(userDetailsPatch(current, { email: 'a@example.com', displayName: 'Alice' })).toBeNull()
    expect(userDetailsPatch(current, { email: 'B@example.com ', displayName: 'Alice' })).toEqual({
      email: 'b@example.com',
    })
    expect(userDetailsPatch(current, { email: '', displayName: '' })).toEqual({
      email: null,
      displayName: null,
    })
    expect(
      userDetailsPatch({ email: null, displayName: null }, { email: '', displayName: 'New' })
    ).toEqual({ displayName: 'New' })
  })
})
