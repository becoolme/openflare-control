// Opt-in Containers rendering for the all-in-one cell. Shared by init-cell
// and its tests. With the feature OFF every function here is the identity:
// the default install's rendered configs stay byte-identical.
//
// Contract (openflare runtime, pinned by OPENFLARE_CONTRACT_REV):
//   - of-host [render] needs containerAgentDir / containerAgentDescriptorDir /
//     containerAgentSecretDir (absolute, distinct) and a digest-pinned
//     containerEgressInterceptorImage. of-host refuses anything else.
//   - cell-controller reports the `containers` capability only with the
//     top-level `containers = true`; the control plane gates the Container
//     template on that capability.
//   - workerd dials the agent-published sidecar port as 127.0.0.1:<port>, so
//     of-host must run in the Docker host network namespace. Its ingress then
//     binds the compose bridge gateway (reachable by cell-router) instead of
//     0.0.0.0 inside a private netns.

import { isIP } from 'node:net'

export const CONTAINER_AGENT_ROOT = '/run/of-container-agent'
export const CONTAINER_AGENT_DIRS = Object.freeze({
  sockets: `${CONTAINER_AGENT_ROOT}/sockets`,
  descriptors: `${CONTAINER_AGENT_ROOT}/descriptors`,
  secrets: `${CONTAINER_AGENT_ROOT}/secrets`,
  control: `${CONTAINER_AGENT_ROOT}/control`,
})

const DEFAULT_LISTEN = 'listenAddr = "0.0.0.0:8080"'
// The compose bridge (OF_NET_SUBNET default); Docker gives its gateway the
// first host address, which is where of-host's ingress binds.
export const DEFAULT_CONTAINERS_SUBNET = '172.31.42.0/24'
const DEFAULT_HOST_ADDR = DEFAULT_CONTAINERS_SUBNET.replace(/\.0\/24$/, '.1')

function fail(message) {
  throw new Error(message)
}

// Mirrors of_config::valid_digest_image_reference — the supervisor's
// platform allowlist and of-host's render both derive from this one value.
// Restricted to env-file-safe Docker reference grammar (mirroring the
// installer's validate_digest_image_reference): lowercase
// registry/repository components separated by '.', '_', '-' or '/', an
// optional ':port' on the first component when more components follow, an
// optional ':tag' on the last component (what `docker inspect` prints as
// 'repo:tag@sha256:...'), and one '@sha256:<64 lowercase hex>' suffix. Shell metacharacters ('$', ';',
// '>', '`', '|', quotes, backslash, whitespace, control) can never match,
// so a value loaded from a persisted env file cannot smuggle command
// substitution into a shell that later sources that file.
export function validDigestImageReference(value) {
  if (typeof value !== 'string' || value.length === 0 || value.length > 512) return false
  const match =
    /^([a-z0-9]+(?:[._-]*[a-z0-9]+)*)(?::([0-9]{1,5})(?=\/))?(?:\/[a-z0-9]+(?:[._-]*[a-z0-9]+)*)*(?::[A-Za-z0-9_][A-Za-z0-9_.-]{0,127})?@sha256:[0-9a-f]{64}$/.exec(
      value
    )
  if (!match) return false
  if (match[2] !== undefined) {
    const port = Number(match[2])
    if (port < 1 || port > 65535) return false
  }
  return true
}

function parseEnabled(value) {
  if (value === undefined || value === null || value === '' || value === '0' || value === 'false') {
    return false
  }
  if (value === '1' || value === 'true') return true
  fail(`OPENFLARE_ENABLE_CONTAINERS must be 0/1/true/false, got: ${value}`)
}

function parsePort(value, key) {
  if (!/^\d+$/.test(value)) fail(`${key} must be a TCP port, got: ${value}`)
  const port = Number(value)
  if (port < 1 || port > 65535) fail(`${key} must be a TCP port, got: ${value}`)
  return port
}

// Resolve the feature settings from cell-init's environment. Disabled
// returns { enabled: false } and ignores every other key.
export function containersSettings(env = process.env) {
  if (!parseEnabled(env.OPENFLARE_ENABLE_CONTAINERS)) return { enabled: false }
  const image = env.OF_CONTAINER_INTERCEPTOR_IMAGE ?? ''
  if (!validDigestImageReference(image)) {
    fail(
      `OF_CONTAINER_INTERCEPTOR_IMAGE must be a digest-pinned image reference (repo@sha256:<64 hex>), got: ${image || '<empty>'}`
    )
  }
  const hostAddr = env.OF_CONTAINERS_HOST_ADDR ?? DEFAULT_HOST_ADDR
  if (isIP(hostAddr) !== 4)
    fail(`OF_CONTAINERS_HOST_ADDR must be an IPv4 address, got: ${hostAddr}`)
  if (hostAddr === '0.0.0.0' || hostAddr.startsWith('127.')) {
    fail(
      `OF_CONTAINERS_HOST_ADDR must be the compose bridge gateway, not ${hostAddr}: cell-router reaches of-host through it`
    )
  }
  const ingressPort = parsePort(env.OF_CONTAINERS_HOST_PORT ?? '18080', 'OF_CONTAINERS_HOST_PORT')
  return { enabled: true, image, hostAddr, ingressPort }
}

