// End-to-end publisher rehearsal in a temporary git remote. The registry and
// GitHub seams are stubbed, while git branch creation, force-with-lease
// publication, validation ordering and repeat-run behavior are real. In
// production the GitHub App installation token starts pull_request CI simply
// by creating or updating the PR, so no synthetic CI dispatch is needed.
//
//   node --test scripts/test/app-build-base-image-refresh.integration.test.mjs

import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import {
  chmodSync,
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..')
const DIGEST_A = `sha256:${'a'.repeat(64)}`
const DIGEST_B = `sha256:${'b'.repeat(64)}`

function run(command, args, { cwd, env, check = true } = {}) {
  const result = spawnSync(command, args, {
    cwd,
    env,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  if (check && result.status !== 0) {
    throw new Error(
      `${command} ${args.join(' ')} failed (${result.status})\nstdout:\n${result.stdout}\nstderr:\n${result.stderr}`
    )
  }
  return result
}

function writeExecutable(path, text) {
  writeFileSync(path, text)
  chmodSync(path, 0o755)
}

function writeFixtureRepo(dir) {
  mkdirSync(join(dir, 'scripts', 'app-build'), { recursive: true })
  mkdirSync(join(dir, 'scripts', 'test'), { recursive: true })
  mkdirSync(join(dir, 'packages', 'app-build', 'src'), { recursive: true })
  mkdirSync(join(dir, 'packages', 'app-build', 'test', 'fixtures', 'golden'), {
    recursive: true,
  })
  mkdirSync(join(dir, 'docs'), { recursive: true })
  copyFileSync(
    join(root, 'scripts', 'app-build', 'refresh-base-image-pr.mjs'),
    join(dir, 'scripts', 'app-build', 'refresh-base-image-pr.mjs')
  )
  writeFileSync(
    join(dir, 'scripts', 'app-build', 'check-base-images.mjs'),
    `import { readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
const root = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..')
export function parseBaseImageSource(text) {
  const entries = {}
  for (const match of text.matchAll(/'([^']+)':(\\s*)'(sha256:[0-9a-f]{64})'/g)) entries[match[1]] = match[3]
  return entries
}
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  for (const path of [
    'packages/app-build/src/baseImages.ts',
    'packages/app-build/test/fixtures/golden/node-server.Dockerfile',
    'docs/image-pinning.md',
  ]) {
    const absolute = join(root, path)
    writeFileSync(absolute, readFileSync(absolute, 'utf8').replaceAll('${DIGEST_A}', '${DIGEST_B}'))
  }
  console.log('mock digest refresh applied')
}
`
  )
  writeFileSync(
    join(dir, 'packages', 'app-build', 'src', 'baseImages.ts'),
    `export const pins = {\n  'node:22-bookworm-slim': '${DIGEST_A}',\n}\n`
  )
  writeFileSync(
    join(dir, 'packages', 'app-build', 'test', 'fixtures', 'golden', 'node-server.Dockerfile'),
    `FROM node:22-bookworm-slim@${DIGEST_A} AS runtime\n`
  )
  writeFileSync(
    join(dir, 'docs', 'image-pinning.md'),
    `| image | pinned digest |\n| ----- | ------------- |\n| \`node:22-bookworm-slim\` | \`${DIGEST_A}\` |\n`
  )
  for (const name of ['app-build-base-images.test.mjs', 'image-pinning.test.mjs']) {
    writeFileSync(
      join(dir, 'scripts', 'test', name),
      "import test from 'node:test'\ntest('stub validation', () => {})\n"
    )
  }
}

function writeGhStub(path) {
  writeExecutable(
    path,
    `#!/usr/bin/env node
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
const statePath = process.env.GH_STUB_STATE
const state = existsSync(statePath)
  ? JSON.parse(readFileSync(statePath, 'utf8'))
  : { pr: null }
const args = process.argv.slice(2)
const save = () => writeFileSync(statePath, JSON.stringify(state))
if (args[0] === 'auth' && args[1] === 'setup-git') process.exit(0)
if (args[0] === 'pr' && args[1] === 'list') {
  process.stdout.write(state.pr ? JSON.stringify([{ number: state.pr.number }]) : '[]')
  process.exit(0)
}
if (args[0] === 'pr' && args[1] === 'create') {
  const bodyPath = args[args.indexOf('--body-file') + 1]
  state.pr = { number: 1, body: readFileSync(bodyPath, 'utf8') }
  save()
  console.log('https://example.test/pull/1')
  process.exit(0)
}
if (args[0] === 'pr' && args[1] === 'view') {
  process.stdout.write(state.pr?.body ?? '')
  process.exit(0)
}
if (args[0] === 'pr' && args[1] === 'edit') {
  const bodyPath = args[args.indexOf('--body-file') + 1]
  state.pr.body = readFileSync(bodyPath, 'utf8')
  save()
  process.exit(0)
}
console.error('unexpected gh invocation: ' + args.join(' '))
process.exit(2)
`
  )
}

test('refresh publisher creates one pull request and is idempotent', () => {
  const dir = mkdtempSync(join(tmpdir(), 'base-image-refresh-integration-'))
  try {
    const work = join(dir, 'work')
    const remote = join(dir, 'remote.git')
    const bin = join(dir, 'bin')
    mkdirSync(work, { recursive: true })
    mkdirSync(bin, { recursive: true })
    writeFixtureRepo(work)
    writeGhStub(join(bin, 'gh'))
    writeExecutable(join(bin, 'pnpm'), '#!/bin/sh\nexit 0\n')

    const env = {
      ...process.env,
      PATH: `${bin}:${process.env.PATH}`,
      GH_TOKEN: 'integration-test-token',
      GH_STUB_STATE: join(dir, 'gh-state.json'),
      GITHUB_SERVER_URL: 'https://github.example.test',
      GITHUB_REPOSITORY: 'example/repo',
      GITHUB_RUN_ID: '12345',
    }
    run('git', ['init', '-b', 'main'], { cwd: work, env })
    run('git', ['config', 'user.name', 'Fixture'], { cwd: work, env })
    run('git', ['config', 'user.email', 'fixture@example.test'], { cwd: work, env })
    run('git', ['add', '-A'], { cwd: work, env })
    run('git', ['commit', '-m', 'fixture main'], { cwd: work, env })
    run('git', ['init', '--bare', remote], { cwd: dir, env })
    run('git', ['remote', 'add', 'origin', remote], { cwd: work, env })
    run('git', ['push', '-u', 'origin', 'main'], { cwd: work, env })

    const refresh = join(work, 'scripts', 'app-build', 'refresh-base-image-pr.mjs')
    const first = run(process.execPath, [refresh], { cwd: work, env, check: false })
    assert.equal(first.status, 0, `first run failed:\n${first.stdout}\n${first.stderr}`)
    assert.match(first.stdout, /base image digest refresh PR #1 is up to date/)

    const branch = 'automation/app-build-base-image-digests'
    const firstHead = run('git', ['rev-parse', `origin/${branch}`], {
      cwd: work,
      env,
    }).stdout.trim()
    const subject = run('git', ['log', '-1', '--format=%s', `origin/${branch}`], {
      cwd: work,
      env,
    }).stdout.trim()
    assert.equal(subject, 'chore(app-build): refresh generated base image digests')
    const changed = run('git', ['diff', '--name-only', `origin/main...origin/${branch}`], {
      cwd: work,
      env,
    })
      .stdout.trim()
      .split('\n')
      .sort()
    assert.deepEqual(changed, [
      'docs/image-pinning.md',
      'packages/app-build/src/baseImages.ts',
      'packages/app-build/test/fixtures/golden/node-server.Dockerfile',
    ])
    const state = JSON.parse(readFileSync(env.GH_STUB_STATE, 'utf8'))
    assert.equal(state.pr.number, 1)
    assert.match(state.pr.body, new RegExp(`node:22-bookworm-slim.*${DIGEST_A}.*${DIGEST_B}`))

    const second = run(process.execPath, [refresh], { cwd: work, env, check: false })
    assert.equal(second.status, 0, `second run failed:\n${second.stdout}\n${second.stderr}`)
    assert.match(second.stdout, /already carries this exact refresh/)
    const secondHead = run('git', ['rev-parse', `origin/${branch}`], {
      cwd: work,
      env,
    }).stdout.trim()
    assert.equal(secondHead, firstHead)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
