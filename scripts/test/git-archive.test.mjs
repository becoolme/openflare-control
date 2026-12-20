import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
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

/** Run `body` with one command on PATH replaced by a shell script. */
async function withFakeCommand(root, name, script, body) {
  const bin = path.join(root, 'bin')
  mkdirSync(bin)
  writeFileSync(path.join(bin, name), `#!/bin/sh\n${script}\n`)
  chmodSync(path.join(bin, name), 0o755)
  const previous = process.env.PATH
  process.env.PATH = `${bin}${path.delimiter}${previous}`
  try {
    await body()
  } finally {
    process.env.PATH = previous
  }
}

test('extractGitArchive accepts a tar that stops reading before the end of the stream', async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'git-archive-test-'))
  try {
    // Larger than any pipe buffer, so git is still writing when tar exits.
    const { repo, revision } = createRepository(root, 'x'.repeat(4_000_000))
    await withFakeCommand(root, 'tar', 'exit 0', () =>
      extractGitArchive(repo, revision, path.join(root, 'extracted'))
    )
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('extractGitArchive accepts a tar that exits before git closes its output', async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'git-archive-test-'))
  try {
    const { repo, revision } = createRepository(root)
    const realGit = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim()
    const destination = path.join(root, 'extracted')
    await withFakeCommand(root, 'git', `'${realGit}' "$@"\nsleep 0.2`, () =>
      extractGitArchive(repo, revision, destination)
    )
    assert.equal(
      readFileSync(path.join(destination, 'nested', 'payload.txt'), 'utf8'),
      'archived payload\n'
    )
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('extractGitArchive reports a failing tar that stops reading early', async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'git-archive-test-'))
  try {
    const { repo, revision } = createRepository(root, 'x'.repeat(4_000_000))
    await withFakeCommand(root, 'tar', 'echo broken >&2; exit 2', () =>
      assert.rejects(
        extractGitArchive(repo, revision, path.join(root, 'extracted')),
        /tar extraction exited with status 2[\s\S]*tar stderr: broken/
      )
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
