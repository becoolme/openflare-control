/**
 * Standalone containers (containers-unified-design §4): wire validation and
 * serialization for `TenantDesired.networks` / `standaloneContainers` and the
 * top-level `containerDeletions` (CONTRACT CHANGE 1).
 *
 * Mirrors the cell-side `deny_unknown_fields` validator: no field can express
 * privilege (no capAdd, privileged, devices, host paths, host ports, user …),
 * and every bound is enforced here so the signing plane never emits a document
 * the cell would reject whole. A single bad container is excluded (with a
 * diagnostic), never a poisoned publication.
 */
import type { VrtStandaloneContainerView, VrtStandaloneState } from './domainTypes.js'
import { validVrtHostname, validVrtIdentifier } from './vrtValidation.js'

export const VRT_MAX_STANDALONE_CONTAINERS_PER_TENANT = 128
export const VRT_MAX_CONTAINER_DELETIONS = 1024
export const VRT_MAX_CONTAINER_PORTS = 16
export const VRT_MAX_CONTAINER_REPLICAS = 8
export const VRT_MAX_CONTAINER_ENV = 128
export const VRT_MAX_CONTAINER_VOLUMES = 8
export const VRT_MAX_CONTAINER_ROUTES = 64
export const VRT_MAX_CONTAINER_ARGV = 64
export const VRT_MAX_CONTAINER_ARG_BYTES = 4096
export const VRT_MAX_CONTAINER_ENV_VALUE_BYTES = 32 * 1024

/** DNS label: container names and port names. */
export const CONTAINER_NAME_RE = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/
export const CONTAINER_PORT_NAME_RE = /^[a-z0-9]([a-z0-9-]{0,13}[a-z0-9])?$/
export const CONTAINER_ENV_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/
const FORBIDDEN_MOUNT_ROOTS = ['/proc', '/sys', '/dev', '/run/secrets']

export interface NetworkDesired {
  readonly networkId: string
  readonly egress: 'internet' | 'none'
}

export interface ContainerDeletionDesired {
  readonly tenantId: string
  readonly containerId: string
  readonly volumeId?: string
  readonly revision: number
}

function invalid(detail: string): Error {
  return new Error(`compute.desired payload invalid: ${detail}`)
}

function plainText(value: unknown, maxBytes: number): value is string {
  return (
    typeof value === 'string' &&
    Buffer.byteLength(value, 'utf8') <= maxBytes &&
    !value.includes('\0')
  )
}

function argv(value: unknown, field: string): string[] {
  if (!Array.isArray(value) || value.length > VRT_MAX_CONTAINER_ARGV) throw invalid(field)
  return value.map((item) => {
    if (!plainText(item, VRT_MAX_CONTAINER_ARG_BYTES)) throw invalid(field)
    return item
  })
}

function boundedInt(value: unknown, min: number, max: number): value is number {
  return Number.isInteger(value) && (value as number) >= min && (value as number) <= max
}

/** Absolute, normalized, not `/`, not under a kernel/secret pseudo-fs. */
export function validContainerMountPath(value: unknown): value is string {
  if (typeof value !== 'string' || value.length < 2 || value.length > 256) return false
  if (!value.startsWith('/') || value.endsWith('/')) return false
  if (!/^[A-Za-z0-9._\-/]+$/.test(value)) return false
  const parts = value.slice(1).split('/')
  if (parts.some((p) => p === '' || p === '.' || p === '..')) return false
  return !FORBIDDEN_MOUNT_ROOTS.some((root) => value === root || value.startsWith(root + '/'))
}

