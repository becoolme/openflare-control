// Exact-host ingress validation shared by the all-in-one reconcile script's
// optional routes (GitHub webhook, build registry) and by its mandatory
// hostname inputs. Extracted from scripts/all-in-one-reconcile.mjs, which is
// at its file-size budget; the update-time contract is unchanged. Like the
// parent script this module deliberately uses only Node core modules so the
// updater can run it inside a release checkout without devDependencies.

import { isIP } from 'node:net'

export class ReconcileError extends Error {
  constructor(code, message, options = {}) {
    super(message, options)
    this.name = 'ReconcileError'
    this.code = code
  }
}

export function fail(code, message) {
  throw new ReconcileError(code, message)
}

export function validateHostname(hostname, key, { fqdn = true } = {}) {
  if (
    typeof hostname !== 'string' ||
    hostname.length === 0 ||
    hostname.length > 253 ||
    hostname.endsWith('.') ||
    hostname.includes('..') ||
    isIP(hostname) ||
    !/^[a-z0-9.-]+$/.test(hostname)
  ) {
    fail('E_RECONCILE_INPUT', `${key} is not a normalized lowercase ASCII/punycode hostname`)
  }
  const labels = hostname.split('.')
  for (const label of labels) {
    if (!/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label)) {
      fail('E_RECONCILE_INPUT', `${key} contains an invalid DNS label: ${label}`)
    }
  }
  if (fqdn) {
    if (!hostname.includes('.')) fail('E_RECONCILE_INPUT', `${key} must be fully qualified`)
    if (hostname === 'localhost' || hostname.endsWith('.localhost')) {
      fail('E_RECONCILE_INPUT', `${key} must not use localhost for public TLS`)
    }
  }
}

export function hostSingleLabelUnderDomain(host, domain) {
  const suffix = `.${domain}`
  if (!host.endsWith(suffix)) return false
  const prefix = host.slice(0, -suffix.length)
  return prefix.length > 0 && !prefix.includes('.')
}

export function validateManagementHost(host, key, workerBaseDomain) {
  validateHostname(host, key)
  if (host === workerBaseDomain) {
    fail('E_RECONCILE_INPUT', `${key} must not be the worker base domain`)
  }
  if (
    host.endsWith(`.${workerBaseDomain}`) &&
    !hostSingleLabelUnderDomain(host, workerBaseDomain)
  ) {
    fail('E_RECONCILE_INPUT', `${key} must not be a multi-level name below ${workerBaseDomain}`)
  }
}

// Opt-in exact-host ingress (webhook, build registry) shares one conflict
// contract: never the apex, worker base domain or a management host, and
// never a multi-level name below the worker base domain (a single label is
// reserve-labelled instead). The rules mirror the installer input validation
// exactly so an operator-edited env file cannot weaken the exact-host
// ingress contract during an upgrade.
// Builds set up by hand before the edge route stored the registry as
// host:port (the old docs suggested host:5000) with PLANE_BUILD_REGISTRY_HOSTNAME
// carrying the bare name. The edge route is always the bare host on 443, so
// an upgrade derives it from the legacy value instead of failing validation;
// the installer migrates the stored value itself on the next reconfigure.
export function edgeRegistryHost(host, hostname) {
  if (typeof host !== 'string') return host
  const legacy = /^([^:/\s]+):[0-9]{1,5}$/.exec(host)
  if (!legacy) return host
  if (typeof hostname === 'string' && hostname !== '' && !hostname.includes(':')) return hostname
  return legacy[1]
}

// Required PLANE_BUILD_REGISTRY_HOST from the env map, legacy port removed.
export function buildRegistryEdgeHost(values, missing) {
  const host = values.has('PLANE_BUILD_REGISTRY_HOST')
    ? values.get('PLANE_BUILD_REGISTRY_HOST')
    : null
  if (host === null || host === '') missing.push('PLANE_BUILD_REGISTRY_HOST')
  return edgeRegistryHost(host, values.get('PLANE_BUILD_REGISTRY_HOSTNAME') ?? null)
}

export function validateExactIngressHost(input, key, host) {
  validateHostname(host, key)
  if (host === input.baseDomain) {
    fail('E_RECONCILE_INPUT', `${key} must not be the base domain apex`)
  }
  if (host === input.workerBaseDomain) {
    fail('E_RECONCILE_INPUT', `${key} must not be the worker base domain`)
  }
  if (host === input.consoleHost) {
    fail('E_RECONCILE_INPUT', `${key} must differ from OPENFLARE_CONSOLE_HOST`)
  }
  if (input.apiHost && host === input.apiHost) {
    fail('E_RECONCILE_INPUT', `${key} must differ from OPENFLARE_API_HOST`)
  }
  if (
    host.endsWith(`.${input.workerBaseDomain}`) &&
    !hostSingleLabelUnderDomain(host, input.workerBaseDomain)
  ) {
    fail(
      'E_RECONCILE_INPUT',
      `${key} must not be a multi-level name below ${input.workerBaseDomain}`
    )
  }
}

// Strictly opt-in feature flags share one parsing contract: the key is
// absent in env files written before the feature existed, which means
// disabled; any other non-binary value is operator corruption and fails
// closed rather than silently dropping previously enabled ingress.
export function parseStrictEnableFlag(raw, key) {
  if (raw === null || raw === undefined) return false
  if (raw === '1') return true
  if (raw === '0') return false
  fail('E_RECONCILE_INPUT', `${key} must be exactly 0 or 1`)
}

export function containsTemplateMarker(rendered) {
  return /^\s*#\s*@template:/m.test(rendered)
}

export function validateRenderedCommon(rendered, label) {
  const forbidden = [
    ['{{', 'unresolved opening placeholder'],
    ['}}', 'unresolved closing placeholder'],
    ['<cloudflare-ip-range>', 'documentation placeholder'],
    ['.invalid', 'placeholder TLD'],
    ['REPLACE_ME', 'replacement placeholder'],
    ['HostSuffix(', 'invalid HostSuffix matcher'],
    ['PathPrefix(`/`)', 'tenant catch-all route'],
    ["PathPrefix('/')", 'tenant catch-all route'],
  ]
  for (const [needle, description] of forbidden) {
    if (rendered.includes(needle)) fail('E_RECONCILE_RENDER', `${label}: ${description} emitted`)
  }
  if (containsTemplateMarker(rendered))
    fail('E_RECONCILE_RENDER', `${label}: unresolved template marker`)
}

export function validateRenderedBuildRegistry(rendered, input) {
  validateRenderedCommon(rendered, 'build registry route')
  if (rendered.includes('/api/v1')) {
    fail('E_RECONCILE_RENDER', 'build registry route exposes the plane management API path')
  }
  const exactRule = `Host(\`${input.buildRegistryHost}\`) && (Path(\`/v2\`) || PathPrefix(\`/v2/\`))`
  if (!rendered.includes(exactRule)) {
    fail(
      'E_RECONCILE_RENDER',
      'build registry route render is not limited to the exact host and /v2 API prefix'
    )
  }
  for (const needle of [
    'service: build-registry',
    "url: 'https://build-registry:5000'",
    'serversTransport: build-registry-tls',
    `serverName: '${input.buildRegistryHost}'`,
    'certResolver: le',
  ]) {
    if (!rendered.includes(needle)) {
      fail('E_RECONCILE_RENDER', `build registry route is missing ${needle}`)
    }
  }
}
