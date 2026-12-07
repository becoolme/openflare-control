import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { matchesRuntimeTarget } from './metric-evidence.mjs'

export function latestConformanceCases(reports, expectedTarget) {
  const latest = new Map()
  for (const report of reports) {
    if (!matchesRuntimeTarget(report.provenance, expectedTarget)) continue
    const time = Date.parse(report.generatedAt)
    assert.ok(Number.isFinite(time), 'invalid conformance evidence time')
    const seen = new Set()
    for (const result of report.cases ?? []) {
      assert.ok(result.id && !seen.has(result.id), 'duplicate or missing conformance case ID')
      seen.add(result.id)
      const previous = latest.get(result.id)
      if (
        !previous ||
        time > previous.time ||
        (time === previous.time && result.status !== 'passed')
      ) {
        latest.set(result.id, { time, result })
      }
    }
  }
  return [...latest.values()].map(({ result }) => result)
}

export function assertConformanceFresh(report, root) {
  const files = report.provenance?.harnessFiles
  assert.ok(
    Array.isArray(files) && files.includes('conformance/run.mjs'),
    'missing conformance harness inventory'
  )
  assert.equal(new Set(files).size, files.length, 'duplicate conformance harness file')
  const hash = createHash('sha256')
  for (const name of [...files].sort()) {
    assert.ok(
      typeof name === 'string' && !path.isAbsolute(name) && !name.split(/[\\/]/).includes('..'),
      'invalid conformance harness path'
    )
    hash.update(name)
    hash.update('\0')
    hash.update(fs.readFileSync(path.join(root, name)))
    hash.update('\0')
  }
  assert.equal(
    report.provenance.harnessDigest,
    hash.digest('hex'),
    'stale conformance harness evidence'
  )
}
