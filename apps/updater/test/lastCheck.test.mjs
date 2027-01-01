import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createLastCheckWriter, readLastCheckFile, writeLastCheckFile } from '../lib/lastCheck.mjs'

async function tempDir() {
  return mkdtemp(join(tmpdir(), 'openflare-updater-last-check-'))
}

test('concurrent cached-check writes all complete and leave valid JSON', async () => {
  const dir = await tempDir()
  try {
    const file = join(dir, 'last-check.json')
    const checks = Array.from({ length: 8 }, (_, index) => ({
      currentVersion: 'v1.0.0',
      channel: 'stable',
      evidenceGate: 'digest-evidence-v1',
      latestVersion: `v1.1.${index}`,
      tagsByImage: { plane: ['v1.1.0'] },
    }))
    const stored = await Promise.all(checks.map((check) => writeLastCheckFile(file, check)))

    assert.equal(stored.length, checks.length)
    assert.ok(stored.every((entry) => entry.checkedAt))
    assert.ok(stored.every((entry) => !('tagsByImage' in entry)))

    // Exactly one writer won last; the cache is valid JSON rather than a
    // mixture or a missing file.
    const persisted = JSON.parse(await readFile(file, 'utf8'))
    assert.ok(checks.some((check) => check.latestVersion === persisted.latestVersion))
    assert.equal(persisted.currentVersion, 'v1.0.0')
    assert.equal(persisted.channel, 'stable')
    assert.equal(persisted.tagsByImage, undefined)
    assert.ok(persisted.checkedAt)

    const leftovers = (await readdir(dir)).filter((name) => name.endsWith('.tmp'))
    assert.deepEqual(leftovers, [], 'no staging files are left behind')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('serialized cached-check writes apply in call order and the last wins', async () => {
  const dir = await tempDir()
  try {
    const file = join(dir, 'last-check.json')
    const write = createLastCheckWriter(file)
    const first = write({ channel: 'stable', latestVersion: 'v1.1.0' })
    const second = write({ channel: 'stable', latestVersion: 'v1.2.0' })
    const third = write({ channel: 'stable', latestVersion: 'v1.3.0' })
    await Promise.all([first, second, third])

    assert.equal((await first).latestVersion, 'v1.1.0')
    assert.equal((await second).latestVersion, 'v1.2.0')
    assert.equal((await third).latestVersion, 'v1.3.0')
    assert.equal((await readLastCheckFile(file)).latestVersion, 'v1.3.0')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('a failed serialized write neither leaves a staging file nor blocks later writes', async () => {
  const dir = await tempDir()
  try {
    const file = join(dir, 'last-check.json')
    // A directory at the destination makes the atomic rename fail.
    await mkdir(file)
    const write = createLastCheckWriter(file)
    await assert.rejects(write({ channel: 'stable', latestVersion: 'v1.1.0' }))

    assert.deepEqual(
      (await readdir(dir)).filter((name) => name.endsWith('.tmp')),
      [],
      'the failed staging file is cleaned up'
    )

    await rm(file, { recursive: true, force: true })
    await write({ channel: 'stable', latestVersion: 'v1.2.0' })
    assert.equal((await readLastCheckFile(file)).latestVersion, 'v1.2.0')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('a missing or corrupt cache reads as null', async () => {
  const dir = await tempDir()
  try {
    const file = join(dir, 'last-check.json')
    assert.equal(await readLastCheckFile(file), null)
    await writeFile(file, '{not json', { mode: 0o600 })
    assert.equal(await readLastCheckFile(file), null)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
