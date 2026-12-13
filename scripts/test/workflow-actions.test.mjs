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
  ['3d3c42e5aac5ba805825da76410c181273ba90b1', 7], // actions/checkout v7.0.1
  ['d23441a48e516b6c34aea4fa41551a30e30af803', 6], // actions/checkout v6.1.0
  ['8fccf151e3ba8038c300f83b40c8fd1e94f9c5ce', 7], // actions/setup-node v7.2.0
  ['73e46992e05b19abd31f2f3c20e0e7370d762115', 6], // pnpm/action-setup v6.1.1
  ['cf430e030ddbb5b0abf93d22962f4752f3646cd9', 7], // actions/upload-artifact v7.0.2
  ['9000827ccba6bdab643e8b6fd33ac0654aef8333', 8], // actions/download-artifact v8.0.2
  ['8aa5831fb8d48d8f76594c7ddde61ae58019f550', 4], // docker/login-action v4.8.0
  ['f87e5991a6d7451dcb8d9637bfbc97413f497069', 4], // docker/setup-buildx-action v4.4.1
  ['878d8b7a6623bf7103d29f99dc61bf060c1253a5', 4], // crazy-max/ghaction-github-runtime v4.1.0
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

test('release workflows pin every external action to a full commit SHA', () => {
  // The release pipeline publishes the npm package and the image train with
  // live credentials. A mutable major tag resolves at run time, so a moved or
  // compromised tag would execute attacker code inside the publish job; only
  // an immutable commit pin is a reviewed action. Local reusable workflows
  // (`./…`) are in-repository and need no pin.
  const workflowDir = join(root, '.github', 'workflows')
  const releaseSources = readdirSync(workflowDir)
    .filter((name) => name.startsWith('release-') && name.endsWith('.yml'))
    .map((name) => [name, readFileSync(join(workflowDir, name), 'utf8')])
  assert.ok(releaseSources.length > 0, 'no release workflow files found')

  const violations = []
  for (const [name, source] of releaseSources) {
    for (const match of source.matchAll(/uses:\s*([^\s#]+)/g)) {
      const ref = match[1].replaceAll('"', '').replaceAll("'", '')
      if (ref.startsWith('./')) continue
      const at = ref.lastIndexOf('@')
      const version = at > 0 ? ref.slice(at + 1) : ''
      if (!/^[0-9a-f]{40}$/.test(version)) {
        violations.push(`${name}: ${ref} must be pinned to a full commit SHA`)
      }
    }
  }
  assert.deepEqual(violations, [])
})
