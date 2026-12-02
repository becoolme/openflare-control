import test from 'node:test'
import assert from 'node:assert/strict'
import { chmod, mkdir, mkdtemp, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { WorkspaceManager } from '../lib/workspace.mjs'
import { testDeploymentId } from './helpers.mjs'

test('workspace creates private per-job repo/artifact/home directories and cleanup removes all content', async () => {
  const root = await mkdtemp(join(tmpdir(), 'ofgit-workspaces-'))
  await rm(root, { recursive: true, force: true })
  const manager = new WorkspaceManager({ rootDir: root })
  const workspace = await manager.create(testDeploymentId)
  try {
    assert.equal(workspace.rootDir.startsWith(`${root}/`), true)
    for (const path of [
      workspace.rootDir,
      workspace.repoDir,
      workspace.artifactDir,
      workspace.homeDir,
    ]) {
      const info = await stat(path)
      assert.equal(info.isDirectory(), true)
      assert.equal(info.mode & 0o777, 0o700)
    }
    await writeFile(join(workspace.artifactDir, 'artifact.txt'), 'artifact')
  } finally {
    await workspace.cleanup()
  }
  await assert.rejects(() => stat(workspace.rootDir))
  await rm(root, { recursive: true, force: true })
})

test('workspace rejects malformed deployment ids instead of using them as paths', async () => {
  const manager = new WorkspaceManager({ rootDir: join(tmpdir(), 'ofgit-workspace-invalid') })
  await assert.rejects(() => manager.create('../escape'), /invalid deployment id/)
})

test('workspace root fails closed when it is a symlink', async () => {
  const parent = await mkdtemp(join(tmpdir(), 'ofgit-workspace-parent-'))
  const target = join(parent, 'target')
  const link = join(parent, 'link')
  await mkdir(target)
  await symlink(target, link)
  const manager = new WorkspaceManager({ rootDir: link })
  await assert.rejects(() => manager.create(testDeploymentId), /real directory|symlink/)
  await rm(parent, { recursive: true, force: true })
})

test('stale job workspaces are removed at startup without deleting unrelated root content', async () => {
  const parent = await mkdtemp(join(tmpdir(), 'ofgit-stale-workspaces-'))
  const root = join(parent, 'root')
  const manager = new WorkspaceManager({ rootDir: root })
  const stale = await manager.create(testDeploymentId)
  await writeFile(join(root, 'operator-note.txt'), 'keep')
  await manager.cleanupStale()
  await assert.rejects(() => stat(stale.rootDir))
  assert.equal((await stat(join(root, 'operator-note.txt'))).isFile(), true)
  await rm(parent, { recursive: true, force: true })
})

test('workspace root fails closed instead of chmodding a shared permissive directory', async () => {
  const root = await mkdtemp(join(tmpdir(), 'ofgit-permissive-root-'))
  await chmod(root, 0o755)
  const manager = new WorkspaceManager({ rootDir: root })
  await assert.rejects(() => manager.create(testDeploymentId), /mode 0700/)
  assert.equal((await stat(root)).mode & 0o777, 0o755, 'existing mode is left untouched')
  await rm(root, { recursive: true, force: true })
})
