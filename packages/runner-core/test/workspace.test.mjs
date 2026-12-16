import test from 'node:test'
import assert from 'node:assert/strict'
import { chmod, mkdir, mkdtemp, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { WorkspaceManager } from 'openflare-runner-core'

const deploymentId = 'dep_0123456789abcdef0123'

/**
 * Run `fn` with `process.getuid` reporting another uid, restoring it after.
 * A VM-backed Docker bind mount is exactly this shape: lstat reports the host
 * owner while the runner's own uid differs.
 *
 * @param {number} uid
 * @param {() => Promise<void>} fn
 */
async function withReportedUid(uid, fn) {
  const getuid = process.getuid
  assert.equal(typeof getuid, 'function')
  process.getuid = () => uid
  try {
    await fn()
  } finally {
    process.getuid = getuid
  }
}

test('workspace root with a foreign reported owner is accepted when it stays private and writable', async () => {
  const root = await mkdtemp(join(tmpdir(), 'runner-core-foreign-root-'))
  const manager = new WorkspaceManager({ rootDir: root })
  try {
    await withReportedUid((process.getuid?.() ?? 0) + 1, async () => {
      const workspace = await manager.create(deploymentId)
      await workspace.cleanup()
    })
    assert.deepEqual(
      (await readdir(root)).filter((entry) => entry.startsWith('.ownership-probe-')),
      [],
      'the capability probe must not be left behind'
    )
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('workspace root with a foreign reported owner still requires mode 0700', async () => {
  const root = await mkdtemp(join(tmpdir(), 'runner-core-foreign-permissive-'))
  const manager = new WorkspaceManager({ rootDir: root })
  try {
    await chmod(root, 0o755)
    await withReportedUid((process.getuid?.() ?? 0) + 1, async () => {
      await assert.rejects(() => manager.create(deploymentId), /mode 0700/)
    })
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('startup sweep removes a leftover ownership probe but keeps unrelated entries', async () => {
  const root = await mkdtemp(join(tmpdir(), 'runner-core-probe-sweep-'))
  try {
    await mkdir(join(root, '.ownership-probe-stale'), { mode: 0o700 })
    await mkdir(join(root, 'operator-notes'), { mode: 0o700 })
    const manager = new WorkspaceManager({ rootDir: root })
    await manager.cleanupStale()
    assert.deepEqual(await readdir(root), ['operator-notes'])
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('workspace root keeps the strict owner check for a root runner', async () => {
  const realUid = process.getuid?.()
  // A root test host cannot create a directory owned by another uid, so the
  // foreign-owner case this guard is about is not expressible there.
  if (realUid === undefined || realUid === 0) return
  const root = await mkdtemp(join(tmpdir(), 'runner-core-root-owned-'))
  const manager = new WorkspaceManager({ rootDir: root })
  try {
    await withReportedUid(0, async () => {
      await assert.rejects(
        () => manager.create(deploymentId),
        (error) => {
          assert.ok(error instanceof Error)
          assert.match(error.message, /owned by uid \d+, but the runner runs as root/)
          return true
        }
      )
    })
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
