// Regression fence for the GitHub Actions JavaScript runtime migration.
// Node20 actions are deprecated/forced onto Node24 by the hosted runner; keep
// the action families this repository uses on majors whose action.yml runs
// natively on node24.
//
//   node --test scripts/test/workflow-actions.test.mjs

import test from 'node:test'
import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../..', import.meta.url))
const minimumMajors = new Map([
  ['actions/checkout', 6],
  ['actions/setup-node', 6],
  ['actions/upload-artifact', 7],
  ['actions/download-artifact', 8],
  ['pnpm/action-setup', 5],
  ['docker/setup-buildx-action', 4],
  ['docker/login-action', 4],
  ['crazy-max/ghaction-github-runtime', 4],
])

// A commit-SHA pin has no visible major tag. Keep the SHA-to-major mapping
// next to the minimum list so a pinned action is still checked against the
// Node24 floor instead of being skipped.
const pinnedShaMajors = new Map([
  ['3d3c42e5aac5ba805825da76410c181273ba90b1', 6], // actions/checkout v7
  ['cf430e030ddbb5b0abf93d22962f4752f3646cd9', 7], // actions/upload-artifact v7.0.2
  ['73e46992e05b19abd31f2f3c20e0e7370d762115', 6], // pnpm/action-setup v6
  ['8fccf151e3ba8038c300f83b40c8fd1e94f9c5ce', 7], // actions/setup-node v7
])

test('workflow actions stay on Node24-compatible major versions', () => {
  const workflowDir = join(root, '.github', 'workflows')
  const sources = readdirSync(workflowDir)
    .filter((name) => name.endsWith('.yml') || name.endsWith('.yaml'))
    .map((name) => [name, readFileSync(join(workflowDir, name), 'utf8')])
  assert.ok(sources.length > 0, 'no workflow files found')

  const seen = new Set()
  const violations = []
  for (const [name, source] of sources) {
    for (const match of source.matchAll(/uses:\s*([^\s#]+)/g)) {
      const ref = match[1].replaceAll('"', '').replaceAll("'", '')
      const at = ref.lastIndexOf('@')
      if (at <= 0) continue
      const action = ref.slice(0, at)
      const version = ref.slice(at + 1)
      const minimum = minimumMajors.get(action)
      if (!minimum) continue
      seen.add(action)
      const major = /^v(\d+)$/.exec(version)?.[1] ?? pinnedShaMajors.get(version)?.toString()
      if (!major || Number(major) < minimum) {
        violations.push(`${name}: ${ref} must be at least v${minimum} for the Node24 runtime`)
      }
    }
  }

  assert.deepEqual(violations, [])
  for (const action of minimumMajors.keys()) {
    assert.ok(seen.has(action), `${action} disappeared; update this test intentionally`)
  }
})
