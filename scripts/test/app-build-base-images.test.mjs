// Generated-app base image digest map drift check.
//
//   node --test scripts/test/app-build-base-images.test.mjs

import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  SOURCE_PATH,
  checkBaseImages,
  parseBaseImageSource,
  resolvedWriteUpdates,
  updateBaseImageSource,
  updateImagePinningDocumentation,
  updatePinnedImageReferences,
  writeBaseImageUpdates,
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

test('resolvedWriteUpdates refuses a partial refresh before any file write', () => {
  assert.deepEqual(
    resolvedWriteUpdates({
      entries: [
        { image: 'node:22-bookworm-slim', digest: DIGEST_B },
        { image: 'python:3.12-slim', digest: DIGEST_B },
      ],
    }),
    {
      'node:22-bookworm-slim': DIGEST_B,
      'python:3.12-slim': DIGEST_B,
    }
  )
  assert.throws(
    () =>
      resolvedWriteUpdates({
        entries: [
          { image: 'node:22-bookworm-slim', digest: DIGEST_B },
          { image: 'python:3.12-slim', digest: null },
        ],
      }),
    /refusing to write a partial digest refresh: python:3\.12-slim/
  )
})

test('updates pinned Dockerfile references without touching unpinned images', () => {
  const text = [
    `FROM node:22-bookworm-slim@${DIGEST_A} AS deps`,
    `FROM node:22-bookworm-slim@${DIGEST_A} AS runtime`,
    `FROM python:3.12-slim@${DIGEST_A} AS python-runtime`,
    'FROM deps AS local',
  ].join('\n')
  const updated = updatePinnedImageReferences(text, {
    'node:22-bookworm-slim': DIGEST_B,
  })
  assert.equal(updated.replacements, 2)
  assert.equal(
    (updated.text.match(new RegExp(`node:22-bookworm-slim@${DIGEST_B}`, 'g')) ?? []).length,
    2
  )
  assert.ok(updated.text.includes(`python:3.12-slim@${DIGEST_A}`))
  assert.ok(updated.text.includes('FROM deps AS local'))
})

test('updates digest cells in the image-pinning documentation rows', () => {
  const documentation = [
    '| image | pinned digest |',
    '| ----- | ------------- |',
    `| \`node:22-bookworm-slim\` | \`${DIGEST_A}\` |`,
    `| \`python:3.12-slim\`   | \`${DIGEST_A}\` |`,
  ].join('\n')
  const updated = updateImagePinningDocumentation(documentation, {
    'node:22-bookworm-slim': DIGEST_B,
  })
  assert.equal(updated.replacements, 1)
  assert.deepEqual(updated.missing, [])
  assert.ok(updated.text.includes(`| \`node:22-bookworm-slim\` | \`${DIGEST_B}\` |`))
  assert.ok(updated.text.includes(`python:3.12-slim\`   | \`${DIGEST_A}`))

  const missing = updateImagePinningDocumentation(documentation, {
    'golang:1.22-bookworm': DIGEST_B,
  })
  assert.deepEqual(missing.missing, ['golang:1.22-bookworm'])
})

test('writeBaseImageUpdates writes the pin map, fixtures and documentation together', () => {
  const dir = mkdtempSync(join(tmpdir(), 'base-image-write-'))
  try {
    const sourcePath = join(dir, 'baseImages.ts')
    const fixtureDir = join(dir, 'golden')
    const documentationPath = join(dir, 'image-pinning.md')
    mkdirSync(fixtureDir)
    writeFileSync(
      sourcePath,
      `export const pins = {\n  'node:22-bookworm-slim': '${DIGEST_A}',\n}\n`
    )
    writeFileSync(
      join(fixtureDir, 'node-server.Dockerfile'),
      `FROM node:22-bookworm-slim@${DIGEST_A} AS runtime\n`
    )
    writeFileSync(
      documentationPath,
      `| image | pinned digest |\n| ----- | ------------- |\n| \`node:22-bookworm-slim\` | \`${DIGEST_A}\` |\n`
    )

    const result = writeBaseImageUpdates(
      { 'node:22-bookworm-slim': DIGEST_B },
      { sourcePath, goldenFixtureDir: fixtureDir, documentationPath }
    )
    assert.equal(result.files.length, 3)
    assert.ok(readFileSync(sourcePath, 'utf8').includes(DIGEST_B))
    assert.ok(
      readFileSync(join(fixtureDir, 'node-server.Dockerfile'), 'utf8').includes(
        `node:22-bookworm-slim@${DIGEST_B}`
      )
    )
    assert.ok(readFileSync(documentationPath, 'utf8').includes(DIGEST_B))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('writeBaseImageUpdates leaves every file untouched when documentation is incomplete', () => {
  const dir = mkdtempSync(join(tmpdir(), 'base-image-write-atomic-'))
  try {
    const sourcePath = join(dir, 'baseImages.ts')
    const fixtureDir = join(dir, 'golden')
    const documentationPath = join(dir, 'image-pinning.md')
    mkdirSync(fixtureDir)
    const source = `export const pins = {\n  'node:22-bookworm-slim': '${DIGEST_A}',\n}\n`
    const fixture = `FROM node:22-bookworm-slim@${DIGEST_A} AS runtime\n`
    writeFileSync(sourcePath, source)
    writeFileSync(join(fixtureDir, 'node-server.Dockerfile'), fixture)
    writeFileSync(documentationPath, '| image | pinned digest |\n')

    assert.throws(
      () =>
        writeBaseImageUpdates(
          { 'node:22-bookworm-slim': DIGEST_B },
          { sourcePath, goldenFixtureDir: fixtureDir, documentationPath }
        ),
      /documentation rows missing/
    )
    assert.equal(readFileSync(sourcePath, 'utf8'), source)
    assert.equal(readFileSync(join(fixtureDir, 'node-server.Dockerfile'), 'utf8'), fixture)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
