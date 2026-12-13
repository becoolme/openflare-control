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
const publicDns = async () => [{ address: '93.184.215.14', family: 4 }]
const privateDns = async () => [{ address: '10.0.0.5', family: 4 }]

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
    const resolve = createImageDigestResolver({ resolve: publicDns })
    await expect(resolve(`ghcr.io/acme/api@${DIGEST}`, { credential })).resolves.toBe(
      `ghcr.io/acme/api@${DIGEST}`
    )
    await expect(resolve(`ghcr.io/acme/api:v1@${DIGEST}`, { credential })).resolves.toBe(
      `ghcr.io/acme/api:v1@${DIGEST}`
    )
    await expect(resolve(`ghcr.io/other/api@${DIGEST}`, { credential })).rejects.toMatchObject({
      errorCode: 'OF_REGISTRY_CREDENTIAL_SCOPE',
    })
  })

  it('parses digest-pinned names instead of returning them unchecked', async () => {
    const resolve = createImageDigestResolver({ resolve: publicDns })
    await expect(resolve(`ghcr.io/acme/api@${DIGEST}`)).resolves.toBe(`ghcr.io/acme/api@${DIGEST}`)
    await expect(resolve(`nginx@${DIGEST}`)).resolves.toBe(`nginx@${DIGEST}`)
    // The pinned compose spelling name:tag@digest is accepted as submitted.
    await expect(resolve(`postgres:16@${DIGEST}`)).resolves.toBe(`postgres:16@${DIGEST}`)
    await expect(resolve(`ghcr.io/acme/api:v1@${DIGEST}`)).resolves.toBe(
      `ghcr.io/acme/api:v1@${DIGEST}`
    )
    for (const image of [
      `ghcr.io/Acme/Api@${DIGEST}`,
      `ghcr.io/acme/api$(id)@${DIGEST}`,
      `ghcr.io/acme/api:bad$(id)@${DIGEST}`,
      `ghcr.io/acme/api;id@${DIGEST}`,
      `ghcr.io/acme/api|id@${DIGEST}`,
    ])
      await expect(resolve(image), image).rejects.toMatchObject({ errorCode: 'OF_IMAGE_INVALID' })
  })

  it('refuses digest-pinned images on non-public registry hosts', async () => {
    const resolve = createImageDigestResolver({ resolve: publicDns })
    for (const host of [
      '127.0.0.1',
      '127.0.0.1:5000',
      '10.0.0.5',
      '172.16.0.9',
      '192.168.1.7',
      '169.254.169.254',
      '100.64.0.1',
      'localhost',
      'localhost:5000',
      'metadata.google.internal',
      'registry.internal',
      'registry.local',
    ])
      await expect(resolve(`${host}/team/app@${DIGEST}`), host).rejects.toMatchObject({
        errorCode: 'OF_IMAGE_INVALID',
      })
    await expect(resolve(`127.0.0.1:5000/team/app:v1@${DIGEST}`)).rejects.toMatchObject({
      errorCode: 'OF_IMAGE_INVALID',
    })
  })

  it('refuses digest-pinned hosts that resolve to non-public addresses', async () => {
    const rebinding = createImageDigestResolver({ resolve: privateDns })
    await expect(rebinding(`evil.example.com/team/app@${DIGEST}`)).rejects.toMatchObject({
      errorCode: 'OF_IMAGE_INVALID',
    })

    const unresolvable = createImageDigestResolver({
      resolve: async () => {
        throw new Error('ENOTFOUND')
      },
    })
    await expect(unresolvable(`missing.example.com/team/app@${DIGEST}`)).rejects.toMatchObject({
      errorCode: 'OF_IMAGE_INVALID',
    })
  })

  it('looks up the bare hostname for a registry with a port', async () => {
    const seen: string[] = []
    const resolve = createImageDigestResolver({
      resolve: async (hostname: string) => {
        seen.push(hostname)
        return [{ address: '93.184.215.14', family: 4 }]
      },
    })
    await expect(resolve(`registry.example.com:5000/team/app@${DIGEST}`)).resolves.toBe(
      `registry.example.com:5000/team/app@${DIGEST}`
    )
    expect(seen).toEqual(['registry.example.com'])
  })

  it('allows private resolutions only for the configured private registry host', async () => {
    const allowed = createImageDigestResolver({
      resolve: privateDns,
      allowedPrivateRegistryHosts: ['registry.example.test'],
    })
    await expect(allowed(`registry.example.test/team/app@${DIGEST}`)).resolves.toBe(
      `registry.example.test/team/app@${DIGEST}`
    )
    await expect(allowed(`evil.example.com/team/app@${DIGEST}`)).rejects.toMatchObject({
      errorCode: 'OF_IMAGE_INVALID',
    })

    // Even the configured host never resolves to a metadata address.
    const metadata = createImageDigestResolver({
      resolve: async () => [{ address: '169.254.169.254', family: 4 }],
      allowedPrivateRegistryHosts: ['registry.example.test'],
    })
    await expect(metadata(`registry.example.test/team/app@${DIGEST}`)).rejects.toMatchObject({
      errorCode: 'OF_IMAGE_INVALID',
    })
  })
})
