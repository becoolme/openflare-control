// Opt-in Containers rendering for the all-in-one cell. Shared by init-cell
// and its tests. With the feature OFF every function here is the identity:
// the default install's rendered configs stay byte-identical.
//
// Contract (openflare runtime, pinned by OPENFLARE_CONTRACT_REV):
//   - vrt-host [render] needs containerAgentDir / containerAgentDescriptorDir /
//     containerAgentSecretDir (absolute, distinct) and a digest-pinned
//     containerEgressInterceptorImage. vrt-host refuses anything else.
//   - cell-controller reports the `containers` capability only with the
//     top-level `containers = true`; the control plane gates the Container
//     template on that capability.
//   - workerd dials the agent-published sidecar port as 127.0.0.1:<port>, so
//     vrt-host must run in the Docker host network namespace. Its ingress then
//     binds the compose bridge gateway (reachable by cell-router) instead of
//     0.0.0.0 inside a private netns.

import { isIP } from 'node:net'

export const CONTAINER_AGENT_ROOT = '/run/vrt-container-agent'
export const CONTAINER_AGENT_DIRS = Object.freeze({
  sockets: `${CONTAINER_AGENT_ROOT}/sockets`,
  descriptors: `${CONTAINER_AGENT_ROOT}/descriptors`,
  secrets: `${CONTAINER_AGENT_ROOT}/secrets`,
  control: `${CONTAINER_AGENT_ROOT}/control`,
})

const DEFAULT_LISTEN = 'listenAddr = "0.0.0.0:8080"'
// The compose bridge (VRT_NET_SUBNET default); Docker gives its gateway the
// first host address, which is where vrt-host's ingress binds.
export const DEFAULT_CONTAINERS_SUBNET = '172.31.42.0/24'
const DEFAULT_HOST_ADDR = DEFAULT_CONTAINERS_SUBNET.replace(/\.0\/24$/, '.1')

function fail(message) {
  throw new Error(message)
}

// Mirrors vrt_config::valid_digest_image_reference — the supervisor's
// platform allowlist and vrt-host's render both derive from this one value.
export function validDigestImageReference(value) {
  if (typeof value !== 'string' || value.length === 0 || value.length > 512) return false
  // Control characters are exactly what this guard rejects.
  // eslint-disable-next-line no-control-regex
  if (value.includes('://') || /[\x00-\x20\x7f"\\]/.test(value)) return false
  const parts = value.split('@')
  if (parts.length !== 2 || parts[0] === '') return false
  return /^sha256:[0-9a-f]{64}$/.test(parts[1])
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
  const image = env.VRT_CONTAINER_INTERCEPTOR_IMAGE ?? ''
  if (!validDigestImageReference(image)) {
    fail(
      `VRT_CONTAINER_INTERCEPTOR_IMAGE must be a digest-pinned image reference (repo@sha256:<64 hex>), got: ${image || '<empty>'}`
    )
  }
  const hostAddr = env.VRT_CONTAINERS_HOST_ADDR ?? DEFAULT_HOST_ADDR
  if (isIP(hostAddr) !== 4)
    fail(`VRT_CONTAINERS_HOST_ADDR must be an IPv4 address, got: ${hostAddr}`)
  if (hostAddr === '0.0.0.0' || hostAddr.startsWith('127.')) {
    fail(
      `VRT_CONTAINERS_HOST_ADDR must be the compose bridge gateway, not ${hostAddr}: cell-router reaches vrt-host through it`
    )
  }
  const ingressPort = parsePort(env.VRT_CONTAINERS_HOST_PORT ?? '18080', 'VRT_CONTAINERS_HOST_PORT')
  return { enabled: true, image, hostAddr, ingressPort }
}

export function renderContainersVrtHost(template, settings) {
  if (!settings.enabled) return template
  if (template.split(DEFAULT_LISTEN).length !== 2) {
    fail(`vrt-host.toml template must contain exactly one ${DEFAULT_LISTEN}`)
  }
  if (template.split('\n[render]\n').length !== 2) {
    fail('vrt-host.toml template must contain exactly one [render] table')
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
  if (!settings.enabled) return `vrt-host:${env.VRT_HOST_INGRESS_PORT ?? '8080'}`
  return `${settings.hostAddr}:${settings.ingressPort}`
}

// ---- Standalone containers (opt-in, layered on Containers) --------------
// docker-compose.all-in-one.standalone-containers.yml. Contract (standalone
// P1): cell-controller reports capabilities.standaloneContainers only with a
// `[standalone]` table whose `dir` is the runner delivery dir; it writes
// assignment.json there and the runner writes status.json beside it. The
// runner's per-port sockets live under STANDALONE_RUNTIME_DIR, which is also
// vrt-host's default runtime_dir.
//
// Project gateway (container -> Worker, `<name>.internal` DNS): the runner
// writes map.json into STANDALONE_GATEWAY_MAP_DIR, vrt-container-gateway
// reads it; vrt-host binds one socket per tenant network under
// STANDALONE_NETWORK_INGRESS_DIR (render.networkIngressDir) and the gateway
// relays to it.
export const STANDALONE_DELIVERY_DIR = '/run/openflare/standalone'
export const STANDALONE_RUNTIME_DIR = '/run/openflare/containers'
export const STANDALONE_GATEWAY_MAP_DIR = '/run/openflare/gateway'
export const STANDALONE_NETWORK_INGRESS_DIR = '/run/openflare/network-ingress'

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
  }
}

// vrt-host: per-network internal ingress for container -> Worker calls.
// Runs after renderContainersVrtHost, so exactly one [render] table exists.
export function renderStandaloneVrtHost(template, settings) {
  if (!settings.enabled) return template
  if (template.split('\n[render]\n').length !== 2) {
    fail('vrt-host.toml template must contain exactly one [render] table')
  }
  if (/^networkIngressDir\s*=/m.test(template)) {
    fail('vrt-host.toml template already sets networkIngressDir')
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
  return `${body}\n# Standalone containers runner delivery (opt-in, rendered by cell-init).\n[standalone]\ndir = "${settings.deliveryDir}"\n`
}
