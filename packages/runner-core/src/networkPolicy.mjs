import { isIP } from 'node:net'
import { RunnerError } from './errors.mjs'

/**
 * Shared build-network egress policy (docs/image-build-pipeline.md §5.3 and
 * docs/build-cache.md §7.2).
 *
 * The runner gives every build a dedicated Docker bridge and a small trusted
 * holder container, then installs an nftables output chain in that network
 * namespace before the first untrusted build workload can use it. The chain
 * allows established traffic and DNS only through the configured public
 * resolvers, drops every non-public destination (including the bridge gateway
 * and operator-declared platform ranges) and accepts the remaining globally
 * routable destinations, optionally narrowed to fixed public TCP ports.
 *
 * Destination rules run after name resolution because they match packet
 * addresses, not names. A public name that resolves to a denied address is
 * therefore still dropped (DNS rebinding).
 */

/** Public resolvers used when BUILD_RUNNER_DNS_SERVERS is not set. */
export const DEFAULT_DNS_SERVERS = Object.freeze([
  '1.1.1.1',
  '1.0.0.1',
  '8.8.8.8',
  '8.8.4.4',
  '2606:4700:4700::1111',
  '2001:4860:4860::8888',
])

/** Explicit cloud metadata endpoints; the ranges below also cover most. */
export const CLOUD_METADATA_ADDRESSES = Object.freeze({
  v4: Object.freeze(['169.254.169.254', '169.254.170.2', '100.100.100.200']),
  v6: Object.freeze(['fd00:ec2::254']),
})

/**
 * Non-public destination ranges from the design. The explicit metadata
 * addresses are still emitted as their own rules so the intent is visible
 * even though the ranges already cover them.
 */
export const BASE_DENY_CIDRS = Object.freeze({
  v4: Object.freeze([
    '0.0.0.0/8',
    '10.0.0.0/8',
    '100.64.0.0/10',
    '127.0.0.0/8',
    '169.254.0.0/16',
    '172.16.0.0/12',
    '192.168.0.0/16',
    '224.0.0.0/4',
    '240.0.0.0/4',
  ]),
  v6: Object.freeze([
    '::/128',
    '::1/128',
    // IPv4-mapped and NAT64 forms could otherwise smuggle a denied IPv4
    // destination past the IPv4 set.
    '::ffff:0:0/96',
    '64:ff9b::/96',
    'fc00::/7',
    'fe80::/10',
    'ff00::/8',
  ]),
})

const TABLE = 'openflare_build'
const SAFE_IMAGE = /^[A-Za-z0-9][A-Za-z0-9._/:@+-]{0,511}$/
const DOCKER_IMAGE_ID = /^sha256:[0-9a-f]{64}$/

/**
 * @param {string} message
 * @param {unknown} [error]
 * @returns {never}
 */
function policyFailure(message, error) {
  throw new RunnerError('BUILD_NETWORK_POLICY_FAILED', message, {
    step: 'build',
    ...(error === undefined ? {} : { cause: error }),
  })
}

/**
 * @param {string} input
 * @returns {bigint | null}
 */
function ipv4ToBigInt(input) {
  const parts = input.split('.')
  if (parts.length !== 4) return null
  let value = 0n
  for (const part of parts) {
    if (!/^[0-9]{1,3}$/.test(part)) return null
    const octet = Number(part)
    if (octet < 0 || octet > 255) return null
    value = (value << 8n) | BigInt(octet)
  }
  return value
}

/**
 * @param {string} input
 * @returns {bigint | null}
 */
function ipv6ToBigInt(input) {
  if (input.includes('%')) return null
  let address = input.toLowerCase()
  const lastColon = address.lastIndexOf(':')
  const lastPart = address.slice(lastColon + 1)
  if (lastPart.includes('.')) {
    const ipv4 = ipv4ToBigInt(lastPart)
    if (ipv4 === null) return null
    address = `${address.slice(0, lastColon + 1)}${(ipv4 >> 16n).toString(16)}:${(
      ipv4 & 0xffffn
    ).toString(16)}`
  }
  const sides = address.split('::')
  if (sides.length > 2) return null
  /** @param {string} side @returns {number[]} */
  const parseSide = (side) => {
    if (side === '') return []
    const parts = side.split(':')
    const parsed = []
    for (const part of parts) {
      if (!/^[0-9a-f]{1,4}$/.test(part)) return []
      parsed.push(Number.parseInt(part, 16))
    }
    return parsed
  }
  const left = parseSide(sides[0] ?? '')
  const right = parseSide(sides[1] ?? '')
  if (left.length === 0 && sides[0] !== '') return null
  if (right.length === 0 && sides.length === 2 && sides[1] !== '') return null
  let hextets
  if (sides.length === 1) {
    if (left.length !== 8) return null
    hextets = left
  } else {
    const missing = 8 - left.length - right.length
    if (missing < 1) return null
    hextets = [...left, ...Array.from({ length: missing }, () => 0), ...right]
  }
  let value = 0n
  for (const hextet of hextets) value = (value << 16n) | BigInt(hextet)
  return value
}

