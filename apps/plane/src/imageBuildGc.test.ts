import { describe, expect, it } from 'vitest'
import {
  collectedBuildImageRef,
  emptyBuildImageRetentionReport,
  validateBuildImageCandidate,
} from './imageBuildGc.js'

const REGISTRY = 'registry.example.test'
const BUILD_ID = `bld_${'a'.repeat(24)}`
const DIGEST = `sha256:${'b'.repeat(64)}`
const candidate = {
  buildId: BUILD_ID,
  teamId: 'team-a',
  containerName: 'api',
  digest: DIGEST,
  imageRef: `${REGISTRY}/team-a/api:build-${BUILD_ID}`,
}

describe('validateBuildImageCandidate', () => {
  it('accepts the canonical configured-namespace tag', () => {
    expect(validateBuildImageCandidate(REGISTRY, candidate)).toEqual({
      registry: REGISTRY,
      repository: 'team-a/api',
      tag: `build-${BUILD_ID}`,
      digest: DIGEST,
    })
  })

  it('refuses registries other than the configured one', () => {
    expect(
      validateBuildImageCandidate(REGISTRY, {
        ...candidate,
        imageRef: `other.example/team-a/api:build-${BUILD_ID}`,
      })
    ).toBeNull()
    expect(validateBuildImageCandidate('other.example', candidate)).toBeNull()
  })

  it('refuses repositories outside the build team/container namespace', () => {
    expect(
      validateBuildImageCandidate(REGISTRY, {
        ...candidate,
        imageRef: `${REGISTRY}/team-b/api:build-${BUILD_ID}`,
      })
    ).toBeNull()
    expect(
      validateBuildImageCandidate(REGISTRY, {
        ...candidate,
        imageRef: `${REGISTRY}/team-a/other:build-${BUILD_ID}`,
      })
    ).toBeNull()
  })

  it('refuses digest references, foreign tags and malformed digests', () => {
    expect(
      validateBuildImageCandidate(REGISTRY, {
        ...candidate,
        imageRef: `${REGISTRY}/team-a/api@${DIGEST}`,
      })
    ).toBeNull()
    expect(
      validateBuildImageCandidate(REGISTRY, {
        ...candidate,
        imageRef: `${REGISTRY}/team-a/api:latest`,
      })
    ).toBeNull()
    expect(
      validateBuildImageCandidate(REGISTRY, { ...candidate, digest: 'sha256:nope' })
    ).toBeNull()
    expect(
      validateBuildImageCandidate(REGISTRY, { ...candidate, imageRef: 'not an image ref' })
    ).toBeNull()
  })
})

describe('collectedBuildImageRef', () => {
  it('derives the ledger key from a deployment spec image and digest', () => {
    expect(
      collectedBuildImageRef({ image: `${REGISTRY}/team-a/api@${DIGEST}`, digest: DIGEST })
    ).toEqual({ registry: REGISTRY, repository: 'team-a/api', digest: DIGEST })
  })

  it('falls back to the digest in the reference and refuses malformed input', () => {
    expect(collectedBuildImageRef({ image: `${REGISTRY}/team-a/api@${DIGEST}` })).toEqual({
      registry: REGISTRY,
      repository: 'team-a/api',
      digest: DIGEST,
    })
    expect(collectedBuildImageRef({ image: `${REGISTRY}/team-a/api:latest` })).toBeNull()
    expect(collectedBuildImageRef({ image: '::bad', digest: DIGEST })).toBeNull()
    expect(
      collectedBuildImageRef({ image: `${REGISTRY}/team-a/api@${DIGEST}`, digest: 'bad' })
    ).toEqual({ registry: REGISTRY, repository: 'team-a/api', digest: DIGEST })
  })
})

describe('emptyBuildImageRetentionReport', () => {
  it('is all zero', () => {
    expect(emptyBuildImageRetentionReport()).toEqual({
      buildImagesDeleted: 0,
      buildImagesAlreadyGone: 0,
      buildImageDeleteFailures: 0,
      buildImagesSkippedOutsideNamespace: 0,
      imageBuildsDeleted: 0,
      buildStageLogsDeleted: 0,
      truncated: false,
    })
  })
})
