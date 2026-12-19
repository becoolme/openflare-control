#!/usr/bin/env node
/** Fail when a browser-side Console API construction has no OpenAPI operation. */
import path from 'node:path'
import { scanConsoleApiPaths } from './lib/console-api-paths.mjs'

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
const report = scanConsoleApiPaths(root)
console.log(
  JSON.stringify(
    {
      ok: report.ok,
      filesScanned: report.filesScanned,
      references: report.referenceCount,
      errors: report.errors,
    },
    null,
    2
  )
)
if (!report.ok) process.exit(1)
