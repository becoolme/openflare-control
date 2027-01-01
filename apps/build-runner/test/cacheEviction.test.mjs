import test from 'node:test'
import assert from 'node:assert/strict'
import {
  chmod,
  link,
  lstat,
  stat,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { BuildCacheMetrics } from 'openflare-build-cache'
import {
  BuildCacheEvictionManager,
  DEFAULT_BUILD_CACHE_LEASE_GRACE_MS,
} from '../lib/cacheEviction.mjs'
import {
  ensureBuildCacheLayout,
  measureBuildCacheStateSize,
  writeBuildCacheMetadataFile,
} from '../lib/cacheSlots.mjs'

const START = Date.parse('2026-12-10T00:00:00.000Z')
const HOUR = 3_600_000
const DAY = 24 * HOUR
const BLOCK = 64 * 1024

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
    return { id, unref: () => {} }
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

/** @param {string} character */
function storageId(character) {
  return character.repeat(64)
}

/** @param {number} at */
function iso(at) {
  return new Date(at).toISOString()
}

/**
 * @param {string} cacheRoot
 * @param {{
 *   storageId: string,
 *   owner?: ReturnType<typeof owner>,
 *   lastUsedAt?: number,
 *   bytes?: number,
 *   lease?: { buildId: string, expiresAt: number } | null,
 *   state?: 'idle' | 'evicting' | 'quarantined',
 *   metadata?: boolean,
 * }} options
 */
async function writeState(cacheRoot, options) {
  const layout = await ensureBuildCacheLayout(cacheRoot)
  const stateDirectory = join(layout.stateDir, options.storageId)
  await mkdir(stateDirectory, { recursive: true, mode: 0o700 })
  await writeFile(join(stateDirectory, 'layer'), Buffer.alloc(options.bytes ?? BLOCK, 1))
  if (options.metadata === false) return
  await writeBuildCacheMetadataFile(join(layout.metaDir, `${options.storageId}.json`), {
    version: 1,
    storageId: options.storageId,
    cacheScope: 'a'.repeat(64),
    owner: options.owner ?? owner(),
    dockerfilePath: 'Dockerfile',
    target: null,
    platform: 'linux/amd64',
    buildArgsHash: 'b'.repeat(64),
    strategy: { kind: 'dockerfile', version: 'dockerfile-v1' },
    builder: { buildkitVersion: 'moby/buildkit:test', frontend: 'dockerfile.v0' },
    secretGeneration: 'none',
    createdAt: iso(START - DAY),
    lastUsedAt: iso(options.lastUsedAt ?? START),
    lastBuildId: null,
    lastDeploymentId: null,
    sizeBytes: options.bytes ?? BLOCK,
    state: options.state ?? 'idle',
    lease: options.lease
      ? { buildId: options.lease.buildId, expiresAt: iso(options.lease.expiresAt) }
      : null,
  })
}

/** @param {Record<string, unknown>} [overrides] */
function managerConfig(overrides = {}) {
  return {
    capBytes: Number.MAX_SAFE_INTEGER,
    targetBytes: Number.MAX_SAFE_INTEGER,
    ttlMs: DAY,
    perOwnerMaxBytes: 0,
    perOwnerMaxEntries: 0,
    evictionIntervalMs: 60_000,
    ...overrides,
  }
}

/**
 * @param {string} cacheRoot
 * @param {Record<string, unknown>} [overrides]
 * @param {{ slots?: object, clock?: ManualClock, logger?: { info(m: string): void, warn(m: string): void, error(m: string): void }, metrics?: BuildCacheMetrics | null, measureMaxEntries?: number, measureTimeoutMs?: number }} [options]
 */
function manager(cacheRoot, overrides = {}, options = {}) {
  /** @type {string[]} */
  const messages = []
  return {
    messages,
    manager: new BuildCacheEvictionManager({
      cacheRoot,
      config: managerConfig(overrides),
      slots: options.slots ?? null,
      metrics: options.metrics ?? null,
      clock: options.clock ?? new ManualClock(),
      leaseGraceMs: 0,
      ...(options.measureMaxEntries === undefined
        ? {}
        : { measureMaxEntries: options.measureMaxEntries }),
      ...(options.measureTimeoutMs === undefined
        ? {}
        : { measureTimeoutMs: options.measureTimeoutMs }),
      logger: options.logger ?? {
        info: (message) => messages.push(message),
        warn: (message) => messages.push(message),
        error: (message) => messages.push(message),
      },
    }),
  }
}

/** @param {string} cacheRoot @param {string} id */
async function stateExists(cacheRoot, id) {
  return stat(join(cacheRoot, 'state', id)).then(
    () => true,
    () => false
  )
}

/** @param {string} cacheRoot @param {string} id */
async function metadataExists(cacheRoot, id) {
  return stat(join(cacheRoot, 'meta', `${id}.json`)).then(
    () => true,
    () => false
  )
}

/**
 * Measure one state with both the post-build slot walker and the eviction
 * walker using the same entry budget.
 *
 * @param {string} cacheRoot
 * @param {string} stateDirectory
 * @param {string} metadataPath
 * @param {number} maxEntries
 */
async function measureBoth(cacheRoot, stateDirectory, metadataPath, maxEntries) {
  const { manager: eviction } = manager(cacheRoot, {}, { measureMaxEntries: maxEntries })
  return {
    slot: await measureBuildCacheStateSize(stateDirectory, { maxEntries }),
    eviction: await eviction.measureState(stateDirectory, metadataPath),
  }
}

test('the per-owner identity ceiling evicts the oldest identities of one owner', async () => {
  const root = await mkdtemp(join(tmpdir(), 'of-cache-evict-owner-ids-'))
  try {
    const cacheRoot = join(root, 'cache')
    const older = storageId('a')
    const middle = storageId('b')
    const newer = storageId('c')
    await writeState(cacheRoot, { storageId: older, lastUsedAt: START - 3 * HOUR })
    await writeState(cacheRoot, { storageId: middle, lastUsedAt: START - 2 * HOUR })
    await writeState(cacheRoot, { storageId: newer, lastUsedAt: START - HOUR })

    const { manager: eviction } = manager(cacheRoot, { perOwnerMaxEntries: 2 })
    const result = await eviction.run('manual')

    assert.deepEqual(
      result.plan.evictions.map((entry) => [entry.storageId, entry.reason]),
      [[older, 'lru']]
    )
    assert.equal(await stateExists(cacheRoot, older), false)
    assert.equal(await metadataExists(cacheRoot, older), false)
    assert.equal(await stateExists(cacheRoot, middle), true)
    assert.equal(await stateExists(cacheRoot, newer), true)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('TTL removes only expired state and leaves recent and unrelated entries', async () => {
  const root = await mkdtemp(join(tmpdir(), 'of-cache-evict-ttl-'))
  try {
    const cacheRoot = join(root, 'cache')
    const expired = storageId('a')
    const recent = storageId('b')
    await writeState(cacheRoot, { storageId: expired, lastUsedAt: START - 2 * DAY })
    await writeState(cacheRoot, { storageId: recent, lastUsedAt: START - HOUR })

    // Entries that are not generated owner state must never be touched.
    const layout = await ensureBuildCacheLayout(cacheRoot)
    await mkdir(join(layout.stateDir, 'not-a-storage-id'))
    await writeFile(join(layout.stateDir, 'not-a-storage-id', 'keep'), 'sentinel')
    await mkdir(join(layout.stateDir, '.hidden'))
    await writeFile(join(layout.stateDir, '.hidden', 'keep'), 'sentinel')

    const { manager: eviction } = manager(cacheRoot, { ttlMs: DAY })
    const result = await eviction.run('manual')

    assert.deepEqual(
      result.plan.evictions.map((entry) => [entry.storageId, entry.reason]),
      [[expired, 'ttl']]
    )
    assert.equal(await stateExists(cacheRoot, expired), false)
    assert.equal(await metadataExists(cacheRoot, expired), false)
    assert.equal(await stateExists(cacheRoot, recent), true)
    assert.equal(await metadataExists(cacheRoot, recent), true)
    assert.equal(
      await readFile(join(layout.stateDir, 'not-a-storage-id', 'keep'), 'utf8'),
      'sentinel'
    )
    assert.equal(await readFile(join(layout.stateDir, '.hidden', 'keep'), 'utf8'), 'sentinel')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('the per-owner ceiling evicts least-recently-used state under the global cap', async () => {
  const root = await mkdtemp(join(tmpdir(), 'of-cache-evict-owner-'))
  try {
    const cacheRoot = join(root, 'cache')
    const older = storageId('a')
    const newer = storageId('b')
    await writeState(cacheRoot, { storageId: older, lastUsedAt: START - 2 * HOUR })
    await writeState(cacheRoot, { storageId: newer, lastUsedAt: START - HOUR })

    const { manager: eviction } = manager(cacheRoot, { perOwnerMaxBytes: 70_000 })
    const result = await eviction.run('manual')

    assert.deepEqual(
      result.plan.evictions.map((entry) => [entry.storageId, entry.reason]),
      [[older, 'lru']]
    )
    assert.equal(await stateExists(cacheRoot, older), false)
    assert.equal(await stateExists(cacheRoot, newer), true)
    assert.equal(result.plan.remainingBytes > 0, true)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('global LRU evicts oldest-first until the target and never overshoots into protected state', async () => {
  const root = await mkdtemp(join(tmpdir(), 'of-cache-evict-lru-'))
  try {
    const cacheRoot = join(root, 'cache')
    const oldest = storageId('a')
    const middle = storageId('b')
    const newest = storageId('c')
    await writeState(cacheRoot, { storageId: oldest, lastUsedAt: START - 3 * HOUR })
    await writeState(cacheRoot, { storageId: middle, lastUsedAt: START - 2 * HOUR })
    await writeState(cacheRoot, { storageId: newest, lastUsedAt: START - HOUR })

    const { manager: eviction } = manager(cacheRoot, {
      capBytes: 150_000,
      targetBytes: 100_000,
    })
    const result = await eviction.run('manual')

    assert.deepEqual(
      result.plan.evictions.map((entry) => entry.storageId),
      [oldest, middle]
    )
    assert.equal(
      result.plan.evictions.every((entry) => entry.reason === 'lru'),
      true
    )
    assert.equal(await stateExists(cacheRoot, oldest), false)
    assert.equal(await stateExists(cacheRoot, middle), false)
    assert.equal(await stateExists(cacheRoot, newest), true)
    assert.equal(result.remainingBytes <= 100_000, true)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('a live lease or a running worker protects an attached cache from every reason', async () => {
  const root = await mkdtemp(join(tmpdir(), 'of-cache-evict-protected-'))
  try {
    const cacheRoot = join(root, 'cache')
    const leased = storageId('a')
    const worked = storageId('b')
    const idle = storageId('c')
    const expired = storageId('d')
    await writeState(cacheRoot, {
      storageId: leased,
      lastUsedAt: START - 10 * DAY,
      lease: { buildId: 'bld_0123456789abcdef01234567', expiresAt: START + 60_000 },
      bytes: BLOCK,
    })
    await writeState(cacheRoot, { storageId: worked, lastUsedAt: START - 10 * DAY })
    await writeState(cacheRoot, { storageId: idle, lastUsedAt: START - 10 * DAY })
    await writeState(cacheRoot, {
      storageId: expired,
      lastUsedAt: START - 10 * DAY,
      lease: { buildId: 'bld_1123456789abcdef01234567', expiresAt: START - 1_000 },
    })

    const slots = {
      protectedStorageIds: () => [worked],
      isStorageAttached: (/** @type {string} */ id) => id === worked,
    }
    const { manager: eviction } = manager(
      cacheRoot,
      { ttlMs: DAY, capBytes: BLOCK, targetBytes: 1 },
      { slots }
    )
    const result = await eviction.run('manual')

    assert.equal(await stateExists(cacheRoot, leased), true)
    assert.equal(await stateExists(cacheRoot, worked), true)
    assert.equal(await stateExists(cacheRoot, idle), false)
    assert.equal(await stateExists(cacheRoot, expired), false)
    assert.equal(
      result.plan.evictions.some(
        (entry) => entry.storageId === leased || entry.storageId === worked
      ),
      false
    )
    assert.equal(result.overCapacity, true)
    assert.equal(result.admitNewWrites, false)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('over-capacity state refuses new writes, then admits again after protected data becomes idle', async () => {
  const root = await mkdtemp(join(tmpdir(), 'of-cache-evict-cap-'))
  try {
    const cacheRoot = join(root, 'cache')
    const attached = storageId('a')
    await writeState(cacheRoot, {
      storageId: attached,
      lastUsedAt: START - HOUR,
      lease: { buildId: 'bld_0123456789abcdef01234567', expiresAt: START + 60_000 },
    })
    const { manager: eviction } = manager(cacheRoot, {
      capBytes: 32_000,
      targetBytes: 16_000,
      ttlMs: DAY,
    })

    const first = await eviction.run('manual')
    assert.equal(first.overCapacity, true)
    assert.equal(first.admitNewWrites, false)
    assert.equal(eviction.admitNewWrites(), false)
    assert.equal(await stateExists(cacheRoot, attached), true)

    // The lease expires; the same state is now idle and evictable.
    const clock = new ManualClock()
    clock.advance(120_000)
    const later = new BuildCacheEvictionManager({
      cacheRoot,
      config: managerConfig({ capBytes: 32_000, targetBytes: 16_000, ttlMs: DAY }),
      clock,
      leaseGraceMs: 0,
      logger: { info: () => {}, warn: () => {}, error: () => {} },
    })
    const second = await later.run('manual')
    assert.equal(second.admitNewWrites, true)
    assert.equal(await stateExists(cacheRoot, attached), false)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('full and truncated scans refuse writes while protected usage cannot be proven safe', async () => {
  const root = await mkdtemp(join(tmpdir(), 'of-cache-evict-truncated-protected-'))
  try {
    const cacheRoot = join(root, 'cache')
    const leased = storageId('a')
    await writeState(cacheRoot, {
      storageId: leased,
      lastUsedAt: START - HOUR,
      lease: { buildId: 'bld_0123456789abcdef01234567', expiresAt: START + HOUR },
      bytes: BLOCK,
    })
    const stateDirectory = join(cacheRoot, 'state', leased)
    for (let index = 0; index < 9; index += 1) {
      await writeFile(join(stateDirectory, `extra-${index}`), Buffer.alloc(BLOCK, 2))
    }
    const config = { capBytes: 192 * 1024, targetBytes: 128 * 1024 }

    const { manager: fullScan } = manager(cacheRoot, config, { measureMaxEntries: 100 })
    const full = await fullScan.run('manual')
    assert.equal(full.plan.capacityEstablished, true)
    assert.equal(full.overCapacity, true)
    assert.equal(full.admitNewWrites, false)
    assert.equal(await stateExists(cacheRoot, leased), true)

    const { manager: truncatedScan } = manager(cacheRoot, config, { measureMaxEntries: 1 })
    const truncated = await truncatedScan.run('manual')
    assert.ok(
      truncated.remainingBytes < config.capBytes,
      `test setup expected a partial measurement below the cap, got ${truncated.remainingBytes}`
    )
    assert.equal(truncated.plan.capacityEstablished, false)
    assert.equal(truncated.plan.unmeasurableRetainedCount, 1)
    assert.equal(truncated.plan.overCapacity, true)
    assert.equal(truncated.plan.targetMet, false)
    assert.equal(truncated.admitNewWrites, false)
    assert.equal(truncatedScan.admitNewWrites(), false)
    assert.equal(await stateExists(cacheRoot, leased), true)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('write admission recovers when a later complete scan shows headroom', async () => {
  const root = await mkdtemp(join(tmpdir(), 'of-cache-evict-scan-recovers-'))
  try {
    const cacheRoot = join(root, 'cache')
    const leased = storageId('a')
    await writeState(cacheRoot, {
      storageId: leased,
      lastUsedAt: START - HOUR,
      lease: { buildId: 'bld_0123456789abcdef01234567', expiresAt: START + HOUR },
      bytes: BLOCK,
    })
    const stateDirectory = join(cacheRoot, 'state', leased)
    for (let index = 0; index < 3; index += 1) {
      await writeFile(join(stateDirectory, `temporary-${index}`), Buffer.alloc(BLOCK, 3))
    }

    const config = { capBytes: 256 * 1024, targetBytes: 128 * 1024 }
    const { manager: eviction } = manager(cacheRoot, config, { measureMaxEntries: 2 })
    const truncated = await eviction.run('manual')
    assert.equal(truncated.plan.capacityEstablished, false)
    assert.equal(truncated.admitNewWrites, false)
    assert.equal(eviction.admitNewWrites(), false)

    for (let index = 0; index < 3; index += 1) {
      await rm(join(stateDirectory, `temporary-${index}`), { force: true })
    }
    const complete = await eviction.run('manual')
    assert.equal(complete.plan.capacityEstablished, true)
    assert.equal(complete.overCapacity, false)
    assert.equal(complete.admitNewWrites, true)
    assert.equal(eviction.admitNewWrites(), true)
    assert.equal(await stateExists(cacheRoot, leased), true)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

for (const outcome of ['recovered', 'still incomplete', 'over capacity']) {
  test(`post-build admission after a partial worker scan: ${outcome}`, async () => {
    const root = await mkdtemp(join(tmpdir(), 'of-cache-evict-recheck-'))
    try {
      const cacheRoot = join(root, 'cache')
      const id = storageId('a')
      const slots = { protectedStorageIds: () => [id] }
      const { manager: eviction } = manager(
        cacheRoot,
        { capBytes: 4 * BLOCK, targetBytes: 2 * BLOCK },
        { slots, measureMaxEntries: 1 }
      )
      await writeState(cacheRoot, { storageId: id, bytes: BLOCK })
      await eviction.run('startup')
      assert.equal(eviction.admitNewWrites(), true)

      const workFile = join(cacheRoot, 'state', id, 'work')
      await writeFile(workFile, 'temporary')
      const measure = eviction.measureState.bind(eviction)
      let scans = 0
      eviction.measureState = async (directory, metadata) => {
        scans += 1
        if (scans > 1) assert.equal(eviction.admitNewWrites(), false)
        const result = await measure(directory, metadata)
        if (scans === 1) {
          assert.equal(result.measurable, false)
          if (outcome !== 'still incomplete') await rm(workFile)
          if (outcome === 'over capacity') {
            await writeFile(join(directory, 'layer'), Buffer.alloc(8 * BLOCK, 2))
          }
        }
        return result
      }
      const pass = await eviction.run('post-build')
      assert.equal(scans, 2)
      assert.equal(pass.capacityEstablished, outcome !== 'still incomplete')
      assert.equal(pass.admitNewWrites, outcome === 'recovered')
      assert.equal(eviction.admitNewWrites(), outcome === 'recovered')
      assert.equal(pass.deleted, 0)
      assert.equal(await stateExists(cacheRoot, id), true)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
}

test('an unreadable leased scan refuses writes and preserves the state', async () => {
  const root = await mkdtemp(join(tmpdir(), 'of-cache-evict-unreadable-protected-'))
  try {
    const cacheRoot = join(root, 'cache')
    const leased = storageId('a')
    await writeState(cacheRoot, {
      storageId: leased,
      lastUsedAt: START - HOUR,
      lease: { buildId: 'bld_0123456789abcdef01234567', expiresAt: START + HOUR },
      bytes: BLOCK,
    })
    const stateDirectory = join(cacheRoot, 'state', leased)
    await chmod(stateDirectory, 0o000)
    try {
      const { manager: eviction } = manager(cacheRoot, {
        capBytes: 256 * 1024,
        targetBytes: 128 * 1024,
      })
      const result = await eviction.run('manual')
      assert.equal(result.plan.evictions.length, 0)
      assert.equal(result.plan.capacityEstablished, false)
      assert.equal(result.plan.unmeasurableRetainedCount, 1)
      assert.equal(result.plan.overCapacity, true)
      assert.equal(result.plan.targetMet, false)
      assert.equal(result.admitNewWrites, false)
      assert.equal(eviction.admitNewWrites(), false)
      assert.equal(await stateExists(cacheRoot, leased), true)
    } finally {
      await chmod(stateDirectory, 0o700).catch(() => {})
    }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('a scan failure closes admission until a complete scan succeeds', async () => {
  const root = await mkdtemp(join(tmpdir(), 'of-cache-evict-scan-error-'))
  try {
    const cacheRoot = join(root, 'cache')
    const idle = storageId('a')
    await writeState(cacheRoot, { storageId: idle })
    const { manager: eviction } = manager(cacheRoot)
    assert.equal(eviction.admitNewWrites(), false)

    const established = await eviction.run('manual')
    assert.equal(established.capacityEstablished, true)
    assert.equal(established.admitNewWrites, true)
    assert.equal(eviction.admitNewWrites(), true)

    const stateRoot = join(cacheRoot, 'state')
    await chmod(stateRoot, 0o400)
    try {
      await assert.rejects(() => eviction.run('manual'))
    } finally {
      await chmod(stateRoot, 0o700).catch(() => {})
    }
    assert.equal(eviction.admitNewWrites(), false)
    assert.equal(await stateExists(cacheRoot, idle), true)

    const recovered = await eviction.run('manual')
    assert.equal(recovered.capacityEstablished, true)
    assert.equal(recovered.admitNewWrites, true)
    assert.equal(eviction.admitNewWrites(), true)
    assert.equal(await stateExists(cacheRoot, idle), true)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('an unsuccessful deletion of unmeasurable idle state keeps writes disabled', async () => {
  const root = await mkdtemp(join(tmpdir(), 'of-cache-evict-unmeasurable-delete-'))
  try {
    const cacheRoot = join(root, 'cache')
    const idle = storageId('a')
    await writeState(cacheRoot, { storageId: idle, bytes: BLOCK })
    const stateDirectory = join(cacheRoot, 'state', idle)
    for (let index = 0; index < 3; index += 1) {
      await writeFile(join(stateDirectory, `extra-${index}`), Buffer.alloc(BLOCK, 4))
    }

    let failDeletion = true
    const slots = {
      protectedStorageIds: () => [],
      isStorageAttached: () => false,
      /**
       * @param {string} _storageId
       * @param {() => Promise<{ deleted: boolean, reason?: string }>} task
       */
      withStorageLock: async (_storageId, task) => {
        if (!failDeletion) return task()
        const stateRoot = join(cacheRoot, 'state')
        await chmod(stateRoot, 0o555)
        try {
          return await task()
        } finally {
          await chmod(stateRoot, 0o700)
        }
      },
    }
    const { manager: eviction } = manager(
      cacheRoot,
      { capBytes: 256 * 1024, targetBytes: 128 * 1024 },
      { slots, measureMaxEntries: 1 }
    )

    const failed = await eviction.run('manual')
    assert.deepEqual(
      failed.plan.evictions.map((entry) => [entry.storageId, entry.reason]),
      [[idle, 'corrupt']]
    )
    assert.equal(failed.deleted, 0)
    assert.equal(failed.failed, 1)
    assert.equal(failed.capacityEstablished, false)
    assert.equal(failed.unmeasurableRetainedCount, 1)
    assert.equal(failed.admitNewWrites, false)
    assert.equal(eviction.admitNewWrites(), false)
    assert.equal(await stateExists(cacheRoot, idle), true)

    failDeletion = false
    const removed = await eviction.run('manual')
    assert.equal(removed.deleted, 1)
    assert.equal(removed.capacityEstablished, true)
    assert.equal(removed.unmeasurableRetainedCount, 0)
    assert.equal(removed.admitNewWrites, true)
    assert.equal(eviction.admitNewWrites(), true)
    assert.equal(await stateExists(cacheRoot, idle), false)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('a complete scan of protected corrupt state still establishes capacity', async () => {
  const root = await mkdtemp(join(tmpdir(), 'of-cache-evict-corrupt-measured-'))
  try {
    const cacheRoot = join(root, 'cache')
    const attached = storageId('a')
    await writeState(cacheRoot, { storageId: attached, metadata: false })
    const slots = {
      protectedStorageIds: () => [attached],
      isStorageAttached: () => true,
    }
    const { manager: eviction } = manager(
      cacheRoot,
      { capBytes: 256 * 1024, targetBytes: 128 * 1024 },
      { slots }
    )

    const result = await eviction.run('manual')
    assert.equal(result.plan.evictions.length, 0)
    assert.equal(result.plan.capacityEstablished, true)
    assert.equal(result.plan.unmeasurableRetainedCount, 0)
    assert.equal(result.admitNewWrites, true)
    assert.equal(await stateExists(cacheRoot, attached), true)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('corrupt metadata and missing metadata are eviction-eligible', async () => {
  const root = await mkdtemp(join(tmpdir(), 'of-cache-evict-corrupt-'))
  try {
    const cacheRoot = join(root, 'cache')
    const missing = storageId('a')
    const corrupt = storageId('b')
    await writeState(cacheRoot, { storageId: missing, metadata: false })
    await writeState(cacheRoot, { storageId: corrupt })
    const layout = await ensureBuildCacheLayout(cacheRoot)
    await writeFile(join(layout.metaDir, `${corrupt}.json`), '{not json')

    const { manager: eviction } = manager(cacheRoot, { ttlMs: 365 * DAY })
    const result = await eviction.run('manual')

    assert.equal(await stateExists(cacheRoot, missing), false)
    assert.equal(await stateExists(cacheRoot, corrupt), false)
    assert.equal(result.plan.evictions.length, 2)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('the queued-owner snapshot protects state; a missing snapshot degrades to leases only', async () => {
  const root = await mkdtemp(join(tmpdir(), 'of-cache-evict-queued-'))
  try {
    const cacheRoot = join(root, 'cache')
    const queued = storageId('a')
    await writeState(cacheRoot, { storageId: queued, lastUsedAt: START - 10 * DAY })

    const { manager: eviction, messages } = manager(cacheRoot, { ttlMs: DAY })
    eviction.updateProtectedOwners([owner()], true)
    const protectedPass = await eviction.run('manual')
    assert.equal(protectedPass.degraded, false)
    assert.equal(await stateExists(cacheRoot, queued), true)

    // The next claim carries no snapshot: degraded mode protects leases only.
    eviction.updateProtectedOwners([], false)
    const degradedPass = await eviction.run('manual')
    assert.equal(degradedPass.degraded, true)
    assert.equal(await stateExists(cacheRoot, queued), false)
    assert.equal(
      messages.some((message) => message.includes('no queued-owner snapshot')),
      true
    )
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('eviction passes are single-flight and the periodic timer is bounded and unref-able', async () => {
  const root = await mkdtemp(join(tmpdir(), 'of-cache-evict-flight-'))
  try {
    const cacheRoot = join(root, 'cache')
    const clock = new ManualClock()
    const { manager: eviction } = manager(cacheRoot, {}, { clock })

    const first = eviction.run('manual')
    const second = eviction.run('manual')
    assert.equal(first, second)
    await first
    assert.equal(eviction.counters.singleFlightSkips, 1)

    eviction.start()
    assert.equal(clock.timers.size, 1)
    eviction.stop()
    assert.equal(clock.timers.size, 0)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('the lease grace keeps a stale requeued lease protected', () => {
  const root = '/tmp/openflare-cache-grace'
  const managerWithGrace = new BuildCacheEvictionManager({
    cacheRoot: root,
    config: managerConfig(),
    leaseGraceMs: DEFAULT_BUILD_CACHE_LEASE_GRACE_MS,
    logger: { info: () => {}, warn: () => {}, error: () => {} },
  })
  const now = START
  assert.equal(
    managerWithGrace.leaseActive(
      {
        storageId: storageId('a'),
        owner: owner(),
        sizeBytes: 0,
        lastUsedAt: now,
        measurable: true,
        leaseExpiresAt: now - 1_000,
        metadataValid: true,
      },
      now
    ),
    true
  )
  assert.equal(
    managerWithGrace.leaseActive(
      {
        storageId: storageId('a'),
        owner: owner(),
        sizeBytes: 0,
        lastUsedAt: now,
        measurable: true,
        leaseExpiresAt: now - DEFAULT_BUILD_CACHE_LEASE_GRACE_MS - 1,
        metadataValid: true,
      },
      now
    ),
    false
  )
})

test('eviction records §9.2 counters and a snapshot without corrupt-owner labels', async () => {
  const root = await mkdtemp(join(tmpdir(), 'of-cache-evict-metrics-'))
  try {
    const cacheRoot = join(root, 'cache')
    const expired = storageId('a')
    const leased = storageId('b')
    const corrupt = storageId('c')
    await writeState(cacheRoot, { storageId: expired, lastUsedAt: START - 2 * DAY })
    await writeState(cacheRoot, {
      storageId: leased,
      lastUsedAt: START - HOUR,
      lease: { buildId: 'bld_0123456789abcdef01234567', expiresAt: START + HOUR },
    })
    await writeState(cacheRoot, { storageId: corrupt, metadata: false })

    const metrics = new BuildCacheMetrics()
    const { manager: eviction } = manager(cacheRoot, {}, { metrics })
    const result = await eviction.run('manual')
    assert.deepEqual(result.plan.evictions.map((entry) => entry.reason).sort(), ['corrupt', 'ttl'])

    const text = metrics.render()
    assert.match(text, /openflare_build_cache_evictions_total\{reason="ttl"\} 1/)
    assert.match(text, /openflare_build_cache_evictions_total\{reason="corrupt"\} 1/)
    const ttlBytes = /openflare_build_cache_evicted_bytes_total\{reason="ttl"\} (\d+)/.exec(text)
    assert.ok(ttlBytes && Number(ttlBytes[1]) > 0, 'ttl eviction freed no bytes')
    // The leased state survives with its owner labels; the corrupt state's
    // placeholder owner (which embeds a storage id) never becomes a label.
    assert.match(
      text,
      /openflare_build_cache_size_bytes\{team_id="team-a",project_id="prj_1",container_id="ctr_1"\} \d+/
    )
    assert.equal(text.includes('corrupt-'), false)
    assert.equal(text.includes(corrupt), false)
    assert.match(text, /openflare_build_cache_entries 1/)
    assert.match(text, /openflare_build_cache_protected_entries 1/)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('a rejected layout promise is retried by the next pass', async () => {
  const root = await mkdtemp(join(tmpdir(), 'of-cache-evict-layout-'))
  try {
    const cacheRoot = join(root, 'cache')
    // A file at the cache root makes the first layout attempt fail.
    await writeFile(cacheRoot, 'not a directory')
    const { manager: eviction } = manager(cacheRoot)
    await assert.rejects(() => eviction.run('manual'))
    assert.equal(eviction.layoutPromise, null)

    await rm(cacheRoot)
    const result = await eviction.run('manual')
    assert.deepEqual(result.plan.evictions, [])
    assert.notEqual(eviction.layoutPromise, null)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('size measurement stops at the entry cap inside one large directory', async () => {
  const root = await mkdtemp(join(tmpdir(), 'of-cache-evict-measure-cap-'))
  try {
    const cacheRoot = join(root, 'cache')
    const id = storageId('a')
    await writeState(cacheRoot, { storageId: id, bytes: 1 })
    const stateDirectory = join(cacheRoot, 'state', id)
    for (let index = 0; index < 19; index += 1) {
      await writeFile(join(stateDirectory, `layer-${index}`), 'x')
    }
    const { manager: eviction } = manager(cacheRoot, {}, { measureMaxEntries: 5 })
    const measurement = await eviction.measureState(
      stateDirectory,
      join(cacheRoot, 'meta', `${id}.json`)
    )
    // Five entries plus the metadata document; a truncated traversal is
    // unmeasurable and eviction must never treat it as small.
    assert.equal(measurement.entryCount, 6)
    assert.equal(measurement.measurable, false)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('directory trees count toward the eviction walk entry budget', async () => {
  const root = await mkdtemp(join(tmpdir(), 'of-cache-evict-measure-dirs-'))
  try {
    const cacheRoot = join(root, 'cache')
    const id = storageId('a')
    await writeState(cacheRoot, { storageId: id })
    const stateDirectory = join(cacheRoot, 'state', id)
    const metadataPath = join(cacheRoot, 'meta', `${id}.json`)
    for (let index = 0; index < 12; index += 1) {
      await mkdir(join(stateDirectory, `dir-${index}`))
    }
    const nestedFile = join(stateDirectory, 'dir-0', 'nested')
    await writeFile(nestedFile, Buffer.alloc(BLOCK, 2))

    const small = await measureBoth(cacheRoot, stateDirectory, metadataPath, 5)
    assert.equal(small.slot.measurable, false)
    assert.equal(small.eviction.measurable, false)

    const large = await measureBoth(cacheRoot, stateDirectory, metadataPath, 100)
    assert.equal(large.slot.measurable, true)
    assert.equal(large.eviction.measurable, true)
    // Fourteen state entries (twelve directories, two files): the slot walker
    // counts every visited child, and eviction also accounts metadata.
    assert.equal(large.slot.entryCount, 14)
    assert.equal(large.eviction.entryCount, 15)

    const leadingFile = await lstat(join(stateDirectory, 'layer'))
    const nested = await lstat(nestedFile)
    const metadata = await lstat(metadataPath)
    const fileBytes = (Number(leadingFile.blocks) + Number(nested.blocks)) * 512
    const metadataBytes = Number(metadata.blocks) * 512
    assert.equal(large.slot.sizeBytes, fileBytes)
    assert.equal(large.eviction.sizeBytes, fileBytes + metadataBytes)
    assert.equal(large.slot.uniqueCount, 2)
    assert.equal(large.eviction.uniqueCount, 3)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('directory-only trees truncate at the same budget in both walkers', async () => {
  const root = await mkdtemp(join(tmpdir(), 'of-cache-evict-measure-dir-only-'))
  try {
    const cacheRoot = join(root, 'cache')
    const id = storageId('a')
    await writeState(cacheRoot, { storageId: id })
    const stateDirectory = join(cacheRoot, 'state', id)
    const metadataPath = join(cacheRoot, 'meta', `${id}.json`)
    await rm(join(stateDirectory, 'layer'))
    for (let group = 0; group < 3; group += 1) {
      const groupDirectory = join(stateDirectory, `group-${group}`)
      await mkdir(groupDirectory)
      for (let child = 0; child < 3; child += 1) {
        await mkdir(join(groupDirectory, `child-${child}`))
      }
    }

    for (const limit of [5, 11, 12]) {
      const { slot, eviction } = await measureBoth(cacheRoot, stateDirectory, metadataPath, limit)
      const expectedMeasurable = limit >= 12
      assert.equal(slot.measurable, expectedMeasurable, `slot limit ${limit}`)
      assert.equal(eviction.measurable, expectedMeasurable, `eviction limit ${limit}`)
      assert.equal(slot.measurable, eviction.measurable, `agreement at limit ${limit}`)
      if (limit === 12) {
        assert.equal(slot.entryCount, 12)
        assert.equal(eviction.entryCount, 13)
        const metadata = await lstat(metadataPath)
        assert.equal(slot.sizeBytes, 0)
        assert.equal(eviction.sizeBytes, Number(metadata.blocks) * 512)
      }
    }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('nested trees truncate at the same budget in both walkers', async () => {
  const root = await mkdtemp(join(tmpdir(), 'of-cache-evict-measure-nested-'))
  try {
    const cacheRoot = join(root, 'cache')
    const id = storageId('a')
    await writeState(cacheRoot, { storageId: id })
    const stateDirectory = join(cacheRoot, 'state', id)
    const metadataPath = join(cacheRoot, 'meta', `${id}.json`)
    await rm(join(stateDirectory, 'layer'))
    let deepest = stateDirectory
    for (let depth = 0; depth < 10; depth += 1) {
      deepest = join(deepest, `level-${depth}`)
      await mkdir(deepest)
    }
    const leaf = join(deepest, 'leaf')
    await writeFile(leaf, Buffer.alloc(BLOCK, 3))

    for (const limit of [5, 10, 11]) {
      const { slot, eviction } = await measureBoth(cacheRoot, stateDirectory, metadataPath, limit)
      const expectedMeasurable = limit >= 11
      assert.equal(slot.measurable, expectedMeasurable, `slot limit ${limit}`)
      assert.equal(eviction.measurable, expectedMeasurable, `eviction limit ${limit}`)
      assert.equal(slot.measurable, eviction.measurable, `agreement at limit ${limit}`)
      if (limit === 11) {
        assert.equal(slot.entryCount, 11)
        assert.equal(eviction.entryCount, 12)
        const leafStat = await lstat(leaf)
        const metadata = await lstat(metadataPath)
        const leafBytes = Number(leafStat.blocks) * 512
        assert.equal(slot.sizeBytes, leafBytes)
        assert.equal(eviction.sizeBytes, leafBytes + Number(metadata.blocks) * 512)
      }
    }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('mixed trees preserve hardlink and symlink accounting with a shared budget', async () => {
  const root = await mkdtemp(join(tmpdir(), 'of-cache-evict-measure-mixed-'))
  try {
    const cacheRoot = join(root, 'cache')
    const id = storageId('a')
    await writeState(cacheRoot, { storageId: id })
    const stateDirectory = join(cacheRoot, 'state', id)
    const metadataPath = join(cacheRoot, 'meta', `${id}.json`)
    await rm(join(stateDirectory, 'layer'))
    const original = join(stateDirectory, 'original')
    const hardlink = join(stateDirectory, 'hardlink')
    const symlinkPath = join(stateDirectory, 'symlink')
    const nested = join(stateDirectory, 'nested')
    const empty = join(stateDirectory, 'empty')
    const child = join(nested, 'child')
    await writeFile(original, Buffer.alloc(BLOCK, 4))
    await link(original, hardlink)
    await symlink('original', symlinkPath)
    await mkdir(nested)
    await mkdir(empty)
    await writeFile(child, Buffer.alloc(BLOCK, 5))

    const originalStat = await lstat(original)
    const symlinkStat = await lstat(symlinkPath)
    const childStat = await lstat(child)
    const metadata = await lstat(metadataPath)
    const originalBytes = Number(originalStat.blocks) * 512
    const symlinkBytes = Number(symlinkStat.blocks) * 512
    const childBytes = Number(childStat.blocks) * 512
    assert.ok(originalBytes > 0, 'fixture original file must allocate blocks')

    const small = await measureBoth(cacheRoot, stateDirectory, metadataPath, 5)
    assert.equal(small.slot.measurable, false)
    assert.equal(small.eviction.measurable, false)

    const complete = await measureBoth(cacheRoot, stateDirectory, metadataPath, 6)
    assert.equal(complete.slot.measurable, true)
    assert.equal(complete.eviction.measurable, true)
    assert.equal(complete.slot.entryCount, 6)
    assert.equal(complete.eviction.entryCount, 7)
    assert.equal(complete.slot.hardlinkSavingsBytes, originalBytes)
    assert.equal(complete.eviction.hardlinkSavingsBytes, originalBytes)
    assert.equal(complete.slot.uniqueCount, 3)
    assert.equal(complete.eviction.uniqueCount, 4)
    assert.equal(complete.slot.sizeBytes, originalBytes + symlinkBytes + childBytes)
    assert.equal(
      complete.eviction.sizeBytes,
      originalBytes + symlinkBytes + childBytes + Number(metadata.blocks) * 512
    )
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('size measurement stops when the deadline passes inside one large directory', async () => {
  const root = await mkdtemp(join(tmpdir(), 'of-cache-evict-measure-deadline-'))
  try {
    const cacheRoot = join(root, 'cache')
    const id = storageId('a')
    await writeState(cacheRoot, { storageId: id, bytes: 1 })
    const stateDirectory = join(cacheRoot, 'state', id)
    for (let index = 0; index < 19; index += 1) {
      await writeFile(join(stateDirectory, `layer-${index}`), 'x')
    }
    let tick = 0
    const clock = new ManualClock()
    clock.now = () => tick++
    const { manager: eviction } = manager(cacheRoot, {}, { clock, measureTimeoutMs: 1 })
    const measurement = await eviction.measureState(
      stateDirectory,
      join(cacheRoot, 'meta', `${id}.json`)
    )
    assert.ok(measurement.entryCount <= 2, `measured ${measurement.entryCount} entries`)
    assert.equal(measurement.measurable, false)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
