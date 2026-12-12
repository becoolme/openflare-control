import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  measureWorkspaceUsage,
  workspaceBudgetFailure,
  WorkspaceBudgetWatcher,
} from '../lib/workspaceBudget.mjs'

const generous = { maxBytes: 1024 * 1024, maxEntries: 10_000 }

test('workspace measurement aggregates the writable roots and never follows symlinks', async () => {
  const root = await mkdtemp(join(tmpdir(), 'ofgit-budget-'))
  try {
    const repo = join(root, 'repo')
    const artifact = join(root, 'artifact')
    const outside = join(root, 'outside')
    await mkdir(join(repo, 'src'), { recursive: true })
    await mkdir(artifact)
    await mkdir(outside)
    await writeFile(join(repo, 'src', 'index.js'), 'a'.repeat(100))
    await writeFile(join(artifact, 'bundle.js'), 'b'.repeat(50))
    await writeFile(join(outside, 'host-only-secret'), 'c'.repeat(500_000))
    await symlink(outside, join(repo, 'escape'))
    await symlink(join(outside, 'host-only-secret'), join(artifact, 'escape-file'))

    const usage = await measureWorkspaceUsage([repo, artifact], generous)
    assert.equal(usage.exceeded, null)
    // Regular-file bytes only; the linked host directory and file are not read.
    assert.equal(usage.bytes >= 150 && usage.bytes < 100_000, true)
    // repo (src, escape), src (index.js), artifact (bundle.js, escape-file).
    assert.equal(usage.entries >= 5, true)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('workspace measurement stops early when the byte budget is crossed', async () => {
  const root = await mkdtemp(join(tmpdir(), 'ofgit-budget-bytes-'))
  try {
    for (let index = 0; index < 50; index += 1) {
      await writeFile(join(root, `file-${index}`), 'x'.repeat(1024))
    }
    const usage = await measureWorkspaceUsage([root], { maxBytes: 2048, maxEntries: 10_000 })
    assert.equal(usage.exceeded, 'bytes')
    assert.equal(usage.bytes > 2048, true)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('workspace measurement stops early when the entry budget is crossed', async () => {
  const root = await mkdtemp(join(tmpdir(), 'ofgit-budget-entries-'))
  try {
    for (let index = 0; index < 20; index += 1) {
      await mkdir(join(root, `dir-${index}`))
    }
    const usage = await measureWorkspaceUsage([root], { maxBytes: 1024 * 1024, maxEntries: 5 })
    assert.equal(usage.exceeded, 'entries')
    assert.equal(usage.entries > 5, true)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('missing roots are treated as empty so cleanup races do not mask a failure', async () => {
  const usage = await measureWorkspaceUsage(['/does/not/exist/for-this-test'], generous)
  assert.deepEqual(usage, { bytes: 0, entries: 0, exceeded: null })
})

test('budget failure is typed, carries aggregate metadata, and leaks no workspace path', () => {
  const error = workspaceBudgetFailure(
    { bytes: 2049, entries: 10, exceeded: 'bytes' },
    { maxBytes: 2048, maxEntries: 100 }
  )
  assert.equal(/** @type {{ code?: string }} */ (error).code, 'BUILD_LIMIT_EXCEEDED')
  assert.match(error.message, /byte budget/)
  assert.match(error.message, /2049 of 2048/)
  const metadata = /** @type {Record<string, unknown>} */ (
    /** @type {{ metadata?: Record<string, unknown> }} */ (error).metadata
  )
  assert.deepEqual(metadata.workspaceBudget, {
    dimension: 'bytes',
    bytes: 2049,
    entries: 10,
    maxBytes: 2048,
    maxEntries: 100,
  })
})

test('watcher samples while work runs and reports the first breach', async () => {
  let measured = 0
  /** @type {unknown[]} */
  const observed = []
  const watcher = new WorkspaceBudgetWatcher({
    roots: ['/tmp/job-repo'],
    limits: { maxBytes: 10, maxEntries: 10 },
    intervalMs: 1,
    measure: async () => {
      measured += 1
      return measured < 3
        ? { bytes: 1, entries: 1, exceeded: /** @type {null} */ (null) }
        : { bytes: 11, entries: 2, exceeded: 'bytes' }
    },
    onExceeded: (usage) => {
      observed.push(usage)
    },
  }).start()
  await new Promise((resolve) => setTimeout(resolve, 30))
  const result = await watcher.stop()
  assert.equal(result.breach?.exceeded, 'bytes')
  assert.equal(result.measurementError, null)
  assert.equal(observed.length, 1, 'the kill hook runs exactly once per breach')
  assert.equal(measured >= 3, true)
})

test('watcher reports a measurement error instead of silently continuing', async () => {
  const watcher = new WorkspaceBudgetWatcher({
    roots: ['/tmp/job-repo'],
    limits: { maxBytes: 10, maxEntries: 10 },
    intervalMs: 1,
    measure: async () => {
      throw new Error('EACCES')
    },
    onExceeded: () => {},
  }).start()
  await new Promise((resolve) => setTimeout(resolve, 20))
  const result = await watcher.stop()
  assert.equal(result.breach, null)
  assert.equal(result.measurementError instanceof Error, true)
})
