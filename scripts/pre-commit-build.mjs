#!/usr/bin/env node
// Pre-commit build check (run by .husky/pre-commit after lint-staged).
//
// Builds every workspace package with staged changes, plus the packages that
// depend on it, in topological order. Packages without a `build` script are
// typechecked instead. Lint and Prettier cannot catch everything a build does:
// a Vue template Prettier reflowed into something the compiler rejects still
// typechecks, so only a build finds it.
//
// It checks the working tree, not the staged snapshot. Skip it for one commit
// with `SKIP_BUILD_CHECK=1 git commit ...`, or skip every hook with `--no-verify`.

import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

/** Workspace package directories that own source checked by a build or typecheck. */
export const PACKAGE_DIRS = [
  'packages/control',
  'packages/app-build',
  'packages/runner-core',
  'apps/plane',
  'apps/console',
  'apps/git-runner',
]

/** Package directories touched by the given repo-relative paths. */
export function touchedPackages(paths, dirs = PACKAGE_DIRS) {
  return dirs.filter((d) => paths.some((p) => p === d || p.startsWith(`${d}/`)))
}

function git(args) {
  const r = spawnSync('git', args, { encoding: 'utf8' })
  if (r.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${r.stderr}`)
  return r.stdout
}

function run(cmd, args) {
  console.log(`\n▶ ${cmd} ${args.join(' ')}`)
  return spawnSync(cmd, args, { stdio: 'inherit' }).status === 0
}

function main() {
  if (process.env.SKIP_BUILD_CHECK === '1') {
    console.log('pre-commit build check skipped (SKIP_BUILD_CHECK=1)')
    return 0
  }
  const root = git(['rev-parse', '--show-toplevel']).trim()
  process.chdir(root)
  const staged = git(['diff', '--cached', '--name-only', '--diff-filter=ACMRD'])
    .split('\n')
    .filter(Boolean)
  const dirs = touchedPackages(staged).filter((d) => existsSync(join(d, 'package.json')))
  if (dirs.length === 0) return 0

  const pkgs = dirs.map((d) => JSON.parse(readFileSync(join(d, 'package.json'), 'utf8')))
  const names = pkgs.map((p) => p.name)
  // `...pkg` selects the package and its dependents; `-r` runs them topologically.
  const filters = names.flatMap((n) => ['--filter', `...${n}`])
  const noBuild = pkgs.filter((p) => !p.scripts?.build && p.scripts?.typecheck).map((p) => p.name)
  console.log(`pre-commit build check for: ${names.join(', ')} (and dependents)`)
  const ok =
    run('pnpm', ['-r', ...filters, '--if-present', 'run', 'build']) &&
    (noBuild.length === 0 ||
      run('pnpm', ['-r', ...noBuild.flatMap((n) => ['--filter', n]), 'run', 'typecheck']))
  if (!ok) {
    console.error(
      '\n✖ pre-commit build check failed. Fix the error above, or bypass once with SKIP_BUILD_CHECK=1.'
    )
    return 1
  }
  return 0
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) process.exit(main())
