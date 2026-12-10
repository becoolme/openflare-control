import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { WorkspaceManager } from 'openflare-runner-core'

test('startup sweep removes leftover build workspaces but keeps unrelated files', async () => {
  const root = await mkdtemp(join(tmpdir(), 'build-runner-workspace-'))
  try {
    const leftover = join(root, 'dep0123456789abcdef0123456-crashed')
    await mkdir(leftover, { recursive: true, mode: 0o700 })
    const unrelated = join(root, 'operator-notes.txt')
    await mkdir(unrelated, { mode: 0o700 })

    const workspaceManager = new WorkspaceManager({ rootDir: root })
    await workspaceManager.cleanupStale()

    const entries = await readdir(root)
    assert.equal(entries.includes('dep0123456789abcdef0123456-crashed'), false)
    assert.equal(entries.includes('operator-notes.txt'), true)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
