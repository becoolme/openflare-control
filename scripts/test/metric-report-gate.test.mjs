import test from 'node:test'
import assert from 'node:assert/strict'
import { assertLocalMetricReport } from '../lib/metric-report-gate.mjs'
test('local metric gate allows only the exact Container prerequisite and complete results', () => {
  const definitions = {
    scenarios: [{ id: 'runtime' }, { id: 'metrics.container.real-cgroup-sample' }],
  }
  const report = {
    final: true,
    provenance: { harnessChangedDuringRun: false },
    cleanup: [],
    results: [
      { id: 'runtime', status: 'passed' },
      {
        id: 'metrics.container.real-cgroup-sample',
        status: 'blocked',
        error: 'required cell capability standaloneContainers unavailable; enable gVisor',
      },
    ],
  }
  assertLocalMetricReport(report, definitions)
  for (const mutate of [
    (r) => {
      r.final = false
    },
    (r) => {
      r.provenance.harnessChangedDuringRun = true
    },
    (r) => {
      r.results.pop()
    },
    (r) => {
      r.results.push(r.results[0])
    },
    (r) => {
      r.results[0].status = 'failed'
    },
    (r) => {
      r.results[0].status = 'blocked'
    },
    (r) => {
      r.results[1].status = 'failed'
    },
    (r) => {
      r.results[1].error = 'unrelated error'
    },
    (r) => {
      r.cleanup.push({ status: 'failed' })
    },
  ]) {
    const broken = structuredClone(report)
    mutate(broken)
    assert.throws(() => assertLocalMetricReport(broken, definitions))
  }
})
