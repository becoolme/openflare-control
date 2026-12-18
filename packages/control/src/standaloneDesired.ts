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
import { isIP } from 'node:net'
import type { OfStandaloneContainerView, OfStandaloneState } from './domainTypes.js'
import { validOfHostname, validOfIdentifier } from './ofValidation.js'

export const OF_MAX_STANDALONE_CONTAINERS_PER_TENANT = 128
/** Runtime `MAX_CONTAINER_DELETIONS`: the cell rejects a snapshot carrying
 * more, so the plane emits at most this many and carries the rest into a
 * later publication. Keep it equal to the runtime constant;
 * `runtimeContract.test.ts` checks the vendored limit. */
export const OF_MAX_CONTAINER_DELETIONS = 256
export const OF_MAX_CONTAINER_PORTS = 16
export const OF_MAX_CONTAINER_REPLICAS = 8
export const OF_MAX_CONTAINER_ENV = 128
export const OF_MAX_CONTAINER_VOLUMES = 8
export const OF_MAX_CONTAINER_ROUTES = 64
export const OF_MAX_CONTAINER_ARGV = 64
export const OF_MAX_CONTAINER_ARG_BYTES = 4096
export const OF_MAX_CONTAINER_ENV_VALUE_BYTES = 32 * 1024
/** Wire bound on `publicTcp` entries per container (= the port bound). */
export const OF_MAX_CONTAINER_PUBLIC_TCP = OF_MAX_CONTAINER_PORTS
/** Allow-list entries per public TCP exposure (cell: 1..=32). */
export const OF_MAX_PUBLIC_TCP_ALLOW_CIDRS = 32

/** DNS label: container names and port names. */
export const CONTAINER_NAME_RE = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/
export const CONTAINER_PORT_NAME_RE = /^[a-z0-9]([a-z0-9-]{0,13}[a-z0-9])?$/
export const CONTAINER_ENV_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/
const FORBIDDEN_MOUNT_ROOTS = ['/proc', '/sys', '/dev', '/run']
// Roots the published snapshot contract forbids. New mounts are validated
// against the stricter FORBIDDEN_MOUNT_ROOTS above, but a container saved
// before `/run` was forbidden must keep serializing: one legacy mount must not
// make the whole cell's compute.desired unpublishable after an upgrade.
const PUBLISHED_FORBIDDEN_MOUNT_ROOTS = ['/proc', '/sys', '/dev', '/run/secrets']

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
  if (!Array.isArray(value) || value.length > OF_MAX_CONTAINER_ARGV) throw invalid(field)
  return value.map((item) => {
    if (!plainText(item, OF_MAX_CONTAINER_ARG_BYTES)) throw invalid(field)
    return item
  })
}

function boundedInt(value: unknown, min: number, max: number): value is number {
  return Number.isInteger(value) && (value as number) >= min && (value as number) <= max
}

function mountPathAllowed(value: unknown, forbiddenRoots: readonly string[]): value is string {
  if (typeof value !== 'string' || value.length < 2 || value.length > 256) return false
  if (!value.startsWith('/') || value.endsWith('/')) return false
  if (!/^[A-Za-z0-9._\-/]+$/.test(value)) return false
  const parts = value.slice(1).split('/')
  if (parts.some((p) => p === '' || p === '.' || p === '..')) return false
  return !forbiddenRoots.some((root) => value === root || value.startsWith(root + '/'))
}

/** Absolute, normalized, not `/`, not under a kernel/secret pseudo-fs. */
export function validContainerMountPath(value: unknown): value is string {
  return mountPathAllowed(value, FORBIDDEN_MOUNT_ROOTS)
}

/** The snapshot-contract check applied when serializing already-saved state. */
function validPublishedContainerMountPath(value: unknown): value is string {
  return mountPathAllowed(value, PUBLISHED_FORBIDDEN_MOUNT_ROOTS)
}

/** Strict lowercase repository grammar, mirroring the distribution-spec
 *  reference the plane's parseImageReference enforces for tag resolution. */
const DIGEST_REPOSITORY =
  /^[a-z0-9]+(?:(?:[._]|__|-+)[a-z0-9]+)*(?:\/[a-z0-9]+(?:(?:[._]|__|-+)[a-z0-9]+)*)*$/
