import { readFileSync } from 'node:fs'
import { assertLocalMetricReport } from './lib/metric-report-gate.mjs'
assertLocalMetricReport(
  JSON.parse(readFileSync('contract/reports/metrics-report.json', 'utf8')),
  JSON.parse(readFileSync('contract/metric-scenarios.v1.json', 'utf8'))
)
console.log(
  'All local metric scenarios passed; only the declared Container prerequisite may remain blocked.'
)
