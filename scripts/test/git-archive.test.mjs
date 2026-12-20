import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { extractGitArchive } from '../lib/git-archive.mjs'

function git(cwd, args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8' })
}

function createRepository(root) {
  const repo = path.join(root, 'repo')
  mkdirSync(path.join(repo, 'nested'), { recursive: true })
  git(repo, ['init'])
  git(repo, ['config', 'user.name', 'Archive Test'])
  git(repo, ['config', 'user.email', 'archive-test@example.invalid'])
  writeFileSync(path.join(repo, 'nested', 'payload.txt'), 'archived payload\n')
  git(repo, ['add', '.'])
  git(repo, ['commit', '-m', 'fixture'])
  return { repo, revision: git(repo, ['rev-parse', 'HEAD']).trim() }
}

test('extractGitArchive streams a commit archive into the destination without a shell', async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'git-archive-test-'))
  try {
    const { repo, revision } = createRepository(root)
    const destination = path.join(root, 'extracted')

    await extractGitArchive(repo, revision, destination)

    assert.equal(
      readFileSync(path.join(destination, 'nested', 'payload.txt'), 'utf8'),
      'archived payload\n'
    )
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('extractGitArchive rejects shell metacharacters in revisions before spawning git', async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'git-archive-test-'))
  try {
    const { repo } = createRepository(root)
    const marker = path.join(root, 'injected')
    const destination = path.join(root, 'extracted')

    await assert.rejects(
      extractGitArchive(repo, `deadbeef;touch ${marker}`, destination),
      /hexadecimal commit revision/
    )
    assert.equal(existsSync(marker), false)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('extractGitArchive reports a missing commit without hanging the archive pipeline', async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'git-archive-test-'))
  try {
    const { repo } = createRepository(root)

    await assert.rejects(
      extractGitArchive(repo, '0'.repeat(40), path.join(root, 'extracted')),
      /failed to extract git archive/
    )
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('cross-repo wire replay uses argv extraction rather than shell interpolation', () => {
  const source = readFileSync(
    new URL('../contract-matrix-cross-repo-replay.mjs', import.meta.url),
    'utf8'
  )

  assert.equal(source.includes('execSync'), false)
  assert.match(source, /extractGitArchive/)
})
