/** Every public metric field needs an executable declared readback obligation. */
export function checkMetricObligations(inventory, scenarios, aliases) {
  const errors = [],
    covered = new Set(),
    publicFields = new Map(
      inventory.endpoints.flatMap((e) => e.fields.map((f) => [JSON.stringify([e.key, f.path]), f]))
    )
  for (const scenario of scenarios.filter((s) => s.fixture === 'live-recipe')) {
    const project = (a) =>
      Object.fromEntries(
        ['endpoint', 'path', 'op', 'proof', 'value', 'delta', 'samples'].map((k) => [k, a[k]])
      )
    const executed = scenario.recipe
      .filter((step) => step.op === 'metric')
      .flatMap((step) => step.assertions.map((a) => project({ endpoint: step.endpoint, ...a })))
    if (JSON.stringify(executed) !== JSON.stringify((scenario.assertions ?? []).map(project)))
      errors.push(`${scenario.id}: metric obligation index differs from executable recipe`)
  }
  for (const s of scenarios)
    for (const a of s.assertions ?? []) {
      const endpoint = aliases[a.endpoint]
      if (!endpoint) {
        errors.push(`${s.id}: unknown metric endpoint ${a.endpoint}`)
        continue
      }
      if (a.inventory === false) continue
      const field = a.inventoryPath ?? a.path,
        key = JSON.stringify([endpoint, field]),
        declared = publicFields.get(key)
      if (!declared) {
        errors.push(`${s.id}: unknown public metric field ${endpoint}.${field}`)
        continue
      }
      if (a.inventoryPath && a.path !== field && !a.path.startsWith(field + '.'))
        errors.push(`${s.id}: unrelated metric field alias ${a.path} -> ${field}`)
      if (!['event', 'observation'].includes(a.proof))
        errors.push(`${s.id}: explicit metric proof required for ${field}`)
      if (declared.status === 'runtime-gap' && a.proof === 'event')
        errors.push(`${s.id}: runtime gap cannot claim event proof for ${field}`)
      covered.add(key)
    }
  for (const [key] of publicFields)
    if (!covered.has(key)) errors.push(`public metric field has no executable obligation: ${key}`)
  return errors
}
