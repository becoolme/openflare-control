#!/usr/bin/env node
// Prepares the host-side fixture state for the hermetic TLS-edge CI lane:
// rendered Traefik static/dynamic config, the ACME CA mount directory, and
// placeholder Cloudflare secret files required by the compose secret model.
// The lane itself supplies runtime secrets through the CI environment.
import assert from 'node:assert/strict'
import { chmodSync, mkdirSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { renderTemplate } from './all-in-one-reconcile.mjs'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const configRoot = resolve(
  process.env.OPENFLARE_CONFIG_ROOT ?? join(process.cwd(), 'aio-tls-config')
)
const staticConfig = resolve(
  process.env.OPENFLARE_TRAEFIK_STATIC_CONFIG ?? join(configRoot, 'config', 'traefik.yml')
)
const dynamicDir = resolve(
  process.env.OPENFLARE_TRAEFIK_DYNAMIC_DIR ?? join(configRoot, 'config', 'traefik-dynamic')
)

const consoleHost = process.env.OPENFLARE_CONSOLE_HOST ?? 'console.edge.example.com'
const apiHost = process.env.OPENFLARE_API_HOST ?? 'api.edge.example.com'
const workerBaseDomain = process.env.WORKERS_DOMAIN ?? 'workers.edge.example.com'
const forwardedHeaderCheckHost = `forwarded-header-check.${workerBaseDomain}`
const customDomainZone = process.env.OPENFLARE_CUSTOM_DOMAIN_ZONE ?? 'customer.test'
const customDomainDnsIp = process.env.CUSTOM_DOMAIN_DNS_IP ?? '172.31.42.249'
const edgeIp = process.env.OF_TRAEFIK_IP ?? '172.31.42.250'
const customDomainDnsDir = join(configRoot, 'custom-domain-dns')
const reservedLabels = (
  process.env.PLANE_RESERVED_WORKER_LABELS ??
  'console,api,www,mail,smtp,imap,pop,auth,admin,status,traefik,dashboard,hooks'
).split(',')

const hostnameShape =
  /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/
for (const [name, host] of [
  ['OPENFLARE_CONSOLE_HOST', consoleHost],
  ['OPENFLARE_API_HOST', apiHost],
  ['WORKERS_DOMAIN', workerBaseDomain],
  ['forwarded-header check host', forwardedHeaderCheckHost],
  ['OPENFLARE_CUSTOM_DOMAIN_ZONE', customDomainZone],
]) {
  assert.ok(hostnameShape.test(host), `${name} must be a normalized test hostname`)
}
assert.notEqual(consoleHost, apiHost, 'console and API hosts must differ')
for (const [name, ip] of [
  ['CUSTOM_DOMAIN_DNS_IP', customDomainDnsIp],
  ['OF_TRAEFIK_IP', edgeIp],
]) {
  assert.ok(/^(\d{1,3}\.){3}\d{1,3}$/.test(ip), `${name} must be an IPv4 address in this fixture`)
}

// Keep the same ordering and dedupe contract as the installer renderer:
// console, API, optional webhook (absent here), then reserved worker labels.
const exactHosts = []
for (const host of [
  consoleHost,
  apiHost,
  ...reservedLabels.map((l) => `${l}.${workerBaseDomain}`),
]) {
  if (host && !exactHosts.includes(host)) exactHosts.push(host)
}
const tenantExclusions = exactHosts.map((host) => ` && !Host(\`${host}\`)`).join('')
assert.ok(tenantExclusions, 'tenant exclusions must not be empty')

const values = {
  OPENFLARE_ACME_EMAIL: process.env.OPENFLARE_ACME_EMAIL ?? 'tls-edge-e2e@example.com',
  OPENFLARE_ACME_CA_SERVER: process.env.OPENFLARE_ACME_CA_SERVER ?? 'https://pebble:14000/dir',
  OPENFLARE_ACME_CA_CERTIFICATES: ['/acme-ca/ca-0.pem'],
  OPENFLARE_ACME_CA_SERVER_NAME: process.env.OPENFLARE_ACME_CA_SERVER_NAME ?? 'pebble',
  OPENFLARE_ACME_DNS_PROVIDER: 'exec',
  OPENFLARE_ACME_DNS_PROPAGATION_DISABLE_CHECKS: 'true',
  OPENFLARE_TRAEFIK_TRUSTED_IPS: [],
  TRAEFIK_LOG_LEVEL: process.env.TRAEFIK_LOG_LEVEL ?? 'INFO',
  OPENFLARE_CONSOLE_HOST: consoleHost,
  OPENFLARE_API_HOST: apiHost,
  OPENFLARE_GITHUB_WEBHOOK_HOST: '',
  OPENFLARE_WORKER_BASE_DOMAIN: workerBaseDomain,
  OPENFLARE_TENANT_HOST_EXCLUSIONS: tenantExclusions,
}

const staticRendered = renderTemplate(
  readFileSync(join(root, 'deploy/docker/all-in-one/traefik/traefik.template.yml'), 'utf8'),
  values
)
const dynamicRendered = renderTemplate(
  readFileSync(join(root, 'deploy/docker/all-in-one/traefik/edge-routes.template.yml'), 'utf8'),
  values
)

for (const needle of [
  "provider: 'exec'",
  'disableChecks: true',
  "caServer: 'https://pebble:14000/dir'",
  "caServerName: 'pebble'",
]) {
  assert.ok(staticRendered.includes(needle), `static render missing ${needle}`)
}
assert.equal(
  staticRendered.split('caCertificates:').length - 1,
  2,
  'both DNS-01 and HTTP-01 resolvers must trust the Pebble API CA'
)
assert.ok(
  dynamicRendered.includes(`rule: 'Host(\`${apiHost}\`) && PathPrefix(\`/api/internal/\`)'`),
  'restricted plane-api route missing'
)
assert.equal(
  dynamicRendered
    .split('\n')
    .filter((line) => /^\s*rule:/.test(line))
    .some((line) => line.includes('/api/v1')),
  false,
  'management API rendered at edge'
)

function writeAtomic(path, content, mode = 0o644) {
  mkdirSync(dirname(path), { recursive: true })
  const tmp = `${path}.${process.pid}.tmp`
  writeFileSync(tmp, content, { mode })
  renameSync(tmp, path)
}

mkdirSync(dynamicDir, { recursive: true })
mkdirSync(join(configRoot, 'acme-ca'), { recursive: true })
mkdirSync(join(configRoot, 'secrets'), { recursive: true })
mkdirSync(customDomainDnsDir, { recursive: true })
writeAtomic(staticConfig, staticRendered)
writeAtomic(join(dynamicDir, 'edge-routes.yml'), dynamicRendered)

// Test-only exact-host route to the raw echo fixture. The host is exactly one
// label below the worker base domain, so the wildcard certificate already
// issued for the tenant router covers it and no extra ACME order is needed.
// Tenant ingress is pinned at priority 1, therefore this exact router wins
// deterministically without weakening the production exclusion contract.
writeAtomic(
  join(dynamicDir, 'forwarded-header-check.yml'),
  `# openflare tls-edge forwarded-header fixture — generated by prepare-tls-edge-e2e.mjs
http:
  routers:
    forwarded-header-check:
      rule: 'Host(\`${forwardedHeaderCheckHost}\`)'
      entryPoints:
        - websecure
      service: forwarded-header-check
      tls: {}

  services:
    forwarded-header-check:
      loadBalancer:
        passHostHeader: true
        servers:
          - url: 'http://forwarded-header-echo:8799'
`
)

// CoreDNS fixture for the custom-domain proof. It is authoritative only for
// the reserved customer zone, answers the worker base domain as the edge
// address (so a CNAME chain can terminate at Traefik), and forwards every
// other name to the embedded Docker resolver visible inside the fixture
// container — direct fixture clients therefore keep compose service discovery
// while the plane's TXT verification uses this authority.
writeAtomic(
  join(customDomainDnsDir, 'Corefile'),
  `# openflare tls-edge custom-domain fixture — generated by prepare-tls-edge-e2e.mjs
${customDomainZone}:53 {
  bind ${customDomainDnsIp}
  file /zones/db.${customDomainZone} {
    reload 1s
  }
  errors
}

${workerBaseDomain}:53 {
  bind ${customDomainDnsIp}
  template IN A ${workerBaseDomain} {
    answer "{{ .Name }} 0 IN A ${edgeIp}"
    fallthrough
  }
  template IN AAAA ${workerBaseDomain} {
    rcode NOERROR
  }
  errors
}

.:53 {
  bind ${customDomainDnsIp}
  forward . 127.0.0.11
  errors
}
`
)
writeAtomic(
  join(customDomainDnsDir, `db.${customDomainZone}`),
  `$ORIGIN ${customDomainZone}.
$TTL 0
@ IN SOA ns1.${customDomainZone}. hostmaster.${customDomainZone}. 1 1 1 1 0
@ IN NS ns1.${customDomainZone}.
ns1 IN A ${customDomainDnsIp}
`
)

// The exec provider never reads Cloudflare credentials in this lane. These
// non-empty placeholders exist only because the base compose file models the
// production credential files as mandatory secrets whenever Traefik starts.
for (const name of ['cloudflare_zone_api_token', 'cloudflare_dns_api_token']) {
  const path = join(configRoot, 'secrets', name)
  writeFileSync(path, 'tls-edge-ci-exec-provider-no-cloudflare-credential\n', { mode: 0o600 })
  chmodSync(path, 0o600)
}

console.log(`tls-edge fixture rendered: ${staticConfig}`)
console.log(`tls-edge dynamic routes rendered: ${join(dynamicDir, 'edge-routes.yml')}`)
