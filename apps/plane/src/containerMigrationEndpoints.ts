import {
  containerMigrationInputHash,
  type ContainerMigrationJsonObject,
} from './containerMigrationDriver.js'

export interface MigrationPublicPortRequest {
  portName: string
  sourceHostPort: number
  showUnverifiedConnection?: boolean
  allowCidrs: string[]
}

export interface MigrationPublicPortAllocation extends MigrationPublicPortRequest {
  hostPort: number
  endpointChanged: boolean
}

/**
 * Allocate target host ports for a migration plan or cutover. The source
 * port is preferred when it lies inside the target pool and is not busy
 * (active on the target or still cooling down after a release); otherwise
 * the first free pool port wins. Returns null when any exposure cannot be
 * placed.
 */
export function allocateMigrationPublicPorts(input: {
  poolRange: readonly [number, number] | null
  busyHostPorts: ReadonlySet<number> | readonly number[]
  requests: readonly MigrationPublicPortRequest[]
}): MigrationPublicPortAllocation[] | null {
  if (input.requests.length === 0) return []
  if (!input.poolRange) return null
  const [start, end] = input.poolRange
  const busy = new Set(input.busyHostPorts)
  const allocations: MigrationPublicPortAllocation[] = []
  for (const request of input.requests) {
    let hostPort: number | null = null
    if (
      request.sourceHostPort >= start &&
      request.sourceHostPort <= end &&
      !busy.has(request.sourceHostPort)
    ) {
      hostPort = request.sourceHostPort
    } else {
      for (let candidate = start; candidate <= end; candidate += 1) {
        if (!busy.has(candidate)) {
          hostPort = candidate
          break
        }
      }
    }
    if (hostPort === null) return null
    busy.add(hostPort)
    allocations.push({ ...request, hostPort, endpointChanged: hostPort !== request.sourceHostPort })
  }
  return allocations
}

/** Persisted public-TCP endpoint plan shown to the operator and bound into
 * the confirmation digest. `targetHostPort` is the allocation expected at
 * plan time; cutover recomputes it under the target allocation lock and
 * refuses to use stale confirmation evidence when it changed. */
export function buildMigrationPublicTcpPlan(input: {
  sourceAddress: string | null
  targetAddress: string | null
  allocations: readonly MigrationPublicPortAllocation[]
}): ContainerMigrationJsonObject {
  return {
    ports: input.allocations.map((allocation) => ({
      portName: allocation.portName,
      sourceHostPort: allocation.sourceHostPort,
      targetHostPort: allocation.hostPort,
      allowCidrs: [...allocation.allowCidrs],
    })),
    sourceAddress: input.allocations.length > 0 ? input.sourceAddress : null,
    targetAddress: input.allocations.length > 0 ? input.targetAddress : null,
  }
}

/** Digest of the exact planned public-TCP endpoint diff a cutover
 * confirmation must bind to. */
export function containerMigrationEndpointDigest(input: {
  targetCellId: string
  publicTcpPlan: ContainerMigrationJsonObject
}): string {
  return containerMigrationInputHash({
    targetCellId: input.targetCellId,
    publicTcpPlan: input.publicTcpPlan,
  })
}

/** Whether the planned endpoint differs from the source endpoint. Address
 * and port are both significant: a same-address migration can still move a
 * client when the source host port is busy on the target. Legacy plans
 * without a target port are treated as changed because they cannot prove
 * the final endpoint. */
export function migrationEndpointChangeNeedsAcknowledgement(
  plan: ContainerMigrationJsonObject
): boolean {
  const ports = plan.ports
  if (!Array.isArray(ports) || ports.length === 0) return false
  if (
    (plan as { sourceAddress?: unknown }).sourceAddress !==
    (plan as { targetAddress?: unknown }).targetAddress
  )
    return true
  return ports.some((port) => {
    if (!port || typeof port !== 'object' || Array.isArray(port)) return true
    const record = port as Record<string, unknown>
    return (
      typeof record.targetHostPort !== 'number' || record.targetHostPort !== record.sourceHostPort
    )
  })
}
