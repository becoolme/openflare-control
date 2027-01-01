/**
 * Surface-gap decision audit. This is deliberately a reviewed decision
 * baseline, not a heuristic console-reference scanner: dynamic route builders
 * make a sound static consumer proof impossible, so every audited gap carries
 * exact evidence that a reviewer can inspect.
 */

export const SURFACE_GAP_BASELINE = 'contract/surface-gap-baseline.v1.json'

const ROUTE_KIND = 'orphan-route'
const RESOURCE_KIND = 'empty-resource'
const DECISIONS = new Set([
  'consumer',
  'removed',
  'intentional',
  'legacy-alias',
  'non-console-consumer',
  'gap',
])
const BASELINE_DECISIONS = new Set(['intentional', 'legacy-alias', 'non-console-consumer'])
const ENTRY_KEYS = new Set([
  'kind',
  'operation',
  'resource',
  'decision',
  'client',
  'reason',
  'evidence',
])

const sorted = (values) => [...values].sort((a, b) => a.localeCompare(b))
const entryId = (entry) =>
  entry?.kind === ROUTE_KIND
    ? `${ROUTE_KIND}:${entry.operation}`
    : entry?.kind === RESOURCE_KIND
      ? `${RESOURCE_KIND}:${entry.resource}`
      : `${entry?.kind ?? 'unknown'}:`

function validateEvidence(entry, context, errors, { documentation }) {
  if (!Array.isArray(entry.evidence) || entry.evidence.length === 0) {
    errors.push(`${entryId(entry)}: evidence is required`)
    return
  }
  for (const [index, evidence] of entry.evidence.entries()) {
    const label = `${entryId(entry)} evidence ${index + 1}`
    if (!evidence || typeof evidence !== 'object' || Array.isArray(evidence)) {
      errors.push(`${label}: evidence must be an object`)
      continue
    }
    if (Object.keys(evidence).some((key) => key !== 'file' && key !== 'text')) {
      errors.push(`${label}: unsupported evidence property`)
    }
    if (
      typeof evidence.file !== 'string' ||
      evidence.file.startsWith('/') ||
      evidence.file.includes('..')
    ) {
      errors.push(`${label}: file must be a repository-relative path`)
      continue
    }
    if (documentation && !evidence.file.startsWith('docs/')) {
      errors.push(`${label}: intentional API-only evidence must be documentation`)
    }
    if (typeof evidence.text !== 'string' || evidence.text.length < 8) {
      errors.push(`${label}: text must be an exact evidence snippet`)
      continue
    }
    const content = context.fileText(evidence.file)
    if (content === null) errors.push(`${label}: missing file ${evidence.file}`)
    else if (!content.includes(evidence.text)) {
      errors.push(`${label}: exact evidence snippet not found in ${evidence.file}`)
    }
  }
}

function validateOrphanRoute(entry, context, errors) {
  if (typeof entry.operation !== 'string' || !/^[A-Z]+ \/api\/\S+$/.test(entry.operation)) {
    errors.push(`${entryId(entry)}: operation must be "METHOD /api/path"`)
    return
  }
  if (entry.resource !== undefined)
    errors.push(`${entryId(entry)}: route entry cannot name a resource`)
  const exists = context.routeKeys.has(entry.operation)
  const owned = context.catalogApiKeys.has(entry.operation)
  if (entry.decision === 'removed') {
    if (exists) errors.push(`${entryId(entry)}: removed route still exists in the surface`)
    if (owned) errors.push(`${entryId(entry)}: removed route still has resource-catalog ownership`)
    return
  }
  if (!exists)
    errors.push(`${entryId(entry)}: route no longer exists; change the decision to removed`)
  if (!owned) errors.push(`${entryId(entry)}: route lacks resource-catalog ownership`)
  if (typeof entry.client !== 'string' || entry.client.trim().length < 8) {
    errors.push(`${entryId(entry)}: client must name the decided consumer or operator client`)
  }
  if (entry.decision === 'consumer') {
    validateEvidence(entry, context, errors, { documentation: false })
    return
  }
  if (BASELINE_DECISIONS.has(entry.decision)) {
    validateEvidence(entry, context, errors, { documentation: true })
  }
}

function validateEmptyResource(entry, context, errors) {
  if (typeof entry.resource !== 'string' || !/^[a-z0-9][a-z0-9-]*$/.test(entry.resource)) {
    errors.push(`${entryId(entry)}: resource must be a stable lowercase id`)
    return
  }
  if (entry.operation !== undefined)
    errors.push(`${entryId(entry)}: resource entry cannot name an operation`)
  const inCatalog = context.resourceIds.has(entry.resource)
  const inGenerated = context.generatedResourceIds?.has(entry.resource) === true
  const linked = context.testDefinitionResourceIds.has(entry.resource)
  if (entry.decision !== 'removed') {
    errors.push(`${entryId(entry)}: an empty resource may only be decided as removed`)
    return
  }
  if (inCatalog) errors.push(`${entryId(entry)}: removed resource still exists in the catalog`)
  if (inGenerated)
    errors.push(`${entryId(entry)}: removed resource still exists in generated output`)
  if (linked)
    errors.push(`${entryId(entry)}: removed resource is still linked from test definitions`)
}

