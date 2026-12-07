import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import path from 'node:path'

export function metricHarnessDigest(root) {
  const hash = createHash('sha256')
  for (const file of [
    'scripts/contract-matrix-metrics.mjs',
    'contract/metric-scenarios.v1.json',
    'scripts/lib/metric-evidence.mjs',
    'scripts/lib/metric-delta.mjs',
    'scripts/lib/metric-endpoints.mjs',
    'scripts/lib/metric-obligations.mjs',
    '.github/docker-compose.contract-matrix.yml',
    'docker-compose.all-in-one.yml',
    'deploy/docker/all-in-one/init-cell.mjs',
    'deploy/docker/all-in-one/config/cell-controller.toml',
    'scripts/contract-provider-fixture.sh',
    'scripts/contract-controller-fixture.sh',
    'scripts/contract-upstream-fixture.mjs',
    'scripts/lib/live-recipes.mjs',
    'scripts/lib/ingress-request.mjs',
    'scripts/lib/team-fixture.mjs',
    'scripts/lib/publication-convergence.mjs',
  ]) {
    hash.update(file)
    hash.update('\0')
    hash.update(readFileSync(path.join(root, file)))
    hash.update('\0')
  }
  return hash.digest('hex')
}

export function metricEvidenceKey(scenario, endpoint, field) {
  return JSON.stringify([scenario, endpoint, field])
}

export function collectMetricEvidence(scenarios, report, expected) {
  assert.equal(report.final, true, 'metric evidence is incomplete')
  assert.notEqual(
    report.provenance?.harnessChangedDuringRun,
    true,
    'metric harness changed during execution'
  )
  assert.equal(report.provenance?.sutRevision, expected.sutRevision, 'metric SUT revision mismatch')
  assert.equal(
    report.provenance?.harnessDigest,
    expected.harnessDigest,
    'stale metric harness evidence'
  )
  if (expected.runtimeSourcePatchSha256 !== undefined) {
    assert.equal(
      report.provenance?.runtimeSourcePatchSha256,
      expected.runtimeSourcePatchSha256,
      'metric runtime patch mismatch'
    )
  }
  const fields = new Set()
  const seen = new Set()
  for (const result of report.results ?? []) {
    assert.ok(!seen.has(result.id), 'duplicate metric scenario evidence')
    seen.add(result.id)
    const scenario = scenarios.find((item) => item.id === result.id)
    assert.ok(scenario, 'unknown metric scenario evidence')
    if (result.status !== 'passed') continue
    const checks = result.checks ?? []
    assert.ok(
      checks.length > 0 && checks.every((check) => check.status === 'passed'),
      'passed metric scenario contains missing or failed checks'
    )
    for (const assertion of scenario.assertions ?? []) {
      if (assertion.inventory === false || assertion.proof !== (expected.proof ?? 'event')) continue
      if (
        checks.some(
          (check) =>
            check.endpoint === assertion.endpoint &&
            check.path === assertion.path &&
            check.status === 'passed'
        )
      ) {
        fields.add(
          metricEvidenceKey(
            scenario.id,
            assertion.endpoint,
            assertion.inventoryPath ?? assertion.path
          )
        )
      }
    }
  }
  return fields
}

export function matchesRuntimeTarget(provenance, expected) {
  return Boolean(
    provenance &&
    expected.sutRevision &&
    provenance.sutRevision === expected.sutRevision &&
    (provenance.runtimeSourcePatchSha256 ?? null) === (expected.runtimeSourcePatchSha256 ?? null)
  )
}
