/* global Headers */
import test from 'node:test'
import assert from 'node:assert/strict'
import {
  changelogVersionsInRange,
  extractChangelogEntries,
  parseChangelogReleases,
  releaseNotesForUpdate,
  releaseNotesUrl,
} from '../lib/releaseNotes.mjs'

const changelog = `# Changelog

## 2026-12-04 — unreleased: future work

- not part of any release

## 2026-12-04 — 0.9.0: target release

- Target headline feature with a long explanation
  that continues on the next line.
- Target second fix.

### target detail

Detail prose is not a top-level summary entry.

## 2026-12-04 — 0.8.5: intermediate release

- Intermediate feature.

## 2026-12-02 — 0.8.0-rc.3: prerelease

- Prerelease implementation note.

## 2026-11-27 — 0.7.4: current release

- Already installed.

## 2026-11-26 — 0.7.3: older release

- Out of range.
`

test('releaseNotesUrl uses the target immutable tag on the canonical repository', () => {
  assert.equal(
    releaseNotesUrl('v0.9.0'),
    'https://raw.githubusercontent.com/becoolme/openflare-control/v0.9.0/CHANGELOG.md'
  )
  assert.throws(() => releaseNotesUrl('latest'), /invalid release tag/)
})

test('changelog parsing unwraps top-level bullet continuations and skips unversioned sections', () => {
  const releases = parseChangelogReleases(changelog)
  assert.equal(releases.length, 5)
  assert.equal(releases[0].version, 'v0.9.0')
  assert.equal(releases[0].title, 'target release')
  assert.deepEqual(releases[0].entries, [
    'Target headline feature with a long explanation that continues on the next line.',
    'Target second fix.',
  ])
  assert.deepEqual(extractChangelogEntries(['- one', '  continued', '', '- two']), [
    'one continued',
    'two',
  ])
})

test('range extraction merges every target-track release newer than current through target', () => {
  const versions = changelogVersionsInRange(changelog, {
    currentVersion: 'v0.7.4',
    targetVersion: 'v0.9.0',
  })
  assert.deepEqual(
    versions.map((release) => release.version),
    ['v0.9.0', 'v0.8.5']
  )
  assert.deepEqual(
    changelogVersionsInRange(changelog, {
      currentVersion: 'v0.8.5',
      targetVersion: 'v0.9.0',
    }).map((release) => release.version),
    ['v0.9.0']
  )
  assert.deepEqual(
    changelogVersionsInRange(changelog, {
      currentVersion: 'v0.9.0',
      targetVersion: 'v0.9.0',
    }),
    []
  )
  assert.deepEqual(
    changelogVersionsInRange(changelog, {
      currentVersion: 'v0.8.0-rc.1',
      targetVersion: 'v0.8.0-rc.3',
    }).map((release) => release.version),
    ['v0.8.0-rc.3']
  )
})

test('releaseNotesForUpdate fetches the target tag changelog without throwing', async () => {
  const calls = []
  const notes = await releaseNotesForUpdate({
    currentVersion: 'v0.8.5',
    targetVersion: 'v0.9.0',
    fetchImpl: async (url, options) => {
      calls.push({ url, options })
      return {
        ok: true,
        status: 200,
        headers: new Headers(),
        text: async () => changelog,
      }
    },
  })
  assert.equal(calls[0].url, releaseNotesUrl('v0.9.0'))
  assert.equal(notes.state, 'ok')
  assert.equal(notes.error, null)
  assert.deepEqual(
    notes.versions.map((release) => release.version),
    ['v0.9.0']
  )
})

test('releaseNotesForUpdate cancels a streaming body that exceeds the byte cap mid-stream', async () => {
  // A chunked or understated body must be capped while streaming: the
  // Content-Length precheck is optional and the audit failure mode was
  // buffering the whole response before any size check ran. Here the stream
  // is unbounded in principle — the test passes only because the reader
  // cancels it at the cap, long before memory grows.
  let pulls = 0
  const body = new ReadableStream({
    pull(controller) {
      pulls += 1
      controller.enqueue(new Uint8Array(64 * 1024)) // 64 KiB per chunk, forever
    },
  })
  const notes = await releaseNotesForUpdate({
    currentVersion: 'v0.8.5',
    targetVersion: 'v0.9.0',
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      headers: new Headers(), // no content-length at all
      body,
      text: async () => {
        throw new Error('unbounded text() must never be consulted')
      },
    }),
  })
  assert.equal(notes.state, 'unavailable')
  assert.match(notes.error, /byte response limit/)
  // 512 KiB cap over 64 KiB chunks means the stream is cancelled within a
  // handful of reads instead of running unbounded.
  assert.ok(pulls <= 16, `stream was not cancelled promptly (${pulls} pulls)`)
})

test('releaseNotesForUpdate degrades to unavailable on HTTP, network and missing-target failures', async () => {
  const http = await releaseNotesForUpdate({
    currentVersion: 'v0.8.5',
    targetVersion: 'v0.9.0',
    fetchImpl: async () => ({
      ok: false,
      status: 404,
      headers: new Headers(),
      text: async () => '',
    }),
  })
  assert.equal(http.state, 'unavailable')
  assert.match(http.error, /HTTP 404/)
  assert.deepEqual(http.versions, [])

  const network = await releaseNotesForUpdate({
    currentVersion: 'v0.8.5',
    targetVersion: 'v0.9.0',
    fetchImpl: async () => {
      throw new TypeError('connect timeout')
    },
  })
  assert.equal(network.state, 'unavailable')
  assert.match(network.error, /connect timeout/)

  const missingTarget = await releaseNotesForUpdate({
    currentVersion: 'v0.8.5',
    targetVersion: 'v9.9.9',
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      headers: new Headers(),
      text: async () => changelog,
    }),
  })
  assert.equal(missingTarget.state, 'unavailable')
  assert.match(missingTarget.error, /does not document/)
})

test('releaseNotesForUpdate returns null when no newer valid target exists', async () => {
  const fetchImpl = async () => {
    throw new Error('must not fetch')
  }
  assert.equal(
    await releaseNotesForUpdate({ currentVersion: 'v0.9.0', targetVersion: 'v0.9.0', fetchImpl }),
    null
  )
  assert.equal(
    await releaseNotesForUpdate({ currentVersion: null, targetVersion: 'v0.9.0', fetchImpl }),
    null
  )
  assert.equal(
    await releaseNotesForUpdate({ currentVersion: 'v0.9.0', targetVersion: null, fetchImpl }),
    null
  )
})
