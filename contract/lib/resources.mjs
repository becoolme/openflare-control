/** Reference-only resource catalog. Schema semantics stay in Zod/serde and test definitions. */
import fs from 'node:fs'
import path from 'node:path'
import { metricEndpoints } from '../../scripts/lib/metric-endpoints.mjs'

export const RESOURCE_CATALOG = 'contract/resources.v1.json'
const read = (root, file) => JSON.parse(fs.readFileSync(path.join(root, file), 'utf8'))

// BindingDesired currently contains tuple variants only. Fail closed on a shape
// change instead of silently dropping a new variant from the ownership check.
export function discoverRuntimeBindings(source) {
  const clean = source.replace(/\/\/[^\n]*/g, '').replace(/\/\*[\s\S]*?\*\//g, '')
  const body = clean.match(/pub enum BindingDesired\s*\{([^}]+)\}/)?.[1]
  if (!body) throw new Error('BindingDesired enum missing')
  const variants = [...body.matchAll(/\b([A-Z]\w*)\s*\(\s*(\w+)\s*\)\s*,/g)]
  if (!variants.length || body.replace(/\b[A-Z]\w*\s*\(\s*\w+\s*\)\s*,/g, '').trim()) {
    throw new Error('unsupported BindingDesired syntax; update resource discovery')
  }
  return variants.map((m) => ({ variant: m[1], schema: m[2] }))
}

export function discoverRuntimeSchemas(source) {
  return [...source.matchAll(/^\s*pub\s+struct\s+(\w+)\b/gm)].map((m) => m[1])
}

const RUNTIME_PROTOCOL_DIR = 'snapshot-protocol/src'
const RUNTIME_DESIRED = `${RUNTIME_PROTOCOL_DIR}/compute_desired.rs`

/**
 * The compute_desired root plus the private submodules it declares with
 * `mod name;`, as `[module, source]` pairs. The runtime split compute_desired.rs
 * into `compute_desired/*.rs` (BindingDesired now lives in `bindings.rs`) and
 * re-exports their items from the root. Test modules are not payloads.
 */
export function readDesiredModules(readModule) {
  const root = readModule('compute_desired')
  const modules = [['compute_desired', root]]
  for (const [, name] of root.matchAll(/^mod\s+(\w+)\s*;/gm)) {
    if (/(?:^|_)tests$/.test(name)) continue
    modules.push([`compute_desired/${name}`, readModule(`compute_desired/${name}`)])
  }
  return modules
}

/**
 * Map every compute.desired payload struct to the file that declares it. The
 * runtime keeps some payloads in sibling modules or in compute_desired's own
 * submodules and re-exports them from compute_desired.rs, so follow those
 * re-exports instead of reading one file. Re-exports that are not structs
 * (constants, functions) are not payloads.
 */
export function discoverRuntimeSchemaSources(readModule) {
  const [[, root], ...submodules] = readDesiredModules(readModule)
  const sources = new Map(discoverRuntimeSchemas(root).map((name) => [name, RUNTIME_DESIRED]))
  const reExports = (pattern) =>
    [...root.matchAll(pattern)].map(([, module, single, group]) => [
      module,
      (single ?? group).split(',').map((part) => part.trim()),
    ])
  const follow = (module, names, file) => {
    const declared = new Set(discoverRuntimeSchemas(readModule(module)))
    for (const name of names) if (declared.has(name)) sources.set(name, file)
  }
  for (const [module, names] of reExports(/^pub use crate::(\w+)::(?:(\w+)|\{([^}]*)\});/gm)) {
    follow(module, names, `${RUNTIME_PROTOCOL_DIR}/${module}.rs`)
  }
  const local = new Set(submodules.map(([module]) => module.slice('compute_desired/'.length)))
  for (const [module, names] of reExports(/^pub use (\w+)::(?:(\w+)|\{([^}]*)\});/gm)) {
    if (!local.has(module)) continue
    follow(
      `compute_desired/${module}`,
      names,
      `${RUNTIME_PROTOCOL_DIR}/compute_desired/${module}.rs`
    )
  }
  return sources
}