export function renderContainersOfHost(template, settings) {
  if (!settings.enabled) return template
  if (template.split(DEFAULT_LISTEN).length !== 2) {
    fail(`of-host.toml template must contain exactly one ${DEFAULT_LISTEN}`)
  }
  if (template.split('\n[render]\n').length !== 2) {
    fail('of-host.toml template must contain exactly one [render] table')
  }
  const keys = [
    `containerAgentDir = "${CONTAINER_AGENT_DIRS.sockets}"`,
    `containerAgentDescriptorDir = "${CONTAINER_AGENT_DIRS.descriptors}"`,
    `containerAgentSecretDir = "${CONTAINER_AGENT_DIRS.secrets}"`,
    `containerEgressInterceptorImage = "${settings.image}"`,
  ].join('\n')
  return template
    .replace(DEFAULT_LISTEN, `listenAddr = "${settings.hostAddr}:${settings.ingressPort}"`)
    .replace('\n[render]\n', `\n[render]\n# Containers (opt-in, rendered by cell-init).\n${keys}\n`)
}

export function renderContainersCellController(template, settings) {
  if (!settings.enabled) return template
  const match = /^cell_id = .*\n/m.exec(template)
  if (!match) fail('cell-controller.toml template must start with a top-level cell_id')
  const at = match.index + match[0].length
  return `${template.slice(0, at)}# Containers capability (opt-in, rendered by cell-init).\ncontainers = true\n${template.slice(at)}`
}

// The endpoint cell-router dials for this cell. Unchanged when disabled.
export function cellIngressEndpoint(settings, env = process.env) {
  if (!settings.enabled) return `of-host:${env.OF_HOST_INGRESS_PORT ?? '8080'}`
  return `${settings.hostAddr}:${settings.ingressPort}`
}

// ---- Standalone containers (opt-in, layered on Containers) --------------
// docker-compose.all-in-one.standalone-containers.yml. Contract (standalone
// P1): cell-controller reports capabilities.standaloneContainers only with a
// `[standalone]` table whose `dir` is the runner delivery dir; it writes
// assignment.json there and the runner writes status.json beside it. The
// runner's per-port sockets live under STANDALONE_RUNTIME_DIR, which is also
// of-host's default runtime_dir.
//
// Project gateway (container -> Worker, `<name>.internal` DNS): the runner
// writes map.json into STANDALONE_GATEWAY_MAP_DIR, of-container-gateway
// reads it; of-host binds one socket per tenant network under
// STANDALONE_NETWORK_INGRESS_DIR (render.networkIngressDir) and the gateway
// relays to it.
export const STANDALONE_DELIVERY_DIR = '/run/openflare/standalone'
export const STANDALONE_RUNTIME_DIR = '/run/openflare/containers'
export const STANDALONE_GATEWAY_MAP_DIR = '/run/openflare/gateway'
export const STANDALONE_NETWORK_INGRESS_DIR = '/run/openflare/network-ingress'
// Public TCP (containers-public-tcp-design): the runner writes
// public-tcp.json into STANDALONE_PUBLIC_TCP_DIR, of-tcp-ingress reads it and
// writes its listener status into STANDALONE_PUBLIC_TCP_STATUS_DIR.
export const STANDALONE_PUBLIC_TCP_DIR = '/run/openflare/public-tcp'
export const STANDALONE_PUBLIC_TCP_STATUS_DIR = '/run/openflare/public-tcp-status'
export const DEFAULT_PUBLIC_TCP_PORTS = '20000-20999'
const MAX_PUBLIC_TCP_POOL = 8192

