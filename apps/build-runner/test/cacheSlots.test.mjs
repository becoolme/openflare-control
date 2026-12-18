import test from 'node:test'
import assert from 'node:assert/strict'
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { RunnerError } from 'openflare-runner-core'
import {
  BuildCacheSlotManager,
  buildCacheSlotContainerName,
  IDLE_STOP_RETRY_BASE_MS,
  IDLE_STOP_RETRY_MAX_MS,
  ensureBuildCacheLayout,
  ensureBuildCacheRunnerKey,
  readBuildCacheMetadataFile,
  sweepBuildCacheRoot,
  validateBuildCacheStorageId,
  writeBuildCacheMetadataFile,
} from '../lib/cacheSlots.mjs'

const START = Date.parse('2026-12-10T00:00:00.000Z')

class ManualClock {
  /** @param {number} start */
  constructor(start = START) {
    this.current = start
    /** @type {Map<number, { fn: () => void, at: number }>} */
    this.timers = new Map()
    this.nextId = 1
  }

  now() {
    return this.current
  }

  /**
   * @param {() => void} fn
   * @param {number} ms
   */
  setTimeout(fn, ms) {
    const id = this.nextId++
    this.timers.set(id, { fn, at: this.current + ms })
    return {
      id,
      unref: () => {},
    }
  }

  /** @param {unknown} handle */
  clearTimeout(handle) {
    if (handle !== null && typeof handle === 'object' && 'id' in handle) {
      this.timers.delete(/** @type {{ id: number }} */ (handle).id)
    }
  }

  /** @param {number} ms */
  advance(ms) {
    this.current += ms
    for (;;) {
      const due = [...this.timers.entries()]
        .filter(([, timer]) => timer.at <= this.current)
        .sort((a, b) => a[1].at - b[1].at)
      if (due.length === 0) return
      for (const [id, timer] of due) {
        if (this.timers.delete(id)) timer.fn()
      }
    }
  }
}

/** Let fire-and-forget async continuations from a fired timer settle. */
async function settle() {
  await new Promise((resolve) => setTimeout(resolve, 0))
}

/** @param {Record<string, string>} [overrides] */
function owner(overrides = {}) {
  return {
    teamId: 'team-a',
    projectId: 'prj_1',
    environmentId: 'env_1',
    containerId: 'ctr_1',
    ...overrides,
  }
}

/** @param {number} n */
function buildId(n) {
  return `bld_${String(n).padStart(24, '0')}`
}

/** @param {Record<string, unknown>} [overrides] */
function metadata(overrides = {}) {
  return /** @type {import('../lib/cacheSlots.mjs').BuildCacheSlotMetadataInput} */ ({
    cacheScope: 'a'.repeat(64),
    dockerfilePath: 'Dockerfile',
    target: null,
    platform: 'linux/amd64',
    buildArgsHash: 'b'.repeat(64),
    strategy: { kind: 'dockerfile', version: 'dockerfile-v1' },
    builder: { buildkitVersion: 'moby/buildkit:test', frontend: 'dockerfile.v0' },
    secretGeneration: 'none',
    ...overrides,
  })
}

function fakeWorker() {
  /** @type {import('../lib/cacheSlots.mjs').BuildCacheSlotContext[]} */
  const starts = []
  /** @type {import('../lib/cacheSlots.mjs').BuildCacheSlotContext[]} */
  const stops = []
  return {
    starts,
    stops,
    /** @param {import('../lib/cacheSlots.mjs').BuildCacheSlotContext} context */
    startWorker: async (context) => {
      starts.push(context)
      await writeFile(join(context.stateDir, 'worker-marker'), 'running')
      return { containerName: buildCacheSlotContainerName(context.owner, context.storageId) }
    },
    /** @param {import('../lib/cacheSlots.mjs').BuildCacheSlotContext} context */
    stopWorker: async (context) => {
      stops.push(context)
    },
  }
}

/**
 * @param {{
 *   cacheRoot: string,
 *   clock?: ManualClock,
 *   workerIdleMs?: number,
 *   leaseMs?: number,
 *   metadataScanMaxEntries?: number,
 *   readMetadataFile?: (path: string) => Promise<Record<string, unknown> | null>,
 *   logger?: { info(message: string): void, warn(message: string): void, error(message: string): void },
 * }} options
 */