/**
 * @param {string} address
 * @returns {{ version: 4 | 6, value: bigint } | null}
 */
export function parseIpAddress(address) {
  const literal = address.startsWith('[') && address.endsWith(']') ? address.slice(1, -1) : address
  const version = isIP(literal)
  if (version === 4) {
    const value = ipv4ToBigInt(literal)
    return value === null ? null : { version: 4, value }
  }
  if (version === 6) {
    const value = ipv6ToBigInt(literal)
    return value === null ? null : { version: 6, value }
  }
  return null
}

/**
 * Parse and validate `address/prefix`.
 *
 * @param {string} cidr
 * @returns {{ version: 4 | 6, start: bigint, end: bigint, prefix: number, text: string }}
 */
export function parseCidr(cidr) {
  const text = typeof cidr === 'string' ? cidr.trim() : ''
  const slash = text.indexOf('/')
  if (slash <= 0 || slash !== text.lastIndexOf('/')) {
    policyFailure(`invalid build-network CIDR: ${text || '(empty)'}`)
  }
  const address = text.slice(0, slash)
  const prefixText = text.slice(slash + 1)
  if (!/^[0-9]{1,3}$/.test(prefixText)) {
    policyFailure(`invalid build-network CIDR prefix: ${text}`)
  }
  const parsed = parseIpAddress(address)
  if (!parsed) policyFailure(`invalid build-network CIDR address: ${text}`)
  const bits = parsed.version === 4 ? 32 : 128
  const prefix = Number(prefixText)
  if (prefix < 0 || prefix > bits) {
    policyFailure(`invalid build-network CIDR prefix length: ${text}`)
  }
  const hostBits = BigInt(bits - prefix)
  const max = (1n << BigInt(bits)) - 1n
  const hostMask = (1n << hostBits) - 1n
  const start = parsed.value & (max ^ hostMask)
  const end = start | hostMask
  return { version: parsed.version, start, end, prefix, text }
}

/**
 * Format an address in the canonical lowercase form nftables uses in a
 * readback. IPv4-mapped IPv6 addresses keep their dotted tail.
 *
 * @param {4 | 6} version
 * @param {bigint} value
 * @returns {string}
 */
function formatIpAddress(version, value) {
  if (version === 4) {
    return [24n, 16n, 8n, 0n].map((shift) => String((value >> shift) & 0xffn)).join('.')
  }
  if (value >> 32n === 0xffffn) {
    return `::ffff:${formatIpAddress(4, value & 0xffffffffn)}`
  }
  const hextets = Array.from({ length: 8 }, (_, index) =>
    Number((value >> BigInt((7 - index) * 16)) & 0xffffn)
  )
  let bestStart = -1
  let bestLength = 0
  for (let index = 0; index < hextets.length; index += 1) {
    if (hextets[index] !== 0) continue
    let end = index
    while (end + 1 < hextets.length && hextets[end + 1] === 0) end += 1
    const length = end - index + 1
    if (length > bestLength) {
      bestStart = index
      bestLength = length
    }
    index = end
  }
  /** @param {number[]} parts @returns {string} */
  const formatSide = (parts) => parts.map((part) => part.toString(16)).join(':')
  if (bestLength < 2) return formatSide(hextets)
  const left = formatSide(hextets.slice(0, bestStart))
  const right = formatSide(hextets.slice(bestStart + bestLength))
  return `${left}::${right}`
}

/**
 * Canonical network form of a validated CIDR, as nftables prints it.
 *
 * @param {string} cidr
 * @returns {{ text: string, host: string, version: 4 | 6 }}
 */
function canonicalCidr(cidr) {
  const parsed = parseCidr(cidr)
  const address = formatIpAddress(parsed.version, parsed.start)
  return {
    text: `${address}/${parsed.prefix}`,
    host: address,
    version: parsed.version,
  }
}

/**
 * @param {string} text
 * @returns {string}
 */
