import fs from 'node:fs'
import path from 'node:path'
import { execFileSync } from 'node:child_process'

export const SURFACE_BASELINE_FILE = 'contract/legacy-baseline.v1.json'

const bindingTypeByEntry = {
  queue: 'QUEUE',
  vectorize: 'VECTORIZE',
  service: 'SERVICE',
  mtlsCertificate: 'MTLS_CERTIFICATE',
}

export function loadSurface(root) {
  return JSON.parse(fs.readFileSync(path.join(root, 'contract/generated/surface.json'), 'utf8'))
}

export function loadBaseline(root) {
  const file = path.join(root, SURFACE_BASELINE_FILE)
  if (!fs.existsSync(file)) return null
  return JSON.parse(fs.readFileSync(file, 'utf8'))
}

export function coverageFromMatrix(matrix) {
  const apiRoutes = new Set()
  const bindingVariants = new Set()
  const bindingFields = new Set()
  const operationFields = new Map()
  const addOperationField = (operationKey, io, fieldPath) => {
    if (!operationFields.has(operationKey)) {
      operationFields.set(operationKey, { body: new Set(), query: new Set(), response: new Set() })
    }
    operationFields.get(operationKey)[io].add(fieldPath)
  }
  const operationById = new Map()
  for (const operation of matrix.operations ?? []) {
    const key = `${operation.method} ${operation.path}`
    apiRoutes.add(key)
    operationById.set(operation.id, { operation, key })
  }
  const entriesById = new Map()
  for (const definition of matrix.definitions ?? []) {
    for (const entry of definition.entries ?? []) entriesById.set(entry.id, entry)
  }
  for (const entry of entriesById.values()) {
    if (entry.adapter === 'bindingRecord') {
      const family = entry.id.split('.')[1]
      const type = bindingTypeByEntry[family]
      if (type) {
        bindingVariants.add(type)
        bindingFields.add(`${type}.${entry.path}`)
      }
    }
    if (entry.operation && operationById.has(entry.operation)) {
      addOperationField(operationById.get(entry.operation).key, 'body', entry.path)
    }
  }
  for (const definition of matrix.definitions ?? []) {
    for (const coverage of definition.inputCoverage ?? []) {
      const key = `${coverage.method} ${coverage.path}`
      apiRoutes.add(key)
      for (const field of coverage.fields) addOperationField(key, coverage.io, field)
    }
    for (const responseCoverage of definition.responseCoverage ?? []) {
      const key = `${responseCoverage.method} ${responseCoverage.path}`
      apiRoutes.add(key)
      for (const fieldPath of responseCoverage.fields ?? []) {
        addOperationField(key, 'response', fieldPath)
      }
    }
    for (const model of definition.pairwiseModels ?? []) {
      if (model.adapter === 'queueMessageInput') {
        const key = 'POST /api/v1/cells/{cellId}/queues/{queueId}/messages'
        apiRoutes.add(key)
        for (const parameter of model.parameters ?? []) {
          if (parameter.id === 'contentType')
            addOperationField(key, 'body', 'messages[].contentType')
          if (parameter.id === 'encoding') addOperationField(key, 'body', 'messages[].encoding')
          if (parameter.id === 'bodyKind') addOperationField(key, 'body', 'messages[].body')
        }
      }
    }
  }
  return { apiRoutes, bindingVariants, bindingFields, operationFields }
}

function setFrom(value) {
  return new Set(value ?? [])
}

function baselineFieldsForOperation(baseline, key, io) {
  return setFrom(baseline?.operationFields?.[key]?.[io])
}

function compareNamedItems({ actual, covered, legacy, label, errors, staleLabel = undefined }) {
  for (const item of actual) {
    if (!covered.has(item) && !legacy.has(item)) errors.push(`${label} is unaccounted: ${item}`)
  }
  for (const item of legacy) {
    if (!actual.has(item) && !covered.has(item)) {
      errors.push(`${staleLabel ?? label} baseline entry is stale and must be removed: ${item}`)
    }
  }
}

