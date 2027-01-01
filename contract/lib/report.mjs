import { readFileSync, writeFileSync, mkdirSync } from 'node:fs'
import path from 'node:path'

export function validateReport(plan, report, options = {}) {
  const required = new Set(
    plan.cases
      .filter((testCase) => testCase.status === 'supported')
      .filter((testCase) => !options.layer || testCase.layer === options.layer)
      .map((testCase) => testCase.id)
  )
  const rows = new Map((report.results ?? []).map((result) => [result.caseId, result]))
  const missing = [...required].filter((id) => !rows.has(id))
  const skipped = [...required].filter((id) => rows.get(id)?.status === 'skipped')
  const failed = [...required].filter((id) => rows.get(id)?.status === 'failed')
  const unknown = [...rows.keys()].filter((id) => !required.has(id))
  return {
    ok: missing.length === 0 && skipped.length === 0 && failed.length === 0 && unknown.length === 0,
    required: required.size,
    passed: [...required].filter((id) => rows.get(id)?.status === 'passed').length,
    missing,
    skipped,
    failed,
    unknown,
  }
}

export function writeReport(file, report) {
  mkdirSync(path.dirname(file), { recursive: true })
  writeFileSync(file, `${JSON.stringify(report, null, 2)}\n`)
}

export function readReport(file) {
  return JSON.parse(readFileSync(file, 'utf8'))
}
