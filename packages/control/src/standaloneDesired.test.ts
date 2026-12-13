import { describe, expect, it } from 'vitest'
import { validContainerImageDigestRef } from './standaloneDesired.js'

// #982: the digest ref is the pull destination a signed snapshot carries to
// the cell, so its name part must parse as [registry[:port]/]repository with
// the strict distribution grammar — the loose shape check used to wave
// unparseable and oddly-formed names straight through.
const DIGEST = 'sha256:' + 'c'.repeat(64)

describe('validContainerImageDigestRef', () => {
  it('accepts canonical digest refs', () => {
    expect(validContainerImageDigestRef(`nginx@${DIGEST}`)).toBe(true)
    expect(validContainerImageDigestRef(`library/nginx@${DIGEST}`)).toBe(true)
    expect(validContainerImageDigestRef(`ghcr.io/acme/api@${DIGEST}`)).toBe(true)
    expect(validContainerImageDigestRef(`registry.example.com:5000/acme/api@${DIGEST}`)).toBe(true)
    expect(validContainerImageDigestRef(`localhost:5000/x@${DIGEST}`)).toBe(true)
  })

  it('rejects names that fail the strict repository grammar', () => {
    expect(validContainerImageDigestRef(`ghcr.io/Acme/api@${DIGEST}`)).toBe(false)
    expect(validContainerImageDigestRef(`ghcr.io//api@${DIGEST}`)).toBe(false)
    expect(validContainerImageDigestRef(`ghcr.io/acme//api@${DIGEST}`)).toBe(false)
    expect(validContainerImageDigestRef(`ghcr.io/-bad/api@${DIGEST}`)).toBe(false)
    expect(validContainerImageDigestRef(`ghcr.io/@${DIGEST}`)).toBe(false)
    expect(validContainerImageDigestRef(`reg istry/x@${DIGEST}`)).toBe(false)
  })

  it('rejects malformed registries and digests', () => {
    expect(validContainerImageDigestRef(`ghcr.io/acme/api@sha256:xyz`)).toBe(false)
    expect(validContainerImageDigestRef(`ghcr.io/acme/api`)).toBe(false)
    expect(validContainerImageDigestRef(`@${DIGEST}`)).toBe(false)
    expect(validContainerImageDigestRef(`a@b@${DIGEST}`)).toBe(false)
  })
})
