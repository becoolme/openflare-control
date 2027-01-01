import { describe, expect, it } from 'vitest'
import { buildRegistryCredential, parseBuildRegistryUsername } from './buildRegistryCredentials.js'
import {
  buildRegistryActionForMethod,
  buildRegistryRepositoryTeam,
  buildRegistryTokenGrants,
  createBuildRegistryTokenSigner,
  grantBuildRegistryScopes,
  parseBuildRegistryScope,
} from './buildRegistryToken.js'

const pullPrincipal = parseBuildRegistryUsername(
  buildRegistryCredential('s'.repeat(40), { purpose: 'pull', teamId: 'team-a', revision: 1 })
    .username
)!
const pushPrincipal = parseBuildRegistryUsername(
  buildRegistryCredential('s'.repeat(40), { purpose: 'push', teamId: 'team-a', revision: 1 })
    .username
)!

describe('build registry token scopes', () => {
  it('parses repository scopes and defaults actions to pull', () => {
    expect(parseBuildRegistryScope('repository:team-a/api:pull,push')).toEqual({
      type: 'repository',
      name: 'team-a/api',
      actions: ['pull', 'push'],
    })
    expect(parseBuildRegistryScope('repository:team-a/api')).toEqual({
      type: 'repository',
      name: 'team-a/api',
      actions: ['pull'],
    })
    expect(parseBuildRegistryScope('registry:catalog:*')).toBeNull()
    expect(parseBuildRegistryScope('repository:Team-A/api:pull')).toBeNull()
    expect(parseBuildRegistryScope('repository:team-a:pull')).toEqual({
      type: 'repository',
      name: 'team-a',
      actions: ['pull'],
    })
  })

  it('identifies the owning team as the first repository component', () => {
    expect(buildRegistryRepositoryTeam('team-a/api')).toBe('team-a')
    expect(buildRegistryRepositoryTeam('team-a/group/api')).toBe('team-a')
    expect(buildRegistryRepositoryTeam('api')).toBeNull()
    expect(buildRegistryRepositoryTeam('/api')).toBeNull()
    expect(buildRegistryRepositoryTeam('team-a/')).toBeNull()
  })

  it('grants only the principal team prefix and purpose actions', () => {
    expect(
      grantBuildRegistryScopes(pushPrincipal, [
        { type: 'repository', name: 'team-a/api', actions: ['pull', 'push', 'delete'] },
      ])
    ).toEqual([{ type: 'repository', name: 'team-a/api', actions: ['pull', 'push', 'delete'] }])
    // A pull credential keeps only pull even when the client asks for more.
    expect(
      grantBuildRegistryScopes(pullPrincipal, [
        { type: 'repository', name: 'team-a/api', actions: ['pull', 'push'] },
      ])
    ).toEqual([{ type: 'repository', name: 'team-a/api', actions: ['pull'] }])
    // A pull credential asking only for push gets nothing: refuse outright.
    expect(
      grantBuildRegistryScopes(pullPrincipal, [
        { type: 'repository', name: 'team-a/api', actions: ['push'] },
      ])
    ).toBeNull()
  })

  it('refuses any cross-team repository scope', () => {
    expect(
      grantBuildRegistryScopes(pushPrincipal, [
        { type: 'repository', name: 'team-b/api', actions: ['push'] },
      ])
    ).toBeNull()
    expect(
      grantBuildRegistryScopes(pullPrincipal, [
        { type: 'repository', name: 'team-a/api', actions: ['pull'] },
        { type: 'repository', name: 'team-b/api', actions: ['pull'] },
      ])
    ).toBeNull()
  })

  it('maps methods to token actions', () => {
    expect(buildRegistryActionForMethod('GET')).toBe('pull')
    expect(buildRegistryActionForMethod('HEAD')).toBe('pull')
    expect(buildRegistryActionForMethod('POST')).toBe('push')
    expect(buildRegistryActionForMethod('PUT')).toBe('push')
    expect(buildRegistryActionForMethod('DELETE')).toBe('delete')
    expect(buildRegistryActionForMethod('OPTIONS')).toBeNull()
  })
})

describe('build registry token signer', () => {
  it('round-trips issue and verify with the granted access', () => {
    const signer = createBuildRegistryTokenSigner({ key: Buffer.alloc(32, 7), now: () => 1_000 })
    const token = signer.issue({
      principal: pushPrincipal,
      access: [{ type: 'repository', name: 'team-a/api', actions: ['pull', 'push'] }],
      ttlSeconds: 600,
    })
    const claims = signer.verify(token)
    expect(claims).toMatchObject({
      iss: 'openflare-build-registry',
      sub: 'of1.push.team-a.1',
      aud: 'build-registry',
      exp: 1_600,
    })
    expect(buildRegistryTokenGrants(claims!, 'team-a/api', 'push')).toBe(true)
    expect(buildRegistryTokenGrants(claims!, 'team-a/api', 'delete')).toBe(false)
    expect(buildRegistryTokenGrants(claims!, 'team-b/api', 'push')).toBe(false)
  })

  it('rejects expired, tampered and foreign-audience tokens', () => {
    let now = 1_000
    const signer = createBuildRegistryTokenSigner({ key: Buffer.alloc(32, 7), now: () => now })
    const token = signer.issue({ principal: pullPrincipal, access: [], ttlSeconds: 60 })
    now = 1_061
    expect(signer.verify(token)).toBeNull()

    now = 1_000
    const [header, payload, signature] = token.split('.') as [string, string, string]
    expect(signer.verify(`${header}.${payload}.${'a'.repeat(signature.length)}`)).toBeNull()
    expect(signer.verify('not-a-token')).toBeNull()
    expect(signer.verify('')).toBeNull()

    const other = createBuildRegistryTokenSigner({
      service: 'other-service',
      key: Buffer.alloc(32, 7),
      now: () => now,
    })
    expect(
      signer.verify(other.issue({ principal: pullPrincipal, access: [], ttlSeconds: 60 }))
    ).toBeNull()
  })
})