function manager(options) {
  return new BuildCacheSlotManager({
    cacheRoot: options.cacheRoot,
    clock: options.clock ?? new ManualClock(),
    workerIdleMs: options.workerIdleMs ?? 60_000,
    leaseMs: options.leaseMs ?? 10_000,
    ...(options.metadataScanMaxEntries === undefined
      ? {}
      : { metadataScanMaxEntries: options.metadataScanMaxEntries }),
    ...(options.readMetadataFile === undefined
      ? {}
      : { readMetadataFile: options.readMetadataFile }),
    logger: options.logger ?? { info: () => {}, warn: () => {}, error: () => {} },
  })
}

/**
 * @param {ReturnType<typeof fakeWorker>} worker
 * @param {{ owner?: ReturnType<typeof owner>, storageId?: string, n?: number }} [overrides]
 */
function acquireInput(worker, overrides = {}) {
  return {
    owner: overrides.owner ?? owner(),
    storageId: overrides.storageId ?? 'c'.repeat(64),
    buildId: buildId(overrides.n ?? 1),
    deploymentId: 'dep0123456789abcdef0123456',
    metadata: metadata(),
    startWorker: worker.startWorker,
    stopWorker: worker.stopWorker,
  }
}

/**
 * @param {Record<string, unknown> | null} metadata
 * @returns {{ buildId: string, expiresAt: string } | null}
 */
function leaseOf(metadata) {
  const lease = metadata?.lease
  if (lease === null || typeof lease !== 'object') return null
  const record = /** @type {Record<string, unknown>} */ (lease)
  return {
    buildId: String(record.buildId),
    expiresAt: String(record.expiresAt),
  }
}

