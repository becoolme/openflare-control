// Tests for the staged-path → workspace-package mapping used by the pre-commit build check.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { touchedPackages } from '../pre-commit-build.mjs'

test('maps staged paths to the packages that own them', () => {
  assert.deepEqual(
    touchedPackages(['apps/console/app/pages/d1/[db].vue', 'packages/control/src/index.ts']),
    ['packages/control', 'apps/console']
  )
})

test('maps the shared runner package to its owning workspace', () => {
  assert.deepEqual(touchedPackages(['packages/runner-core/src/process.mjs']), [
    'packages/runner-core',
  ])
})

test('ignores docs, root files and prefix look-alikes', () => {
  assert.deepEqual(touchedPackages(['README.md', 'CONTRIBUTING.md', 'pnpm-lock.yaml']), [])
  assert.deepEqual(touchedPackages(['apps/console-extra/x.ts', 'apps/planex/y.ts']), [])
})
