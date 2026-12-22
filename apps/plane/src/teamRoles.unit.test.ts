import { describe, expect, it } from 'vitest'
import { canDeployWithTeamRole, canManageTeamWithRole, TEAM_ROLES } from './teamRoles.js'

describe('team role helpers', () => {
  it('pins the role order and inheritance boundary', () => {
    expect(TEAM_ROLES).toEqual(['viewer', 'deployer', 'owner'])
    expect(canDeployWithTeamRole('viewer')).toBe(false)
    expect(canDeployWithTeamRole('deployer')).toBe(true)
    expect(canDeployWithTeamRole('owner')).toBe(true)
    expect(canManageTeamWithRole('viewer')).toBe(false)
    expect(canManageTeamWithRole('deployer')).toBe(false)
    expect(canManageTeamWithRole('owner')).toBe(true)
  })
})
