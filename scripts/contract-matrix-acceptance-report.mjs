#!/usr/bin/env node
import { metricEndpoints } from './lib/metric-endpoints.mjs'
/** Computes the design's two denominator reports without converting gaps into
 * passes: supported-binding real smoke success and public-metric real
 * event-to-query success, labeled by target and revision/provenance.
 */
import fs from 'node:fs'
import { latestBindingSmokeResults } from './lib/binding-smoke-results.mjs'
import { bindingSmokeDigest } from './lib/binding-smoke-evidence.mjs'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'

import { requireRuntimeRoot } from './contract-runtime-root.mjs'
import { assertConformanceFresh, latestConformanceCases } from './lib/conformance-evidence.mjs'
import {
  collectMetricEvidence,
  metricEvidenceKey,
  metricHarnessDigest,
  matchesRuntimeTarget,
} from './lib/metric-evidence.mjs'

const root = process.cwd()
const runtimeRoot = requireRuntimeRoot(root)
const outFile = path.resolve(
  root,
  process.env.CONTRACT_MATRIX_ACCEPTANCE_REPORT ?? 'contract/reports/acceptance-denominators.json'
)
const readJson = (file) => JSON.parse(fs.readFileSync(file, 'utf8'))
const exists = (file) => fs.existsSync(file)

const metricInventory = readJson(path.join(root, 'contract/metrics.v1.json'))
const metricFields = metricInventory.endpoints.flatMap((endpoint) =>
  endpoint.fields.map((field) => ({ endpoint: endpoint.key, ...field }))
)

const runtimeInventoryFile = path.join(runtimeRoot, 'contract/binding-inventory-report.json')
const conformanceFile = path.join(runtimeRoot, 'conformance/results/openflare-plane/latest.json')
const extendedConformanceFile = path.join(
  runtimeRoot,
  'conformance/results/openflare-plane-extended/latest.json'
)
const integratedFile = path.join(root, 'contract/reports/integrated-report.json')
const bindingSmokeFile = path.join(root, 'contract/reports/binding-smoke-matrix.json')
const expectedTarget = {
  sutRevision:
    process.env.OPENFLARE_SUT_REV ??
    fs.readFileSync(path.join(root, 'OPENFLARE_CONTRACT_REV'), 'utf8').trim(),
  runtimeSourcePatchSha256: process.env.OPENFLARE_RUNTIME_PATCH_SHA256 ?? null,
}
const evidenceErrors = []
const metricScenarios = readJson(path.join(root, 'contract/metric-scenarios.v1.json')).scenarios
const metricsReportFile = path.join(root, 'contract/reports/metrics-report.json')
let metricEvidence = new Set()
let observedMetricEvidence = new Set()
if (exists(metricsReportFile)) {
  try {
    const report = readJson(metricsReportFile)
    if (!matchesRuntimeTarget(report.provenance, expectedTarget)) {
      throw new Error('metric evidence belongs to another Runtime target')
    }
    metricEvidence = collectMetricEvidence(metricScenarios, report, {
      ...expectedTarget,
      harnessDigest: metricHarnessDigest(root),
    })
    observedMetricEvidence = collectMetricEvidence(metricScenarios, report, {
      ...expectedTarget,
      harnessDigest: metricHarnessDigest(root),
      proof: 'observation',
    })
  } catch (error) {
    evidenceErrors.push(error.message)
  }
}
const endpointAliases = metricEndpoints
const integrated = exists(integratedFile) ? readJson(integratedFile) : null
const integratedHash = createHash('sha256')
for (const name of [
  'scripts/contract-matrix-integrated.mjs',
  'docker-compose.all-in-one.yml',
  'deploy/docker/all-in-one/init-cell.mjs',
  'deploy/docker/all-in-one/config/cell-controller.toml',
  'contract/definitions/integrated-metrics.v1.json',
  'contract/lib/freshness.mjs',
  'scripts/lib/publication-convergence.mjs',
  'scripts/lib/team-fixture.mjs',
]) {
  const file = path.join(root, name)
  integratedHash.update(file)
  integratedHash.update('\0')
  integratedHash.update(fs.readFileSync(file))
  integratedHash.update('\0')
}
const integratedFresh =
  integrated &&
  matchesRuntimeTarget(integrated.provenance, expectedTarget) &&
  integrated.provenance.harnessDigest === integratedHash.digest('hex')
