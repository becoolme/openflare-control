import assert from 'node:assert/strict'
import test from 'node:test'
import {
  forbiddenFindings,
  missingRequiredTokens,
  dependencyFloorProblems,
  scanReleaseSecurity,
  zodMemoryGateProblems,
} from '../release/security-static-gate.mjs'

test('required-token detector is sensitive to a removed invariant', () => {
  assert.deepEqual(missingRequiredTokens('alpha beta', ['alpha', 'gamma']), ['gamma'])
})

test('forbidden-pattern detector catches shell execution and unbounded Hono body parsing', () => {
  assert.ok(
    forbiddenFindings(
      'apps/plane/src/example.ts',
      'const body = await c.req.json()\nimport { exec } from "node:child_process"\nexec("ls", { shell: true })'
    ).length >= 3
  )
  assert.equal(
    forbiddenFindings(
      'apps/git-runner/lib/example.mjs',
      'import { execFile } from "node:child_process"\nspawn(cmd, args, { shell: false })'
    ).length,
    0
  )
})

test('zod floor rejects the memory-exhaustion advisory range and accepts the fixed floor', () => {
  assert.equal(
    zodMemoryGateProblems('x/package.json', '{"dependencies":{"zod":"^3.25.76"}}').length,
    1
  )
  assert.equal(
    zodMemoryGateProblems('x/package.json', '{"dependencies":{"zod":"^4.6.6"}}').length,
    0
  )
  assert.equal(
    dependencyFloorProblems(
      'x/package.json',
      '{"dependencies":{"zod":"<4.6.6 || >=4.6.6"}}',
      'zod',
      [4, 6, 6],
      'test'
    ).length,
    1
  )
})

test('the real tree currently satisfies the release security static gate', () => {
  assert.deepEqual(scanReleaseSecurity(), [])
})
