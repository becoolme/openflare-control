import { describe, expect, it } from 'vitest'
import type { OutboundDnsLookup } from './outboundUrl.js'
import {
  assertCredentialScope,
  assertDigestRefRegistryAllowed,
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

describe('digest-pinned registry classification', () => {
  const neverLookup = (async () => {
    throw new Error('a digest-pinned reference must not resolve DNS')
  }) as OutboundDnsLookup

  it('refuses literal loopback, private, link-local and metadata registries without a lookup', async () => {
    let lookups = 0
    const resolve = createImageDigestResolver({
      resolve: async () => {
        lookups += 1
        return [{ address: '203.0.113.10', family: 4 }]
      },
    })
    for (const registry of [
      '127.0.0.1',
      '127.0.0.1:5000',
      '10.1.2.3',
      '172.16.4.5:5000',
      '192.168.1.7',
      '169.254.169.254',
      '100.64.0.9',
      '0.0.0.0',
      '224.0.0.1',
    ]) {
      await expect(resolve(`${registry}/acme/api@${DIGEST}`), registry).rejects.toMatchObject({
        status: 422,
        errorCode: 'OF_IMAGE_REGISTRY_BLOCKED',
      })
    }
    expect(lookups).toBe(0)
  })

  it('refuses loopback and cloud metadata registry names', async () => {
    const resolve = createImageDigestResolver({ resolve: neverLookup })
    for (const registry of [
      'localhost',
      'localhost:5000',
      'registry.localhost',
      'metadata.google.internal',
    ]) {
      await expect(resolve(`${registry}/acme/api@${DIGEST}`), registry).rejects.toMatchObject({
        errorCode: 'OF_IMAGE_REGISTRY_BLOCKED',
      })
    }
  })

  it('keeps a globally routable literal and the allowlisted first-party registry', async () => {
    const resolve = createImageDigestResolver({ resolve: neverLookup })
    await expect(resolve(`8.8.8.8/acme/api@${DIGEST}`)).resolves.toBe(`8.8.8.8/acme/api@${DIGEST}`)

    const privateHost = '10.1.2.3:5000'
    const resolver = createImageDigestResolver({
      resolve: neverLookup,
      allowedPrivateRegistryHosts: [privateHost],
    })
    await expect(resolver(`${privateHost}/team/app@${DIGEST}`)).resolves.toBe(
      `${privateHost}/team/app@${DIGEST}`
    )
    // The allowlist widens RFC 1918 only; loopback stays blocked.
    const loopback = createImageDigestResolver({
      resolve: neverLookup,
      allowedPrivateRegistryHosts: ['127.0.0.1:5000'],
    })
    await expect(loopback(`127.0.0.1:5000/acme/api@${DIGEST}`)).rejects.toMatchObject({
      errorCode: 'OF_IMAGE_REGISTRY_BLOCKED',
    })
  })

  it('refuses a malformed digest-pinned name instead of short-circuiting it', async () => {
    const resolve = createImageDigestResolver({ resolve: neverLookup })
    for (const image of [
      `ghcr.io/Acme/api@${DIGEST}`,
      `ghcr.io/acme//api@${DIGEST}`,
      `ghcr.io/acme/api@sha256:${'a'.repeat(63)}`,
      `ghcr.io/acme/api:latest@${DIGEST}?`,
    ]) {
      await expect(resolve(image), image).rejects.toMatchObject({ errorCode: 'OF_IMAGE_INVALID' })
    }
  })

  it('classifies a parsed digest reference without dialing it', () => {
    expect(assertDigestRefRegistryAllowed(`ghcr.io/acme/api@${DIGEST}`)).toBe(
      `ghcr.io/acme/api@${DIGEST}`
    )
    expect(() => assertDigestRefRegistryAllowed(`localhost:5000/x@${DIGEST}`)).toThrow(
      /not reachable from a cell/
    )
  })
})