export function compareSurface(matrix, surface, baseline) {
  const errors = []
  const warnings = []
  if (!baseline) {
    errors.push(
      `${SURFACE_BASELINE_FILE} is missing; create the explicit shrink-only legacy baseline`
    )
    return { errors, warnings, covered: coverageFromMatrix(matrix) }
  }
  if (baseline.schemaVersion !== 1 || baseline.policy !== 'shrink-only') {
    errors.push(`${SURFACE_BASELINE_FILE} must declare schemaVersion=1 and policy=shrink-only`)
  }
  const covered = coverageFromMatrix(matrix)

  const actualRoutes = new Set(surface.routes.map((route) => `${route.method} ${route.path}`))
  compareNamedItems({
    actual: actualRoutes,
    covered: covered.apiRoutes,
    legacy: setFrom(baseline.apiRoutes),
    label: 'API route',
    errors,
  })

  const baselineBindings = baseline.bindingVariants ?? {}
  for (const binding of surface.bindings) {
    const variantCovered = covered.bindingVariants.has(binding.type)
    const legacyFields = setFrom(baselineBindings[binding.type]?.fields)
    const variantLegacy = baselineBindings[binding.type]?.present === true
    if (!variantCovered && !variantLegacy) {
      errors.push(`binding variant is unaccounted: ${binding.type}`)
    }
    for (const field of binding.fields) {
      const id = `${binding.type}.${field.path}`
      if (!covered.bindingFields.has(id) && !legacyFields.has(field.path)) {
        errors.push(`binding field is unaccounted: ${id}`)
      }
    }
    for (const fieldPath of legacyFields) {
      if (
        !binding.fields.some((field) => field.path === fieldPath) &&
        !covered.bindingFields.has(`${binding.type}.${fieldPath}`)
      ) {
        errors.push(
          `binding baseline field is stale and must be removed: ${binding.type}.${fieldPath}`
        )
      }
    }
  }
  const actualBindingTypes = new Set(surface.bindings.map((binding) => binding.type))
  for (const type of Object.keys(baselineBindings)) {
    if (!actualBindingTypes.has(type) && !covered.bindingVariants.has(type)) {
      errors.push(`binding baseline variant is stale and must be removed: ${type}`)
    }
  }

  for (const operation of surface.operations) {
    const key = operation.key
    for (const io of ['body', 'query', 'response']) {
      const actual = new Set((operation[`${io}Fields`] ?? []).map((field) => field.path))
      const coveredFields = covered.operationFields.get(key)?.[io] ?? new Set()
      const legacy = baselineFieldsForOperation(baseline, key, io)
      compareNamedItems({
        actual,
        covered: coveredFields,
        legacy,
        label: `${io} schema field of ${key}`,
        staleLabel: `${io} schema field of ${key}`,
        errors,
      })
    }
  }
  const actualOperationKeys = new Set(surface.operations.map((operation) => operation.key))
  for (const [key, buckets] of Object.entries(baseline.operationFields ?? {})) {
    if (!actualOperationKeys.has(key)) {
      const coveredRoute = covered.apiRoutes.has(key)
      if (!coveredRoute) {
        errors.push(`operation-field baseline key is stale and must be removed: ${key}`)
      }
      continue
    }
    const actual = surface.operations.find((operation) => operation.key === key)
    for (const io of ['body', 'query', 'response']) {
      const actualPaths = new Set((actual[`${io}Fields`] ?? []).map((field) => field.path))
      const coveredPaths = covered.operationFields.get(key)?.[io] ?? new Set()
      for (const fieldPath of buckets?.[io] ?? []) {
        if (!actualPaths.has(fieldPath) && !coveredPaths.has(fieldPath)) {
          errors.push(`${io} baseline field is stale and must be removed: ${key}.${fieldPath}`)
        }
      }
    }
  }
  return { errors, warnings, covered }
}

export function previousBaselineFromGit(root) {
  try {
    const text = execFileSync('git', ['show', `HEAD:${SURFACE_BASELINE_FILE}`], {
      cwd: root,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    })
    return JSON.parse(text)
  } catch {
    return null
  }
}

function flattenBaseline(baseline) {
  const ids = new Set()
  if (!baseline) return ids
  for (const route of baseline.apiRoutes ?? []) ids.add(`route:${route}`)
  for (const [type, row] of Object.entries(baseline.bindingVariants ?? {})) {
    ids.add(`binding:${type}`)
    for (const field of row.fields ?? []) ids.add(`binding:${type}.${field}`)
  }
  for (const [key, buckets] of Object.entries(baseline.operationFields ?? {})) {
    for (const io of ['body', 'query', 'response']) {
      for (const field of buckets?.[io] ?? []) ids.add(`operation:${key}:${io}:${field}`)
    }
  }
  for (const [key, fields] of Object.entries(baseline.metricFields ?? {})) {
    for (const field of fields ?? []) ids.add(`metric:${key}:${field}`)
  }
  return ids
}

export function validateBaselineShrinkOnly(root, baseline) {
  const previous = previousBaselineFromGit(root)
  if (!previous) return []
  const before = flattenBaseline(previous)
  const after = flattenBaseline(baseline)
  return [...after]
    .filter((id) => !before.has(id))
    .map(
      (id) =>
        `legacy baseline may only shrink; new baseline obligation requires a contract definition instead: ${id}`
    )
}