// Resolve from cell-init's environment. Requires Containers: the overlay is
// only ever layered on the containers overlay, and the runner shares its
// Docker/runsc prerequisites.
export function standaloneSettings(env = process.env, containers = containersSettings(env)) {
  const raw = env.OPENFLARE_ENABLE_STANDALONE_CONTAINERS
  if (raw === undefined || raw === null || raw === '' || raw === '0' || raw === 'false') {
    return { enabled: false }
  }
  if (raw !== '1' && raw !== 'true') {
    fail(`OPENFLARE_ENABLE_STANDALONE_CONTAINERS must be 0/1/true/false, got: ${raw}`)
  }
  if (!containers.enabled) {
    fail('OPENFLARE_ENABLE_STANDALONE_CONTAINERS=1 requires OPENFLARE_ENABLE_CONTAINERS=1')
  }
  return {
    enabled: true,
    deliveryDir: STANDALONE_DELIVERY_DIR,
    runtimeDir: STANDALONE_RUNTIME_DIR,
    gatewayMapDir: STANDALONE_GATEWAY_MAP_DIR,
    networkIngressDir: STANDALONE_NETWORK_INGRESS_DIR,
    publicTcpDir: STANDALONE_PUBLIC_TCP_DIR,
    publicTcpStatusDir: STANDALONE_PUBLIC_TCP_STATUS_DIR,
    publicTcp: publicTcpSettings(env),
  }
}

// Public TCP is OFF unless OF_STANDALONE_PUBLIC_TCP_ADDRESS names the
// address tenants dial (the host's public IP or a DNS name). Off = no
// [standalone.public_tcp] table, so cell-controller reports no
// standaloneContainersPublicTcp capability and the plane allocates nothing.
// The installer persists `off` when the operator opts out; treat that as off.
// Mirrors cell-controller's own validation so a bad value fails in cell-init.
export function publicTcpSettings(env = process.env) {
  const address = (env.OF_STANDALONE_PUBLIC_TCP_ADDRESS ?? '').trim()
  if (address === '' || address === 'off') return null
  const hostName =
    address.length <= 253 &&
    /^[A-Za-z0-9]([A-Za-z0-9-]{0,61}[A-Za-z0-9])?(\.[A-Za-z0-9]([A-Za-z0-9-]{0,61}[A-Za-z0-9])?)*$/.test(
      address
    )
  if (isIP(address) === 0 && !hostName) {
    fail(`OF_STANDALONE_PUBLIC_TCP_ADDRESS must be an IP address or host name, got: ${address}`)
  }
  const ports = (env.OF_STANDALONE_PUBLIC_TCP_PORTS ?? '').trim() || DEFAULT_PUBLIC_TCP_PORTS
  const m = /^(\d{1,5})-(\d{1,5})$/.exec(ports)
  const portMin = m ? Number(m[1]) : NaN
  const portMax = m ? Number(m[2]) : NaN
  if (!m || portMin < 1024 || portMax > 65535 || portMin > portMax) {
    fail(
      `OF_STANDALONE_PUBLIC_TCP_PORTS must be MIN-MAX with 1024 <= MIN <= MAX <= 65535, got: ${ports}`
    )
  }
  if (portMax - portMin + 1 > MAX_PUBLIC_TCP_POOL) {
    fail(`OF_STANDALONE_PUBLIC_TCP_PORTS covers more than ${MAX_PUBLIC_TCP_POOL} ports: ${ports}`)
  }
  return { address, portMin, portMax }
}

// of-host: per-network internal ingress for container -> Worker calls.
// Runs after renderContainersOfHost, so exactly one [render] table exists.
export function renderStandaloneOfHost(template, settings) {
  if (!settings.enabled) return template
  if (template.split('\n[render]\n').length !== 2) {
    fail('of-host.toml template must contain exactly one [render] table')
  }
  if (/^networkIngressDir\s*=/m.test(template)) {
    fail('of-host.toml template already sets networkIngressDir')
  }
  return template.replace(
    '\n[render]\n',
    `\n[render]\n# Standalone containers (opt-in, rendered by cell-init).\nnetworkIngressDir = "${settings.networkIngressDir}"\n`
  )
}

export function renderStandaloneCellController(template, settings) {
  if (!settings.enabled) return template
  if (/^\[standalone\]\s*$/m.test(template)) {
    fail('cell-controller.toml template already contains a [standalone] table')
  }
  const body = template.endsWith('\n') ? template : `${template}\n`
  const pub = settings.publicTcp
  const publicTcp = pub
    ? `\n# Public TCP for standalone containers (opt-in, rendered by cell-init).\n[standalone.public_tcp]\naddress = "${pub.address}"\nport_min = ${pub.portMin}\nport_max = ${pub.portMax}\n`
    : ''
  return `${body}\n# Standalone containers runner delivery (opt-in, rendered by cell-init).\n[standalone]\ndir = "${settings.deliveryDir}"\n# Container volume backups (containerVolumeBackup capability): the plane\n# still refuses them until OPENFLARE_BACKUP_AGE_RECIPIENTS is configured.\nvolume_backup = true\n${publicTcp}`
}
