#!/usr/bin/env node
import { metricEndpoints } from './lib/metric-endpoints.mjs'
/** Reconcile passed declarative metric scenarios into the public metric
 * inventory. Only fields with an explicit passing endpoint assertion are
 * promoted; runtime gaps such as queue delivered remain gaps even when the
 * endpoint honestly returns null. */
import { readFileSync, writeFileSync, existsSync } from 'node:fs'
import path from 'node:path'
import {
  collectMetricEvidence,
  metricEvidenceKey,
  metricHarnessDigest,
} from './lib/metric-evidence.mjs'

const root = process.cwd()
const inventoryPath = path.join(root, 'contract/metrics.v1.json')
const reportPath = path.join(root, 'contract/reports/metrics-report.json')
const scenariosPath = path.join(root, 'contract/metric-scenarios.v1.json')
const endpointKeys = metricEndpoints
if (!existsSync(reportPath))
  throw new Error(
    'contract/reports/metrics-report.json missing; run the real metric scenarios first'
  )
const inventory = JSON.parse(readFileSync(inventoryPath, 'utf8'))
const report = JSON.parse(readFileSync(reportPath, 'utf8'))
const scenarios = JSON.parse(readFileSync(scenariosPath, 'utf8')).scenarios
const evidence = collectMetricEvidence(scenarios, report, {
  sutRevision:
    process.env.OPENFLARE_SUT_REV ??
    readFileSync(path.join(root, 'OPENFLARE_CONTRACT_REV'), 'utf8').trim(),
  harnessDigest: metricHarnessDigest(root),
  runtimeSourcePatchSha256: process.env.OPENFLARE_RUNTIME_PATCH_SHA256,
})
const observed = collectMetricEvidence(scenarios, report, {
  sutRevision: report.provenance.sutRevision,
  harnessDigest: metricHarnessDigest(root),
  runtimeSourcePatchSha256: process.env.OPENFLARE_RUNTIME_PATCH_SHA256,
  proof: 'observation',
})
const errors = []
let promoted = 0
for (const result of report.results ?? []) {
  if (result.status !== 'passed') continue
  const scenario = scenarios.find((item) => item.id === result.id)
  if (!scenario) {
    errors.push(`passed metric report references unknown scenario ${result.id}`)
    continue
  }
  for (const assertion of scenario.assertions ?? []) {
    if (assertion.inventory === false) continue
    const proof = assertion.proof === 'event' ? evidence : observed
    const fieldPath = assertion.inventoryPath ?? assertion.path
    if (!proof.has(metricEvidenceKey(scenario.id, assertion.endpoint, fieldPath))) continue
    const key = endpointKeys[assertion.endpoint]
    if (!key) {
      errors.push(`no inventory endpoint mapping for ${assertion.endpoint}`)
      continue
    }
    const endpoint = inventory.endpoints.find((item) => item.key === key)
    const field = endpoint?.fields?.find((item) => item.path === fieldPath)
    if (!field) {
      errors.push(`scenario assertion missing from inventory: ${key}.${assertion.path}`)
      continue
    }
    if (field.status === 'runtime-gap') continue
    if (
      (assertion.proof === 'event' && field.status === 'covered-real') ||
      field.status === 'legacy-gap' ||
      (assertion.proof === 'event' && field.status === 'covered-observation')
    ) {
      field.status = assertion.proof === 'event' ? 'covered-real' : 'covered-observation'
      field.coveredBy = scenario.id
      field.reason = `${assertion.proof} proof: declared real fixture/action/endpoint-readback assertion passed in contract/reports/metrics-report.json`
      promoted++
    }
  }
}
if (errors.length) {
  console.error(errors.join('\n'))
  process.exit(1)
}
writeFileSync(inventoryPath, `${JSON.stringify(inventory, null, 2)}\n`)
console.log(
  `metric inventory reconciled from real passing scenarios: reconciled ${promoted} passing field assertions`
)