if (integrated && !integratedFresh) evidenceErrors.push('stale or mismatched integrated evidence')
const metricCovered = metricFields.filter((field) => {
  if (field.status !== 'covered-real') return false
  if (metricScenarios.some((scenario) => scenario.id === field.coveredBy)) {
    const alias = Object.keys(endpointAliases).find(
      (key) => endpointAliases[key] === field.endpoint
    )
    return alias && metricEvidence.has(metricEvidenceKey(field.coveredBy, alias, field.path))
  }
  return (
    integratedFresh &&
    integrated.results.some(
      (result) => result.caseId === field.coveredBy && result.status === 'passed'
    )
  )
})

const binding = exists(runtimeInventoryFile)
  ? (() => {
      const inventory = readJson(runtimeInventoryFile)
      const reports = [
        conformanceFile,
        extendedConformanceFile,
        path.join(runtimeRoot, 'conformance/results/latest.json'),
      ]
        .filter(exists)
        .map(readJson)
        .filter((report) => {
          if (!matchesRuntimeTarget(report.provenance, expectedTarget)) return false
          try {
            assertConformanceFresh(report, runtimeRoot)
            return true
          } catch (error) {
            evidenceErrors.push(error.message)
            return false
          }
        })
      const passedCases = new Set(
        latestConformanceCases(reports, expectedTarget)
          .filter((item) => item.status === 'passed')
          .map((item) => item.id)
      )
      const smokeLaneBinding = {
        'version-metadata-json-bindings': 'version-metadata',
        'hyperdrive-postgres': 'hyperdrive',
        'browser-run': 'browser',
        ...Object.fromEntries(
          readJson(
            path.join(root, 'contract/definitions/extended-binding-smokes.v1.json')
          ).scenarios.map((row) => [row.id, row.binding])
        ),
      }
      const smokeFiles = [
        bindingSmokeFile,
        ...(process.env.BINDING_SMOKE_EXTRA_REPORTS?.split(',')
          .filter(Boolean)
          .map((file) => path.resolve(root, file)) ?? []),
      ].filter(exists)
      const smokeReports = smokeFiles.map(readJson)
      let smokeResults = []
      try {
        smokeResults = latestBindingSmokeResults(
          smokeReports,
          expectedTarget,
          bindingSmokeDigest(root),
          Object.keys(smokeLaneBinding)
        )
      } catch (error) {
        evidenceErrors.push(error.message)
      }
      const smokePassed = new Set(
        smokeResults
          .filter((item) => item.status === 'passed')
          .map((item) => smokeLaneBinding[item.id])
          .filter(Boolean)
      )
      const knownBindings = new Set(
        inventory.bindingIds ?? Object.keys(inventory.casesByBinding ?? {})
      )
      for (const name of smokePassed)
        if (!knownBindings.has(name))
          evidenceErrors.push(`unregistered binding smoke identity ${name}`)
      const rows = (inventory.bindingIds ?? Object.keys(inventory.casesByBinding ?? {})).map(
        (name) => {
          const cases = inventory.casesByBinding?.[name] ?? []
          return {
            binding: name,
            requiredCases: cases,
            passedCases: cases.filter((id) => passedCases.has(id)),
            controlPlaneSmokePassed: smokePassed.has(name),
          }
        }
      )
      return {
        target: 'openflare-plane-real-workerd',
        denominator: inventory.denominator,
        inventoryCovered: inventory.covered,
        inventoryBlocked: inventory.blocked,
        inventoryUnverified: inventory.unverified,
        actualPassedBindings: new Set([
          ...rows
            .filter((row) => row.passedCases.length > 0 || row.controlPlaneSmokePassed)
            .map((row) => row.binding),
        ]).size,
        rows,
        controlPlaneSmoke: {
          totals: {
            lanes: smokeResults.length,
            passed: smokeResults.filter((result) => result.status === 'passed').length,
            failed: smokeResults.filter((result) => result.status !== 'passed').length,
          },
          results: smokeResults,
          reports: smokeReports.map((report, index) => ({
            file: smokeFiles[index],
            generatedAt: report.generatedAt,
            provenance: report.provenance,
          })),
        },
        evidenceReports: reports.map((report) => ({
          generatedAt: report.generatedAt,
          totals: report.totals,
          provenance: report.provenance ?? null,
        })),
      }
    })()
  : { error: `missing ${runtimeInventoryFile}` }