export function validContainerImageDigestRef(value: unknown): value is string {
  if (typeof value !== 'string' || value.length === 0 || Buffer.byteLength(value) > 512)
    return false
  // eslint-disable-next-line no-control-regex -- reject control characters
  if (value.includes('://') || /[\s"\\\x00-\x1f\x7f]/.test(value)) return false
  const at = value.split('@')
  return at.length === 2 && at[0]!.length > 0 && /^sha256:[0-9a-f]{64}$/.test(at[1]!)
}

export function validContainerInstanceSize(
  value: unknown
): value is { vcpuMicros: number; memoryMib: number; diskMb: number } {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const row = value as Record<string, unknown>
  if (!Object.keys(row).every((k) => ['vcpuMicros', 'memoryMib', 'diskMb'].includes(k)))
    return false
  return (
    boundedInt(row.vcpuMicros, 62_500, 4_000_000) &&
    boundedInt(row.memoryMib, 256, 12_288) &&
    boundedInt(row.diskMb, 2_000, 20_000)
  )
}

/** Validate + canonicalize one container. Throws `invalid()` on any fault;
 * `hostnames` is the payload-wide route set (checked, not mutated). */
export function serializeStandaloneContainer(
  c: VrtStandaloneContainerView,
  networkIds: ReadonlySet<string>,
  hostnames: ReadonlySet<string>
): Record<string, unknown> {
  if (!validVrtIdentifier(c.containerId)) throw invalid('containerId')
  if (typeof c.name !== 'string' || !CONTAINER_NAME_RE.test(c.name)) throw invalid('name')
  if (!validVrtIdentifier(c.networkId) || !networkIds.has(c.networkId)) throw invalid('networkId')
  if (!validVrtIdentifier(c.deploymentId)) throw invalid('deploymentId')
  if (!validContainerImageDigestRef(c.image)) throw invalid('image')
  if (c.imageCredentialRef !== undefined && !validVrtIdentifier(c.imageCredentialRef, 256))
    throw invalid('imageCredentialRef')

  if (!Array.isArray(c.ports) || c.ports.length < 1 || c.ports.length > VRT_MAX_CONTAINER_PORTS)
    throw invalid('ports')
  const portNames = new Set<string>()
  const containerPorts = new Set<number>()
  const ports = c.ports.map((p) => {
    if (typeof p.name !== 'string' || !CONTAINER_PORT_NAME_RE.test(p.name))
      throw invalid('ports.name')
    if (portNames.has(p.name)) throw invalid('duplicate ports.name')
    if (!boundedInt(p.containerPort, 1, 65_535) || containerPorts.has(p.containerPort))
      throw invalid('ports.containerPort')
    if (p.protocol !== 'http') throw invalid('ports.protocol')
    portNames.add(p.name)
    containerPorts.add(p.containerPort)
    return { name: p.name, containerPort: p.containerPort, protocol: 'http' }
  })

  if (!Array.isArray(c.env) || c.env.length > VRT_MAX_CONTAINER_ENV) throw invalid('env')
  const envNames = new Set<string>()
  const env = [...c.env]
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
    .map((e) => {
      if (typeof e.name !== 'string' || !CONTAINER_ENV_NAME_RE.test(e.name))
        throw invalid('env.name')
      if (envNames.has(e.name)) throw invalid('duplicate env.name')
      envNames.add(e.name)
      const hasValue = e.value !== undefined
      const hasRef = e.secretRef !== undefined
      if (hasValue === hasRef) throw invalid('env value|secretRef')
      if (hasValue) {
        if (e.asFile !== undefined) throw invalid('env.asFile')
        if (!plainText(e.value, VRT_MAX_CONTAINER_ENV_VALUE_BYTES)) throw invalid('env.value')
        return { name: e.name, value: e.value }
      }
      if (e.secretRef !== `ctrsec:${c.containerId}:${e.name}`) throw invalid('env.secretRef')
      if (e.asFile !== undefined && typeof e.asFile !== 'boolean') throw invalid('env.asFile')
      return { name: e.name, secretRef: e.secretRef, ...(e.asFile ? { asFile: true } : {}) }
    })

  if (!Array.isArray(c.routes) || c.routes.length > VRT_MAX_CONTAINER_ROUTES)
    throw invalid('routes')
  const seenRoutes = new Set<string>()
  const routes = [...c.routes]
    .sort((a, b) => (a.hostname < b.hostname ? -1 : a.hostname > b.hostname ? 1 : 0))
    .map((r) => {
      if (!validVrtHostname(r.hostname)) throw invalid('routes.hostname')
      if (hostnames.has(r.hostname) || seenRoutes.has(r.hostname))
        throw invalid('duplicate hostname')
      if (!portNames.has(r.portName)) throw invalid('routes.portName')
      seenRoutes.add(r.hostname)
      return { hostname: r.hostname, portName: r.portName }
    })

  if (!validContainerInstanceSize(c.instance)) throw invalid('instance')
  if (!Array.isArray(c.volumes) || c.volumes.length > VRT_MAX_CONTAINER_VOLUMES)
    throw invalid('volumes')
  if (!boundedInt(c.replicas, 1, VRT_MAX_CONTAINER_REPLICAS)) throw invalid('replicas')
  if (c.volumes.length > 0 && c.replicas !== 1) throw invalid('replicas with volumes')
  const volumeIds = new Set<string>()
  const mountPaths = new Set<string>()
  const volumes = [...c.volumes]
    .sort((a, b) => (a.volumeId < b.volumeId ? -1 : a.volumeId > b.volumeId ? 1 : 0))
    .map((v) => {
      if (!validVrtIdentifier(v.volumeId) || volumeIds.has(v.volumeId))
        throw invalid('volumes.volumeId')
      if (!validContainerMountPath(v.mountPath) || mountPaths.has(v.mountPath))
        throw invalid('volumes.mountPath')
      if (typeof v.readOnly !== 'boolean') throw invalid('volumes.readOnly')
      volumeIds.add(v.volumeId)
      mountPaths.add(v.mountPath)
      return { volumeId: v.volumeId, mountPath: v.mountPath, readOnly: v.readOnly }
    })

  let healthCheck: Record<string, unknown> | undefined
  if (c.healthCheck !== undefined) {
    const h = c.healthCheck
    if (h.kind !== 'http' && h.kind !== 'tcp') throw invalid('healthCheck.kind')
    if (!portNames.has(h.portName)) throw invalid('healthCheck.portName')
    if (h.kind === 'http') {
      if (
        typeof h.path !== 'string' ||
        !h.path.startsWith('/') ||
        h.path.length > 256 ||
        // eslint-disable-next-line no-control-regex -- reject control characters
        /[\s\x00-\x1f\x7f]/.test(h.path)
      )
        throw invalid('healthCheck.path')
    } else if (h.path !== undefined) throw invalid('healthCheck.path')
    if (
      !boundedInt(h.intervalSecs, 1, 300) ||
      !boundedInt(h.timeoutSecs, 1, 60) ||
      !boundedInt(h.retries, 1, 10) ||
      !boundedInt(h.startPeriodSecs, 0, 600)
    )
      throw invalid('healthCheck timing')
    healthCheck = {
      kind: h.kind,
      portName: h.portName,
      ...(h.kind === 'http' ? { path: h.path } : {}),
      intervalSecs: h.intervalSecs,
      timeoutSecs: h.timeoutSecs,
      retries: h.retries,
      startPeriodSecs: h.startPeriodSecs,
    }
  }
  if (c.restartPolicy !== 'always' && c.restartPolicy !== 'onFailure')
    throw invalid('restartPolicy')
  if (c.readonlyRootfs !== undefined && typeof c.readonlyRootfs !== 'boolean')
    throw invalid('readonlyRootfs')

  return {
    containerId: c.containerId,
    name: c.name,
    networkId: c.networkId,
    deploymentId: c.deploymentId,
    image: c.image,
    ...(c.imageCredentialRef !== undefined ? { imageCredentialRef: c.imageCredentialRef } : {}),
    ...(c.command !== undefined ? { command: argv(c.command, 'command') } : {}),
    ...(c.args !== undefined ? { args: argv(c.args, 'args') } : {}),
    ...(env.length ? { env } : {}),
    ports,
    ...(routes.length ? { routes } : {}),
    instance: {
      vcpuMicros: c.instance.vcpuMicros,
      memoryMib: c.instance.memoryMib,
      diskMb: c.instance.diskMb,
    },
    replicas: c.replicas,
    ...(healthCheck ? { healthCheck } : {}),
    ...(volumes.length ? { volumes } : {}),
    restartPolicy: c.restartPolicy,
    ...(c.readonlyRootfs ? { readonlyRootfs: true } : {}),
  }
}

/** Group the standalone state per tenant with validated networks and
 * deduplicated tombstones. Throws on a malformed network / tombstone row
 * (those are plane-authored, never user input — fail the publication). */
export function prepareStandaloneState(state: VrtStandaloneState | undefined): {
  networksByTenant: Map<string, NetworkDesired[]>
  containersByTenant: Map<string, VrtStandaloneContainerView[]>
  workerNetworks: ReadonlyMap<string, string>
  containerDeletions: ContainerDeletionDesired[]
} {
  const networksByTenant = new Map<string, NetworkDesired[]>()
  const containersByTenant = new Map<string, VrtStandaloneContainerView[]>()
  const containerDeletions: ContainerDeletionDesired[] = []
  if (!state) {
    return { networksByTenant, containersByTenant, workerNetworks: new Map(), containerDeletions }
  }
  const seenNetworks = new Set<string>()
  for (const n of state.networks) {
    if (!validVrtIdentifier(n.tenantId)) throw invalid('networks.tenantId')
    if (!validVrtIdentifier(n.networkId)) throw invalid('networks.networkId')
    if (n.egress !== 'internet' && n.egress !== 'none') throw invalid('networks.egress')
    if (seenNetworks.has(n.networkId)) throw invalid('duplicate networkId')
    seenNetworks.add(n.networkId)
    const list = networksByTenant.get(n.tenantId) ?? []
    list.push({ networkId: n.networkId, egress: n.egress })
    networksByTenant.set(n.tenantId, list)
  }
  for (const list of networksByTenant.values()) {
    list.sort((a, b) => (a.networkId < b.networkId ? -1 : a.networkId > b.networkId ? 1 : 0))
  }
  for (const c of state.containers) {
    if (!validVrtIdentifier(c.tenantId)) throw invalid('containers.tenantId')
    const list = containersByTenant.get(c.tenantId) ?? []
    list.push(c)
    containersByTenant.set(c.tenantId, list)
  }
  for (const list of containersByTenant.values()) {
    list.sort((a, b) =>
      a.containerId < b.containerId ? -1 : a.containerId > b.containerId ? 1 : 0
    )
  }
  const seenDeletions = new Set<string>()
  for (const d of state.containerDeletions) {
    if (!validVrtIdentifier(d.tenantId)) throw invalid('containerDeletions.tenantId')
    if (!validVrtIdentifier(d.containerId)) throw invalid('containerDeletions.containerId')
    if (d.volumeId !== undefined && !validVrtIdentifier(d.volumeId))
      throw invalid('containerDeletions.volumeId')
    if (!Number.isSafeInteger(d.revision) || d.revision < 0)
      throw invalid('containerDeletions.revision')
    const key = `${d.tenantId} ${d.containerId} ${d.volumeId ?? ''}`
    if (seenDeletions.has(key)) continue
    seenDeletions.add(key)
    containerDeletions.push({
      tenantId: d.tenantId,
      containerId: d.containerId,
      ...(d.volumeId !== undefined ? { volumeId: d.volumeId } : {}),
      revision: d.revision,
    })
  }
  if (containerDeletions.length > VRT_MAX_CONTAINER_DELETIONS) throw invalid('containerDeletions')
  containerDeletions.sort((a, b) => {
    const ka = `${a.tenantId} ${a.containerId} ${a.volumeId ?? ''}`
    const kb = `${b.tenantId} ${b.containerId} ${b.volumeId ?? ''}`
    return ka < kb ? -1 : ka > kb ? 1 : 0
  })
  const workerNetworks = new Map<string, string>()
  for (const [workerId, networkId] of Object.entries(state.workerNetworks)) {
    if (!validVrtIdentifier(networkId)) throw invalid('workerNetworks')
    workerNetworks.set(workerId, networkId)
  }
  return { networksByTenant, containersByTenant, workerNetworks, containerDeletions }
}

/** True when the desired content needs the cell's `standaloneContainers`
 * capability (networks, containers, containerService bindings, tombstones). */
export function standaloneStateNeedsCapability(state: VrtStandaloneState | undefined): boolean {
  return (
    !!state &&
    (state.networks.length > 0 ||
      state.containers.length > 0 ||
      state.containerDeletions.length > 0 ||
      Object.keys(state.workerNetworks).length > 0)
  )
}