function escapeRegExp(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/**
 * Whether an nftables readback contains one complete address/CIDR token. The
 * token boundary prevents `10.0.0.0/8` from matching inside a wider or longer
 * element.
 *
 * @param {string} stdout
 * @param {string} token
 * @returns {boolean}
 */
function readbackIncludesToken(stdout, token) {
  return new RegExp(`(^|[\\s,{])${escapeRegExp(token)}([\\s,}]|$)`, 'm').test(stdout)
}

/**
 * nftables omits the host prefix length in set readbacks (`/32` and `/128`).
 * Accept either that canonical form or the explicit prefix form.
 *
 * @param {string} stdout
 * @param {string} cidr
 * @returns {boolean}
 */
function readbackIncludesCidr(stdout, cidr) {
  const canonical = canonicalCidr(cidr)
  const parsed = parseCidr(cidr)
  const bareHostIsCanonical =
    (parsed.version === 4 && parsed.prefix === 32) ||
    (parsed.version === 6 && parsed.prefix === 128)
  return (
    readbackIncludesToken(stdout, canonical.text) ||
    (bareHostIsCanonical && readbackIncludesToken(stdout, canonical.host)) ||
    readbackIncludesToken(stdout, parsed.text)
  )
}

/**
 * Canonical literal in a rule, for example a resolver or registry exception.
 *
 * @param {string} address
 * @returns {{ text: string, version: 4 | 6 }}
 */
function canonicalAddress(address) {
  const parsed = parseIpAddress(address)
  if (!parsed) policyFailure(`invalid build-network address: ${address}`)
  return { text: formatIpAddress(parsed.version, parsed.value), version: parsed.version }
}

/**
 * @param {string} address
 * @returns {string}
 */
function hostCidr(address) {
  const parsed = parseIpAddress(address)
  if (!parsed) policyFailure(`invalid build-network address: ${address}`)
  return `${address}/${parsed.version === 4 ? 32 : 128}`
}

/**
 * Remove ranges already contained by a wider range. nftables interval sets
 * reject overlapping elements, and operator platform ranges commonly overlap
 * the base private ranges.
 *
 * @param {string[]} cidrs
 * @returns {string[]}
 */
export function normalizeCidrs(cidrs) {
  const parsed = cidrs.map(parseCidr)
  parsed.sort((left, right) => {
    if (left.version !== right.version) return left.version - right.version
    if (left.prefix !== right.prefix) return left.prefix - right.prefix
    return left.start < right.start ? -1 : left.start > right.start ? 1 : 0
  })
  /** @type {typeof parsed} */
  const kept = []
  for (const candidate of parsed) {
    if (
      kept.some(
        (outer) =>
          outer.version === candidate.version &&
          outer.start <= candidate.start &&
          outer.end >= candidate.end
      )
    ) {
      continue
    }
    kept.push(candidate)
  }
  return kept.map((entry) => `${formatIpAddress(entry.version, entry.start)}/${entry.prefix}`)
}

/**
 * @param {string} address
 * @param {string} cidr
 * @returns {boolean}
 */
function addressInCidr(address, cidr) {
  const parsedAddress = parseIpAddress(address)
  if (!parsedAddress) return false
  const parsedCidr = parseCidr(cidr)
  return (
    parsedAddress.version === parsedCidr.version &&
    parsedAddress.value >= parsedCidr.start &&
    parsedAddress.value <= parsedCidr.end
  )
}

/**
 * @param {string} address
 * @returns {boolean}
 */
export function isCloudMetadataAddress(address) {
  return (
    CLOUD_METADATA_ADDRESSES.v4.some((entry) => addressInCidr(address, `${entry}/32`)) ||
    CLOUD_METADATA_ADDRESSES.v6.some((entry) => addressInCidr(address, `${entry}/128`))
  )
}

/**
 * True only for an address outside every denied range. Resolver configuration
 * uses this so a build cannot be pointed at a plane, cell or loopback resolver.
 *
 * @param {string} address
 * @returns {boolean}
 */
export function isGloballyRoutableAddress(address) {
  if (isCloudMetadataAddress(address)) return false
  for (const cidr of [...BASE_DENY_CIDRS.v4, ...BASE_DENY_CIDRS.v6]) {
    if (addressInCidr(address, cidr)) return false
  }
  return true
}

/**
 * Validate and de-duplicate the operator resolver list. An empty list, a
 * non-IP entry or a non-public address fails closed: the runner cannot prove
 * which resolver the build would otherwise use.
 *
 * @param {string | string[] | undefined} input
 * @param {string} [name] environment variable name used in diagnostics
 * @returns {string[]}
 */
export function parseDnsServers(input, name = 'BUILD_RUNNER_DNS_SERVERS') {
  const values =
    input === undefined
      ? [...DEFAULT_DNS_SERVERS]
      : Array.isArray(input)
        ? input
        : String(input)
            .split(',')
            .map((entry) => entry.trim())
            .filter((entry) => entry !== '')
  if (values.length === 0) policyFailure('at least one public DNS resolver is required')
  /** @type {string[]} */
  const result = []
  for (const value of values) {
    const address = value.startsWith('[') && value.endsWith(']') ? value.slice(1, -1) : value
    if (!parseIpAddress(address)) {
      policyFailure(`${name} entry is not an IP address: ${value}`)
    }
    if (!isGloballyRoutableAddress(address)) {
      policyFailure(`${name} entry is not a public resolver: ${address}`)
    }
    if (!result.includes(address)) result.push(address)
  }
  return result
}

/**
 * Parse the claim's push registry (`host` or `host:port`) into the endpoint
 * the daemon must reach to push. The claim shape is already validated, so
 * this re-check is defence in depth: anything else fails closed.
 *
 * @param {string} registry
 * @returns {{ hostname: string, port: number }}
 */
export function parseRegistryEndpoint(registry) {
  const text = typeof registry === 'string' ? registry.trim().toLowerCase() : ''
  const colon = text.lastIndexOf(':')
  let hostname = text
  let port = 443
  if (colon > 0 && /^[0-9]+$/.test(text.slice(colon + 1))) {
    hostname = text.slice(0, colon)
    port = Number(text.slice(colon + 1))
  }
  if (
    !/^[a-z0-9][a-z0-9.-]{0,251}$/.test(hostname) ||
    !Number.isSafeInteger(port) ||
    port < 1 ||
    port > 65_535
  ) {
    policyFailure(`push registry endpoint is invalid: ${registry || '(empty)'}`)
  }
  return { hostname, port }
}

/**
 * True for loopback addresses. A registry that resolves to loopback inside
 * the daemon's network namespace is the daemon itself, never the registry,
 * so the egress exception must refuse it rather than open a loopback hole.
 *
 * @param {string} address
 * @returns {boolean}
 */
export function isLoopbackAddress(address) {
  const parsed = parseIpAddress(address)
  if (!parsed) return false
  return parsed.version === 4 ? parsed.value >> 24n === 127n : parsed.value === 1n
}

/**
 * Validate the narrow registry exception to the public-only policy: the
 * resolved addresses of the claim's push registry host, on its port only.
 * Metadata and loopback addresses are refused even though a DNS answer
 * could otherwise smuggle them in.
 *
 * @param {{ address: string, port: number }[]} allowTcp
 * @returns {{ address: string, port: number, version: 4 | 6 }[]}
 */
export function validateRegistryAllowTcp(allowTcp) {
  return allowTcp.map((entry) => {
    const parsed = parseIpAddress(entry?.address ?? '')
    if (!parsed)
      policyFailure(
        `registry exception address is not an IP address: ${entry?.address ?? '(empty)'}`
      )
    if (!Number.isSafeInteger(entry.port) || entry.port < 1 || entry.port > 65_535) {
      policyFailure(`registry exception port is invalid for ${entry.address}`)
    }
    if (isCloudMetadataAddress(entry.address)) {
      policyFailure(`registry exception must not allow a cloud metadata address: ${entry.address}`)
    }
    if (isLoopbackAddress(entry.address)) {
      policyFailure(`registry exception must not allow a loopback address: ${entry.address}`)
    }
    return { address: entry.address, port: entry.port, version: parsed.version }
  })
}

/**
 * Validate operator-declared extra denied ranges (plane, cell and registry
 * networks).
 *
 * @param {string | string[] | undefined} input
 * @returns {string[]}
 */
export function parseDenyCidrs(input) {
  const values =
    input === undefined
      ? []
      : Array.isArray(input)
        ? input
        : String(input)
            .split(',')
            .map((entry) => entry.trim())
            .filter((entry) => entry !== '')
  /** @type {string[]} */
  const result = []
  for (const value of values) {
    const parsed = parseCidr(value)
    if (!result.includes(parsed.text)) result.push(parsed.text)
  }
  return result
}

/**
 * @param {string} image
 * @returns {string}
 */
export function validateNetworkImage(image) {
  if (typeof image !== 'string' || !(SAFE_IMAGE.test(image) || DOCKER_IMAGE_ID.test(image))) {
    policyFailure('build-network holder image reference is invalid')
  }
  return image
}

/** @param {string} buildId */
export function buildNetworkName(buildId) {
  if (!/^bld_[0-9a-f]{24}$/.test(buildId)) {
    policyFailure('build id is invalid for a build network')
  }
  return `ofbn-${buildId.slice(4)}`
}

/** @param {string} buildId */
export function buildNetworkHolderName(buildId) {
  if (!/^bld_[0-9a-f]{24}$/.test(buildId)) {
    policyFailure('build id is invalid for a build-network holder')
  }
  return `ofnh-${buildId.slice(4)}`
}

/**
 * `docker network create` argv. Inter-container communication is disabled so
 * two containers on the build bridge cannot talk to each other; the build
 * still reaches public addresses through the bridge NAT.
 *
 * `allowRegistryPeer` enables it for a bridge the runner attaches the local
 * build registry to (see localRegistryAttachArguments). The bridge then holds
 * exactly the daemon and the registry; the daemon's own egress chain still
 * limits it to the registry port, and every build has its own bridge, so
 * builds never share a peer.
 *
 * @param {{ networkName: string, buildId: string, runnerId: string, allowRegistryPeer?: boolean }} input
 * @returns {string[]}
 */
export function buildNetworkCreateArguments(input) {
  return [
    'network',
    'create',
    '--driver',
    'bridge',
    '--label',
    'openflare.component=image-build-network',
    '--label',
    `openflare.build=${input.buildId}`,
    '--label',
    `openflare.runner=${input.runnerId}`,
    '--opt',
    `com.docker.network.bridge.enable_icc=${input.allowRegistryPeer === true ? 'true' : 'false'}`,
    input.networkName,
  ]
}

/**
 * Label an operator puts on a build registry container running on the same
 * Docker host as the runner. Linux Docker drops traffic routed between two
 * user-defined bridges, so a daemon on its per-build bridge cannot reach the
 * registry at its address on another bridge; the runner instead attaches the
 * labelled registry to the build bridge for the build's lifetime.
 */
export const LOCAL_REGISTRY_LABEL = 'openflare.build-registry=true'

/** `docker ps` argv listing running containers that carry LOCAL_REGISTRY_LABEL. */
export function localRegistryListArguments() {
  return ['ps', '--quiet', '--no-trunc', '--filter', `label=${LOCAL_REGISTRY_LABEL}`]
}

/**
 * `docker inspect` argv printing one `<id> <networks json>` line per container.
 *
 * @param {string[]} containerIds
 * @returns {string[]}
 */
export function localRegistryInspectArguments(containerIds) {
  return ['inspect', '--format', '{{.Id}} {{json .NetworkSettings.Networks}}', ...containerIds]
}

/**
 * @param {string} networkName
 * @param {string} containerId
 * @returns {string[]}
 */
export function localRegistryAttachArguments(networkName, containerId) {
  return ['network', 'connect', networkName, containerId]
}

/**
 * Parse `localRegistryInspectArguments` output into each container's
 * addresses per network. Malformed output fails closed.
 *
 * @param {string} stdout
 * @returns {{ id: string, networks: Map<string, string[]> }[]}
 */
export function parseLocalRegistryInspect(stdout) {
  /** @type {{ id: string, networks: Map<string, string[]> }[]} */
  const containers = []
  for (const line of stdout.split('\n')) {
    const trimmed = line.trim()
    if (trimmed === '') continue
    const space = trimmed.indexOf(' ')
    const id = space === -1 ? trimmed : trimmed.slice(0, space)
    if (!/^[0-9a-f]{64}$/.test(id)) policyFailure('local registry inspect returned an invalid id')
    let parsed
    try {
      parsed = JSON.parse(trimmed.slice(space + 1))
    } catch {
      policyFailure('local registry inspect returned malformed networks')
    }
    /** @type {Map<string, string[]>} */
    const networks = new Map()
    if (parsed !== null && typeof parsed === 'object') {
      for (const [name, settings] of Object.entries(parsed)) {
        /** @type {string[]} */
        const addresses = []
        for (const key of ['IPAddress', 'GlobalIPv6Address']) {
          const value = settings?.[key]
          if (typeof value === 'string' && value !== '') addresses.push(value)
        }
        networks.set(name, addresses)
      }
    }
    containers.push({ id, networks })
  }
  return containers
}

/**
 * `docker network inspect` argv printing the ids of the containers still
 * attached to a network, one per line.
 *
 * @param {string} networkName
 * @returns {string[]}
 */
export function buildNetworkEndpointsArguments(networkName) {
  return [
    'network',
    'inspect',
    '--format',
    '{{range $id, $endpoint := .Containers}}{{println $id}}{{end}}',
    networkName,
  ]
}

/**
 * @param {string} networkName
 * @param {string} containerId
 * @returns {string[]}
 */
export function buildNetworkDisconnectArguments(networkName, containerId) {
  return ['network', 'disconnect', '--force', networkName, containerId]
}

/**
 * The holder is a trusted, idle network-namespace anchor. It runs as root only
 * because nftables needs NET_ADMIN; it executes no build input and no shell.
 *
 * @param {{ holderName: string, image: string, networkName: string, buildId: string, runnerId: string }} input
 * @returns {string[]}
 */
export function buildNetworkHolderRunArguments(input) {
  return [
    'run',
    '--detach',
    `--name=${input.holderName}`,
    '--label',
    'openflare.component=image-build-network-holder',
    '--label',
    `openflare.build=${input.buildId}`,
    '--label',
    `openflare.runner=${input.runnerId}`,
    `--network=${input.networkName}`,
    '--user=0:0',
    '--read-only',
    '--cap-drop=ALL',
    '--cap-add=NET_ADMIN',
    '--security-opt=no-new-privileges',
    '--pids-limit=64',
    '--memory=64m',
    '--cpus=0.25',
    '--entrypoint=/bin/sleep',
    validateNetworkImage(input.image),
    'infinity',
  ]
}

/** @param {string} networkName */
export function buildNetworkInspectArguments(networkName) {
  return ['network', 'inspect', '--format', '{{json .IPAM.Config}}', networkName]
}

/**
 * First host address (network + 1) of a subnet, or null when unparsable.
 *
 * @param {unknown} subnet
 * @returns {string | null}
 */
function firstHostAddress(subnet) {
  if (typeof subnet !== 'string') return null
  const slash = subnet.indexOf('/')
  if (slash <= 0) return null
  const parsed = parseIpAddress(subnet.slice(0, slash))
  if (!parsed) return null
  let cidr
  try {
    cidr = parseCidr(subnet)
  } catch {
    return null
  }
  const bits = parsed.version === 4 ? 32 : 128
  if (cidr.prefix >= bits) return null
  const value = cidr.start + 1n
  if (parsed.version === 4) {
    return [24n, 16n, 8n, 0n].map((shift) => String((value >> shift) & 0xffn)).join('.')
  }
  return Array.from({ length: 8 }, (_, index) =>
    ((value >> BigInt((7 - index) * 16)) & 0xffffn).toString(16)
  ).join(':')
}

/**
 * @param {string} stdout
 * @returns {string[]}
 */
export function parseNetworkGatewayAddresses(stdout) {
  /** @type {unknown} */
  let decoded
  try {
    decoded = JSON.parse(stdout.trim())
  } catch (error) {
    policyFailure('build-network inspect output is not valid JSON', error)
  }
  if (!Array.isArray(decoded)) {
    policyFailure('build-network inspect output has an invalid shape')
  }
  if (decoded.length === 0) {
    policyFailure('build-network inspect output has no IPAM configuration')
  }
  /** @type {string[]} */
  const gateways = []
  for (const entry of decoded) {
    if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) {
      policyFailure('build-network inspect output has an invalid IPAM entry')
    }
    const record = /** @type {Record<string, unknown>} */ (entry)
    // Docker 28 omits an auto-assigned gateway from IPAM.Config (29 reports
    // it). The default IPAM driver always gives the bridge the first host
    // address of the subnet, so derive it rather than leave the gateway
    // undenied. A present but malformed value is not ignored: this parser is
    // part of the egress boundary and cannot prove which host address to deny.
    let gateway = null
    if (record.Gateway !== undefined && record.Gateway !== null && record.Gateway !== '') {
      if (typeof record.Gateway !== 'string' || !parseIpAddress(record.Gateway)) {
        policyFailure('build-network inspect output has an invalid gateway address')
      }
      gateway = record.Gateway
    } else {
      gateway = firstHostAddress(record.Subnet)
      if (gateway === null) {
        policyFailure('build-network inspect output has no derivable gateway address')
      }
    }
    if (!gateways.includes(gateway)) gateways.push(gateway)
  }
  return gateways
}

