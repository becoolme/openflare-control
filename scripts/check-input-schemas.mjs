#!/usr/bin/env node
/** Gate named request input schemas (*Input, *Body, *Patch) on strictness. */
import { readFileSync } from 'node:fs'
import path from 'node:path'
import {
  INPUT_SCHEMA_BASELINE,
  scanInputSchemas,
  summarizeInputSchemas,
  validateInputSchemaBaseline,
} from './lib/input-schemas.mjs'

function parseArgs(argv) {
  let root = process.cwd()
  for (let index = 0; index < argv.length; index++) {
    if (argv[index] === '--root' && argv[index + 1]) {
      root = path.resolve(argv[index + 1])
      index++
    }
  }
  return { root }
}

const { root } = parseArgs(process.argv.slice(2))
const scanned = scanInputSchemas(root)
let baseline = null
let baselineError = null
try {
  baseline = JSON.parse(readFileSync(path.join(root, INPUT_SCHEMA_BASELINE), 'utf8'))
} catch (error) {
  baselineError = `cannot read ${INPUT_SCHEMA_BASELINE}: ${error.message}`
}
const errors = baselineError
  ? [baselineError]
  : validateInputSchemaBaseline(baseline, scanned.findings)
const report = {
  ok: errors.length === 0,
  ...summarizeInputSchemas(scanned.findings),
  sourcesScanned: scanned.filesScanned,
  baseline: INPUT_SCHEMA_BASELINE,
  errors,
}
console.log(JSON.stringify(report, null, 2))
if (errors.length > 0) process.exit(1)
