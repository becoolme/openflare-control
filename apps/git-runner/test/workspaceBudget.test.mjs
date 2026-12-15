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

test('workspace measurement trips the entry budget inside one huge directory', async () => {
  const root = await mkdtemp(join(tmpdir(), 'ofgit-budget-huge-dir-'))
  try {
    for (let index = 0; index < 200; index += 1) {
      await writeFile(join(root, `entry-${index}`), '')
    }
    const usage = await measureWorkspaceUsage([root], { maxBytes: 1024 * 1024, maxEntries: 5 })
    assert.equal(usage.exceeded, 'entries')
    // The excess entry is the first one over the budget: counting happens
    // as entries stream in, not after the whole directory is read or lstat'd.
    assert.equal(usage.entries, 6)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

/** @param {() => boolean} predicate @param {string} label */
async function waitFor(predicate, label) {
  const deadline = Date.now() + 5000
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`)
    await new Promise((resolve) => setTimeout(resolve, 1))
  }
}

test('workspace watcher retries a failed stop action until it succeeds', async () => {
  const breachUsage = { bytes: 4096, entries: 10, exceeded: /** @type {'bytes'} */ ('bytes') }
  let attempts = 0
  const watcher = new WorkspaceBudgetWatcher({
    roots: ['/unused-by-the-stub-measure'],
    limits: { maxBytes: 2048, maxEntries: 100 },
    intervalMs: 1,
    measure: async () => breachUsage,
    onExceeded: async () => {
      attempts += 1
      if (attempts < 3) throw new Error('kill failed')
    },
  }).start()
  await waitFor(() => attempts >= 3, 'stop action retries')
  await watcher.finished
  const stopped = await watcher.stop()
  assert.equal(attempts, 3)
  assert.deepEqual(stopped.breach, breachUsage)
  assert.equal(
    stopped.actionError,
    null,
    'a retry that finally stops the writer clears the failure'
  )
})

test('workspace watcher keeps retrying after the sample drops back under the budget', async () => {
  const breachUsage = { bytes: 4096, entries: 10, exceeded: /** @type {'bytes'} */ ('bytes') }
  const okUsage = { bytes: 0, entries: 0, exceeded: /** @type {null} */ (null) }
  let samples = 0
  let attempts = 0
  const watcher = new WorkspaceBudgetWatcher({
    roots: ['/unused-by-the-stub-measure'],
    limits: { maxBytes: 2048, maxEntries: 100 },
    intervalMs: 1,
    measure: async () => {
      samples += 1
      return samples === 1 ? breachUsage : okUsage
    },
    onExceeded: async () => {
      attempts += 1
      if (attempts === 1) throw new Error('kill failed')
    },
  }).start()
  await waitFor(() => attempts >= 2, 'stop action retry after budget recovered')
  await watcher.finished
  await watcher.stop()
  assert.equal(attempts, 2)
})

test('workspace watcher stops retrying a failing stop action when stopped and keeps the failure', async () => {
  const breachUsage = { bytes: 4096, entries: 10, exceeded: /** @type {'bytes'} */ ('bytes') }
  const killFailure = new Error('kill failed')
  let attempts = 0
  const watcher = new WorkspaceBudgetWatcher({
    roots: ['/unused-by-the-stub-measure'],
    limits: { maxBytes: 2048, maxEntries: 100 },
    intervalMs: 1,
    measure: async () => breachUsage,
    onExceeded: async () => {
      attempts += 1
      throw killFailure
    },
  }).start()
  await waitFor(() => attempts >= 3, 'stop action retries before stop')
  const stopped = await watcher.stop()
  assert.equal(stopped.actionError, killFailure)
  assert.deepEqual(stopped.breach, breachUsage)
  const attemptsAtStop = attempts
  await new Promise((resolve) => setTimeout(resolve, 20))
  assert.equal(attempts, attemptsAtStop, 'no stop action runs after stop()')
})

test('workspace watcher retries the stop action after a measurement failure too', async () => {
  const measurementFailure = new Error('measure failed')
  let attempts = 0
  const watcher = new WorkspaceBudgetWatcher({
    roots: ['/unused-by-the-stub-measure'],
    limits: { maxBytes: 2048, maxEntries: 100 },
    intervalMs: 1,
    measure: async () => {
      throw measurementFailure
    },
    onExceeded: async () => {
      attempts += 1
      if (attempts === 1) throw new Error('kill failed')
    },
  }).start()
  await waitFor(() => attempts >= 2, 'stop action retry after measurement failure')
  await watcher.finished
  const stopped = await watcher.stop()
  assert.equal(attempts, 2)
  assert.equal(stopped.measurementError, measurementFailure)
  assert.equal(stopped.actionError, null, 'the retried stop action eventually succeeded')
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