const observedFields = metricFields.filter(
  (field) =>
    field.status === 'covered-observation' &&
    observedMetricEvidence.has(
      metricEvidenceKey(
        field.coveredBy,
        Object.keys(metricEndpoints).find((k) => metricEndpoints[k] === field.endpoint),
        field.path
      )
    )
)
const runtimeGapReadbacks = metricFields.filter(
  (field) =>
    field.status === 'runtime-gap' &&
    metricScenarios.some((s) =>
      observedMetricEvidence.has(
        metricEvidenceKey(
          s.id,
          Object.keys(metricEndpoints).find((k) => metricEndpoints[k] === field.endpoint),
          field.path
        )
      )
    )
)
const metrics = {
  target: 'openflare-plane-real-workerd',
  denominator: metricFields.length,
  actualRealEventQueryPassed: metricCovered.length,
  actualObservationReadbackPassed: observedFields.length,
  actualRuntimeGapReadbacksPassed: runtimeGapReadbacks.length,
  runtimeGapReadbacks: runtimeGapReadbacks.map((f) => ({
    endpoint: f.endpoint,
    path: f.path,
    reason: f.reason,
  })),
  actualAnyReadbackPassed: new Set(
    [...metricCovered, ...observedFields].map((f) => JSON.stringify([f.endpoint, f.path]))
  ).size,
  observed: observedFields.map((f) => ({
    endpoint: f.endpoint,
    path: f.path,
    caseId: f.coveredBy,
  })),
  ratio: metricFields.length === 0 ? null : metricCovered.length / metricFields.length,
  covered: metricCovered.map((field) => ({
    endpoint: field.endpoint,
    path: field.path,
    caseId: field.coveredBy,
  })),
  integratedEvidence: exists(integratedFile)
    ? (() => {
        const report = readJson(integratedFile)
        return {
          startedAt: report.startedAt,
          finishedAt: report.finishedAt,
          results: report.results,
          provenance: report.provenance ?? null,
        }
      })()
    : null,
}

const gitRev = (cwd) => {
  try {
    return execFileSync('git', ['-C', cwd, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim()
  } catch {
    return null
  }
}
const report = {
  schemaVersion: 1,
  expectedTarget,
  evidenceErrors,
  generatedAt: new Date().toISOString(),
  revisions: {
    control: process.env.CONTROL_REV ?? gitRev(root),
    runtimeHarness: process.env.RUNTIME_HARNESS_REV ?? gitRev(runtimeRoot),
    pinnedRuntimeSut:
      process.env.OPENFLARE_SUT_REV ??
      fs.readFileSync(path.join(root, 'OPENFLARE_CONTRACT_REV'), 'utf8').trim(),
  },
  supportedBindings: binding,
  publicMetrics: metrics,
}
fs.mkdirSync(path.dirname(outFile), { recursive: true })
fs.writeFileSync(outFile, `${JSON.stringify(report, null, 2)}\n`)
console.log(
  JSON.stringify(
    {
      report: outFile,
      supportedBindings: {
        denominator: binding.denominator,
        actualPassedBindings: binding.actualPassedBindings,
      },
      publicMetrics: {
        denominator: metrics.denominator,
        actualRealEventQueryPassed: metrics.actualRealEventQueryPassed,
        ratio: metrics.ratio,
      },
    },
    null,
    2
  )
)

process.exitCode = evidenceErrors.length > 0 || binding.error ? 1 : 0
