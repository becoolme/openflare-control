// Pure contract checks for the generated-app base-image refresh publisher.
// The networked registry resolver is covered in app-build-base-images.test.mjs;
// this file pins the branch scope, pull-request body and digest-diff behavior.
//
//   node --test scripts/test/app-build-base-image-refresh.test.mjs

import test from 'node:test'
import assert from 'node:assert/strict'
import {
  REFRESH_BRANCH,
  REFRESH_TITLE,
  VALIDATION_COMMANDS,
  assertAllowedRefreshPaths,
  digestChanges,
  isAllowedRefreshPath,
  renderPullRequestBody,
} from '../app-build/refresh-base-image-pr.mjs'

const DIGEST_A = `sha256:${'a'.repeat(64)}`
const DIGEST_B = `sha256:${'b'.repeat(64)}`
const DIGEST_C = `sha256:${'c'.repeat(64)}`

test('refresh publication uses one conventional automation branch and title', () => {
  assert.equal(REFRESH_BRANCH, 'automation/app-build-base-image-digests')
  assert.match(REFRESH_TITLE, /^chore\(app-build\): refresh generated base image digests$/)
})

test('only the pin map, golden fixtures and pinning inventory are publishable', () => {
  for (const path of [
    'packages/app-build/src/baseImages.ts',
    'packages/app-build/test/fixtures/golden/node-server.Dockerfile',
    'docs/image-pinning.md',
  ]) {
    assert.equal(isAllowedRefreshPath(path), true, path)
  }
  for (const path of [
    'packages/app-build/src/render.ts',
    'packages/app-build/test/fixtures/golden/nested/node.Dockerfile',
    'scripts/app-build/check-base-images.mjs',
    '.github/workflows/templates-manifest.yml',
    'docs/other.md',
  ]) {
    assert.equal(isAllowedRefreshPath(path), false, path)
  }
  assert.doesNotThrow(() =>
    assertAllowedRefreshPaths([
      'packages/app-build/src/baseImages.ts',
      'packages/app-build/test/fixtures/golden/go.Dockerfile',
      'docs/image-pinning.md',
    ])
  )
  assert.throws(
    () => assertAllowedRefreshPaths(['packages/app-build/src/render.ts']),
    /unexpected file changes/
  )
})

test('digestChanges reports changed, added and removed pins', () => {
  const before = `{
  'node:22-bookworm-slim': '${DIGEST_A}',
  'python:3.12-slim': '${DIGEST_A}',
}`
  const after = `{
  'node:22-bookworm-slim': '${DIGEST_B}',
  'golang:1.22-bookworm': '${DIGEST_C}',
}`
  assert.deepEqual(digestChanges(before, after), [
    { image: 'golang:1.22-bookworm', before: null, after: DIGEST_C },
    { image: 'node:22-bookworm-slim', before: DIGEST_A, after: DIGEST_B },
    { image: 'python:3.12-slim', before: DIGEST_A, after: null },
  ])
})

test('pull request body lists digest updates and the validation gate', () => {
  const body = renderPullRequestBody([
    { image: 'node:22-bookworm-slim', before: DIGEST_A, after: DIGEST_B },
  ])
  assert.match(body, /Automated refresh of the generated application base-image pins/)
  assert.match(body, /`node:22-bookworm-slim`: `sha256:a+` -> `sha256:b+`/)
  for (const command of VALIDATION_COMMANDS) {
    assert.ok(body.includes(`\`${command}\` passed before publication`), command)
  }
  assert.match(body, /Pull request CI remains the merge gate/)
  assert.doesNotMatch(body, /Co-Authored-By|Generated with/)
})

test('pull request body remains explicit when only derived files changed', () => {
  const body = renderPullRequestBody([])
  assert.match(body, /No digest-map entries changed/)
})