export function loadResourceInputs(root, runtimeRoot, surface, matrix) {
  const conformance = []
  for (const family of fs
    .readdirSync(path.join(runtimeRoot, 'conformance/cases'), { withFileTypes: true })
    .filter((e) => e.isDirectory())) {
    for (const entry of fs
      .readdirSync(path.join(runtimeRoot, 'conformance/cases', family.name), {
        withFileTypes: true,
      })
      .filter((e) => e.isDirectory())) {
      const source = `conformance/cases/${family.name}/${entry.name}/case.json`
      conformance.push({ ...read(runtimeRoot, source), source })
    }
  }
  const runtimeDefinitions = fs
    .readdirSync(path.join(runtimeRoot, 'contract/definitions'))
    .filter((f) => f.endsWith('.json'))
    .sort()
    .map((f) => ({ ...read(runtimeRoot, `contract/definitions/${f}`), file: f }))
  const readModule = (name) =>
    fs.readFileSync(path.join(runtimeRoot, RUNTIME_PROTOCOL_DIR, `${name}.rs`), 'utf8')
  const runtimeSchemaSources = discoverRuntimeSchemaSources(readModule)
  return {
    catalog: read(root, RESOURCE_CATALOG),
    conformance,
    surface,
    matrix,
    runtimeSchemas: [...runtimeSchemaSources.keys()],
    runtimeSchemaSources,
    runtimeBindings: discoverRuntimeBindings(
      readDesiredModules(readModule)
        .map(([, source]) => source)
        .join('\n')
    ),
    inventory: read(runtimeRoot, 'contract/binding-inventory.v1.json').bindings,
    runtimeDefinitions,
    metrics: read(root, 'contract/metrics.v1.json').endpoints,
    metricScenarios: read(root, 'contract/metric-scenarios.v1.json').scenarios,
  }
}