/**
 * @param {{
 *   denyCidrs?: string[],
 *   resolvers?: string[],
 *   gatewayAddresses?: string[],
 *   allowTcp?: { address: string, port: number }[],
 *   publicTcpPorts?: number[],
 * }} [input]
 * @returns {string}
 */
export function buildEgressRuleset(input = {}) {
  const resolvers = parseDnsServers(input.resolvers)
  const registryAllow = validateRegistryAllowTcp(input.allowTcp ?? [])
  const publicTcpPorts =
    input.publicTcpPorts === undefined
      ? null
      : input.publicTcpPorts.map((port) => {
          if (!Number.isSafeInteger(port) || port < 1 || port > 65_535) {
            policyFailure(`public TCP egress port is invalid: ${port}`)
          }
          return port
        })
  const extraDeny = parseDenyCidrs(input.denyCidrs)
  const gateways = (input.gatewayAddresses ?? []).map(hostCidr)
  const deny = [...BASE_DENY_CIDRS.v4, ...BASE_DENY_CIDRS.v6, ...extraDeny, ...gateways]
  const denyV4 = normalizeCidrs(deny.filter((entry) => parseCidr(entry).version === 4))
  const denyV6 = normalizeCidrs(deny.filter((entry) => parseCidr(entry).version === 6))
  const resolversV4 = resolvers.filter((entry) => parseIpAddress(entry)?.version === 4)
  const resolversV6 = resolvers.filter((entry) => parseIpAddress(entry)?.version === 6)

  /** @type {string[]} */
  const lines = [`table inet ${TABLE} {`]
  lines.push('  set deny_v4 {', '    type ipv4_addr', '    flags interval', '    elements = {')
  for (const cidr of denyV4) lines.push(`      ${cidr},`)
  lines.push('    }', '  }')
  lines.push('  set deny_v6 {', '    type ipv6_addr', '    flags interval', '    elements = {')
  for (const cidr of denyV6) lines.push(`      ${cidr},`)
  lines.push('    }', '  }')
  lines.push('  chain output {', '    type filter hook output priority 0; policy drop;')
  lines.push('    ct state established,related accept')
  // Docker's embedded resolver lives on 127.0.0.11 inside a user-defined
  // bridge and forwards only to the --dns upstreams supplied to the daemon.
  // DNAT rewrites the query to a random resolver port, so the address is
  // allowed as a whole; no other loopback destination is reachable.
  lines.push('    ip daddr 127.0.0.11 accept')
  for (const resolver of resolversV4) {
    lines.push(`    udp dport 53 ip daddr ${resolver} accept`)
    lines.push(`    tcp dport 53 ip daddr ${resolver} accept`)
  }
  for (const resolver of resolversV6) {
    lines.push(`    udp dport 53 ip6 daddr ${resolver} accept`)
    lines.push(`    tcp dport 53 ip6 daddr ${resolver} accept`)
  }
  // The one narrow exception to the public-only policy: the daemon itself
  // must reach the configured push registry (image-build-pipeline §5.3).
  // Build steps share the daemon's namespace, so they can reach the same
  // host:port — but without push credentials the registry answers only
  // authentication errors, and metadata/plane destinations stay dropped.
  for (const entry of registryAllow) {
    lines.push(
      entry.version === 4
        ? `    tcp dport ${entry.port} ip daddr ${entry.address} accept`
        : `    tcp dport ${entry.port} ip6 daddr ${entry.address} accept`
    )
  }
  lines.push(
    `    ip daddr { ${CLOUD_METADATA_ADDRESSES.v4.join(', ')} } drop`,
    `    ip6 daddr ${CLOUD_METADATA_ADDRESSES.v6[0]} drop`,
    '    udp dport 53 drop',
    '    tcp dport 53 drop',
    '    ip daddr @deny_v4 drop',
    '    ip6 daddr @deny_v6 drop'
  )
  if (publicTcpPorts === null) {
    // Everything left is a globally routable destination.
    lines.push('    accept')
  } else {
    for (const port of [...new Set(publicTcpPorts)].sort((left, right) => left - right)) {
      lines.push(`    tcp dport ${port} accept`)
    }
  }
  lines.push('  }', '}', '')
  return lines.join('\n')
}

