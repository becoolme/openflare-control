import { createHash } from 'node:crypto'
import { readdirSync, readFileSync } from 'node:fs'
import { generateDerivedZodCases } from './derivedParser.mjs'
import path from 'node:path'

export const MATRIX_SCHEMA_VERSION = 1

export function stableStringify(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`
  return `{${Object.keys(value)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${stableStringify(value[key])}`)
    .join(',')}}`
}

export function sha256(value) {
  return createHash('sha256').update(stableStringify(value)).digest('hex')
}

function stableStringifyPretty(value, space = 2) {
  const indent = (level) => ' '.repeat(level * space)
  const render = (item, level, path = []) => {
    if (item === null || typeof item !== 'object') return JSON.stringify(item)
    if (Array.isArray(item)) {
      if (item.length === 0) return '[]'
      const oneLineEntries = path.length === 1 && path[0] === 'cases'
      return `[\n${item
        .map((entry) => {
          const rendered = oneLineEntries ? stableStringify(entry) : render(entry, level + 1, path)
          return `${indent(level + 1)}${rendered}`
        })
        .join(',\n')}\n${indent(level)}]`
    }
    const keys = Object.keys(item).sort()
    if (keys.length === 0) return '{}'
    return `{\n${keys
      .map(
        (key) =>
          `${indent(level + 1)}${JSON.stringify(key)}: ${render(item[key], level + 1, [...path, key])}`
      )
      .join(',\n')}\n${indent(level)}}`
  }
  return render(value, 0)
}

export function stripMatrixDigests(matrix) {
  const plan = { ...matrix }
  delete plan.definitionsDigest
  delete plan.planDigest
  return plan
}

export function loadDefinitions(root = process.cwd()) {
  const dir = path.join(root, 'contract/definitions')
  let files
  try {
    files = readdirSync(dir)
      .filter((file) => file.endsWith('.json'))
      .sort()
  } catch (error) {
    throw new Error(`contract definitions directory is unreadable: ${dir}: ${error.message}`, {
      cause: error,
    })
  }
  if (files.length === 0) throw new Error(`no contract definitions found in ${dir}`)
  const definitions = files.map((file) => {
    const raw = JSON.parse(readFileSync(path.join(dir, file), 'utf8'))
    return { ...raw, file }
  })
  validateDefinitions(definitions)
  return definitions
}

export function validateDefinitions(definitions) {
  const ids = new Set()
  const domains = new Map()
  for (const definition of definitions) {
    if (definition.schemaVersion !== MATRIX_SCHEMA_VERSION) {
      throw new Error(`${definition.file}: unsupported schemaVersion`)
    }
    if (!definition.id || !definition.owner)
      throw new Error(`${definition.file}: id/owner required`)
    if (!ids.add(definition.id)) throw new Error(`duplicate definition id ${definition.id}`)
    for (const [id, domain] of Object.entries(definition.domains ?? {})) {
      if (id !== domain.id) throw new Error(`${definition.file}: domain key/id mismatch for ${id}`)
      if (domains.has(id)) throw new Error(`duplicate domain id ${id}`)
      if (!domain.basis?.kind) throw new Error(`${id}: machine-readable basis required`)
      domains.set(id, domain)
    }
  }
  const entries = definitions.flatMap((definition) => definition.entries ?? [])
  const entryIds = new Set()
  for (const entry of entries) {
    if (!entry.id || !entry.adapter || !entry.domain || !entry.path) {
      throw new Error(`field entry is missing id/adapter/domain/path: ${stableStringify(entry)}`)
    }
    if (entryIds.has(entry.id)) throw new Error(`duplicate entry id ${entry.id}`)
    entryIds.add(entry.id)
    if (!domains.get(entry.domain)) throw new Error(`${entry.id}: unknown domain ${entry.domain}`)
    if (!entry.basis?.kind) throw new Error(`${entry.id}: machine-readable basis required`)
    if (!entry.owner) throw new Error(`${entry.id}: owner required`)
  }
  for (const definition of definitions) {
    for (const operation of definition.operations ?? []) {
      if (!operation.id || !operation.method || !operation.path || !operation.basis?.kind) {
        throw new Error(`operation is missing id/method/path/basis: ${stableStringify(operation)}`)
      }
      for (const input of operation.input ?? []) {
        if (!entryIds.has(input)) throw new Error(`${operation.id}: unknown input entry ${input}`)
      }
    }
    for (const coverage of definition.inputCoverage ?? []) {
      if (
        !coverage.operation ||
        !coverage.method ||
        !coverage.path ||
        !['query', 'body'].includes(coverage.io) ||
        !Array.isArray(coverage.fields) ||
        !coverage.fields.length ||
        !coverage.evidence ||
        !coverage.owner ||
        !coverage.basis?.kind
      )
        throw new Error(`input coverage is incomplete: ${stableStringify(coverage)}`)
    }
    for (const fixture of definition.rootUnionFixtures ?? []) {
      if (
        !fixture.operationKey ||
        fixture.deriveBranchFields !== true ||
        !['body', 'query'].includes(fixture.part) ||
        !Array.isArray(fixture.cases) ||
        !fixture.cases.length
      )
        throw new Error(`${definition.id}: invalid root union fixture`)
      const labels = new Set()
      for (const row of fixture.cases) {
        if (
          !row.label ||
          labels.has(row.label) ||
          !Object.hasOwn(row, 'value') ||
          !['accept', 'reject'].includes(row.outcome)
        )
          throw new Error(`${definition.id}: invalid root union case`)
        labels.add(row.label)
      }
    }
    for (const responseCoverage of definition.responseCoverage ?? []) {
      if (
        !responseCoverage.operation ||
        !responseCoverage.method ||
        !responseCoverage.path ||
        !Array.isArray(responseCoverage.fields) ||
        responseCoverage.fields.length === 0 ||
        !responseCoverage.evidence ||
        !responseCoverage.basis?.kind
      ) {
        throw new Error(`response coverage is incomplete: ${stableStringify(responseCoverage)}`)
      }
    }
    for (const model of definition.pairwiseModels ?? []) {
      if (!model.id || !model.adapter || !Array.isArray(model.parameters)) {
        throw new Error(`pairwise model is incomplete: ${stableStringify(model)}`)
      }
      if (!model.basis?.kind) throw new Error(`${model.id}: machine-readable basis required`)
      const parameterIds = new Set(model.parameters.map((parameter) => parameter.id))
      if (parameterIds.size !== model.parameters.length) {
        throw new Error(`${model.id}: duplicate pairwise parameter id`)
      }
      for (const parameter of model.parameters) {
        if (!parameter.id || !Array.isArray(parameter.values) || parameter.values.length < 2) {
          throw new Error(`${model.id}.${parameter.id}: at least two values are required`)
        }
      }
      for (const triple of model.requiredTriples ?? []) {
        for (const [parameter, value] of Object.entries(triple)) {
          const p = model.parameters.find((candidate) => candidate.id === parameter)
          if (!p?.values.includes(value)) {
            throw new Error(`${model.id}: required triple mentions unknown ${parameter}=${value}`)
          }
        }
      }
    }
  }
}

const stringTypeof = (value) => typeof value

function dedupeValues(values) {
  const seen = new Set()
  const out = []
  for (const value of values) {
    const key = stableStringify(value)
    if (!seen.has(key)) {
      seen.add(key)
      out.push(value)
    }
  }
  return out
}

export function domainValues(domain) {
  if (domain.type === 'integer') {
    const values = [
      { label: 'omit', kind: 'omit' },
      { label: 'null', kind: 'null' },
      { label: 'min', kind: 'valid', value: domain.min },
      { label: 'min-plus-one', kind: 'valid', value: domain.min + 1 },
      { label: 'max-minus-one', kind: 'valid', value: domain.max - 1 },
      { label: 'max', kind: 'valid', value: domain.max },
      { label: 'below-min', kind: 'invalid', value: domain.min - 1, reason: 'below-min' },
      { label: 'above-max', kind: 'invalid', value: domain.max + 1, reason: 'above-max' },
      { label: 'fraction', kind: 'invalid', value: domain.min + 0.5, reason: 'non-integer' },
      { label: 'string-min', kind: 'invalid', value: String(domain.min), reason: 'wrong-type' },
    ]
    return dedupeValues(values)
  }
  if (domain.type === 'enum') {
    return dedupeValues([
      { label: 'omit', kind: 'omit' },
      { label: 'null', kind: 'null' },
      ...domain.values.map((value) => ({
        label: `valid-${value}`,
        kind: 'valid',
        value,
      })),
      { label: 'invalid-choice', kind: 'invalid', value: '__invalid__', reason: 'invalid-choice' },
      { label: 'numeric-wrong-type', kind: 'invalid', value: 0, reason: 'wrong-type' },
    ])
  }
  if (domain.type === 'optional-text') {
    return dedupeValues([
      { label: 'omit', kind: 'omit' },
      { label: 'null', kind: 'null' },
      { label: 'valid-empty', kind: 'valid', value: '' },
      { label: 'valid-json-object', kind: 'valid', value: '{"contract":true}' },
      { label: 'valid-plain', kind: 'valid', value: 'plain-text' },
      { label: 'wrong-type', kind: 'invalid', value: 1, reason: 'wrong-type' },
    ])
  }
  if (domain.type === 'service-entrypoint') {
    return dedupeValues([
      { label: 'omit', kind: 'omit' },
      { label: 'null', kind: 'null' },
      { label: 'valid-short', kind: 'valid', value: 'workerEntrypoint' },
      { label: 'valid-max', kind: 'valid', value: 'a'.repeat(64) },
      { label: 'empty', kind: 'invalid', value: '', reason: 'empty' },
      { label: 'hyphen', kind: 'invalid', value: 'worker-entrypoint', reason: 'pattern' },
      { label: 'too-long', kind: 'invalid', value: 'a'.repeat(65), reason: 'too-long' },
      { label: 'wrong-type', kind: 'invalid', value: 1, reason: 'wrong-type' },
    ])
  }
  if (domain.type === 'binding-name') {
    return dedupeValues([
      { label: 'omit', kind: 'omit' },
      { label: 'null', kind: 'null' },
      { label: 'valid-short', kind: 'valid', value: 'A' },
      { label: 'valid-full', kind: 'valid', value: 'MY_BINDING_1' },
      { label: 'empty', kind: 'invalid', value: '', reason: 'empty' },
      { label: 'hyphen', kind: 'invalid', value: 'MY-BINDING', reason: 'pattern' },
      { label: 'leading-digit', kind: 'invalid', value: '1A', reason: 'pattern' },
      { label: 'too-long', kind: 'invalid', value: 'A'.repeat(65), reason: 'too-long' },
      { label: 'wrong-type', kind: 'invalid', value: 1, reason: 'wrong-type' },
    ])
  }
  if (domain.type === 'boolean') {
    return dedupeValues([
      { label: 'omit', kind: 'omit' },
      { label: 'null', kind: 'null' },
      { label: 'valid-true', kind: 'valid', value: true },
      { label: 'valid-false', kind: 'valid', value: false },
      { label: 'wrong-type', kind: 'invalid', value: 1, reason: 'wrong-type' },
    ])
  }
  if (domain.type === 'resource-id26') {
    return dedupeValues([
      { label: 'omit', kind: 'omit' },
      { label: 'null', kind: 'null' },
      { label: 'valid-alpha', kind: 'valid', value: 'a'.repeat(26) },
      { label: 'valid-numeric', kind: 'valid', value: '0'.repeat(26) },
      { label: 'too-short', kind: 'invalid', value: 'a'.repeat(25), reason: 'pattern' },
      { label: 'too-long', kind: 'invalid', value: 'a'.repeat(27), reason: 'pattern' },
      { label: 'uppercase', kind: 'invalid', value: 'A'.repeat(26), reason: 'pattern' },
      { label: 'wrong-type', kind: 'invalid', value: 1, reason: 'wrong-type' },
    ])
  }
  if (domain.type === 'lower-dns62') {
    return dedupeValues([
      { label: 'omit', kind: 'omit' },
      { label: 'null', kind: 'null' },
      { label: 'valid-short', kind: 'valid', value: 'team-a' },
      { label: 'valid-max', kind: 'valid', value: `a${'b'.repeat(61)}c` },
      { label: 'uppercase', kind: 'invalid', value: 'Team-A', reason: 'pattern' },
      { label: 'underscore', kind: 'invalid', value: 'team_a', reason: 'pattern' },
      { label: 'too-long', kind: 'invalid', value: `a${'b'.repeat(63)}`, reason: 'too-long' },
      { label: 'wrong-type', kind: 'invalid', value: 7, reason: 'wrong-type' },
    ])
  }
  throw new Error(`unsupported domain type ${domain.type}`)
}

export function expectationFor(entry, input) {
  if (input.kind === 'omit') {
    return entry.onOmit === 'reject'
      ? { outcome: 'reject' }
      : {
          outcome: 'accept',
          presence: entry.onOmit,
          // A defaulted field omits to its declared default; the replay
          // adapter compares the parsed value against it.
          ...(entry.onOmit === 'default' ? { value: entry.defaultValue } : {}),
        }
  }
  if (input.kind === 'null') {
    return entry.onNull === 'reject'
      ? { outcome: 'reject' }
      : { outcome: 'accept', presence: entry.onNull }
  }
  if (input.kind === 'valid') return { outcome: 'accept', presence: 'value', value: input.value }
  return { outcome: 'reject', reason: input.reason, valueType: stringTypeof(input.value) }
}

function cartesian(parameters) {
  let rows = [{}]
  for (const parameter of parameters) {
    const next = []
    for (const row of rows) {
      for (const value of parameter.values) next.push({ ...row, [parameter.id]: value })
    }
    rows = next
  }
  return rows
}

function pairKey(parameter, value) {
  return `${parameter}=${value}`
}

function rowPairs(row, parameters) {
  const keys = []
  for (let i = 0; i < parameters.length; i++) {
    for (let j = i + 1; j < parameters.length; j++) {
      const a = parameters[i].id
      const b = parameters[j].id
      keys.push(`${a}:${pairKey(a, row[a])}|${b}:${pairKey(b, row[b])}`)
    }
  }
  return keys.sort()
}

export function allPairKeys(parameters) {
  const keys = new Set()
  for (const row of cartesian(parameters))
    for (const key of rowPairs(row, parameters)) keys.add(key)
  return [...keys].sort()
}

export function generatePairwiseCases(model) {
  const rows = cartesian(model.parameters)
  const uncovered = new Set(allPairKeys(model.parameters))
  const selected = []
  const selectedKeys = new Set()
  while (uncovered.size > 0) {
    let best = null
    let bestCovered = []
    for (const row of rows) {
      const covered = rowPairs(row, model.parameters).filter((key) => uncovered.has(key))
      if (
        covered.length > bestCovered.length ||
        (covered.length === bestCovered.length && stableStringify(row) < stableStringify(best))
      ) {
        best = row
        bestCovered = covered
      }
    }
    if (!best || bestCovered.length === 0) throw new Error(`${model.id}: pairwise generation stuck`)
    selected.push(best)
    selectedKeys.add(stableStringify(best))
    for (const key of bestCovered) uncovered.delete(key)
  }
  for (const triple of model.requiredTriples ?? []) {
    const row = rows.find((candidate) =>
      Object.entries(triple).every(([parameter, value]) => candidate[parameter] === value)
    )
    if (!row) throw new Error(`${model.id}: required triple is impossible`)
    if (!selectedKeys.has(stableStringify(row))) {
      selected.push(row)
      selectedKeys.add(stableStringify(row))
    }
  }
  selected.sort((a, b) => stableStringify(a).localeCompare(stableStringify(b)))
  return selected.map((values, index) => ({
    id: `${model.id}.pairwise-${String(index + 1).padStart(3, '0')}`,
    kind: 'pairwise-input',
    layer: model.layer,
    adapter: model.adapter,
    modelId: model.id,
    values,
    expect: queueMessageExpectation(values),
    basis: model.basis,
    owner: model.owner,
  }))
}

export function queueMessageExpectation(values) {
  const encoding = values.encoding === 'omit' ? 'utf8' : values.encoding
  const bodyValid = values.bodyKind === 'base64Valid'
  const contentType = values.contentType === 'omit' ? 'text' : values.contentType
  if (encoding === 'base64' && (contentType !== 'bytes' || !bodyValid)) {
    return { outcome: 'reject' }
  }
  return { outcome: 'accept' }
}

export function verifyPairwiseCoverage(model, cases) {
  const required = new Set(allPairKeys(model.parameters))
  const covered = new Set()
  for (const testCase of cases) {
    for (const key of rowPairs(testCase.values, model.parameters)) covered.add(key)
  }
  const missing = [...required].filter((key) => !covered.has(key))
  const triplesMissing = (model.requiredTriples ?? []).filter(
    (triple) =>
      !cases.some((testCase) =>
        Object.entries(triple).every(([parameter, value]) => testCase.values[parameter] === value)
      )
  )
  return {
    ok: missing.length === 0 && triplesMissing.length === 0,
    requiredPairs: required.size,
    coveredPairs: required.size - missing.length,
    missingPairs: missing,
    triplesMissing,
    caseCount: cases.length,
  }
}

function clone(value) {
  return JSON.parse(JSON.stringify(value))
}

export function generateMatrix(root = process.cwd()) {
  const definitions = loadDefinitions(root)
  const domains = Object.fromEntries(
    definitions.flatMap((definition) => Object.entries(definition.domains ?? {}))
  )
  const fieldCases = []
  for (const definition of definitions) {
    for (const entry of definition.entries ?? []) {
      const domain = domains[entry.domain]
      for (const input of domainValues(domain)) {
        const suffix = input.kind === 'omit' || input.kind === 'null' ? input.kind : input.label
        fieldCases.push({
          id: `${entry.id}.${suffix}`,
          kind: 'field-input',
          layer: entry.layer,
          adapter: entry.adapter,
          entryId: entry.id,
          operationId: entry.operation ?? null,
          path: entry.path,
          domain: clone(domain),
          input: clone(input),
          expect: expectationFor(entry, input),
          basis: entry.basis,
          owner: entry.owner,
          status: entry.status ?? 'supported',
        })
      }
    }
  }
  const pairwise = []
  const pairwiseCases = []
  for (const definition of definitions) {
    for (const model of definition.pairwiseModels ?? []) {
      const cases = generatePairwiseCases(model)
      const verification = verifyPairwiseCoverage(model, cases)
      pairwise.push({ modelId: model.id, adapter: model.adapter, verification })
      pairwiseCases.push(...cases)
    }
  }
  const stateCases = definitions.flatMap((definition) =>
    (definition.stateCases ?? []).map((testCase) => ({
      ...clone(testCase),
      kind: testCase.kind,
      status: testCase.status ?? 'supported',
    }))
  )
  const scenarios = definitions.flatMap((definition) =>
    (definition.scenarios ?? []).map((scenario) => ({
      ...clone(scenario),
      status: scenario.status ?? 'supported',
    }))
  )
  const operations = definitions.flatMap((definition) => clone(definition.operations ?? []))
  const derivedZod = generateDerivedZodCases(root, definitions)
  const cases = [
    ...fieldCases,
    ...pairwiseCases,
    ...stateCases,
    ...scenarios,
    ...derivedZod.cases,
  ].sort((a, b) => a.id.localeCompare(b.id))
  const matrixCore = {
    schemaVersion: MATRIX_SCHEMA_VERSION,
    definitions: definitions.map(({ file, ...definition }) => ({ ...definition, file })),
    operations,
    pairwise,
    derivedParser: {
      zodApprovedSnapshot: 'contract/derived/control-zod-surface-approved.v1.json',
      deferred: derivedZod.deferred,
    },
    cases,
  }
  return {
    ...matrixCore,
    definitionsDigest: sha256(matrixCore.definitions),
    planDigest: sha256(matrixCore),
  }
}

export function renderPlan(matrix) {
  return `${stableStringifyPretty(stripMatrixDigests(matrix))}\n`
}
