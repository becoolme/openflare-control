import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { extractGitArchive } from '../lib/git-archive.mjs'

function git(cwd, args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8' })
}

function sha256(text) {
  return createHash('sha256').update(text).digest('hex')
}

function createRepository(root, payload = 'archived payload\n') {
  const repo = path.join(root, 'repo')
  mkdirSync(path.join(repo, 'nested'), { recursive: true })
  git(repo, ['init'])
  git(repo, ['config', 'user.name', 'Archive Test'])
  git(repo, ['config', 'user.email', 'archive-test@example.invalid'])
  writeFileSync(path.join(repo, 'nested', 'payload.txt'), payload)
  git(repo, ['add', '.'])
  git(repo, ['commit', '-m', 'fixture'])
  return { repo, revision: git(repo, ['rev-parse', 'HEAD']).trim() }
}

test('extractGitArchive streams a commit archive into the destination without a shell', async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'git-archive-test-'))
  try {
    const payload = 'streamed archive payload that crosses pipe boundaries\n'.repeat(25_000)
    const { repo, revision } = createRepository(root, payload)
    const destination = path.join(root, 'extracted')

    await extractGitArchive(repo, revision, destination)

    const extracted = readFileSync(path.join(destination, 'nested', 'payload.txt'), 'utf8')
    assert.equal(extracted.length, payload.length)
    assert.equal(sha256(extracted), sha256(payload))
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
  const replaySource = readFileSync(
    new URL('../contract-matrix-cross-repo-replay.mjs', import.meta.url),
    'utf8'
  )
  const helperSource = readFileSync(new URL('../lib/git-archive.mjs', import.meta.url), 'utf8')

  assert.equal(replaySource.includes('execSync'), false)
  assert.equal(helperSource.includes('execSync'), false)
  assert.equal(/\bshell\s*:/.test(helperSource), false)
  assert.match(helperSource, /spawn\(\s*'git',\s*\['archive', revision\]/)
  assert.match(helperSource, /spawn\(\s*'tar',\s*\['-x', '-C', destination\]/)
  assert.match(replaySource, /extractGitArchive/)
})
