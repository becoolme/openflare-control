import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { executeStructuralCase, type MatrixCase } from './adapters.js'

interface Plan {
  cases: Array<MatrixCase & { status?: string; owner?: string }>
}

interface MatrixHashModule {
  sha256(value: unknown): string
}

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..')
const plan = JSON.parse(
  readFileSync(path.join(root, 'contract/generated/plan.json'), 'utf8')
) as Plan
const matrixModule = (await import(
  pathToFileURL(path.join(root, 'contract/lib/matrix.mjs')).href
)) as MatrixHashModule
const planDigest = matrixModule.sha256(plan)
const selected = new Set(process.argv.slice(2).filter((arg) => !arg.startsWith('--')))
const cases = plan.cases.filter(
  (testCase) => testCase.layer === 'structure' && (selected.size === 0 || selected.has(testCase.id))
)
if (cases.length === 0) {
  console.error('no structural contract matrix cases selected')
  process.exit(2)
}
const startedAt = new Date().toISOString()
const results = cases.map((testCase) => {
  const result = executeStructuralCase(testCase)
  return {
    caseId: testCase.id,
    status: result.status,
    contractStatus: testCase.status ?? 'supported',
    owner: testCase.owner ?? null,
    detail: result.detail,
  }
})
const failed = results.filter((result) => result.status === 'failed')
const report = {
  schemaVersion: 1,
  layer: 'structure',
  planDigest,
  startedAt,
  finishedAt: new Date().toISOString(),
  results,
}
const output =
  process.env.CONTRACT_MATRIX_REPORT ?? path.join(root, 'contract/reports/structure-report.json')
mkdirSync(path.dirname(output), { recursive: true })
writeFileSync(output, `${JSON.stringify(report, null, 2)}\n`)
console.log(
  `replayed ${results.length} structural cases: ${results.length - failed.length} passed, ${failed.length} failed; report ${output}`
)
if (failed.length > 0) process.exit(1)
