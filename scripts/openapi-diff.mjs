#!/usr/bin/env node
// Breaking-change gate for docs/openapi.json.
//
//   node scripts/openapi-diff.mjs <base.json> [head.json]
//   node scripts/openapi-diff.mjs --base-ref origin/main [head.json]
//
// Compares the management API spec at a base (a file, or the committed
// docs/openapi.json at a git ref) with the head spec (default:
// docs/openapi.json) and exits 1 when a client written against the base would
// break:
//
//   - an operation (path + method) or one of its 2xx responses was removed
//   - a response field was removed, or stopped being required (recursively)
//   - a request body, request field or parameter became required
//   - a request field was dropped from a schema that rejects unknown fields
//
// Additions (new operations, optional request fields, new response fields)
// are fine. A base without a spec (the first PR that adds it) is skipped.
// An intentional break is shipped by labelling the PR `api-breaking`, which
// makes CI skip this step.

import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const SPEC_PATH = 'docs/openapi.json'
const METHODS = ['get', 'put', 'post', 'delete', 'patch', 'head', 'options', 'trace']
const MAX_DEPTH = 24

/** Follow local `#/...` refs (components.schemas, components.responses, ...). */
export function resolve(doc, node) {
  let current = node
  for (let hops = 0; current && typeof current === 'object' && current.$ref; hops += 1) {
    if (hops > 32) throw new Error(`openapi-diff: $ref cycle at ${node.$ref}`)
    const ref = current.$ref
    if (!ref.startsWith('#/')) throw new Error(`openapi-diff: unsupported $ref ${ref}`)
    current = ref
      .slice(2)
      .split('/')
      .map((part) => part.replace(/~1/g, '/').replace(/~0/g, '~'))
      .reduce((acc, key) => (acc == null ? undefined : acc[key]), doc)
    if (current === undefined) throw new Error(`openapi-diff: dangling $ref ${ref}`)
  }
  return current ?? {}
}

/** Branches a value may match: the schema itself plus allOf/anyOf/oneOf members. */
function branches(doc, schema) {
  const out = []
  const visit = (node, depth) => {
    const s = resolve(doc, node)
    if (depth > MAX_DEPTH) return
    out.push(s)
    for (const key of ['allOf', 'anyOf', 'oneOf'])
      for (const member of s[key] ?? []) visit(member, depth + 1)
  }
  visit(schema, 0)
  return out
}

function propertiesOf(doc, schema) {
  const properties = {}
  for (const branch of branches(doc, schema))
    for (const [name, value] of Object.entries(branch.properties ?? {})) properties[name] ??= value
  return properties
}

/** Required names: union over the schema and its allOf members only. */
function requiredOf(doc, schema) {
  const required = new Set()
  const visit = (node, depth) => {
    const s = resolve(doc, node)
    if (depth > MAX_DEPTH) return
    for (const name of s.required ?? []) required.add(name)
    for (const member of s.allOf ?? []) visit(member, depth + 1)
  }
  visit(schema, 0)
  return required
}

function rejectsUnknown(doc, schema) {
  return branches(doc, schema).some(
    (s) => s.additionalProperties === false || s.unevaluatedProperties === false
  )
}

function itemsOf(doc, schema) {
  for (const branch of branches(doc, schema)) if (branch.items) return branch.items
  return undefined
}

function compareResponseSchema(doc, base, head, where, out, depth = 0) {
  if (depth > MAX_DEPTH || !base || !head) return
  const baseProps = propertiesOf(doc.base, base)
  const headProps = propertiesOf(doc.head, head)
  const baseRequired = requiredOf(doc.base, base)
  const headRequired = requiredOf(doc.head, head)
  for (const [name, baseProp] of Object.entries(baseProps)) {
    const at = `${where}.${name}`
    if (!(name in headProps)) {
      out.push(`response field removed: ${at}`)
      continue
    }
    if (baseRequired.has(name) && !headRequired.has(name))
      out.push(`response field no longer required: ${at}`)
    compareResponseSchema(doc, baseProp, headProps[name], at, out, depth + 1)
  }
  const baseItems = itemsOf(doc.base, base)
  const headItems = itemsOf(doc.head, head)
  if (baseItems && headItems)
    compareResponseSchema(doc, baseItems, headItems, `${where}[]`, out, depth + 1)
}

function compareRequestSchema(doc, base, head, where, out, depth = 0) {
  if (depth > MAX_DEPTH || !base || !head) return
  const baseProps = propertiesOf(doc.base, base)
  const headProps = propertiesOf(doc.head, head)
  const baseRequired = requiredOf(doc.base, base)
  for (const name of requiredOf(doc.head, head))
    if (!baseRequired.has(name)) out.push(`request field newly required: ${where}.${name}`)
  if (rejectsUnknown(doc.head, head))
    for (const name of Object.keys(baseProps))
      if (!(name in headProps)) out.push(`request field removed: ${where}.${name}`)
  for (const [name, headProp] of Object.entries(headProps))
    if (name in baseProps)
      compareRequestSchema(doc, baseProps[name], headProp, `${where}.${name}`, out, depth + 1)
  const baseItems = itemsOf(doc.base, base)
  const headItems = itemsOf(doc.head, head)
  if (baseItems && headItems)
    compareRequestSchema(doc, baseItems, headItems, `${where}[]`, out, depth + 1)
}