test('the layout creates 0700 state, meta and work directories', async () => {
  const root = await mkdtemp(join(tmpdir(), 'of-cache-layout-'))
  try {
    const cacheRoot = join(root, 'cache')
    const layout = await ensureBuildCacheLayout(cacheRoot)
    for (const directory of [cacheRoot, layout.stateDir, layout.metaDir, layout.workDir]) {
      assert.equal((await stat(directory)).mode & 0o777, 0o700, directory)
    }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('a rejected layout is not cached and the next call retries it', async () => {
  const root = await mkdtemp(join(tmpdir(), 'of-cache-layout-retry-'))
  try {
    // A regular file where the cache root's parent belongs makes the first
    // mkdir fail with ENOTDIR, like a briefly unavailable mount would.
    const blocker = join(root, 'blocker')
    await writeFile(blocker, 'not a directory')
    const cacheRoot = join(blocker, 'cache')
    const slots = manager({ cacheRoot })

    await assert.rejects(() => slots.layout())
    await rm(blocker)

    const layout = await slots.layout()
    assert.equal(layout.cacheRoot, cacheRoot)
    assert.equal((await stat(layout.stateDir)).isDirectory(), true)
    await slots.close()
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('storage ids are hex-only path components and nothing else is accepted', async () => {
  const root = await mkdtemp(join(tmpdir(), 'of-cache-hex-'))
  try {
    const cacheRoot = join(root, 'cache')
    const slots = manager({ cacheRoot })
    const worker = fakeWorker()
    for (const storageId of ['../evil', 'a/b', 'A'.repeat(64), 'abc', '', 'g'.repeat(64)]) {
      await assert.rejects(
        () => slots.acquire(acquireInput(worker, { storageId })),
        (error) =>
          error instanceof Error &&
          'code' in error &&
          error.code === 'BUILD_CACHE_STORAGE_ID_INVALID',
        storageId
      )
    }
    assert.equal(validateBuildCacheStorageId('f'.repeat(64)), 'f'.repeat(64))
    // Nothing was created outside the validated layout.
    assert.deepEqual(await readdir(cacheRoot).catch(() => []), [])
    await slots.close()
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('the same owner reuses the slot and builds are serialized per owner', async () => {
  const root = await mkdtemp(join(tmpdir(), 'of-cache-reuse-'))
  try {
    const cacheRoot = join(root, 'cache')
    const slots = manager({ cacheRoot })
    const worker = fakeWorker()

    const first = await slots.acquire(acquireInput(worker, { n: 1 }))
    assert.equal(worker.starts.length, 1)
    assert.equal(first.stateDir, join(cacheRoot, 'state', 'c'.repeat(64)))
    assert.equal((await stat(first.stateDir)).mode & 0o777, 0o700)
    assert.equal((await stat(first.workDir)).mode & 0o777, 0o700)

    // A second build for the same owner waits for the first release; it
    // must not start, lease or write state while the first build holds the
    // slot.
    let secondResolved = false
    const secondPromise = slots.acquire(acquireInput(worker, { n: 2 })).then((handle) => {
      secondResolved = true
      return handle
    })
    await new Promise((resolve) => setTimeout(resolve, 30))
    assert.equal(secondResolved, false)
    assert.equal(worker.starts.length, 1)

    await first.release()
    const second = await secondPromise
    assert.equal(secondResolved, true)
    // Same storage identity reuses the running worker and the state path.
    assert.equal(worker.starts.length, 1)
    assert.equal(worker.stops.length, 0)
    assert.equal(second.stateDir, first.stateDir)
    assert.notEqual(second.workDir, first.workDir)
    await assert.rejects(() => stat(first.workDir))

    const leased = await readBuildCacheMetadataFile(second.metadataPath)
    assert.equal(leaseOf(leased)?.buildId, buildId(2))

    await second.release()
    await second.release()
    await slots.close()
    assert.equal(worker.stops.length, 1)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('a queued acquire rejects promptly when its build is aborted', async () => {
  const root = await mkdtemp(join(tmpdir(), 'of-cache-abort-'))
  try {
    const cacheRoot = join(root, 'cache')
    const slots = manager({ cacheRoot })
    const worker = fakeWorker()

    const first = await slots.acquire(acquireInput(worker, { n: 1 }))

    // Two builds queue behind the first holder: one waiting on its
    // release, one waiting for its place in the owner's chain.
    const waitingController = new AbortController()
    const chainedController = new AbortController()
    const waiting = slots.acquire({
      ...acquireInput(worker, { n: 2 }),
      signal: waitingController.signal,
    })
    const chained = slots.acquire({
      ...acquireInput(worker, { n: 3 }),
      signal: chainedController.signal,
    })
    waiting.catch(() => {})
    chained.catch(() => {})
    await new Promise((resolve) => setTimeout(resolve, 20))

    // Both reject without the first holder releasing.
    chainedController.abort()
    await assert.rejects(
      chained,
      (error) => error instanceof RunnerError && error.code === 'BUILD_ABORTED'
    )
    waitingController.abort()
    await assert.rejects(
      waiting,
      (error) => error instanceof RunnerError && error.code === 'BUILD_ABORTED'
    )

    // The aborted acquires took no lease: the first build still holds it,
    // and the next build gets the slot once the first releases.
    const metadataPath = first.metadataPath
    assert.equal(leaseOf(await readBuildCacheMetadataFile(metadataPath))?.buildId, buildId(1))
    await first.release()
    const next = await slots.acquire(acquireInput(worker, { n: 4 }))
    assert.equal(leaseOf(await readBuildCacheMetadataFile(metadataPath))?.buildId, buildId(4))
    assert.equal(worker.starts.length, 1)
    await next.release()
    await slots.close()
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('two owners never share state and never block each other', async () => {
  const root = await mkdtemp(join(tmpdir(), 'of-cache-owners-'))
  try {
    const cacheRoot = join(root, 'cache')
    const slots = manager({ cacheRoot })
    const worker = fakeWorker()

    const [first, second] = await Promise.all([
      slots.acquire(acquireInput(worker, { owner: owner(), storageId: 'c'.repeat(64), n: 1 })),
      slots.acquire(
        acquireInput(worker, {
          owner: owner({ containerId: 'ctr_2' }),
          storageId: 'd'.repeat(64),
          n: 2,
        })
      ),
    ])
    assert.equal(worker.starts.length, 2)
    assert.notEqual(first.stateDir, second.stateDir)
    assert.notEqual(first.metadataPath, second.metadataPath)
    assert.equal(first.stateDir, join(cacheRoot, 'state', 'c'.repeat(64)))
    assert.equal(second.stateDir, join(cacheRoot, 'state', 'd'.repeat(64)))

    await first.release()
    await second.release()
    await slots.close()
    assert.equal(worker.stops.length, 2)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('idle stop stops the worker without deleting state or metadata', async () => {
  const root = await mkdtemp(join(tmpdir(), 'of-cache-idle-'))
  try {
    const cacheRoot = join(root, 'cache')
    const clock = new ManualClock()
    const slots = manager({ cacheRoot, clock, workerIdleMs: 5_000 })
    const worker = fakeWorker()

    const first = await slots.acquire(acquireInput(worker, { n: 1 }))
    await writeFile(join(first.stateDir, 'keep-me'), 'state')
    await first.release()
    assert.equal(worker.stops.length, 0)

    clock.advance(4_999)
    assert.equal(worker.stops.length, 0)
    clock.advance(1)
    assert.equal(worker.stops.length, 1)
    // The idle callback is fire-and-forget; let its async tail settle.
    await new Promise((resolve) => setTimeout(resolve, 0))
    assert.equal(slots.runningWorkerCount(), 0)
    // State and metadata survive the idle stop for the next build.
    assert.equal(await readFile(join(first.stateDir, 'keep-me'), 'utf8'), 'state')
    assert.equal(await readFile(join(first.stateDir, 'worker-marker'), 'utf8'), 'running')
    const stored = await readBuildCacheMetadataFile(first.metadataPath)
    assert.equal(stored?.lease, null)

    // The next build for the same identity restarts the worker on the same
    // state directory.
    const second = await slots.acquire(acquireInput(worker, { n: 2 }))
    assert.equal(worker.starts.length, 2)
    assert.equal(second.stateDir, first.stateDir)
    await second.release()
    await slots.close()
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('a failed idle stop is retried with bounded backoff until it succeeds', async () => {
  const root = await mkdtemp(join(tmpdir(), 'of-cache-idle-retry-'))
  try {
    const cacheRoot = join(root, 'cache')
    const clock = new ManualClock()
    const slots = manager({ cacheRoot, clock, workerIdleMs: 5_000 })
    let stops = 0
    const worker = {
      starts: [],
      stops: [],
      startWorker: async () => ({ containerName: 'test-worker' }),
      stopWorker: async () => {
        stops += 1
        if (stops < 3) throw new Error('docker daemon hiccup')
      },
    }

    const handle = await slots.acquire(acquireInput(worker))
    await handle.release()
    clock.advance(5_000)
    await settle()
    assert.equal(stops, 1)
    assert.equal(slots.runningWorkerCount(), 1)

    // First retry: the base delay, not the idle timeout.
    clock.advance(IDLE_STOP_RETRY_BASE_MS - 1)
    await settle()
    assert.equal(stops, 1)
    clock.advance(1)
    await settle()
    assert.equal(stops, 2)
    assert.equal(slots.runningWorkerCount(), 1)

    // Second retry: the delay doubled.
    clock.advance(IDLE_STOP_RETRY_BASE_MS * 2 - 1)
    await settle()
    assert.equal(stops, 2)
    clock.advance(1)
    await settle()
    assert.equal(stops, 3)
    assert.equal(slots.runningWorkerCount(), 0)
    await slots.close()
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('reacquiring the slot cancels a pending idle-stop retry', async () => {
  const root = await mkdtemp(join(tmpdir(), 'of-cache-idle-reacquire-'))
  try {
    const cacheRoot = join(root, 'cache')
    const clock = new ManualClock()
    const slots = manager({ cacheRoot, clock, workerIdleMs: 5_000 })
    let stops = 0
    const worker = {
      starts: [],
      stops: [],
      startWorker: async () => ({ containerName: 'test-worker' }),
      stopWorker: async () => {
        stops += 1
        if (stops === 1) throw new Error('docker daemon hiccup')
      },
    }

    const first = await slots.acquire(acquireInput(worker, { n: 1 }))
    await first.release()
    clock.advance(5_000)
    await settle()
    assert.equal(stops, 1)

    // The next build reuses the worker and clears the retry: the new idle
    // timer after its release owns the stop from here.
    const second = await slots.acquire(acquireInput(worker, { n: 2 }))
    clock.advance(IDLE_STOP_RETRY_MAX_MS)
    await settle()
    assert.equal(stops, 1)
    await second.release()
    clock.advance(5_000)
    await settle()
    assert.equal(stops, 2)
    assert.equal(slots.runningWorkerCount(), 0)
    await slots.close()
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('closing the manager stops further idle-stop retries', async () => {
  const root = await mkdtemp(join(tmpdir(), 'of-cache-idle-close-'))
  try {
    const cacheRoot = join(root, 'cache')
    const clock = new ManualClock()
    const slots = manager({ cacheRoot, clock, workerIdleMs: 5_000 })
    let stops = 0
    const worker = {
      starts: [],
      stops: [],
      startWorker: async () => ({ containerName: 'test-worker' }),
      stopWorker: async () => {
        stops += 1
        throw new Error('docker daemon hiccup')
      },
    }

    const handle = await slots.acquire(acquireInput(worker))
    await handle.release()
    clock.advance(5_000)
    await settle()
    assert.equal(stops, 1)

    await slots.close()
    const afterClose = stops
    clock.advance(600_000)
    await settle()
    assert.equal(stops, afterClose)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('an idle stop drops the slot but keeps its state for the next acquire', async () => {
  const root = await mkdtemp(join(tmpdir(), 'of-cache-idle-slot-'))
  try {
    const cacheRoot = join(root, 'cache')
    const clock = new ManualClock()
    const slots = manager({ cacheRoot, clock, workerIdleMs: 5_000 })
    const worker = fakeWorker()

    const first = await slots.acquire(acquireInput(worker, { n: 1 }))
    await writeFile(join(first.stateDir, 'keep-me'), 'state')
    await first.release()
    assert.equal(slots.slots.size, 1)

    clock.advance(5_000)
    // The idle callback is fire-and-forget; let its async tail settle.
    await new Promise((resolve) => setTimeout(resolve, 0))
    assert.equal(worker.stops.length, 1)
    assert.equal(slots.runningWorkerCount(), 0)
    // The owner map follows the owners this runner actually serves instead of
    // growing for every deployment it has ever built for.
    assert.equal(slots.slots.size, 0)
    assert.equal(await readFile(join(first.stateDir, 'keep-me'), 'utf8'), 'state')

    // The next build for the same identity recreates the slot and attaches
    // the state the idle stop preserved.
    const second = await slots.acquire(acquireInput(worker, { n: 2 }))
    assert.equal(slots.slots.size, 1)
    assert.equal(worker.starts.length, 2)
    assert.equal(second.cacheValidation.attached, true)
    await second.release()
    await slots.close()
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('an aborted acquire does not leave an empty slot behind', async () => {
  const root = await mkdtemp(join(tmpdir(), 'of-cache-abort-slot-'))
  try {
    const cacheRoot = join(root, 'cache')
    const slots = manager({ cacheRoot })
    const worker = fakeWorker()
    const controller = new AbortController()
    controller.abort()
    await assert.rejects(
      () => slots.acquire({ ...acquireInput(worker, { n: 1 }), signal: controller.signal }),
      (error) => error instanceof RunnerError && error.code === 'BUILD_ABORTED'
    )
    await new Promise((resolve) => setTimeout(resolve, 0))
    assert.equal(worker.starts.length, 0)
    assert.equal(slots.slots.size, 0)
    await slots.close()
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('a changed storage identity stops the old worker and starts a new one', async () => {
  const root = await mkdtemp(join(tmpdir(), 'of-cache-change-'))
  try {
    const cacheRoot = join(root, 'cache')
    const slots = manager({ cacheRoot })
    const worker = fakeWorker()

    const first = await slots.acquire(acquireInput(worker, { storageId: 'c'.repeat(64), n: 1 }))
    await first.release()
    const second = await slots.acquire(acquireInput(worker, { storageId: 'e'.repeat(64), n: 2 }))
    assert.equal(worker.stops.length, 1)
    assert.equal(worker.stops[0]?.storageId, 'c'.repeat(64))
    assert.equal(worker.starts.length, 2)
    assert.equal(worker.starts[1]?.storageId, 'e'.repeat(64))
    assert.equal(second.stateDir, join(cacheRoot, 'state', 'e'.repeat(64)))
    // The old state directory is not deleted by the switch; eviction owns
    // that decision later.
    assert.equal((await stat(first.stateDir)).isDirectory(), true)
    await second.release()
    await slots.close()
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('protection leases are written atomically, renewed explicitly and cleared on release', async () => {
  const root = await mkdtemp(join(tmpdir(), 'of-cache-lease-'))
  try {
    const cacheRoot = join(root, 'cache')
    const clock = new ManualClock()
    const slots = manager({ cacheRoot, clock, leaseMs: 10_000 })
    const worker = fakeWorker()

    const handle = await slots.acquire(acquireInput(worker, { n: 1 }))
    // Atomic write: exactly one complete document, no temp file remains.
    const metaEntries = await readdir(join(cacheRoot, 'meta'))
    assert.deepEqual(metaEntries, [`${'c'.repeat(64)}.json`])
    const metadataPath = join(cacheRoot, 'meta', `${'c'.repeat(64)}.json`)
    assert.equal((await stat(metadataPath)).mode & 0o777, 0o600)
    const acquired = await readBuildCacheMetadataFile(metadataPath)
    assert.equal(acquired?.version, 1)
    assert.equal(acquired?.storageId, 'c'.repeat(64))
    assert.deepEqual(acquired?.owner, owner())
    assert.equal(leaseOf(acquired)?.buildId, buildId(1))
    assert.equal(leaseOf(acquired)?.expiresAt, new Date(START + 10_000).toISOString())

    clock.advance(4_000)
    assert.equal(await handle.renewLease(), true)
    const renewed = await readBuildCacheMetadataFile(metadataPath)
    assert.equal(leaseOf(renewed)?.expiresAt, new Date(START + 14_000).toISOString())
    assert.equal(renewed?.createdAt, acquired?.createdAt)

    await handle.release()
    const released = await readBuildCacheMetadataFile(metadataPath)
    assert.equal(released?.lease, null)
    assert.equal(await handle.renewLease(), false)
    await slots.close()
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('one acquire reads a bounded subset of a large cache metadata directory', async () => {
  const root = await mkdtemp(join(tmpdir(), 'of-cache-scan-'))
  try {
    const cacheRoot = join(root, 'cache')
    const layout = await ensureBuildCacheLayout(cacheRoot)
    // One tenant retained many small identities, as distinct build
    // arguments can. Each one costs a metadata document but almost no bytes,
    // so byte-based eviction alone would never prune them.
    const retained = 40
    for (let index = 0; index < retained; index += 1) {
      const storage = index.toString(16).padStart(64, '0')
      await writeBuildCacheMetadataFile(join(layout.metaDir, `${storage}.json`), {
        version: 1,
        storageId: storage,
        cacheScope: 'a'.repeat(64),
        owner: owner(),
        dockerfilePath: 'Dockerfile',
        target: null,
        platform: 'linux/amd64',
        buildArgsHash: 'b'.repeat(64),
        strategy: { kind: 'dockerfile', version: 'dockerfile-v1' },
        builder: { buildkitVersion: 'moby/buildkit:test', frontend: 'dockerfile.v0' },
        secretGeneration: 'd'.repeat(64),
        createdAt: new Date(START - 10_000).toISOString(),
        lastUsedAt: new Date(START - 1_000 - index).toISOString(),
        lastBuildId: null,
        lastDeploymentId: null,
        sizeBytes: 0,
        state: 'idle',
        lease: null,
      })
    }

    let reads = 0
    /** @type {string[]} */
    const warnings = []
    const slots = manager({
      cacheRoot,
      metadataScanMaxEntries: 4,
      readMetadataFile: async (path) => {
        reads += 1
        return readBuildCacheMetadataFile(path)
      },
      logger: {
        info: () => {},
        warn: (message) => warnings.push(message),
        error: () => {},
      },
    })
    const worker = fakeWorker()

    const first = await slots.acquire(acquireInput(worker, { n: 1 }))
    assert.equal(reads, 4)
    // The examined documents carry another generation than the claim.
    assert.equal(first.cacheValidation.secretGenerationChanged, true)
    assert.equal(warnings.length, 1)
    assert.match(warnings[0] ?? '', /40 documents/)
    await first.release()

    // Still bounded on the next build, and the truncation warning is not
    // repeated on every acquire.
    const second = await slots.acquire(acquireInput(worker, { n: 2 }))
    assert.equal(reads, 8)
    assert.equal(warnings.length, 1)
    await second.release()
    await slots.close()
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('the startup sweep removes stale work dirs and expired leases only', async () => {
  const root = await mkdtemp(join(tmpdir(), 'of-cache-sweep-'))
  try {
    const cacheRoot = join(root, 'cache')
    const layout = await ensureBuildCacheLayout(cacheRoot)
    const expiredStorage = 'a'.repeat(64)
    const liveStorage = 'b'.repeat(64)
    await mkdir(join(layout.stateDir, expiredStorage), { recursive: true })
    await writeFile(join(layout.stateDir, expiredStorage, 'keep.txt'), 'state')
    await writeBuildCacheMetadataFile(join(layout.metaDir, `${expiredStorage}.json`), {
      version: 1,
      storageId: expiredStorage,
      cacheScope: 'a'.repeat(64),
      state: 'idle',
      sizeBytes: 12,
      lease: { buildId: buildId(9), expiresAt: new Date(START - 1_000).toISOString() },
    })
    await writeBuildCacheMetadataFile(join(layout.metaDir, `${liveStorage}.json`), {
      version: 1,
      storageId: liveStorage,
      cacheScope: 'b'.repeat(64),
      state: 'idle',
      sizeBytes: 7,
      lease: { buildId: buildId(8), expiresAt: new Date(START + 60_000).toISOString() },
    })
    await mkdir(join(layout.workDir, '0123456789abcdef01234567'))
    await writeFile(join(layout.workDir, '0123456789abcdef01234567', 'leftover'), 'x')
    await mkdir(join(layout.workDir, 'keep-me'))
    await writeFile(join(layout.metaDir, '.tmp-interrupted-write'), 'partial')
    const evictionDir = `.evict-${'e'.repeat(64)}-0123456789abcdef`
    await mkdir(join(layout.stateDir, evictionDir))
    await writeFile(join(layout.stateDir, evictionDir, 'leftover'), 'x')
    await writeFile(join(cacheRoot, 'runner-cache.key'), Buffer.alloc(32, 7), { mode: 0o600 })

    const summary = await sweepBuildCacheRoot(cacheRoot, { now: START })
    assert.deepEqual(summary, {
      removedWorkDirs: 1,
      removedTempFiles: 1,
      removedEvictionDirs: 1,
      clearedLeases: 1,
      keptLiveLeases: 1,
      skippedEntries: 1,
    })

    // Expired lease cleared, every other field preserved.
    const expired = await readBuildCacheMetadataFile(join(layout.metaDir, `${expiredStorage}.json`))
    assert.equal(expired?.lease, null)
    assert.equal(expired?.sizeBytes, 12)
    // Live lease untouched.
    const live = await readBuildCacheMetadataFile(join(layout.metaDir, `${liveStorage}.json`))
    assert.equal(leaseOf(live)?.buildId, buildId(8))
    // State, non-generated work entries and the runner key survive.
    assert.equal(await readFile(join(layout.stateDir, expiredStorage, 'keep.txt'), 'utf8'), 'state')
    assert.equal((await stat(join(layout.workDir, 'keep-me'))).isDirectory(), true)
    await assert.rejects(() => stat(join(layout.workDir, '0123456789abcdef01234567')))
    assert.equal((await readFile(join(cacheRoot, 'runner-cache.key'))).byteLength, 32)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('the startup sweep skips one undeletable entry and keeps sweeping the rest', async () => {
  const root = await mkdtemp(join(tmpdir(), 'of-cache-sweep-skip-'))
  try {
    const cacheRoot = join(root, 'cache')
    const layout = await ensureBuildCacheLayout(cacheRoot)
    const blocked = join(layout.workDir, 'a'.repeat(24))
    const removable = join(layout.workDir, 'b'.repeat(24))
    await mkdir(blocked)
    await writeFile(join(blocked, 'child'), 'x')
    await mkdir(removable)
    await writeFile(join(removable, 'child'), 'x')
    // Removing a child needs write permission on its directory; the sweep
    // must treat that failure as a skipped entry instead of aborting startup.
    await chmod(blocked, 0o500)
    /** @type {string[]} */
    const messages = []
    try {
      const summary = await sweepBuildCacheRoot(cacheRoot, {
        now: START,
        logger: { warn: (message) => messages.push(message) },
      })
      assert.equal(summary.removedWorkDirs, 1)
      assert.equal(summary.skippedEntries, 1)
      assert.equal((await stat(blocked)).isDirectory(), true)
      await assert.rejects(() => stat(removable))
      assert.equal(messages.length, 1)
      // The log names the failure class without the storage or build path.
      assert.match(messages[0], /EACCES/)
      assert.equal(messages[0].includes(blocked), false)
    } finally {
      await chmod(blocked, 0o700)
    }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('the runner cache key is created once at 0600 and never rotated', async () => {
  const root = await mkdtemp(join(tmpdir(), 'of-cache-key-'))
  try {
    const cacheRoot = join(root, 'cache')
    const first = await ensureBuildCacheRunnerKey(cacheRoot)
    assert.equal(first.byteLength, 32)
    assert.equal((await stat(join(cacheRoot, 'runner-cache.key'))).mode & 0o777, 0o600)
    // The key is published from a synced temporary file; no temporary file
    // survives a successful creation.
    assert.deepEqual((await readdir(cacheRoot)).sort(), [
      'meta',
      'runner-cache.key',
      'state',
      'work',
    ])
    const second = await ensureBuildCacheRunnerKey(cacheRoot)
    assert.deepEqual(second, first)

    // A crash while publishing the key leaves only the temporary file; the
    // next startup sweep removes it and keeps the published key.
    const staleTemp = join(cacheRoot, '.tmp-runner-key-0123456789abcdef')
    await writeFile(staleTemp, Buffer.alloc(32, 9), { mode: 0o600 })
    const sweep = await sweepBuildCacheRoot(cacheRoot, { now: START })
    assert.equal(sweep.removedTempFiles, 1)
    await assert.rejects(() => stat(staleTemp))
    assert.deepEqual(await ensureBuildCacheRunnerKey(cacheRoot), first)

    // Two starts sharing a cache root agree on one durable key instead of
    // each minting its own.
    const concurrentRoot = join(root, 'concurrent')
    const [left, right] = await Promise.all([
      ensureBuildCacheRunnerKey(concurrentRoot),
      ensureBuildCacheRunnerKey(concurrentRoot),
    ])
    assert.deepEqual(left, right)
    assert.deepEqual((await readdir(concurrentRoot)).sort(), [
      'meta',
      'runner-cache.key',
      'state',
      'work',
    ])

    const brokenRoot = join(root, 'broken')
    await ensureBuildCacheLayout(brokenRoot)
    await writeFile(join(brokenRoot, 'runner-cache.key'), Buffer.alloc(10))
    await assert.rejects(
      () => ensureBuildCacheRunnerKey(brokenRoot),
      (error) =>
        error instanceof Error && 'code' in error && error.code === 'BUILD_CACHE_RUNNER_KEY_INVALID'
    )
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('slot container names hash the owner and storage id instead of embedding them', () => {
  const storageId = 'c'.repeat(64)
  const name = buildCacheSlotContainerName(owner(), storageId)
  assert.match(name, /^ofbk-[0-9a-f]{24}$/)
  assert.equal(name.includes(storageId), false)
  assert.equal(name.includes('ctr_1'), false)
  assert.notEqual(name, buildCacheSlotContainerName(owner({ containerId: 'ctr_2' }), storageId))
  assert.notEqual(name, buildCacheSlotContainerName(owner(), 'd'.repeat(64)))
})

test('quarantine stops the owner worker and removes exactly the build storage id', async () => {
  const root = await mkdtemp(join(tmpdir(), 'of-cache-quarantine-'))
  try {
    const cacheRoot = join(root, 'cache')
    const slots = manager({ cacheRoot })
    const worker = fakeWorker()
    const storageId = 'c'.repeat(64)
    const otherStorageId = 'd'.repeat(64)
    const layout = await ensureBuildCacheLayout(cacheRoot)
    await mkdir(join(layout.stateDir, otherStorageId), { recursive: true })
    await writeFile(join(layout.stateDir, otherStorageId, 'keep.txt'), 'other-owner-state')

    const handle = await slots.acquire(acquireInput(worker, { storageId }))
    assert.equal(worker.starts.length, 1)
    assert.equal((await stat(join(layout.stateDir, storageId, 'worker-marker'))).isFile(), true)
    assert.notEqual(
      await readBuildCacheMetadataFile(join(layout.metaDir, `${storageId}.json`)),
      null
    )

    await slots.quarantineStorageState(handle)
    assert.equal(worker.stops.length, 1)
    assert.deepEqual(worker.stops[0].storageId, storageId)
    await assert.rejects(() => stat(join(layout.stateDir, storageId)))
    assert.equal(await readBuildCacheMetadataFile(join(layout.metaDir, `${storageId}.json`)), null)
    // The scoped deletion path does not touch another storage id.
    assert.equal(
      await readFile(join(layout.stateDir, otherStorageId, 'keep.txt'), 'utf8'),
      'other-owner-state'
    )

    await handle.release()
    // Quarantine stopped the worker; releasing the handle drops the now-empty
    // slot instead of keeping the owner in the map forever.
    assert.equal(slots.slots.size, 0)
    await slots.close()
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
