#!/usr/bin/env node
/** Versioned control-plane wire consumer probe. This intentionally uses the
 * same two stages as production: JSON.parse bytes, then the exact Zod schema
 * module from the requested control-plane source revision. */
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

const args = process.argv.slice(2)
function arg(name) {
  const index = args.indexOf(`--${name}`)
  if (index < 0 || !args[index + 1]) throw new Error(`--${name} required`)
  return args[index + 1]
}
const repo = path.resolve(arg('repo'))
const schemaName = arg('schema')
const fixture = path.resolve(arg('fixture'))
const raw = readFileSync(fixture)
let jsonParse
let value
try {
  value = JSON.parse(raw.toString('utf8'))
  jsonParse = { ok: true }
} catch (error) {
  jsonParse = { ok: false, error: error instanceof Error ? error.message : String(error) }
}
let schemaLoad
let schemaParse = null
if (jsonParse.ok) {
  const file =
    schemaName === 'ack'
      ? 'packages/control/src/cellContract.ts'
      : schemaName === 'cell-report'
        ? 'apps/plane/src/cellReport.ts'
        : null
  if (!file) throw new Error(`unknown schema ${schemaName}`)
  try {
    const module = await import(pathToFileURL(path.join(repo, file)).href)
    const schema =
      schemaName === 'ack'
        ? (module.ofDesiredAckSchema ?? module.vrtDesiredAckSchema)
        : module.cellReportSchema
    if (!schema) throw new Error(`schema export missing in ${file}`)
    schemaLoad = { ok: true, file }
    const parsed = schema.safeParse(value)
    schemaParse = parsed.success
      ? { ok: true }
      : {
          ok: false,
          issues: parsed.error.issues.slice(0, 8).map((issue) => ({
            code: issue.code,
            path: issue.path.join('.'),
            message: issue.message,
          })),
        }
  } catch (error) {
    schemaLoad = { ok: false, error: error instanceof Error ? error.message : String(error) }
  }
}
console.log(
  JSON.stringify({ schema: schemaName, fixture, repo, jsonParse, schemaLoad, schemaParse }, null, 2)
)
if (!jsonParse.ok || !schemaLoad?.ok || !schemaParse?.ok) process.exit(1)
