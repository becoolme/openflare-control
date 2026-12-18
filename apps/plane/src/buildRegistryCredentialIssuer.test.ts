import { describe, expect, it } from 'vitest'
import { normalizeBuildRegistrySettings } from './buildRegistryCredentialIssuer.js'

describe('build registry issuer settings', () => {
  it('normalizes the registry host and requires a strong shared secret', () => {
    expect(
      normalizeBuildRegistrySettings({
        registry: 'REGISTRY.Example.Test:5000',
        credentialSecret: 's'.repeat(32),
      })
    ).toEqual({
      registry: 'registry.example.test:5000',
      credentialSecret: 's'.repeat(32),
    })
    expect(() =>
      normalizeBuildRegistrySettings({
        registry: 'https://registry.example.test',
        credentialSecret: 's'.repeat(32),
      })
    ).toThrow(/bare host/)
    expect(() =>
      normalizeBuildRegistrySettings({
        registry: 'registry.example.test/path',
        credentialSecret: 's'.repeat(32),
      })
    ).toThrow(/bare host/)
    expect(() =>
      normalizeBuildRegistrySettings({
        registry: 'registry.example.test',
        credentialSecret: 'short',
      })
    ).toThrow(/at least 32/)
  })
})