const DIGEST_REGISTRY = /^[A-Za-z0-9.-]+(?::[0-9]{1,5})?$/
const IMAGE_TAG = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$/

export function validContainerImageDigestRef(value: unknown): value is string {
  if (typeof value !== 'string' || value.length === 0 || Buffer.byteLength(value) > 512)
    return false
  // eslint-disable-next-line no-control-regex -- reject control characters
  if (value.includes('://') || /[\s"\\\x00-\x1f\x7f]/.test(value)) return false
  const at = value.split('@')
  if (at.length !== 2 || at[0]!.length === 0 || !/^sha256:[0-9a-f]{64}$/.test(at[1]!)) return false
  // The name part carries the pull destination, so the loose shape check is
  // not enough: parse it as [registry[:port]/]repository with the same
  // grammar the resolver applies to tags. Without this a digest-pinned ref
  // smuggles unparseable or oddly cased names straight into the signed
  // snapshot the cell pulls from (#982).
  const parts = at[0]!.split('/')
  if (parts.some((part) => part.length === 0)) return false
  if (parts.length > 1 && (/[.:]/.test(parts[0]!) || parts[0] === 'localhost')) {
    if (!DIGEST_REGISTRY.test(parts[0]!)) return false
    parts.shift()
    if (parts.length === 0) return false
  }
  // `name:tag@sha256:…` is a valid reference (the digest wins, the tag is
  // informational) and existing specs such as `postgres:16@sha256:…` rely on
  // it, so a tag on the last path component is allowed but must be well formed.
  const last = parts[parts.length - 1]!
  const colon = last.indexOf(':')
  if (colon >= 0) {
    if (!IMAGE_TAG.test(last.slice(colon + 1))) return false
    parts[parts.length - 1] = last.slice(0, colon)
  }
  return DIGEST_REPOSITORY.test(parts.join('/'))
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

/**
 * HTTP health-check path: printable ASCII with exactly one leading `/`.
 * A second `/`, any `\`, or an encoded slash/backslash/control character
 * (`%2f`/`%5c`/`%09`…, also after repeated `%25` encoding) is rejected so
 * the path can never be a network-path reference (`//host`) when the cell
 * resolves it against its probe base URL. Encoded forms are rejected
 * anywhere in the path, not only in the second position, because
 * intermediate decoding differs.
 */
export function validContainerHealthCheckPath(value: unknown): value is string {
  if (typeof value !== 'string' || value.length === 0 || value.length > 1024) return false
  if (!value.startsWith('/') || value[1] === '/' || value[1] === '\\') return false
  if (!/^\/[\x21-\x7e]*$/.test(value)) return false
  if (value.includes('\\')) return false
  if (/%(?:25)*(?:2f|5c|0[0-9a-f]|1[0-9a-f]|7f)/i.test(value)) return false
  return true
}

/** Parse a dotted-quad IPv4 literal with the runtime grammar: decimal only,
 * no leading zeros. Returns the address bits, or null when malformed. */
export function parseIpv4(addr: string): bigint | null {
  const parts = addr.split('.')
  if (parts.length !== 4) return null
  let out = 0n
  for (const part of parts) {
    // Decimal only, no leading zeros (matches Rust `Ipv4Addr::from_str`).
    if (!/^(0|[1-9][0-9]{0,2})$/.test(part)) return null
    const n = Number(part)
    if (n > 255) return null
    out = (out << 8n) | BigInt(n)
  }
  return out
}

/** Parse an IPv6 literal with the runtime socket grammar: no zone identifier,
 * strict embedded IPv4 octets. Returns the address bits, or null when malformed. */
export function parseIpv6(addr: string): bigint | null {
  if (addr.includes('%') || isIP(addr) !== 6) return null
  let text = addr
  let tail: bigint | null = null
  const lastColon = text.lastIndexOf(':')
  if (text.slice(lastColon + 1).includes('.')) {
    tail = parseIpv4(text.slice(lastColon + 1))
    if (tail === null) return null
    text = text.slice(0, lastColon + 1) + '0:0'
  }
  const [head, rest] = text.includes('::') ? text.split('::') : [text, undefined]
  const groups = (g: string | undefined) => (g ? g.split(':') : [])
  const left = groups(head)
  const right = rest === undefined ? [] : groups(rest)
  const fill = rest === undefined ? 0 : 8 - left.length - right.length
  if (fill < 0) return null
  const all = [...left, ...Array<string>(fill).fill('0'), ...right]
  if (all.length !== 8) return null
  let out = 0n
  for (const g of all) out = (out << 16n) | BigInt(parseInt(g, 16))
  if (tail !== null) out = (out & ~0xffffffffn) | tail
  return out
}

/** Parse `a.b.c.d/n` or `x::y/n` exactly like the cell's `parse_cidr`: the
 * address must have no bits set beyond the prefix. */
export function parseCidr(
  value: unknown
): { family: 4 | 6; network: bigint; prefix: number } | null {
  if (typeof value !== 'string' || value.length > 64) return null
  const slash = value.indexOf('/')
  if (slash < 0) return null
  const addr = value.slice(0, slash)
  const prefixText = value.slice(slash + 1)
  if (!/^[0-9]{1,3}$/.test(prefixText)) return null
  const prefix = Number(prefixText)
  const v4 = parseIpv4(addr)
  const family: 4 | 6 = v4 !== null ? 4 : 6
  const network = v4 ?? parseIpv6(addr)
  if (network === null) return null
  const width = family === 4 ? 32 : 128
  if (prefix > width) return null
  const hostMask = (1n << BigInt(width - prefix)) - 1n
  if ((network & hostMask) !== 0n) return null
  return { family, network, prefix }
}

/** True for a CIDR that admits every source address (`0.0.0.0/0`, `::/0`). */
export function cidrIsAnyAddress(value: string): boolean {
  return parseCidr(value)?.prefix === 0
}

/** Validate + canonicalize one container. Throws `invalid()` on any fault;
 * `hostnames` is the payload-wide route set (checked, not mutated). */
export function serializeStandaloneContainer(
  c: OfStandaloneContainerView,
  networkIds: ReadonlySet<string>,
  hostnames: ReadonlySet<string>
): Record<string, unknown> {
  if (!validOfIdentifier(c.containerId)) throw invalid('containerId')
  if (typeof c.name !== 'string' || !CONTAINER_NAME_RE.test(c.name)) throw invalid('name')
  if (!validOfIdentifier(c.networkId) || !networkIds.has(c.networkId)) throw invalid('networkId')
  if (!validOfIdentifier(c.deploymentId)) throw invalid('deploymentId')
  if (!validContainerImageDigestRef(c.image)) throw invalid('image')
  if (c.imageCredentialRef !== undefined && !validOfIdentifier(c.imageCredentialRef, 256))
    throw invalid('imageCredentialRef')

  if (!Array.isArray(c.ports) || c.ports.length < 1 || c.ports.length > OF_MAX_CONTAINER_PORTS)
    throw invalid('ports')
  const portNames = new Set<string>()
  const containerPorts = new Set<number>()
  const ports = c.ports.map((p) => {
    if (typeof p.name !== 'string' || !CONTAINER_PORT_NAME_RE.test(p.name))
      throw invalid('ports.name')
    if (portNames.has(p.name)) throw invalid('duplicate ports.name')
    if (!boundedInt(p.containerPort, 1, 65_535) || containerPorts.has(p.containerPort))
      throw invalid('ports.containerPort')
    if (p.protocol !== 'http' && p.protocol !== 'tcp') throw invalid('ports.protocol')
    portNames.add(p.name)
    containerPorts.add(p.containerPort)
    return { name: p.name, containerPort: p.containerPort, protocol: p.protocol }
  })
  const httpPorts = new Set(c.ports.filter((p) => p.protocol === 'http').map((p) => p.name))
  const tcpPorts = new Set(c.ports.filter((p) => p.protocol === 'tcp').map((p) => p.name))

  if (!Array.isArray(c.env) || c.env.length > OF_MAX_CONTAINER_ENV) throw invalid('env')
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
        if (!plainText(e.value, OF_MAX_CONTAINER_ENV_VALUE_BYTES)) throw invalid('env.value')
        return { name: e.name, value: e.value }
      }
      if (e.secretRef !== `ctrsec:${c.containerId}:${e.name}`) throw invalid('env.secretRef')
      if (e.asFile !== undefined && typeof e.asFile !== 'boolean') throw invalid('env.asFile')
      return { name: e.name, secretRef: e.secretRef, ...(e.asFile ? { asFile: true } : {}) }
    })

  if (!Array.isArray(c.routes) || c.routes.length > OF_MAX_CONTAINER_ROUTES) throw invalid('routes')
  const seenRoutes = new Set<string>()
  const routes = [...c.routes]
    .sort((a, b) => (a.hostname < b.hostname ? -1 : a.hostname > b.hostname ? 1 : 0))
    .map((r) => {
      if (!validOfHostname(r.hostname)) throw invalid('routes.hostname')
      if (hostnames.has(r.hostname) || seenRoutes.has(r.hostname))
        throw invalid('duplicate hostname')
      if (!httpPorts.has(r.portName)) throw invalid('routes.portName')
      seenRoutes.add(r.hostname)
      return { hostname: r.hostname, portName: r.portName }
    })

  if (!validContainerInstanceSize(c.instance)) throw invalid('instance')
  if (!Array.isArray(c.volumes) || c.volumes.length > OF_MAX_CONTAINER_VOLUMES)
    throw invalid('volumes')
  if (!boundedInt(c.replicas, 1, OF_MAX_CONTAINER_REPLICAS)) throw invalid('replicas')
  if (c.volumes.length > 0 && c.replicas !== 1) throw invalid('replicas with volumes')
  const volumeIds = new Set<string>()
  const mountPaths = new Set<string>()
  const volumes = [...c.volumes]
    .sort((a, b) => (a.volumeId < b.volumeId ? -1 : a.volumeId > b.volumeId ? 1 : 0))
    .map((v) => {
      if (!validOfIdentifier(v.volumeId) || volumeIds.has(v.volumeId))
        throw invalid('volumes.volumeId')
      if (!validPublishedContainerMountPath(v.mountPath) || mountPaths.has(v.mountPath))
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
    if (h.kind === 'http' && !httpPorts.has(h.portName)) throw invalid('healthCheck.portName')
    if (h.kind === 'http') {
      if (
        typeof h.path !== 'string' ||
        h.path.length > 256 ||
        !validContainerHealthCheckPath(h.path)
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
  const publicTcpIn = c.publicTcp ?? []
  if (!Array.isArray(publicTcpIn) || publicTcpIn.length > OF_MAX_CONTAINER_PUBLIC_TCP)
    throw invalid('publicTcp')
  const exposedPorts = new Set<string>()
  const hostPorts = new Set<number>()
  const publicTcp = [...publicTcpIn]
    .sort((a, b) => (a.portName < b.portName ? -1 : a.portName > b.portName ? 1 : 0))
    .map((e) => {
      if (!tcpPorts.has(e.portName) || exposedPorts.has(e.portName))
        throw invalid('publicTcp.portName')
      if (!boundedInt(e.hostPort, 1024, 65_535) || hostPorts.has(e.hostPort))
        throw invalid('publicTcp.hostPort')
      if (
        !Array.isArray(e.allowCidrs) ||
        e.allowCidrs.length < 1 ||
        e.allowCidrs.length > OF_MAX_PUBLIC_TCP_ALLOW_CIDRS ||
        !e.allowCidrs.every((cidr: unknown) => parseCidr(cidr) !== null)
      )
        throw invalid('publicTcp.allowCidrs')
      exposedPorts.add(e.portName)
      hostPorts.add(e.hostPort)
      return { portName: e.portName, hostPort: e.hostPort, allowCidrs: [...e.allowCidrs] }
    })
  if (c.restartPolicy !== 'always' && c.restartPolicy !== 'onFailure')
    throw invalid('restartPolicy')
  if (c.stopTimeoutSecs !== undefined && !boundedInt(c.stopTimeoutSecs, 1, 3600))
    throw invalid('stopTimeoutSecs')
  if (c.readonlyRootfs !== undefined && typeof c.readonlyRootfs !== 'boolean')
    throw invalid('readonlyRootfs')
  if (c.stopped !== undefined && typeof c.stopped !== 'boolean') throw invalid('stopped')
  // A stopped container renders no active public TCP listeners; the
  // store drops the exposures instead of relying on the cell to skip
  // them, and a view that still carries them is malformed.
  if (c.stopped === true && publicTcp.length > 0) throw invalid('publicTcp with stopped')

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
    ...(publicTcp.length ? { publicTcp } : {}),
    instance: {
      vcpuMicros: c.instance.vcpuMicros,
      memoryMib: c.instance.memoryMib,
      diskMb: c.instance.diskMb,
    },
    replicas: c.replicas,
    ...(healthCheck ? { healthCheck } : {}),
    ...(volumes.length ? { volumes } : {}),
    restartPolicy: c.restartPolicy,
    ...(c.stopTimeoutSecs !== undefined ? { stopTimeoutSecs: c.stopTimeoutSecs } : {}),
    ...(c.readonlyRootfs ? { readonlyRootfs: true } : {}),
    ...(c.stopped ? { stopped: true } : {}),
  }
}

/** Group the standalone state per tenant with validated networks and
 * deduplicated tombstones. Throws on a malformed network / tombstone row
 * (those are plane-authored, never user input — fail the publication). */
export function prepareStandaloneState(state: OfStandaloneState | undefined): {
  networksByTenant: Map<string, NetworkDesired[]>
  containersByTenant: Map<string, OfStandaloneContainerView[]>
  workerNetworks: ReadonlyMap<string, string>
  containerDeletions: ContainerDeletionDesired[]
} {
  const networksByTenant = new Map<string, NetworkDesired[]>()
  const containersByTenant = new Map<string, OfStandaloneContainerView[]>()
  const containerDeletions: ContainerDeletionDesired[] = []
  if (!state) {
    return { networksByTenant, containersByTenant, workerNetworks: new Map(), containerDeletions }
  }
  const seenNetworks = new Set<string>()
  for (const n of state.networks) {
    if (!validOfIdentifier(n.tenantId)) throw invalid('networks.tenantId')
    if (!validOfIdentifier(n.networkId)) throw invalid('networks.networkId')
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
    if (!validOfIdentifier(c.tenantId)) throw invalid('containers.tenantId')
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
    if (!validOfIdentifier(d.tenantId)) throw invalid('containerDeletions.tenantId')
    if (!validOfIdentifier(d.containerId)) throw invalid('containerDeletions.containerId')
    if (d.volumeId !== undefined && !validOfIdentifier(d.volumeId))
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
  if (containerDeletions.length > OF_MAX_CONTAINER_DELETIONS) throw invalid('containerDeletions')
  containerDeletions.sort((a, b) => {
    const ka = `${a.tenantId} ${a.containerId} ${a.volumeId ?? ''}`
    const kb = `${b.tenantId} ${b.containerId} ${b.volumeId ?? ''}`
    return ka < kb ? -1 : ka > kb ? 1 : 0
  })
  const workerNetworks = new Map<string, string>()
  for (const [workerId, networkId] of Object.entries(state.workerNetworks)) {
    if (!validOfIdentifier(networkId)) throw invalid('workerNetworks')
    workerNetworks.set(workerId, networkId)
  }
  return { networksByTenant, containersByTenant, workerNetworks, containerDeletions }
}

/** True when a container declares a raw `tcp` port (capability
 * `containerTcpPorts`; an older cell rejects the unknown protocol). */
export function standaloneStateNeedsTcpPorts(state: OfStandaloneState | undefined): boolean {
  return !!state && state.containers.some((c) => c.ports.some((p) => p.protocol === 'tcp'))
}

/** True when any desired container is stopped (`containerStoppedState`;
 * an older cell rejects the unknown `stopped` field). */
export function standaloneStateNeedsStoppedState(state: OfStandaloneState | undefined): boolean {
  return !!state && state.containers.some((c) => c.stopped === true)
}

/** True when any desired container carries a per-container stop timeout
 * (`containerStopTimeout`; an older cell rejects the unknown field). */
export function standaloneStateNeedsStopTimeout(state: OfStandaloneState | undefined): boolean {
  return !!state && state.containers.some((c) => c.stopTimeoutSecs !== undefined)
}

/** True when the desired content needs the cell's `standaloneContainers`
 * capability (networks, containers, containerService bindings, tombstones). */
export function standaloneStateNeedsCapability(state: OfStandaloneState | undefined): boolean {
  return (
    !!state &&
    (state.networks.length > 0 ||
      state.containers.length > 0 ||
      state.containerDeletions.length > 0 ||
      Object.keys(state.workerNetworks).length > 0)
  )
}
