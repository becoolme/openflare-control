import { describe, expect, it } from 'vitest'
import {
  assertCredentialScope,
  createImageDigestResolver,
  imageIdentity,
  imageManifestTokenScope,
  normalizeRegistryHost,
  registryAddressGuard,
} from './imageResolver.js'

const credential = {
  registry: 'ghcr.io',
  username: 'bot',
  password: 'pat',
  repositoryPrefix: 'acme/',
}
const DIGEST = 'sha256:' + 'c'.repeat(64)

describe('image resolver credential scope', () => {
  it('normalizes registry hosts like the cell runner', () => {
    expect(normalizeRegistryHost('index.docker.io')).toBe('docker.io')
    expect(normalizeRegistryHost('registry-1.docker.io')).toBe('docker.io')
    expect(normalizeRegistryHost('GHCR.io')).toBe('ghcr.io')
    expect(normalizeRegistryHost('registry.example.com:5000')).toBe('registry.example.com:5000')
    expect(normalizeRegistryHost('https://ghcr.io')).toBeNull()
    expect(normalizeRegistryHost('ghcr.io/acme')).toBeNull()
  })

  it('derives the docker.io identity for Docker Hub images', () => {
    expect(imageIdentity('nginx:1.27')).toEqual({
      registry: 'docker.io',
      repository: 'library/nginx',
    })
    expect(imageIdentity('docker.io/acme/api')).toEqual({
      registry: 'docker.io',
      repository: 'acme/api',
    })
    expect(imageIdentity(`ghcr.io/acme/api@${DIGEST}`)).toEqual({
      registry: 'ghcr.io',
      repository: 'acme/api',
    })
  })

  it('refuses images outside the registry or repository prefix', () => {
    expect(() => assertCredentialScope('ghcr.io/acme/api:1', credential)).not.toThrow()
    expect(() => assertCredentialScope('ghcr.io/other/api:1', credential)).toThrow(/scope/)
    expect(() => assertCredentialScope('quay.io/acme/api:1', credential)).toThrow(/scope/)
    expect(() => assertCredentialScope('ghcr.io/acmecorp/api:1', credential)).toThrow(/scope/)
  })

  it('allows private addresses only for the configured manifest registry host', () => {
    const allowed = registryAddressGuard('registry.example.test', ['registry.example.test'])
    expect(allowed('10.0.0.5')).toBe(true)
    expect(allowed('192.168.1.7')).toBe(true)
    expect(allowed('169.254.169.254')).toBe(false)

    // An arbitrary private host named by a user image keeps the strict guard,
    // even when a different host is allowlisted.
    const arbitrary = registryAddressGuard('user.internal', ['registry.example.test'])
    expect(arbitrary('10.0.0.5')).toBe(false)
    expect(arbitrary('203.0.113.10')).toBe(false)
    expect(arbitrary('8.8.8.8')).toBe(true)

    // Host comparison is normalized (case, Docker Hub aliases, default ports
    // are not part of a registry host).
    expect(
      registryAddressGuard('REGISTRY.example.test', ['registry.example.test'])('10.0.0.5')
    ).toBe(true)
  })

  it('scopes manifest tokens by method: reads pull, deletes delete', () => {
    expect(imageManifestTokenScope('team-a/app-one', 'HEAD')).toBe('repository:team-a/app-one:pull')
    expect(imageManifestTokenScope('team-a/app-one', 'GET')).toBe('repository:team-a/app-one:pull')
    expect(imageManifestTokenScope('team-a/app-one', 'DELETE')).toBe(
      'repository:team-a/app-one:delete'
    )
  })

  it('rejects non-globally-routable IP-literal registries before connecting', async () => {
    // Node skips the pinned custom lookup for IP literals, so without a
    // pre-connect check these dial the literal directly. The lookup here is
    // unreachable on purpose: anything but the fast literal rejection proves
    // the connection was attempted. IPv6 literals never reach resolution —
    // the reference grammar rejects them at parse time.
    const resolve = createImageDigestResolver({
      timeoutMs: 300,
      resolve: async () => {
        throw new Error('lookup must not run for a rejected literal')
      },
    })
    for (const image of [
      '127.0.0.1:5000/acme/api:1',
      '10.0.0.5/acme/api:1',
      '192.168.1.7/acme/api:1',
      '169.254.169.254/acme/api:1',
    ]) {
      await expect(resolve(image)).rejects.toMatchObject({
        errorCode: 'OF_IMAGE_UNRESOLVED',
        message: expect.stringContaining('registry address is not permitted'),
      })
    }
    // The same private literal is rejected even when an unrelated host is
    // allowlisted — the private-network guard applies only to the exact
    // first-party registry host.
    const strict = createImageDigestResolver({
      timeoutMs: 300,
      allowedPrivateRegistryHosts: ['registry.example.test'],
    })
    await expect(strict('10.0.0.5:5000/acme/api:1')).rejects.toMatchObject({
      errorCode: 'OF_IMAGE_UNRESOLVED',
      message: expect.stringContaining('registry address is not permitted'),
    })
  })

  it('checks scope before short-circuiting digest-pinned images', async () => {
    const resolve = createImageDigestResolver()
    await expect(resolve(`ghcr.io/acme/api@${DIGEST}`, { credential })).resolves.toBe(
      `ghcr.io/acme/api@${DIGEST}`
    )
    await expect(resolve(`ghcr.io/other/api@${DIGEST}`, { credential })).rejects.toMatchObject({
      errorCode: 'OF_REGISTRY_CREDENTIAL_SCOPE',
    })
  })
})
