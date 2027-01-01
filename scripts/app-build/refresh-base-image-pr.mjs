#!/usr/bin/env node
// Create or update the single generated-app base-image digest refresh pull
// request. The workflow invokes this after installing dependencies; this
// script resolves the pins, validates the rendered fixtures and publishes the
// automation branch. The workflow authenticates this script as a dedicated
// GitHub App installation so the resulting pull_request workflows run normally.
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseBaseImageSource } from './check-base-images.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = resolve(HERE, '..', '..')
const SOURCE_RELATIVE_PATH = 'packages/app-build/src/baseImages.ts'
const DOCUMENTATION_RELATIVE_PATH = 'docs/image-pinning.md'
const GOLDEN_FIXTURE_PATTERN = /^packages\/app-build\/test\/fixtures\/golden\/[^/]+\.Dockerfile$/

export const REFRESH_BRANCH = 'automation/app-build-base-image-digests'
export const REFRESH_TITLE = 'chore(app-build): refresh generated base image digests'
export const VALIDATION_COMMANDS = [
  'pnpm --filter openflare-app-build test',
  'node --test scripts/test/app-build-base-images.test.mjs scripts/test/image-pinning.test.mjs',
]

function childEnv({ token = false } = {}) {
  if (token) return process.env
  const env = { ...process.env }
  delete env.GH_TOKEN
  delete env.GITHUB_TOKEN
  return env
}

function run(command, args, { capture = false, token = false } = {}) {
  const result = spawnSync(command, args, {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    env: childEnv({ token }),
    stdio: capture ? ['ignore', 'pipe', 'pipe'] : 'inherit',
  })
  if (result.error) throw result.error
  if (result.status !== 0) {
    const detail = capture ? `\n${result.stderr ?? ''}` : ''
    throw new Error(`${command} ${args.join(' ')} failed with exit ${result.status}${detail}`)
  }
  return result.stdout ?? ''
}

function statusOf(command, args, { token = false } = {}) {
  const result = spawnSync(command, args, {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    env: childEnv({ token }),
    stdio: ['ignore', 'ignore', 'pipe'],
  })
  if (result.error) throw result.error
  return result.status
}

function git(args, options) {
  return run('git', args, options)
}

function gitStatus(args) {
  return statusOf('git', args)
}

function splitLines(value) {
  return value
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
}

function sameSet(left, right) {
  if (left.length !== right.length) return false
  const other = new Set(right)
  return left.every((entry) => other.has(entry))
}

export function isAllowedRefreshPath(path) {
  return (
    path === SOURCE_RELATIVE_PATH ||
    path === DOCUMENTATION_RELATIVE_PATH ||
    GOLDEN_FIXTURE_PATTERN.test(path)
  )
}

export function assertAllowedRefreshPaths(paths) {
  const invalid = paths.filter((path) => !isAllowedRefreshPath(path))
  if (invalid.length > 0) {
    throw new Error(`base image refresh produced unexpected file changes: ${invalid.join(', ')}`)
  }
}

function assertNoUntrackedFiles() {
  const untracked = splitLines(
    git(['ls-files', '--others', '--exclude-standard'], { capture: true })
  )
  if (untracked.length > 0) {
    throw new Error(`base image refresh produced untracked files: ${untracked.join(', ')}`)
  }
}

/** Compare the digest maps in two baseImages.ts revisions. */
export function digestChanges(beforeSource, afterSource) {
  const before = parseBaseImageSource(beforeSource)
  const after = parseBaseImageSource(afterSource)
  return [...new Set([...Object.keys(before), ...Object.keys(after)])]
    .sort()
    .filter((image) => before[image] !== after[image])
    .map((image) => ({ image, before: before[image] ?? null, after: after[image] ?? null }))
}

function formatDigest(value) {
  return value ? `\`${value}\`` : 'missing'
}