/**
 * Apply the ruleset through the holder's network namespace. The ruleset is
 * passed on stdin, never through a shell or a host path.
 *
 * @param {string} holderName
 * @returns {string[]}
 */
export function buildNetworkRulesExecArguments(holderName) {
  return ['exec', '-i', holderName, 'nft', '-f', '-']
}

/**
 * Read the installed table back so a silent nft failure cannot leave the
 * sandbox open.
 *
 * @param {string} holderName
 * @returns {string[]}
 */
export function buildNetworkVerifyExecArguments(holderName) {
  return ['exec', holderName, 'nft', 'list', 'table', 'inet', TABLE]
}

/** @param {string} holderName */
export function buildNetworkHolderRemoveArguments(holderName) {
  return ['rm', '--force', holderName]
}

/** @param {string} networkName */
export function buildNetworkRemoveArguments(networkName) {
  return ['network', 'rm', networkName]
}

/**
 * Extract the body lines of a named nftables block. Brace depth is tracked so
 * multiline `elements = { ... }` membership in a set cannot be mistaken for
 * the end of that set, and inline anonymous sets cannot end a chain early.
 *
 * @param {string} stdout
 * @param {'set' | 'chain'} kind
 * @param {string} name
 * @returns {string[] | null}
 */
function nftBlockLines(stdout, kind, name) {
  const lines = stdout.split('\n')
  const start = lines.findIndex((line) =>
    new RegExp(`^\\s*${kind} ${escapeRegExp(name)}\\s*\\{\\s*$`).test(line)
  )
  if (start === -1) return null
  /** @type {string[]} */
  const body = []
  let depth = 1
  for (let index = start + 1; index < lines.length; index += 1) {
    const line = lines[index]
    depth += (line.match(/\{/g) ?? []).length
    depth -= (line.match(/\}/g) ?? []).length
    if (depth === 0) return body
    body.push(line)
  }
  return null
}

