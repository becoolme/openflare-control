/** Grouping of standalone apps that were deployed together as one stack. */
import type { ContainerStackMembership } from '../types/generated/plane-openapi.v1'
import type { StandaloneContainerRow } from './standaloneContainers'

export type AppStack = Pick<ContainerStackMembership, 'id' | 'source' | 'serviceKey' | 'primary'>

export function primaryFirst(a: StandaloneContainerRow, b: StandaloneContainerRow) {
  return Number(!!b.stack?.primary) - Number(!!a.stack?.primary) || a.name.localeCompare(b.name)
}

export function groupApps(rows: StandaloneContainerRow[]) {
  const groups = new Map<string, StandaloneContainerRow[]>()
  for (const row of rows) {
    const key = JSON.stringify([row.teamId, row.stack?.id || null, row.stack?.id ? null : row.name])
    const members = groups.get(key)
    if (members) members.push(row)
    else groups.set(key, [row])
  }
  return Array.from(groups, ([key, members]) => {
    members.sort(primaryFirst)
    const first = members[0]!
    const title = first.stack?.id ? (first.stack.primary ? first.name : first.stack.source) : null
    const status = members.every((row) => row.status === first.status) ? first.status : null
    return { key, title, members, status }
  })
}
