import assert from 'node:assert/strict'
import test from 'node:test'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { assertConformanceFresh, latestConformanceCases } from '../lib/conformance-evidence.mjs'

const target = { sutRevision: 'runtime', runtimeSourcePatchSha256: 'patch' }
function report(time, status, provenance = target) {
  return { generatedAt: time, provenance, cases: [{ id: 'kv', status }] }
}
test('the newest same-target failure or skip overrides an old passing case', () => {
  const old = report('2026-12-06T10:00:00Z', 'passed')
  for (const status of ['failed', 'skipped', 'blocked']) {
    const recent = report('2026-12-06T11:00:00Z', status)
    assert.equal(latestConformanceCases([recent, old], target)[0].status, status)
    assert.equal(latestConformanceCases([old, recent], target)[0].status, status)
  }
})
test('different Runtime revisions and patches cannot be merged into coverage', () => {
  assert.deepEqual(
    latestConformanceCases(
      [
        report('2026-12-06T11:00:00Z', 'passed', { sutRevision: 'other' }),
        report('2026-12-06T11:00:00Z', 'passed', { sutRevision: 'runtime' }),
      ],
      target
    ),
    []
  )
})
test('ambiguous ties fail closed and malformed evidence is rejected', () => {
  const first = report('2026-12-06T10:00:00Z', 'passed')
  const second = report(first.generatedAt, 'failed')
  assert.equal(latestConformanceCases([second, first], target)[0].status, 'failed')
  const duplicate = report(first.generatedAt, 'passed')
  duplicate.cases.push({ ...duplicate.cases[0] })
  assert.throws(() => latestConformanceCases([duplicate], target))
  assert.throws(() => latestConformanceCases([report('bad-date', 'passed')], target))
})

test('conformance evidence hashes actual source and refuses paths outside the checkout', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'matrix-evidence-'))
  try {
    fs.mkdirSync(path.join(root, 'conformance'))
    const name = 'conformance/run.mjs'
    fs.writeFileSync(path.join(root, name), 'source')
    const digest = createHash('sha256')
      .update(name)
      .update('\0')
      .update('source')
      .update('\0')
      .digest('hex')
    const report = { provenance: { harnessFiles: [name], harnessDigest: digest } }
    assertConformanceFresh(report, root)
    fs.writeFileSync(path.join(root, name), 'changed')
    assert.throws(() => assertConformanceFresh(report, root), /stale/)
    report.provenance.harnessFiles.push('../outside')
    assert.throws(() => assertConformanceFresh(report, root), /invalid/)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})