/**
 * Extract the trimmed rules from the generated output base chain. nftables
 * prints one rule per line for this table; treating the rest of the table as
 * rules would make set-element text look like chain policy.
 *
 * @param {string} stdout
 * @returns {string[] | null}
 */
function outputChainRules(stdout) {
  const body = nftBlockLines(stdout, 'chain', 'output')
  if (body === null) return null
  return body.map((line) => line.trim()).filter((line) => line !== '')
}

/**
 * Canonical DNS exception rules for resolver literals as nftables prints them.
 *
 * @param {string[]} resolvers
 * @returns {string[]}
 */
function resolverAcceptRules(resolvers) {
  return resolvers.flatMap((resolverInput) => {
    const resolver = canonicalAddress(resolverInput)
    const family = resolver.version === 4 ? 'ip' : 'ip6'
    return [
      `udp dport 53 ${family} daddr ${resolver.text} accept`,
      `tcp dport 53 ${family} daddr ${resolver.text} accept`,
    ]
  })
}

/**
 * Canonical registry exception rules as nftables prints them.
 *
 * @param {{ address: string, port: number }[]} allowTcp
 * @returns {string[]}
 */
function registryAcceptRules(allowTcp) {
  return allowTcp.map((entry) => {
    const address = canonicalAddress(entry.address)
    const family = address.version === 4 ? 'ip' : 'ip6'
    return `tcp dport ${entry.port} ${family} daddr ${address.text} accept`
  })
}

