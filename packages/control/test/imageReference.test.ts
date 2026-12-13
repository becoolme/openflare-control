import { describe, expect, it } from 'vitest'
import {
  normalizeRegistryHost,
  parseImageReference,
  validContainerImageDigestRef,
} from '../src/index.js'

const HEX = 'a'.repeat(64)
const DIGEST = `sha256:${HEX}`
const DIGEST_REF = `ghcr.io/acme/api@${DIGEST}`

describe('strict image reference parsing', () => {
  it('parses registry, repository and tag or digest', () => {
    expect(parseImageReference('nginx')).toEqual({
      registry: 'registry-1.docker.io',
      repository: 'library/nginx',
      reference: 'latest',
    })
    expect(parseImageReference('nginx:1.27')).toEqual({
      registry: 'registry-1.docker.io',
      repository: 'library/nginx',
      reference: '1.27',
    })
    expect(parseImageReference('docker.io/acme/api:1')).toEqual({
      registry: 'registry-1.docker.io',
      repository: 'acme/api',
      reference: '1',
    })
    expect(parseImageReference(DIGEST_REF)).toEqual({
      registry: 'ghcr.io',
      repository: 'acme/api',
      reference: DIGEST,
    })
    expect(parseImageReference('localhost:5000/x:2')).toEqual({
      registry: 'localhost:5000',
      repository: 'x',
      reference: '2',
    })
  })

  it('keeps an OCI tag-and-digest reference on its digest', () => {
    expect(parseImageReference(`ghcr.io/acme/api:1@${DIGEST}`)).toEqual({
      registry: 'ghcr.io',
      repository: 'acme/api',
      reference: DIGEST,
    })
  })

  it.each([
    ['empty', ''],
    ['uppercase repository', 'ghcr.io/Acme/api:1'],
    ['empty repository component', 'ghcr.io/acme//api:1'],
    ['tag without a leading alphanumeric', 'ghcr.io/acme/api:.1'],
    ['digest tag instead of a digest', `ghcr.io/acme/api@${'a'.repeat(64)}`],
    ['uppercase digest', `ghcr.io/acme/api@sha256:${'A'.repeat(64)}`],
    ['short digest', 'ghcr.io/acme/api@sha256:' + 'a'.repeat(63)],
    ['tag before a non-digest suffix', 'ghcr.io/acme/api:1@latest'],
    ['scheme', 'https://ghcr.io/acme/api:1'],
    ['whitespace', 'ghcr.io/acme/api 1'],
    ['trailing digest marker', 'ghcr.io/acme/api@'],
    ['empty tag', 'ghcr.io/acme/api:'],
    ['malformed registry host', 'ghcr..io/acme/api:1'],
  ])('rejects a malformed reference (%s)', (_label, image) => {
    expect(() => parseImageReference(image)).toThrow(/Invalid image reference/)
  })

  it('normalizes registry hosts and rejects non-host values', () => {
    expect(normalizeRegistryHost('GHCR.io')).toBe('ghcr.io')
    expect(normalizeRegistryHost('index.docker.io')).toBe('docker.io')
    expect(normalizeRegistryHost('ghcr.io/acme')).toBeNull()
    expect(normalizeRegistryHost('.ghcr.io')).toBeNull()
  })
})

describe('strict digest-pinned wire references', () => {
  it('accepts only a fully parsed digest-pinned name', () => {
    expect(validContainerImageDigestRef(DIGEST_REF)).toBe(true)
    expect(validContainerImageDigestRef(`api@${DIGEST}`)).toBe(true)
    expect(validContainerImageDigestRef(`ghcr.io/acme/api:1@${DIGEST}`)).toBe(true)
  })

  it.each([
    ['tag without a digest', 'ghcr.io/acme/api:latest'],
    ['digest without a name', `@${DIGEST}`],
    ['non-digest suffix', 'ghcr.io/acme/api@latest'],
    ['uppercase repository', `ghcr.io/Acme/api@${DIGEST}`],
    ['empty repository', `ghcr.io/@${DIGEST}`],
    ['scheme', `https://ghcr.io/acme/api@${DIGEST}`],
    ['whitespace', `ghcr.io/acme/api @${DIGEST}`],
    ['control character', `ghcr.io/acme/api\x01@${DIGEST}`],
    ['oversized name', `${'a'.repeat(500)}@${DIGEST}`],
    ['non-string', 42],
  ])('rejects a reference the registry grammar would refuse (%s)', (_label, value) => {
    expect(validContainerImageDigestRef(value)).toBe(false)
  })
})
