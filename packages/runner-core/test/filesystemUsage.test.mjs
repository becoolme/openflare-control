import test from 'node:test'
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { mkdir, mkdtemp, open, rm, unlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  FileSystemSpaceWatcher,
  fileSystemSpaceExceeded,
  FileSystemSpaceUsageTracker,
  fileSystemSpaceUsageExceeded,
  sampleFileSystemSpace,
} from 'openflare-runner-core'

test('filesystem space sampling deduplicates roots on one device', async () => {
  const root = await mkdtemp(join(tmpdir(), 'of-runner-fspace-'))
  try {
    const first = join(root, 'first')
    const second = join(root, 'second')
    await mkdir(first)
    await mkdir(second)
    const space = await sampleFileSystemSpace([first, second])
    assert.equal(space.filesystems, 1)
    assert.equal(Number.isSafeInteger(space.freeBytes) && space.freeBytes >= 0, true)
    if (space.freeInodes !== null) {
      assert.equal(Number.isSafeInteger(space.freeInodes) && space.freeInodes >= 0, true)
    }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('filesystem space sampling fails closed for an unreadable root', async () => {
  await assert.rejects(sampleFileSystemSpace(['/does/not/exist/for-this-test']))
})

test('filesystem free space charges an unlinked file while it remains open', async () => {
  const root = await mkdtemp(join(tmpdir(), 'of-runner-fspace-open-'))
  const path = join(root, 'held-file')
  const handle = await open(path, 'w')
  try {
    const before = await sampleFileSystemSpace([root])
    await handle.writeFile(randomBytes(16 * 1024 * 1024))
    await handle.sync()
    await unlink(path)
    const after = await sampleFileSystemSpace([root])
    assert.equal(
      before.freeBytes - after.freeBytes >= 8 * 1024 * 1024,
      true,
      'allocated blocks remain charged while the file handle is open'
    )
  } finally {
    await handle.close().catch(() => {})
    await rm(root, { recursive: true, force: true })
  }
})

test('filesystem free-space floors report byte and inode exhaustion', () => {
  const limits = { minFreeBytes: 1000, minFreeInodes: 100 }
  assert.equal(
    fileSystemSpaceExceeded({ freeBytes: 999, freeInodes: 100, filesystems: 1 }, limits),
    'filesystem-free-bytes'
  )
  assert.equal(
    fileSystemSpaceExceeded({ freeBytes: 1000, freeInodes: 99, filesystems: 1 }, limits),
    'filesystem-free-entries'
  )
  assert.equal(
    fileSystemSpaceExceeded({ freeBytes: 1000, freeInodes: null, filesystems: 1 }, limits),
    null
  )
  assert.equal(
    fileSystemSpaceExceeded({ freeBytes: 1000, freeInodes: 100, filesystems: 1 }, limits),
    null
  )
  assert.equal(
    fileSystemSpaceExceeded({ freeBytes: 1000, freeInodes: 100, filesystems: 0 }, limits),
    'filesystem-free-bytes'
  )
})

test('filesystem usage deltas count free-space and inode movement on one filesystem', () => {
  const tracker = new FileSystemSpaceUsageTracker({
    freeBytes: 10_000,
    freeInodes: 500,
    filesystems: 1,
  })
  assert.deepEqual(tracker.observe({ freeBytes: 8_000, freeInodes: 450, filesystems: 1 }), {
    usedBytes: 2_000,
    usedInodes: 50,
  })
  assert.equal(
    fileSystemSpaceUsageExceeded(
      { usedBytes: 1_001, usedInodes: 0 },
      { maxBytes: 1_000, maxEntries: 100 }
    ),
    'filesystem-bytes'
  )
  assert.equal(
    fileSystemSpaceUsageExceeded(
      { usedBytes: 1_000, usedInodes: 101 },
      { maxBytes: 1_000, maxEntries: 100 }
    ),
    'filesystem-entries'
  )
  assert.equal(
    fileSystemSpaceUsageExceeded(
      { usedBytes: 1_000, usedInodes: 100 },
      { maxBytes: 1_000, maxEntries: 100 }
    ),
    null
  )
  assert.throws(() => tracker.observe({ freeBytes: 9_000, freeInodes: 490, filesystems: 2 }))
  assert.throws(
    () => new FileSystemSpaceUsageTracker({ freeBytes: 9_000, freeInodes: 490, filesystems: 2 })
  )
})

test('filesystem usage tracking keeps a fixed baseline and measures net allocation', () => {
  const tracker = new FileSystemSpaceUsageTracker({
    freeBytes: 10_000,
    freeInodes: 500,
    filesystems: 1,
  })
  assert.deepEqual(tracker.observe({ freeBytes: 12_000, freeInodes: 600, filesystems: 1 }), {
    usedBytes: 0,
    usedInodes: 0,
  })
  assert.deepEqual(tracker.observe({ freeBytes: 10_000, freeInodes: 500, filesystems: 1 }), {
    usedBytes: 0,
    usedInodes: 0,
  })
  assert.deepEqual(tracker.observe({ freeBytes: 8_000, freeInodes: 400, filesystems: 1 }), {
    usedBytes: 2_000,
    usedInodes: 100,
  })
  // Released space no longer counts against a disk-space budget. The fixed
  // baseline keeps unrelated activity from moving the zero point, while the
  // absolute free-space floor remains the shared-filesystem backstop.
  assert.deepEqual(tracker.observe({ freeBytes: 9_000, freeInodes: 450, filesystems: 1 }), {
    usedBytes: 1_000,
    usedInodes: 50,
  })
})

test('filesystem watcher reports the first free-space breach exactly once', async () => {
  let samples = 0
  /** @type {(string | null)[]} */
  const observed = []
  const watcher = new FileSystemSpaceWatcher({
    roots: ['/tmp/job-repo'],
    limits: { minFreeBytes: 1000, minFreeInodes: null },
    intervalMs: 1,
    sample: async () => {
      samples += 1
      return samples < 3
        ? { freeBytes: 1000, freeInodes: null, filesystems: 1 }
        : { freeBytes: 999, freeInodes: null, filesystems: 1 }
    },
    onExceeded: (dimension) => {
      observed.push(dimension)
    },
  }).start()
  await new Promise((resolve) => setTimeout(resolve, 30))
  const result = await watcher.stop()
  assert.equal(result.breach, 'filesystem-free-bytes')
  assert.equal(result.measurementError, null)
  assert.deepEqual(observed, ['filesystem-free-bytes'])
  assert.equal(samples >= 3, true)
})

test('filesystem watcher enforces allocation since its baseline', async () => {
  let samples = 0
  const watcher = new FileSystemSpaceWatcher({
    roots: ['/tmp/job-repo'],
    baseline: { freeBytes: 10_000, freeInodes: 500, filesystems: 1 },
    limits: { minFreeBytes: 1_000, minFreeInodes: 100 },
    usageLimits: { maxBytes: 2_000, maxEntries: 100 },
    intervalMs: 1,
    sample: async () => {
      samples += 1
      return samples < 3
        ? { freeBytes: 8_100, freeInodes: 450, filesystems: 1 }
        : { freeBytes: 7_999, freeInodes: 450, filesystems: 1 }
    },
    onExceeded: () => {},
  }).start()
  await new Promise((resolve) => setTimeout(resolve, 25))
  const result = await watcher.stop()
  assert.equal(result.breach, 'filesystem-bytes')
  assert.deepEqual(result.usage, { usedBytes: 2_001, usedInodes: 50 })
})

test('filesystem watcher reports a measurement error instead of silently continuing', async () => {
  const watcher = new FileSystemSpaceWatcher({
    roots: ['/tmp/job-repo'],
    limits: { minFreeBytes: 1000, minFreeInodes: null },
    intervalMs: 1,
    sample: async () => {
      throw new Error('ENOTSUP')
    },
    onExceeded: () => {},
  }).start()
  await new Promise((resolve) => setTimeout(resolve, 20))
  const result = await watcher.stop()
  assert.equal(result.breach, null)
  assert.equal(result.measurementError instanceof Error, true)
})

test('filesystem watcher reports a writer-stop error separately from the breach', async () => {
  const stopFailure = new Error('stop failed')
  const watcher = new FileSystemSpaceWatcher({
    roots: ['/tmp/job-repo'],
    limits: { minFreeBytes: 1000, minFreeInodes: null },
    intervalMs: 1,
    sample: async () => ({ freeBytes: 999, freeInodes: null, filesystems: 1 }),
    onExceeded: async () => {
      throw stopFailure
    },
  }).start()
  await new Promise((resolve) => setTimeout(resolve, 20))
  const result = await watcher.stop()
  assert.equal(result.breach, 'filesystem-free-bytes')
  assert.equal(result.measurementError, null)
  assert.equal(result.actionError, stopFailure)
})
