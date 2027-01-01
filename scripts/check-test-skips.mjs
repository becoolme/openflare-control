#!/usr/bin/env node
/** J: unconditional test disables are release-gate failures. Conditional
 * environment gates must carry exact owner/environment/reason records in
 * contract/test-gates.v1.json, and stale records fail closed. */
import { readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
const root = process.cwd()
function walk(dir, out = []) {
  if (!path.isAbsolute(dir)) dir = path.join(root, dir)
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const file = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      if (!['node_modules', 'dist', '.git', 'target'].includes(entry.name)) walk(file, out)
    } else if (/\.(ts|tsx|js|mjs|rs)$/.test(entry.name)) out.push(file)
  }
  return out
}
const files = [...walk('apps'), ...walk('packages'), ...walk('scripts')]
const unconditional = []
const gateFiles = new Set()
for (const file of files) {
  const rel = path.relative(root, file)
  const text = readFileSync(file, 'utf8')
  let gated = false
  for (const [lineNo, line] of text.split('\n').entries()) {
    if (/\b(it|test|describe)\.skip\s*\(/.test(line) || /#\[ignore\]/.test(line))
      unconditional.push(`${rel}:${lineNo + 1}`)
    if (/skipIf\s*\(|describe\.skip\b/.test(line) && !/\b(it|test|describe)\.skip\s*\(/.test(line))
      gated = true
  }
  if (gated) gateFiles.add(rel)
}
const registryPath = 'contract/test-gates.v1.json'
const registry = JSON.parse(readFileSync(path.join(root, registryPath), 'utf8'))
const records = new Map((registry.records ?? []).map((row) => [row.file, row]))
const errors = []
for (const file of gateFiles) {
  const row = records.get(file)
  if (!row) errors.push(`conditional gate lacks owner/reason record: ${file}`)
  else if (!row.owner || !row.environment || !row.reason) {
    errors.push(`conditional gate record incomplete: ${file}`)
  }
}
for (const file of records.keys()) {
  if (!gateFiles.has(file)) errors.push(`stale conditional gate record: ${file}`)
}
const report = {
  unconditionalSkips: unconditional.length,
  conditionalGates: gateFiles.size,
  ownerRecords: records.size,
  registry: registryPath,
  errors,
}
console.log(JSON.stringify(report, null, 2))
if (unconditional.length) {
  console.error(`unconditional test skips forbidden:\n${unconditional.join('\n')}`)
  process.exit(1)
}
if (errors.length) {
  console.error(errors.join('\n'))
  process.exit(1)
}
