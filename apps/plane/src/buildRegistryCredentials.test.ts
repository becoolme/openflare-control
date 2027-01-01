import { describe, expect, it } from 'vitest'
import {
  buildRegistryCredential,
  buildRegistryUsername,
  deriveBuildRegistryPassword,
  isBuildRegistryTeamId,
  parseBuildRegistryUsername,
  verifyBuildRegistryPassword,
} from './buildRegistryCredentials.js'

const SECRET = 'build-registry-credential-secret-for-tests-0123456789'

describe('build registry credentials', () => {
  it('mints a canonical username and a verifiable password', () => {
    const credential = buildRegistryCredential(SECRET, {
      purpose: 'push',
      teamId: 'team-a',
      revision: 3,
    })
    expect(credential.username).toBe('of1.push.team-a.3')
    expect(verifyBuildRegistryPassword(SECRET, credential.username, credential.password)).toEqual({
      purpose: 'push',
      teamId: 'team-a',
      revision: 3,
      username: 'of1.push.team-a.3',
    })
  })

  it('derives distinct passwords per purpose, team and revision', () => {
    const base = deriveBuildRegistryPassword(SECRET, 'pull', 'team-a', 1)
    expect(deriveBuildRegistryPassword(SECRET, 'push', 'team-a', 1)).not.toBe(base)
    expect(deriveBuildRegistryPassword(SECRET, 'pull', 'team-b', 1)).not.toBe(base)
    expect(deriveBuildRegistryPassword(SECRET, 'pull', 'team-a', 2)).not.toBe(base)
    expect(
      deriveBuildRegistryPassword(
        'another-secret-that-is-also-long-enough-012345',
        'pull',
        'team-a',
        1
      )
    ).not.toBe(base)
  })

  it('rejects a password minted for a different principal', () => {
    const pull = buildRegistryCredential(SECRET, { purpose: 'pull', teamId: 'team-a', revision: 1 })
    const push = buildRegistryCredential(SECRET, { purpose: 'push', teamId: 'team-a', revision: 1 })
    expect(verifyBuildRegistryPassword(SECRET, push.username, pull.password)).toBeNull()
    expect(verifyBuildRegistryPassword(SECRET, pull.username, `${pull.password}x`)).toBeNull()
    expect(verifyBuildRegistryPassword(SECRET, pull.username, '')).toBeNull()
    expect(verifyBuildRegistryPassword('', pull.username, pull.password)).toBeNull()
  })

  it('rejects malformed usernames and non-canonical revisions', () => {
    for (const username of [
      '',
      'team-a',
      'of1.pull.team-a',
      'of1.pull.team-a.1.extra',
      'of2.pull.team-a.1',
      'of1.admin.team-a.1',
      'of1.pull.Team-A.1',
      'of1.pull.team_a.1',
      'of1.pull.team/a.1',
      'of1.pull..1',
      'of1.pull.team-a.0',
      'of1.pull.team-a.01',
      'of1.pull.team-a.-1',
      'of1.pull.team-a.x',
    ]) {
      expect(parseBuildRegistryUsername(username), username).toBeNull()
    }
    expect(parseBuildRegistryUsername('of1.pull.team-a.12')).toEqual({
      purpose: 'pull',
      teamId: 'team-a',
      revision: 12,
      username: 'of1.pull.team-a.12',
    })
  })

  it('validates team ids against the plane pattern', () => {
    expect(isBuildRegistryTeamId('a')).toBe(true)
    expect(isBuildRegistryTeamId('team-1')).toBe(true)
    expect(isBuildRegistryTeamId('a'.repeat(63))).toBe(true)
    expect(isBuildRegistryTeamId('a'.repeat(64))).toBe(false)
    expect(isBuildRegistryTeamId('-team')).toBe(false)
    expect(isBuildRegistryTeamId('team_a')).toBe(false)
    expect(isBuildRegistryTeamId('')).toBe(false)
  })

  it('refuses to mint for an invalid principal', () => {
    expect(() => buildRegistryUsername('pull', 'Team A', 1)).toThrow(/teamId is invalid/)
    expect(() => buildRegistryUsername('pull', 'team-a', 0)).toThrow(/revision/)
    expect(() => deriveBuildRegistryPassword('', 'pull', 'team-a', 1)).toThrow(/secret is required/)
  })
})
