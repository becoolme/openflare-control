import assert from 'node:assert/strict'
import { matchesRuntimeTarget } from './metric-evidence.mjs'

/** Incremental runs may cover one lane. Only the newest same-target evidence
 * wins; a later failure must never be hidden by an earlier passing run. */
export function latestBindingSmokeResults(reports, target, harnessDigest, laneIds) {
  const allowed = new Set(laneIds)
  const latest = new Map()
  for (const report of reports) {
    if (!matchesRuntimeTarget(report.provenance, target)) continue
    assert.equal(report.provenance.harnessDigest, harnessDigest, 'stale binding harness evidence')
    assert.equal(
      report.provenance.harnessChangedDuringRun,
      false,
      'binding harness changed during execution'
    )
    const time = Date.parse(report.generatedAt)
    assert.ok(Number.isFinite(time), 'invalid binding evidence time')
    const seen = new Set()
    for (const result of report.results ?? []) {
      assert.ok(allowed.has(result.id) && !seen.has(result.id), 'unknown or duplicate binding lane')
      seen.add(result.id)
      const previous = latest.get(result.id)
      if (
        !previous ||
        time > previous.time ||
        (time === previous.time && result.status !== 'passed')
      )
        latest.set(result.id, { time, result })
    }
  }
  return [...latest.values()].map(({ result }) => result)
}