export function compileResources(input) {
  const {
    catalog,
    surface,
    matrix,
    runtimeBindings,
    runtimeSchemas,
    runtimeSchemaSources = new Map(),
    inventory,
    runtimeDefinitions,
    metrics,
    metricScenarios,
    conformance = [],
  } = input
  const errors = []
  if (catalog.schemaVersion !== 1) errors.push('resource catalog schemaVersion must be 1')
  const resources = catalog.resources ?? []
  const byId = new Map()
  for (const resource of resources) {
    if (!resource.id || !resource.owner) errors.push('resource id/owner required')
    if (byId.has(resource.id)) errors.push(`duplicate resource: ${resource.id}`)
    byId.set(resource.id, resource)
    for (const key of Object.keys(resource)) {
      if (
        !['id', 'owner', 'api', 'bindings', 'runtime', 'inventory', 'runtimeSchemas'].includes(key)
      )
        errors.push(
          `${resource.id}: unsupported resource property ${key}; reference schemas instead of copying fields`
        )
    }
  }
  const actual = {
    api: surface.routes.map((r) => `${r.method} ${r.path}`),
    bindings: surface.bindings.map((b) => b.type),
    runtime: runtimeBindings.map((b) => b.variant),
    inventory: inventory.map((b) => b.id),
    runtimeSchemas: runtimeSchemas.filter(
      (name) => !runtimeBindings.some((b) => b.schema === name)
    ),
  }
  const owners = {}
  for (const [layer, items] of Object.entries(actual)) {
    const discovered = new Set(items)
    owners[layer] = new Map()
    for (const resource of resources) {
      if (!Array.isArray(resource[layer])) {
        errors.push(`${resource.id}: ${layer} references must be an array`)
        continue
      }
      for (const ref of resource[layer]) {
        if (!discovered.has(ref)) errors.push(`${resource.id}: dangling ${layer} reference: ${ref}`)
        if (owners[layer].has(ref)) errors.push(`duplicate ${layer} ownership: ${ref}`)
        owners[layer].set(ref, resource.id)
      }
    }
    for (const ref of discovered)
      if (!owners[layer].has(ref)) errors.push(`unowned ${layer}: ${ref}`)
  }
  for (const binding of runtimeBindings) {
    if (!runtimeSchemas.includes(binding.schema))
      errors.push(`Runtime variant ${binding.variant}: missing schema ${binding.schema}`)
  }
  for (const entry of conformance) {
    if (!owners.inventory.has(entry.binding))
      errors.push(`conformance ${entry.id}: unknown binding ${entry.binding}`)
  }
  for (const binding of inventory)
    for (const id of binding.smoke?.cases ?? []) {
      if (!conformance.some((c) => c.id === id && c.binding === binding.id))
        errors.push(`${binding.id}: dangling conformance case ${id}`)
    }
  const testLinks = new Map(resources.map((r) => [r.id, []]))
  for (const [repo, definitions] of Object.entries({
    control: matrix.definitions,
    runtime: runtimeDefinitions,
  })) {
    const refs = catalog.testDefinitions?.[repo] ?? {}
    const discovered = new Set(definitions.map((d) => d.id))
    for (const id of Object.keys(refs))
      if (!discovered.has(id)) errors.push(`dangling ${repo} test definition: ${id}`)
    for (const definition of definitions) {
      const ids = refs[definition.id]
      if (!Array.isArray(ids) || !ids.length) {
        errors.push(`unowned ${repo} test definition: ${definition.id}`)
        continue
      }
      if (new Set(ids).size !== ids.length)
        errors.push(`duplicate test resource link: ${repo}:${definition.id}`)
      for (const id of ids) {
        if (!byId.has(id)) errors.push(`unknown resource ${id} in ${repo}:${definition.id}`)
        else
          testLinks
            .get(id)
            .push({ repo, id: definition.id, source: `contract/definitions/${definition.file}` })
      }
      for (const scenario of definition.scenarios ?? []) {
        if (scenario.binding && !ids.includes(owners.inventory.get(scenario.binding)))
          errors.push(
            `${scenario.id}: binding ${scenario.binding} missing from definition resource links`
          )
      }
    }
  }
  const scenarioEndpoints = new Map(
    metricScenarios.map((s) => [
      s.id,
      new Set((s.assertions ?? []).map((a) => metricEndpoints[a.endpoint])),
    ])
  )
  for (const scenario of metricScenarios)
    for (const assertion of scenario.assertions ?? []) {
      if (
        !metricEndpoints[assertion.endpoint] ||
        !metrics.some((m) => m.key === metricEndpoints[assertion.endpoint])
      )
        errors.push(`${scenario.id}: unknown metric endpoint ${assertion.endpoint}`)
    }
  const scenarioIds = new Set(metricScenarios.map((s) => s.id))
  const metricLinks = new Map(resources.map((r) => [r.id, []]))
  const linkedScenarios = new Set()
  for (const endpoint of metrics) {
    const id = owners.api.get(endpoint.key)
    if (!id) errors.push(`metric endpoint lacks API resource: ${endpoint.key}`)
    const scenarios = [
      ...new Set([
        ...endpoint.fields.map((f) => f.coveredBy).filter(Boolean),
        ...metricScenarios
          .filter((s) => scenarioEndpoints.get(s.id).has(endpoint.key))
          .map((s) => s.id),
      ]),
    ].sort()
    for (const scenario of scenarios) {
      linkedScenarios.add(scenario)
      if (!scenarioIds.has(scenario)) errors.push(`dangling metric scenario: ${scenario}`)
    }
    if (id)
      metricLinks.get(id).push({
        endpoint: endpoint.key,
        source: endpoint.source,
        fields: endpoint.fields.map((f) => ({
          path: f.path,
          status: f.status,
          coveredBy: f.coveredBy ?? null,
        })),
        scenarios,
      })
  }
  for (const scenario of metricScenarios)
    if (!linkedScenarios.has(scenario.id)) errors.push(`unlinked metric scenario: ${scenario.id}`)
  const runtimeByVariant = new Map(runtimeBindings.map((b) => [b.variant, b.schema]))
  const runtimeSchemaRef = (name) =>
    `openflare:${runtimeSchemaSources.get(name) ?? RUNTIME_DESIRED}#${name}`
  const projections = resources
    .map((r) => ({
      id: r.id,
      owner: r.owner,
      api: r.api.map((key) => ({
        key,
        schema: surface.operations.some((o) => o.key === key)
          ? 'apps/plane/src/openapi/registry.ts'
          : null,
        typed: surface.operations.some((o) => o.key === key),
      })),
      bindings: r.bindings.map((type) => ({
        type,
        schema: 'apps/plane/src/admin/bindingSchema.ts#bindingRecordSchema',
      })),
      runtime: r.runtime.map((variant) => ({
        variant,
        schema: runtimeSchemaRef(runtimeByVariant.get(variant)),
      })),
      runtimeSchemas: r.runtimeSchemas.map(runtimeSchemaRef),
      inventory: r.inventory.map((id) => ({
        id,
        source: 'openflare:contract/binding-inventory.v1.json',
        smoke: inventory.find((b) => b.id === id)?.smoke ?? null,
      })),
      conformance: conformance
        .filter((c) => r.inventory.includes(c.binding))
        .map((c) => ({ id: c.id, source: `openflare:${c.source}`, steps: (c.steps ?? []).length }))
        .sort((a, b) => a.id.localeCompare(b.id)),
      metrics: metricLinks.get(r.id),
      testDefinitions: testLinks.get(r.id),
      bindingScenarios: matrix.cases
        .filter((c) => c.binding && r.inventory.includes(c.binding))
        .map((c) => c.id)
        .sort(),
      parserCases: matrix.cases
        .filter(
          (c) =>
            (c.bindingType && r.bindings.includes(c.bindingType)) ||
            (c.operationKey && r.api.includes(c.operationKey))
        )
        .map((c) => c.id)
        .sort(),
    }))
    .sort((a, b) => a.id.localeCompare(b.id))
  return {
    errors,
    index: { schemaVersion: 1, source: RESOURCE_CATALOG, resources: projections },
    cases: resources
      .map((r) => ({
        id: `resource.${r.id}.references`,
        layer: 'resource-catalog',
        resource: r.id,
        expect: 'all-discovered-references-resolve',
      }))
      .sort((a, b) => a.id.localeCompare(b.id)),
  }
}