const jsonSchema = (doc, holder) => {
  const resolved = resolve(doc, holder)
  return resolved?.content?.['application/json']?.schema
}

function operations(spec) {
  const ops = new Map()
  for (const [path, item] of Object.entries(spec.paths ?? {}))
    for (const method of METHODS)
      if (item?.[method])
        ops.set(`${method.toUpperCase()} ${path}`, { path, item, op: item[method] })
  return ops
}

function parameters(spec, entry) {
  const out = new Map()
  for (const p of [...(entry.item.parameters ?? []), ...(entry.op.parameters ?? [])]) {
    const param = resolve(spec, p)
    out.set(`${param.in}:${param.name}`, param)
  }
  return out
}

/**
 * Diff two OpenAPI documents. Returns `breaking` (each a human-readable
 * finding) and `added` operation keys.
 */
export function diffOpenApi(base, head) {
  const doc = { base, head }
  const breaking = []
  const baseOps = operations(base)
  const headOps = operations(head)
  const added = [...headOps.keys()].filter((key) => !baseOps.has(key)).sort()

  for (const [key, baseEntry] of baseOps) {
    const headEntry = headOps.get(key)
    if (!headEntry) {
      breaking.push(`operation removed: ${key}`)
      continue
    }
    const findings = []

    // Responses: every documented 2xx must survive with its fields.
    for (const [status, baseResponse] of Object.entries(baseEntry.op.responses ?? {})) {
      if (!/^2(\d\d|XX)$/.test(status)) continue
      const headResponse = headEntry.op.responses?.[status]
      if (!headResponse) {
        findings.push(`response ${status} removed`)
        continue
      }
      compareResponseSchema(
        doc,
        jsonSchema(base, baseResponse),
        jsonSchema(head, headResponse),
        `response ${status}`,
        findings
      )
    }

    // Parameters: nothing optional (or absent) may become required.
    const baseParams = parameters(base, baseEntry)
    for (const [id, param] of parameters(head, headEntry))
      if (param.required && !baseParams.get(id)?.required)
        findings.push(`parameter newly required: ${id}`)

    // Request body.
    const baseBody = baseEntry.op.requestBody ? resolve(base, baseEntry.op.requestBody) : undefined
    const headBody = headEntry.op.requestBody ? resolve(head, headEntry.op.requestBody) : undefined
    if (headBody?.required && !baseBody?.required) findings.push('request body newly required')
    // A body the base did not take at all is new surface; only an existing
    // body can grow new obligations.
    if (baseBody && headBody)
      compareRequestSchema(
        doc,
        jsonSchema(base, baseBody),
        jsonSchema(head, headBody),
        'request',
        findings
      )

    for (const finding of findings) breaking.push(`${key}: ${finding}`)
  }
  return { breaking, added }
}

function readSpecAtRef(ref) {
  try {
    return execFileSync('git', ['show', `${ref}:${SPEC_PATH}`], {
      cwd: ROOT,
      encoding: 'utf8',
      maxBuffer: 64 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'ignore'],
    })
  } catch {
    return undefined
  }
}

export function main(argv) {
  const args = [...argv]
  let baseText
  let baseLabel
  const refAt = args.indexOf('--base-ref')
  if (refAt !== -1) {
    const ref = args[refAt + 1]
    if (!ref) throw new Error('openapi-diff: --base-ref needs a git ref')
    args.splice(refAt, 2)
    baseText = readSpecAtRef(ref)
    baseLabel = `${ref}:${SPEC_PATH}`
    if (baseText === undefined) {
      console.log(`openapi-diff: no ${SPEC_PATH} at ${ref}; nothing to compare`)
      return 0
    }
  } else {
    const basePath = args.shift()
    if (!basePath) {
      console.error('usage: openapi-diff.mjs (<base.json> | --base-ref <ref>) [head.json]')
      return 2
    }
    baseText = readFileSync(basePath, 'utf8')
    baseLabel = basePath
  }
  const headPath = args.shift() ?? join(ROOT, SPEC_PATH)
  const { breaking, added } = diffOpenApi(
    JSON.parse(baseText),
    JSON.parse(readFileSync(headPath, 'utf8'))
  )
  if (added.length) console.log(`openapi-diff: ${added.length} operation(s) added`)
  if (!breaking.length) {
    console.log(`openapi-diff: no breaking changes against ${baseLabel}`)
    return 0
  }
  console.error(`openapi-diff: ${breaking.length} breaking change(s) against ${baseLabel}:`)
  for (const finding of breaking) console.error(`  - ${finding}`)
  console.error(
    'openapi-diff: restore compatibility, or label the PR `api-breaking` if the break is intended'
  )
  return 1
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1])
  process.exitCode = main(process.argv.slice(2))