/** Validate the reviewed surface-gap decisions against current repository facts. */
export function validateSurfaceGapBaseline(baseline, context) {
  const errors = []
  if (!baseline || typeof baseline !== 'object' || Array.isArray(baseline)) {
    return ['surface-gap baseline must be an object']
  }
  if (baseline.schemaVersion !== 1) errors.push('surface-gap baseline schemaVersion must be 1')
  if (!Array.isArray(baseline.entries)) {
    errors.push('surface-gap baseline entries must be an array')
    return errors
  }
  const coverageRoutes = new Set(baseline.coverage?.orphanRoutes ?? [])
  const coverageResources = new Set(baseline.coverage?.emptyResources ?? [])
  if (coverageRoutes.size !== (baseline.coverage?.orphanRoutes ?? []).length) {
    errors.push('coverage orphanRoutes contains duplicates')
  }
  if (coverageResources.size !== (baseline.coverage?.emptyResources ?? []).length) {
    errors.push('coverage emptyResources contains duplicates')
  }

  const seen = new Set()
  const coveredRoutes = new Set()
  const coveredResources = new Set()
  for (const entry of baseline.entries) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      errors.push('surface-gap entry must be an object')
      continue
    }
    for (const key of Object.keys(entry)) {
      if (!ENTRY_KEYS.has(key)) errors.push(`${entryId(entry)}: unsupported property ${key}`)
    }
    if (entry.kind !== ROUTE_KIND && entry.kind !== RESOURCE_KIND) {
      errors.push(`${entryId(entry)}: kind must be ${ROUTE_KIND} or ${RESOURCE_KIND}`)
      continue
    }
    const id = entryId(entry)
    if (seen.has(id)) errors.push(`${id}: duplicate decision`)
    seen.add(id)
    if (!DECISIONS.has(entry.decision)) {
      errors.push(`${id}: unsupported decision ${String(entry.decision)}`)
    } else if (entry.decision === 'gap') {
      errors.push(`${id}: gap is unresolved and is never an accepted baseline decision`)
    }
    if (typeof entry.reason !== 'string' || entry.reason.trim().length < 40) {
      errors.push(`${id}: reason must explain the decision`)
    }
    if (entry.kind === ROUTE_KIND) {
      coveredRoutes.add(entry.operation)
      validateOrphanRoute(entry, context, errors)
    } else {
      coveredResources.add(entry.resource)
      validateEmptyResource(entry, context, errors)
    }
  }
  for (const operation of sorted(coverageRoutes)) {
    if (!coveredRoutes.has(operation)) errors.push(`${operation}: missing exactly-one decision`)
  }
  for (const operation of sorted(coveredRoutes)) {
    if (!coverageRoutes.has(operation)) errors.push(`${operation}: decision outside audit coverage`)
  }
  for (const resource of sorted(coverageResources)) {
    if (!coveredResources.has(resource)) errors.push(`${resource}: missing exactly-one decision`)
  }
  for (const resource of sorted(coveredResources)) {
    if (!coverageResources.has(resource))
      errors.push(`${resource}: decision outside audit coverage`)
  }
  // Empty resources are mechanically detectable: inventory families document
  // runtime capabilities, but they are not independent managed-resource backing.
  // A resource with no API, binding, runtime variant, or runtime schema is a
  // placeholder even when it owns an inventory family. Unlike route consumers,
  // this fact is static, so a newly introduced empty resource cannot bypass the
  // reviewed decision baseline.
  if (context.emptyResourceIds) {
    for (const resource of sorted(context.emptyResourceIds)) {
      if (!coverageResources.has(resource)) {
        errors.push(`${resource}: empty resource has no reviewed surface-gap decision`)
      }
    }
  }
  return errors
}

/** Build the repository fact context used by the CLI. */
export function surfaceGapContext({
  surface,
  resourcesCatalog,
  generatedResources,
  readRepositoryFile,
}) {
  const testDefinitionResourceIds = new Set()
  for (const byRepo of Object.values(resourcesCatalog.testDefinitions ?? {})) {
    for (const ids of Object.values(byRepo ?? {})) {
      for (const id of ids ?? []) testDefinitionResourceIds.add(id)
    }
  }
  const emptyResourceIds = new Set(
    (resourcesCatalog.resources ?? [])
      .filter(
        (resource) =>
          (resource.api ?? []).length === 0 &&
          (resource.bindings ?? []).length === 0 &&
          (resource.runtime ?? []).length === 0 &&
          (resource.runtimeSchemas ?? []).length === 0
      )
      .map((resource) => resource.id)
  )
  return {
    routeKeys: new Set(surface.routes.map((route) => `${route.method} ${route.path}`)),
    catalogApiKeys: new Set((resourcesCatalog.resources ?? []).flatMap((r) => r.api ?? [])),
    resourceIds: new Set((resourcesCatalog.resources ?? []).map((r) => r.id)),
    emptyResourceIds,
    generatedResourceIds: new Set((generatedResources.resources ?? []).map((r) => r.id)),
    testDefinitionResourceIds,
    fileText: readRepositoryFile,
  }
}
