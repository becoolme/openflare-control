/** The standard local cell cannot run Containers. No other omission is allowed. */
export function assertLocalMetricReport(report, definitions) {
  if (report.final !== true || report.provenance?.harnessChangedDuringRun !== false)
    throw new Error('metric report is incomplete or its harness changed')
  const expected = new Set(definitions.scenarios.map((scenario) => scenario.id))
  const seen = new Set()
  for (const result of report.results ?? []) {
    if (!expected.has(result.id) || seen.has(result.id))
      throw new Error(`unexpected or duplicate metric scenario: ${result.id}`)
    seen.add(result.id)
    if (result.status === 'passed') continue
    if (
      result.id === 'metrics.container.real-cgroup-sample' &&
      result.status === 'blocked' &&
      result.error?.includes('required cell capability standaloneContainers unavailable')
    )
      continue
    throw new Error(`metric scenario did not pass: ${result.id}: ${result.error ?? result.status}`)
  }
  if (seen.size !== expected.size) throw new Error('metric report is missing scenarios')
  if (!(report.cleanup ?? []).every((entry) => entry.status === 'passed'))
    throw new Error('metric fixture cleanup failed')
}
