import test from 'node:test'
import assert from 'node:assert/strict'
import { chmod, mkdtemp, readFile, stat, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  assertPullableImageReference,
  digestFromRepositoryDigest,
  formatImageDigestRecord,
  imageReferenceRepository,
  inspectImageDigestEvidence,
  inspectImagePlatformEvidence,
  selectRepositoryDigest,
  writeImageDigestRecordAtomic,
} from '../lib/imageDigests.mjs'

const digestA = 'a'.repeat(64)
const digestB = 'b'.repeat(64)

test('imageReferenceRepository strips tags and digests without confusing registry ports', () => {
  assert.equal(imageReferenceRepository('postgres:16'), 'postgres')
  assert.equal(
    imageReferenceRepository('localhost:5555/openflare-plane:v1.2.3'),
    'localhost:5555/openflare-plane'
  )
  assert.equal(
    imageReferenceRepository('ghcr.io/becoolme/openflare-plane@sha256:abc'),
    'ghcr.io/becoolme/openflare-plane'
  )
})

test('selectRepositoryDigest chooses exact or normalized repository evidence and fails ambiguity', () => {
  assert.equal(
    selectRepositoryDigest('localhost:5555/openflare-plane:v1.2.3', [
      `localhost:5555/openflare-plane@sha256:${digestA}`,
    ]),
    `localhost:5555/openflare-plane@sha256:${digestA}`
  )
  assert.equal(
    selectRepositoryDigest('postgres:16', [`postgres@sha256:${digestA}`]),
    `postgres@sha256:${digestA}`
  )
  assert.equal(
    selectRepositoryDigest('postgres:16', [`docker.io/library/postgres@sha256:${digestA}`]),
    `docker.io/library/postgres@sha256:${digestA}`
  )
  assert.throws(
    () =>
      selectRepositoryDigest('example/app:v1', [
        `other/app@sha256:${digestA}`,
        `another/app@sha256:${digestB}`,
      ]),
    /no repository digest matches/
  )
  assert.throws(() => selectRepositoryDigest('example/app:v1', []), /no repository digest/)
})

test('inspectImageDigestEvidence deduplicates images and returns exact digest evidence', async () => {
  const inspected = []
  const entries = await inspectImageDigestEvidence(
    ['localhost:5555/openflare-plane:v1.2.3', 'localhost:5555/openflare-plane:v1.2.3'],
    async (cmd, args) => {
      inspected.push({ cmd, args })
      return {
        stdout: `${JSON.stringify([`localhost:5555/openflare-plane@sha256:${digestA}`])}\n`,
        stderr: '',
      }
    }
  )
  assert.equal(inspected.length, 1)
  assert.deepEqual(inspected[0].args.slice(0, 3), [
    'image',
    'inspect',
    'localhost:5555/openflare-plane:v1.2.3',
  ])
  assert.deepEqual(entries, [
    {
      image: 'localhost:5555/openflare-plane:v1.2.3',
      repositoryDigest: `localhost:5555/openflare-plane@sha256:${digestA}`,
      repositoryDigests: [`localhost:5555/openflare-plane@sha256:${digestA}`],
      digest: `sha256:${digestA}`,
    },
  ])
  assert.equal(digestFromRepositoryDigest(entries[0].repositoryDigest), `sha256:${digestA}`)
})

test('digest records use the installer-compatible image plus repository-digest format', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'openflare-digests-'))
  const file = join(dir, 'image-digests.txt')
  const entries = [
    {
      image: 'postgres:16',
      repositoryDigest: `postgres@sha256:${digestA}`,
      digest: `sha256:${digestA}`,
    },
  ]
  assert.equal(formatImageDigestRecord(entries), `postgres:16 postgres@sha256:${digestA}\n`)

  await writeImageDigestRecordAtomic(file, entries)
  assert.equal(await readFile(file, 'utf8'), `postgres:16 postgres@sha256:${digestA}\n`)
  assert.equal((await stat(file)).mode & 0o777, 0o644)

  await writeFile(file, 'old\n')
  await chmod(file, 0o600)
  await writeImageDigestRecordAtomic(file, entries)
  assert.equal((await stat(file)).mode & 0o777, 0o600)

  const link = join(dir, 'linked-digests.txt')
  await symlink(file, link)
  await assert.rejects(writeImageDigestRecordAtomic(link, entries), /refusing to replace symlink/)
})

test('digest records retain every RepoDigest alias instead of only the selected first entry', async () => {
  const entries = [
    {
      image: 'localhost:5555/openflare-plane:v1.2.3',
      repositoryDigest: `localhost:5555/openflare-plane@sha256:${digestA}`,
      repositoryDigests: [
        `localhost:5555/openflare-plane@sha256:${digestA}`,
        `ghcr.io/becoolme/openflare-plane@sha256:${digestA}`,
      ],
      digest: `sha256:${digestA}`,
    },
  ]
  assert.equal(
    formatImageDigestRecord(entries),
    `localhost:5555/openflare-plane:v1.2.3 localhost:5555/openflare-plane@sha256:${digestA}\n` +
      `localhost:5555/openflare-plane:v1.2.3 ghcr.io/becoolme/openflare-plane@sha256:${digestA}\n`
  )
})

test('inspectImagePlatformEvidence records the native platform and config digest', async () => {
  const calls = []
  const entries = await inspectImagePlatformEvidence(
    ['localhost:5555/openflare-plane:v1.2.3', 'localhost:5555/openflare-plane:v1.2.3'],
    async (cmd, args) => {
      calls.push({ cmd, args })
      return { stdout: `linux/arm64 sha256:${digestB}\n`, stderr: '' }
    }
  )
  assert.equal(calls.length, 1)
  assert.deepEqual(calls[0].args.slice(0, 3), [
    'image',
    'inspect',
    'localhost:5555/openflare-plane:v1.2.3',
  ])
  assert.deepEqual(entries, [
    {
      image: 'localhost:5555/openflare-plane:v1.2.3',
      platform: 'linux/arm64',
      configDigest: `sha256:${digestB}`,
    },
  ])
  await assert.rejects(
    inspectImagePlatformEvidence(['example/app:v1'], async () => ({
      stdout: 'darwin/arm64 sha256:abc\n',
      stderr: '',
    })),
    /malformed platform evidence/
  )
})

test('inspectImageDigestEvidence fails closed on malformed RepoDigest entries', async () => {
  await assert.rejects(
    inspectImageDigestEvidence(['example/app:v1'], async () => ({
      stdout: `${JSON.stringify(['example/app@sha256:not-hex'])}\n`,
      stderr: '',
    })),
    /malformed repository digest evidence/
  )
})

test('assertPullableImageReference refuses option-shaped and malformed references', () => {
  for (const ok of [
    'postgres:16',
    'ghcr.io/becoolme/openflare-git-builder:1.2.3',
    'localhost:5555/x/y@sha256:' + 'a'.repeat(64),
  ]) {
    assert.equal(assertPullableImageReference(ok), ok)
  }
  for (const bad of ['', '-q', '--platform=evil', 'a b', 'img;id', 'img$(id)', '\nimg', 42, null]) {
    assert.throws(() => assertPullableImageReference(bad), /malformed image reference/)
  }
})
