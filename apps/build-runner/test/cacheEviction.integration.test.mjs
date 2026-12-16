// Runner integration test for cache eviction (docs/build-cache.md §13.2).
// It needs a real Docker daemon only to prove that eviction leaves host
// images, volumes and networks untouched; cache state itself is plain
// filesystem data created by the runner module.
//
// Gated because ordinary unit-test hosts may have no Docker. The release
// matrix sets OF_BUILD_CACHE_INTEGRATION=1.
import test from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { mkdir, mkdtemp, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { BuildCacheEvictionManager } from '../lib/cacheEviction.mjs'
import { ensureBuildCacheLayout, writeBuildCacheMetadataFile } from '../lib/cacheSlots.mjs'

/**
 * Minimal execFile wrapper. The app's local Node declaration surface does not
 * expose the promisified overload, so wrap the callback form directly.
 *
 * @param {string} file
 * @param {readonly string[]} args
 * @returns {Promise<{ stdout: string, stderr: string }>}
 */
function exec(file, args) {
  return new Promise((resolve, reject) => {
    execFile(file, args, { timeout: 120_000 }, (error, stdout, stderr) => {
      if (error) reject(error)
      else resolve({ stdout, stderr })
    })
  })
}

const enabled = process.env.OF_BUILD_CACHE_INTEGRATION === '1'
const skip = enabled ? false : 'OF_BUILD_CACHE_INTEGRATION is not set'
const START = Date.parse('2026-12-10T00:00:00.000Z')
const HOUR = 3_600_000

/** @param {string} character */
function storageId(character) {
  return character.repeat(64)
}

/**
 * @param {string} cacheRoot
 * @param {string} id
 * @param {number} lastUsedAt
 * @param {number} bytes
 */
async function writeState(cacheRoot, id, lastUsedAt, bytes) {
  const layout = await ensureBuildCacheLayout(cacheRoot)
  const stateDirectory = join(layout.stateDir, id)
  await mkdir(stateDirectory, { recursive: true, mode: 0o700 })
  await writeFile(join(stateDirectory, 'layer'), Buffer.alloc(bytes, 7))
  await writeBuildCacheMetadataFile(join(layout.metaDir, `${id}.json`), {
    version: 1,
    storageId: id,
    cacheScope: 'a'.repeat(64),
    owner: {
      teamId: 'team-a',
      projectId: 'prj_1',
      environmentId: 'env_1',
      containerId: `ctr-${id.slice(0, 8)}`,
    },
    dockerfilePath: 'Dockerfile',
    target: null,
    platform: 'linux/amd64',
    buildArgsHash: 'b'.repeat(64),
    strategy: { kind: 'dockerfile', version: 'dockerfile-v1' },
    builder: { buildkitVersion: 'moby/buildkit:test', frontend: 'dockerfile.v0' },
    secretGeneration: 'none',
    createdAt: new Date(START - 24 * HOUR).toISOString(),
    lastUsedAt: new Date(lastUsedAt).toISOString(),
    lastBuildId: null,
    lastDeploymentId: null,
    sizeBytes: bytes,
    state: 'idle',
    lease: null,
  })
}

/** @param {string} command @param {string[]} args */
async function docker(command, args) {
  return (await exec(command, args)).stdout.trim()
}

test(
  'eviction removes only expected owner state and leaves host resources intact',
  { skip },
  async () => {
    const suffix = `${process.pid}-${randomBytes(4).toString('hex')}`
    const imageName = `openflare-cache-evict-image:${suffix}`
    const volumeName = `openflare-cache-evict-volume-${suffix}`
    const networkName = `openflare-cache-evict-network-${suffix}`
    const root = await mkdtemp(join(tmpdir(), 'of-cache-evict-docker-'))
    const cacheRoot = join(root, 'cache')
    let imageCreated = false
    let volumeCreated = false
    let networkCreated = false
    try {
      const contextDir = join(root, 'image-context')
      await mkdir(contextDir)
      await writeFile(join(contextDir, 'Dockerfile'), 'FROM scratch\nLABEL test=sentinel\n')
      await docker('docker', ['build', '--quiet', '--tag', imageName, contextDir])
      imageCreated = true
      await docker('docker', ['volume', 'create', volumeName])
      volumeCreated = true
      await docker('docker', ['network', 'create', networkName])
      networkCreated = true

      const imageBefore = await docker('docker', [
        'image',
        'inspect',
        '--format',
        '{{.Id}}',
        imageName,
      ])
      const volumeBefore = await docker('docker', [
        'volume',
        'inspect',
        '--format',
        '{{.Mountpoint}}',
        volumeName,
      ])
      const networkBefore = await docker('docker', [
        'network',
        'inspect',
        '--format',
        '{{.Id}}',
        networkName,
      ])

      const expired = storageId('a')
      const recent = storageId('b')
      await writeState(cacheRoot, expired, START - 2 * 24 * HOUR, 64 * 1024)
      await writeState(cacheRoot, recent, START - HOUR, 64 * 1024)
      const layout = await ensureBuildCacheLayout(cacheRoot)
      // Unrelated state-root entries are not generated owner state.
      await mkdir(join(layout.stateDir, 'unrelated'))
      await writeFile(join(layout.stateDir, 'unrelated', 'keep'), 'sentinel')
      await mkdir(join(layout.workDir, '0123456789abcdef01234567'))
      await writeFile(join(layout.workDir, '0123456789abcdef01234567', 'keep'), 'sentinel')

      const eviction = new BuildCacheEvictionManager({
        cacheRoot,
        config: {
          capBytes: Number.MAX_SAFE_INTEGER,
          targetBytes: Number.MAX_SAFE_INTEGER,
          ttlMs: 24 * HOUR,
          perOwnerMaxBytes: 0,
          evictionIntervalMs: 60_000,
        },
        clock: { now: () => START, setTimeout: () => null, clearTimeout: () => {} },
        leaseGraceMs: 0,
        logger: { info: () => {}, warn: () => {}, error: () => {} },
      })
      const result = await eviction.run('manual')

      assert.deepEqual(
        result.plan.evictions.map((entry) => [entry.storageId, entry.reason]),
        [[expired, 'ttl']]
      )
      await assert.rejects(() => stat(join(layout.stateDir, expired)))
      assert.equal((await stat(join(layout.stateDir, recent))).isDirectory(), true)
      assert.equal((await stat(join(layout.stateDir, 'unrelated', 'keep'))).isFile(), true)

      const imageAfter = await docker('docker', [
        'image',
        'inspect',
        '--format',
        '{{.Id}}',
        imageName,
      ])
      const volumeAfter = await docker('docker', [
        'volume',
        'inspect',
        '--format',
        '{{.Mountpoint}}',
        volumeName,
      ])
      const networkAfter = await docker('docker', [
        'network',
        'inspect',
        '--format',
        '{{.Id}}',
        networkName,
      ])
      assert.equal(imageAfter, imageBefore)
      assert.equal(volumeAfter, volumeBefore)
      assert.equal(networkAfter, networkBefore)
    } finally {
      if (networkCreated) {
        await docker('docker', ['network', 'rm', networkName]).catch(() => {})
      }
      if (volumeCreated) {
        await docker('docker', ['volume', 'rm', '--force', volumeName]).catch(() => {})
      }
      if (imageCreated) {
        await docker('docker', ['image', 'rm', '--force', imageName]).catch(() => {})
      }
      await rm(root, { recursive: true, force: true })
    }
  }
)
