// Generated-app base image digest map drift check.
//
//   node --test scripts/test/app-build-base-images.test.mjs

import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import {
  SOURCE_PATH,
  checkBaseImages,
  parseBaseImageSource,
  updateBaseImageSource,
} from '../app-build/check-base-images.mjs'

const DIGEST_A = `sha256:${'a'.repeat(64)}`
const DIGEST_B = `sha256:${'b'.repeat(64)}`

function response({ status = 200, digest, json }) {
  return new Response(json === undefined ? '{}' : JSON.stringify(json), {
    status,
    headers: digest ? { 'docker-content-digest': digest } : {},
  })
}

test('parses and rewrites the generated base image digest map', () => {
  const source = `{
  'node:22-bookworm-slim': '${DIGEST_A}',
  'golang:1.22-bookworm':\n    '${DIGEST_A}',
  'debian:bookworm-slim': '${DIGEST_A}',
}`
  const parsed = parseBaseImageSource(source)
  assert.deepEqual(parsed, {
    'node:22-bookworm-slim': DIGEST_A,
    'golang:1.22-bookworm': DIGEST_A,
    'debian:bookworm-slim': DIGEST_A,
  })
  const updated = updateBaseImageSource(source, {
    'node:22-bookworm-slim': DIGEST_B,
    'golang:1.22-bookworm': DIGEST_B,
  })
  assert.match(updated, new RegExp(`'node:22-bookworm-slim': '${DIGEST_B}'`))
  assert.match(updated, new RegExp(`'golang:1.22-bookworm':\\n    '${DIGEST_B}'`))
  assert.match(updated, new RegExp(`'debian:bookworm-slim': '${DIGEST_A}'`))
})

test('the checked-in base image map is complete and parseable', () => {
  const entries = parseBaseImageSource(readFileSync(SOURCE_PATH, 'utf8'))
  assert.ok(entries['node:22-bookworm-slim'])
  assert.ok(entries['python:3.12-slim'])
  assert.ok(entries['golang:1.22-bookworm'])
  assert.ok(entries['nginxinc/nginx-unprivileged:1.27-alpine'])
  assert.ok(entries['debian:bookworm-slim'])
  for (const digest of Object.values(entries)) assert.match(digest, /^sha256:[0-9a-f]{64}$/)
})

test('checkBaseImages reports changed and missing digests', async () => {
  const entries = {
    'node:22-bookworm-slim': DIGEST_A,
    'python:3.12-slim': DIGEST_A,
  }
  const changed = await checkBaseImages({
    entries,
    fetchImpl: async (url) => {
      if (url.endsWith('/manifests/22-bookworm-slim')) return response({ digest: DIGEST_B })
      return response({ status: 404 })
    },
  })
  assert.equal(changed.ok, false)
  assert.deepEqual(
    changed.entries.map((entry) => [entry.image, entry.status]),
    [
      ['node:22-bookworm-slim', 'changed'],
      ['python:3.12-slim', 'missing'],
    ]
  )

  const unchanged = await checkBaseImages({
    entries,
    fetchImpl: async () => response({ digest: DIGEST_A }),
  })
  assert.equal(unchanged.ok, true)
  assert.deepEqual(
    unchanged.entries.map((entry) => entry.status),
    ['unchanged', 'unchanged']
  )
})
