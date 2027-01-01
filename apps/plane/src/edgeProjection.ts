import type { EdgePolicy } from './admin/edgeSecurity.js'

/** The publication and change detector must project identical policies. */
export function projectEdgePolicy(policy: EdgePolicy | undefined, ids: ReadonlySet<string>) {
  const active = (policy?.rules ?? []).filter(
    (r) => r.enabled && (!r.resource || ids.has(r.resource))
  )
  const enabledIds = new Set(active.map((r) => r.id))
  // A disabled target is inert. Do not sign a dangling reference or an empty Skip.
  const rules = active
    .map((r) =>
      r.action === 'skip' ? { ...r, skipRules: r.skipRules?.filter((id) => enabledIds.has(id)) } : r
    )
    .filter((r) => r.action !== 'skip' || r.skipRules?.length)
    .map(({ enabled: _enabled, name: _name, ...r }) => ({
      ...r,
      simulate: r.action !== 'log' && r.simulate,
    }))
  if (!policy || !rules.length) return undefined
  const refs = new Set(
    rules
      .flatMap((r) => r.groups.flat())
      .filter((c) => c.field === 'list')
      .map((c) => c.value)
  )
  return {
    rules,
    lists: Object.fromEntries(
      policy.lists.filter((l) => refs.has(l.id)).map((l) => [l.id, l.entries])
    ),
  }
}