export function renderPullRequestBody(changes) {
  const updates =
    changes.length === 0
      ? ['- No digest-map entries changed; this refresh synchronizes the derived files.']
      : changes.map(
          ({ image, before, after }) =>
            `- \`${image}\`: ${formatDigest(before)} -> ${formatDigest(after)}`
        )
  return `${[
    '## Summary',
    '',
    'Automated refresh of the generated application base-image pins. The digest map, golden Dockerfile fixtures and image-pinning inventory are updated together so they cannot drift apart.',
    '',
    '## Digest updates',
    '',
    ...updates,
    '',
    '## Validation',
    '',
    ...VALIDATION_COMMANDS.map((command) => `- \`${command}\` passed before publication.`),
    '- Pull request CI remains the merge gate; the refresh workflow only prepares this branch.',
    '',
  ].join('\n')}`
}

function gitShow(ref, path) {
  return git(['show', `${ref}:${path}`], { capture: true })
}

function branchFileMatchesWorktree(path) {
  const result = spawnSync('git', ['show', `origin/${REFRESH_BRANCH}:${path}`], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    env: childEnv(),
    stdio: ['ignore', 'pipe', 'ignore'],
  })
  if (result.error) throw result.error
  if (result.status !== 0) return false
  return result.stdout === readFileSync(join(REPO_ROOT, path), 'utf8')
}

function remoteBranchExists() {
  const result = spawnSync('git', ['ls-remote', '--heads', 'origin', REFRESH_BRANCH], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    env: childEnv({ token: true }),
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  if (result.error) throw result.error
  if (result.status !== 0) {
    throw new Error(`git ls-remote failed while checking ${REFRESH_BRANCH}: ${result.stderr}`)
  }
  return result.stdout.trim().length > 0
}

function existingBranchMatchesDesiredPatch(desiredPaths) {
  const patch = git(['diff', '--name-only', `origin/main...origin/${REFRESH_BRANCH}`], {
    capture: true,
  })
  const branchPaths = splitLines(patch)
  if (!sameSet(branchPaths, desiredPaths)) return false
  return desiredPaths.every((path) => branchFileMatchesWorktree(path))
}

function openPullRequestNumber() {
  const output = run(
    'gh',
    ['pr', 'list', '--state', 'open', '--head', REFRESH_BRANCH, '--json', 'number', '--limit', '1'],
    { capture: true, token: true }
  )
  const parsed = JSON.parse(output)
  return parsed[0]?.number ?? null
}

function pullRequestBody(number) {
  return run('gh', ['pr', 'view', String(number), '--json', 'body', '--jq', '.body'], {
    capture: true,
    token: true,
  })
}

async function main() {
  if (!process.env.GH_TOKEN) throw new Error('GH_TOKEN is required to publish the refresh PR')
  if (git(['status', '--porcelain'], { capture: true }).trim() !== '') {
    throw new Error('working tree must be clean before refreshing base image pins')
  }

  git(['fetch', 'origin', 'main'], { token: true })
  const branchExists = remoteBranchExists()
  if (branchExists) git(['fetch', 'origin', REFRESH_BRANCH], { token: true })
  git(['checkout', '-B', REFRESH_BRANCH, 'origin/main'])

  const beforeSource = gitShow('origin/main', SOURCE_RELATIVE_PATH)
  run('node', ['scripts/app-build/check-base-images.mjs', '--write'])

  const diffStatus = gitStatus(['diff', '--quiet', 'origin/main'])
  if (diffStatus === 0) {
    console.log('generated app base image pins are already current; no PR is needed')
    return
  }
  if (diffStatus !== 1) throw new Error(`git diff failed with exit ${diffStatus}`)

  assertNoUntrackedFiles()
  const changedPaths = splitLines(git(['diff', '--name-only', 'origin/main'], { capture: true }))
  assertAllowedRefreshPaths(changedPaths)
  const patchBeforeValidation = git(['diff', 'origin/main'], { capture: true })

  const branchAlreadyCurrent =
    branchExists && existingBranchMatchesDesiredPatch(changedPaths.sort())
  for (const command of VALIDATION_COMMANDS) {
    const [executable, ...args] = command.split(' ')
    run(executable, args)
  }
  assertNoUntrackedFiles()
  if (git(['diff', 'origin/main'], { capture: true }) !== patchBeforeValidation) {
    throw new Error('validation commands changed the base image refresh working tree')
  }

  if (branchAlreadyCurrent) {
    console.log(`${REFRESH_BRANCH} already carries this exact refresh; not pushing again`)
  } else {
    git(['add', '-A'])
    git([
      '-c',
      'user.name=github-actions[bot]',
      '-c',
      'user.email=41898282+github-actions[bot]@users.noreply.github.com',
      'commit',
      '-m',
      REFRESH_TITLE,
    ])
    run('gh', ['auth', 'setup-git'], { token: true })
    if (branchExists) {
      git(['push', '--force-with-lease', 'origin', `HEAD:refs/heads/${REFRESH_BRANCH}`], {
        token: true,
      })
    } else {
      git(['push', '-u', 'origin', `HEAD:refs/heads/${REFRESH_BRANCH}`], { token: true })
    }
  }

  const afterSource = readFileSync(join(REPO_ROOT, SOURCE_RELATIVE_PATH), 'utf8')
  const changes = digestChanges(beforeSource, afterSource)
  const body = renderPullRequestBody(changes)
  const temporaryDir = mkdtempSync(join(tmpdir(), 'app-base-image-pr-'))
  const bodyPath = join(temporaryDir, 'body.md')
  writeFileSync(bodyPath, body)
  try {
    let number = openPullRequestNumber()
    if (number === null) {
      run(
        'gh',
        [
          'pr',
          'create',
          '--base',
          'main',
          '--head',
          REFRESH_BRANCH,
          '--title',
          REFRESH_TITLE,
          '--body-file',
          bodyPath,
        ],
        { capture: true, token: true }
      )
      number = openPullRequestNumber()
    } else if (pullRequestBody(number).trimEnd() !== body.trimEnd()) {
      run('gh', ['pr', 'edit', String(number), '--title', REFRESH_TITLE, '--body-file', bodyPath], {
        capture: true,
        token: true,
      })
    }
    if (number === null) throw new Error('pull request creation did not produce an open PR')
    console.log(`base image digest refresh PR #${number} is up to date`)
  } finally {
    rmSync(temporaryDir, { recursive: true, force: true })
  }
}

if (
  process.argv[1] &&
  realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))
)
  await main()
