import { describe, expect, it } from 'vitest'
import {
  assertCredentialScope,
  createImageDigestResolver,
  imageIdentity,
  normalizeRegistryHost,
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

  it('checks scope before short-circuiting digest-pinned images', async () => {
    const resolve = createImageDigestResolver()
    await expect(resolve(`ghcr.io/acme/api@${DIGEST}`, { credential })).resolves.toBe(
      `ghcr.io/acme/api@${DIGEST}`
    )
    await expect(resolve(`ghcr.io/other/api@${DIGEST}`, { credential })).rejects.toMatchObject({
      errorCode: 'VRT_REGISTRY_CREDENTIAL_SCOPE',
    })
  })
})
