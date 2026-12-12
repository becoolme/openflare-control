import test from 'node:test'
import assert from 'node:assert/strict'
import { chmod, mkdir, mkdtemp, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { chownTree, WorkspaceManager } from 'openflare-runner-core'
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
  await assert.rejects(() => manager.create('dep_0123456789abcdef012'), /invalid deployment id/)
  await assert.rejects(() => manager.create('dep_0123456789abcdef01234'), /invalid deployment id/)
})

test('workspace accepts the container dep_ deployment id shape the build runner sends', async () => {
  // The image build-runner shares this manager and passes plane container
  // deployment ids (`dep_` + 20 hex); rejecting them left every real build
  // dead with RUNNER_INTERNAL_ERROR before execution.
  const root = await mkdtemp(join(tmpdir(), 'ofgit-workspaces-dep-'))
  await rm(root, { recursive: true, force: true })
  const manager = new WorkspaceManager({ rootDir: root })
  const workspace = await manager.create('dep_0123456789abcdef0123')
  assert.equal(workspace.rootDir.startsWith(`${root}/dep_0123456789abcdef0123-`), true)
  await manager.cleanupStale()
  await assert.rejects(() => stat(workspace.rootDir))
  await rm(root, { recursive: true, force: true })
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

test('chownTree walks the job tree with lchown and never follows symlinks out of it', async () => {
  const base = await mkdtemp(join(tmpdir(), 'ofgit-chown-'))
  try {
    const outside = join(base, 'outside')
    await mkdir(outside)
    await writeFile(join(outside, 'host-file'), 'x')
    const tree = join(base, 'tree')
    await mkdir(join(tree, 'nested', 'deep'), { recursive: true })
    await writeFile(join(tree, 'nested', 'deep', 'file'), 'x')
    await symlink(outside, join(tree, 'escape-dir'))
    await symlink(join(outside, 'host-file'), join(tree, 'nested', 'escape-file'))
    await symlink(join(base, 'missing'), join(tree, 'dangling'))
    const uid = process.getuid?.() ?? 0
    const gid = process.getgid?.() ?? 0
    // Re-owning to the current identity needs no privilege; a followed
    // dangling link would throw ENOENT and a followed dir link would walk out.
    await chownTree(tree, uid, gid)
    assert.equal((await stat(join(tree, 'nested', 'deep', 'file'))).uid, uid)

    await assert.rejects(chownTree(join(tree, 'escape-dir'), uid, gid), /real directory/)
  } finally {
    await rm(base, { recursive: true, force: true })
  }
})