/**
 * Validate that the readback is the policy the runner intended, not an empty
 * or unrelated table. This is semantic rather than a string comparison
 * because nftables canonicalizes addresses and folds host `/32` and `/128`
 * prefixes in set output. Besides static boundary rules, callers pass the
 * exact resolvers, denied ranges, registry exceptions and public TCP ports
 * they requested; missing or reordered final accepts fail closed.
 *
 * @param {string} stdout
 * @param {{
 *   denyCidrs?: string[],
 *   resolvers?: string[],
 *   gatewayAddresses?: string[],
 *   allowTcp?: { address: string, port: number }[],
 *   publicTcpPorts?: number[],
 * }} [expectations]
 * @returns {boolean}
 */
export function verifyEgressRuleset(stdout, expectations = {}) {
  if (typeof stdout !== 'string') return false
  /** @type {string[]} */
  let extraDeny
  /** @type {string[]} */
  let resolvers
  /** @type {{ address: string, port: number, version: 4 | 6 }[]} */
  let allowTcp
  /** @type {number[] | null} */
  let publicTcpPorts
  /** @type {string[]} */
  let expectedDeny
  try {
    extraDeny = parseDenyCidrs(expectations.denyCidrs)
    resolvers = parseDnsServers(expectations.resolvers)
    allowTcp = validateRegistryAllowTcp(expectations.allowTcp ?? [])
    publicTcpPorts =
      expectations.publicTcpPorts === undefined
        ? null
        : expectations.publicTcpPorts.map((port) => {
            if (!Number.isSafeInteger(port) || port < 1 || port > 65_535) return -1
            return port
          })
    expectedDeny = normalizeCidrs([
      ...BASE_DENY_CIDRS.v4,
      ...BASE_DENY_CIDRS.v6,
      ...extraDeny,
      ...(expectations.gatewayAddresses ?? []).map(hostCidr),
    ])
  } catch {
    return false
  }
  if (publicTcpPorts !== null && publicTcpPorts.some((port) => port === -1)) return false

  const rules = outputChainRules(stdout)
  if (rules === null) return false
  if ((stdout.match(/type filter hook output/g) ?? []).length !== 1) return false
  const typeRule = rules.find((rule) => rule.startsWith('type filter hook output'))
  if (!typeRule?.includes('policy drop')) return false
  if (!stdout.includes(`table inet ${TABLE}`)) return false

  const denySetV4 = nftBlockLines(stdout, 'set', 'deny_v4')?.join('\n') ?? null
  const denySetV6 = nftBlockLines(stdout, 'set', 'deny_v6')?.join('\n') ?? null
  if (denySetV4 === null || denySetV6 === null) return false
  for (const cidr of expectedDeny) {
    const setText = parseCidr(cidr).version === 4 ? denySetV4 : denySetV6
    if (!readbackIncludesCidr(setText, cidr)) return false
  }

  /** @param {string} rule @returns {number} */
  const ruleIndex = (rule) => rules.indexOf(rule)
  /** @type {number[]} */
  const dropIndexes = []
  for (const [index, rule] of rules.entries()) {
    if (/(?:^|\s)drop\s*$/.test(rule)) dropIndexes.push(index)
  }
  if (dropIndexes.length === 0) return false
  const firstDrop = Math.min(...dropIndexes)
  const lastDrop = Math.max(...dropIndexes)

  for (const rule of [
    'udp dport 53 drop',
    'tcp dport 53 drop',
    'ip daddr @deny_v4 drop',
    'ip6 daddr @deny_v6 drop',
  ]) {
    if (ruleIndex(rule) === -1) return false
  }
  for (const [address, family] of [
    ...CLOUD_METADATA_ADDRESSES.v4.map((entry) => [entry, 'ip']),
    ...CLOUD_METADATA_ADDRESSES.v6.map((entry) => [entry, 'ip6']),
  ]) {
    const unconditionalDrop = new RegExp(`^${family} daddr (?:\\{[^}]+\\}|\\S+) drop$`)
    const index = rules.findIndex(
      (line) => unconditionalDrop.test(line) && readbackIncludesToken(line, address)
    )
    if (index === -1) return false
  }

  const finalAccepts =
    publicTcpPorts === null
      ? ['accept']
      : [...new Set(publicTcpPorts)]
          .sort((left, right) => left - right)
          .map((port) => `tcp dport ${port} accept`)
  const exceptionAccepts = [
    'ct state established,related accept',
    'ip daddr 127.0.0.11 accept',
    ...resolverAcceptRules(resolvers),
    ...registryAcceptRules(allowTcp),
  ]
  const allowedAccepts = new Set([...exceptionAccepts, ...finalAccepts])
  for (const rule of rules) {
    if (/(?:^|\s)accept\s*$/.test(rule) && !allowedAccepts.has(rule)) return false
    if (/(?:^|\s)(?:jump|goto)\s/.test(rule)) return false
  }
  for (const rule of exceptionAccepts) {
    const index = ruleIndex(rule)
    if (index === -1 || index >= firstDrop) return false
  }
  for (const rule of finalAccepts) {
    if (rules.filter((candidate) => candidate === rule).length !== 1) return false
  }

  const tail = rules.slice(lastDrop + 1)
  if (tail.length !== finalAccepts.length) return false
  return tail.every((rule, index) => rule === finalAccepts[index])
}
