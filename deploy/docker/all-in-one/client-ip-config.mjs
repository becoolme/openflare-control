// Client-IP trust rendering for the all-in-one cell. This module is shared
// by init-cell and its tests; it must mirror of-host's
// [ingress.clientIp] contract exactly because a wrong value silently
// misattributes tenant client IPs.

import { isIP } from 'node:net'

function fail(message) {
  throw new Error(message)
}

function parseCidrList(value, key) {
  if (value === null || value === undefined || value === '') return []
  if (typeof value !== 'string') fail(`${key} must be a comma-separated string`)
  if (/\s/.test(value)) fail(`${key} must not contain whitespace`)
  const items = value.split(',')
  if (items.some((item) => item.length === 0)) fail(`${key} contains an empty list item`)
  return items
}

function validateCidr(cidr, key, { minV4Prefix = 1, minV6Prefix = 1 } = {}) {
  if (typeof cidr !== 'string' || cidr.length === 0 || /\s/.test(cidr)) {
    fail(`${key} contains an invalid CIDR: ${cidr}`)
  }
  const parts = cidr.split('/')
  if (parts.length !== 2 || !/^\d+$/.test(parts[1])) {
    fail(`${key} contains an invalid CIDR: ${cidr}`)
  }
  const version = isIP(parts[0])
  if (!version) fail(`${key} contains an invalid CIDR: ${cidr}`)
  const prefix = Number(parts[1])
  const maximum = version === 4 ? 32 : 128
  const minimum = version === 4 ? minV4Prefix : minV6Prefix
  if (cidr === '0.0.0.0/0' || cidr === '::/0') {
    fail(`${key} must not trust every address: ${cidr}`)
  }
  if (prefix < minimum || prefix > maximum) {
    fail(
      `${key} contains an over-broad CIDR for its trust contract: ${cidr} (minimum /${minimum} for IPv${version})`
    )
  }
}

/**
 * Add the edge router (cell-router) to the trusted-proxy list. Tenant
 * traffic reaches of-host as Traefik -> cell-router -> of-host, so the TCP
 * peer of-host sees is the cell-router, not Traefik. The router is always
 * trusted in addition to whatever OF_TRUSTED_CIDR says, so installs that
 * persisted a Traefik-only value pick it up on the next cell-init run
 * (every upgrade) without an env migration. An empty router address leaves
 * the list unchanged.
 */
export function trustedCidrsWithEdgeRouter(trustedProxyCidr, edgeRouterIp) {
  const trusted = parseCidrList(trustedProxyCidr, 'OF_TRUSTED_CIDR')
  if (edgeRouterIp === null || edgeRouterIp === undefined || edgeRouterIp === '') {
    return trusted.join(',')
  }
  const version = isIP(edgeRouterIp)
  if (!version) fail(`OF_CELL_ROUTER_IP must be a single IP address, got ${edgeRouterIp}`)
  const routerCidr = `${edgeRouterIp}/${version === 4 ? 32 : 128}`
  if (!trusted.includes(routerCidr)) trusted.push(routerCidr)
  return trusted.join(',')
}

/**
 * Resolve the of-host client-IP template values from the persisted edge
 * contract. OPENFLARE_TRAEFIK_TRUSTED_IPS is the Cloudflare edge CIDR list
 * in proxied/mixed mode (the same list rendered into Traefik trustedIPs);
 * it must be empty in dns-only mode.
 */
export function clientIpTemplateValues({ edgeMode, trustedProxyCidr, cloudflareCidrs }) {
  const modeInput = edgeMode ?? 'dns-only'
  if (!['dns-only', 'proxied', 'mixed'].includes(modeInput)) {
    fail(
      `OPENFLARE_CLOUDFLARE_EDGE_MODE must be dns-only, proxied, or mixed for cell client-IP rendering (got ${modeInput || '(empty)'})`
    )
  }
  const trusted = parseCidrList(trustedProxyCidr, 'OF_TRUSTED_CIDR')
  if (trusted.length === 0) fail('OF_TRUSTED_CIDR must contain at least one CIDR')
  for (const cidr of trusted) {
    validateCidr(cidr, 'OF_TRUSTED_CIDR')
  }

  const cloudflare = parseCidrList(cloudflareCidrs ?? '', 'OPENFLARE_TRAEFIK_TRUSTED_IPS')
  for (const cidr of cloudflare) {
    // of-host validates these same floors at startup; catching them here
    // keeps cell-init fail-closed before writing an unbootable config.
    validateCidr(cidr, 'OPENFLARE_TRAEFIK_TRUSTED_IPS', {
      minV4Prefix: 8,
      minV6Prefix: 16,
    })
  }

  if (modeInput === 'dns-only' && cloudflare.length !== 0) {
    fail('OPENFLARE_TRAEFIK_TRUSTED_IPS must be empty when OPENFLARE_CLOUDFLARE_EDGE_MODE=dns-only')
  }
  if (modeInput !== 'dns-only' && cloudflare.length === 0) {
    fail(
      `OPENFLARE_TRAEFIK_TRUSTED_IPS is required when OPENFLARE_CLOUDFLARE_EDGE_MODE=${modeInput}`
    )
  }

  const mode = modeInput === 'dns-only' ? 'trusted-xff' : 'cloudflare'
  return {
    mode,
    cloudflareCidrsToml:
      mode === 'cloudflare'
        ? `cloudflareCidrs = [${cloudflare.map((cidr) => JSON.stringify(cidr)).join(', ')}]`
        : '',
  }
}

/**
 * Render the trusted-CIDR list as the body of the template's
 * trustedCidrs = ["..."] list. Entries are validated CIDRs, so no quote
 * or whitespace smuggling is possible; joining with `", "` simply closes
 * one string and opens the next inside the existing template quotes.
 */
function trustedCidrTomlListBody(value) {
  return parseCidrList(value, 'OF_TRUSTED_CIDR').join('", "')
}

/** Render the security-sensitive client-IP placeholders in of-host.toml.
 * The runtime keys are camelCase by contract: mode, trustedCidrs and
 * cloudflareCidrs under [ingress.clientIp]. */
export function renderClientIpTemplate(template, input) {
  for (const placeholder of [
    '__CLIENT_IP_MODE__',
    '__TRUSTED_CIDR__',
    '__CLOUDFLARE_CIDRS_TOML__',
  ]) {
    if (!template.includes(placeholder)) {
      fail(`of-host template is missing required client-IP placeholder ${placeholder}`)
    }
  }
  const values = clientIpTemplateValues(input)
  const rendered = template
    .replaceAll('__CLIENT_IP_MODE__', values.mode)
    .replaceAll('__TRUSTED_CIDR__', trustedCidrTomlListBody(input.trustedProxyCidr))
    .replaceAll('__CLOUDFLARE_CIDRS_TOML__', values.cloudflareCidrsToml)
  if (
    rendered.includes('__CLIENT_IP_MODE__') ||
    rendered.includes('__TRUSTED_CIDR__') ||
    rendered.includes('__CLOUDFLARE_CIDRS_TOML__')
  ) {
    fail('of-host template client-IP rendering left an unresolved placeholder')
  }
  return rendered
}
