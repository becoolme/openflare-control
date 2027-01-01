#!/usr/bin/env node
/** Gate new OF_* literals behind the reviewed registry in contract/error-codes.v1.json. */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import {
  ERROR_CODES_FILE,
  generateErrorCodeRegistry,
  scanErrorCodes,
  summarizeErrorCodes,
  validateErrorCodeRegistry,
} from '../contract/lib/error-codes.mjs'

const root = process.cwd()
const registryPath = path.join(root, ERROR_CODES_FILE)
const discovered = scanErrorCodes(root)

if (process.argv.includes('--init')) {
  if (existsSync(registryPath)) {
    console.error(`${ERROR_CODES_FILE} already exists; register new codes by editing it explicitly`)
    process.exit(1)
  }
  mkdirSync(path.dirname(registryPath), { recursive: true })
  const registry = generateErrorCodeRegistry(discovered.codes)
  writeFileSync(registryPath, `${JSON.stringify(registry, null, 2)}\n`)
  console.log(`wrote ${ERROR_CODES_FILE} with ${discovered.codes.length} codes`)
  process.exit(0)
}

let registry = null
if (!existsSync(registryPath)) {
  console.error(
    `${ERROR_CODES_FILE} missing; run node scripts/check-error-codes.mjs --init and review it`
  )
  process.exit(1)
}
try {
  registry = JSON.parse(readFileSync(registryPath, 'utf8'))
} catch (error) {
  console.error(`invalid ${ERROR_CODES_FILE}: ${error.message}`)
  process.exit(1)
}
const { errors, warnings } = validateErrorCodeRegistry(registry, discovered.codes)
const summary = summarizeErrorCodes(registry, discovered)
const report = {
  ok: errors.length === 0,
  ...summary,
  sourcesScanned: discovered.filesScanned,
  warnings,
  errors,
}
console.log(JSON.stringify(report, null, 2))
if (errors.length > 0) process.exit(1)
