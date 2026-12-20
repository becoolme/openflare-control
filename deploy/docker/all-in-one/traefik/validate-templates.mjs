// Local regression checks for the one-click Traefik templates.
// Run after installing repository dependencies:
//   node --test deploy/docker/all-in-one/traefik/validate-templates.mjs
// To emit rendered fixture cases for a local container check:
//   node deploy/docker/all-in-one/traefik/validate-templates.mjs --emit /tmp/openflare-traefik-rendered

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { mkdir, writeFile } from 'node:fs/promises'
import { isIP } from 'node:net'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { parse as parseYaml } from 'yaml'

const staticTemplate = readFileSync(new URL('./traefik.template.yml', import.meta.url), 'utf8')
const edgeTemplate = readFileSync(new URL('./edge-routes.template.yml', import.meta.url), 'utf8')
const githubWebhookTemplate = readFileSync(
  new URL('./github-webhook.template.yml', import.meta.url),
  'utf8'
)
const buildRegistryTemplate = readFileSync(
  new URL('./build-registry.template.yml', import.meta.url),
  'utf8'
)
const renderCases = JSON.parse(
  readFileSync(new URL('./test-fixtures/render-cases.json', import.meta.url), 'utf8')
)

const openMarker = /^\s*# @template:(if|each) ([A-Z0-9_]+)\s*$/
const closeMarker = /^\s*# @template:end(if|each) ([A-Z0-9_]+)\s*$/

function parseTemplate(lines, start = 0, closing = null) {
  const nodes = []
  let index = start

  while (index < lines.length) {
    const line = lines[index]
    const close = line.match(closeMarker)
    if (close) {
      if (!closing || close[1] !== closing.type || close[2] !== closing.name) {
        throw new Error(`unexpected template close marker at line ${index + 1}: ${line}`)
      }
      return { nodes, next: index + 1 }
    }

    const open = line.match(openMarker)
    if (open) {
      const child = parseTemplate(lines, index + 1, { type: open[1], name: open[2] })
      nodes.push({ type: open[1], name: open[2], children: child.nodes })
      index = child.next
      continue
    }

    nodes.push({ type: 'line', text: line })
    index += 1
  }

  if (closing) throw new Error(`unclosed template ${closing.type} block: ${closing.name}`)
  return { nodes, next: index }
}

function hasOwn(object, key) {
  return Object.prototype.hasOwnProperty.call(object, key)
}

function isPresent(value) {
  if (Array.isArray(value)) return value.length > 0
  if (typeof value === 'string') return value.length > 0
  return Boolean(value)
}

function escapeTemplateValue(value) {
  const text = String(value)
  for (const character of text) {
    const codePoint = character.codePointAt(0)
    if (codePoint < 32 || codePoint === 127) {
      throw new Error('template values must be single-line printable text')
    }
  }
  // Every placeholder in these templates appears inside a YAML single-quoted
  // scalar. YAML escapes a single quote in that context by doubling it;
  // backslashes and double quotes have no special meaning.
  return text.replace(/'/g, "''")
}

function substitute(line, values, scope) {
  return line.replace(/\{\{\s*(\.|[A-Z0-9_]+)\s*\}\}/g, (_match, key) => {
    const value = key === '.' ? scope['.'] : values[key]
    if (value === undefined || value === null) throw new Error(`missing template value: ${key}`)
    if (typeof value === 'object') throw new Error(`template value ${key} must be scalar`)
    return escapeTemplateValue(value)
  })
}

function renderNodes(nodes, values, scope = {}) {
  const rendered = []

  for (const node of nodes) {
    if (node.type === 'line') {
      rendered.push(substitute(node.text, values, scope))
      continue
    }

    if (!hasOwn(values, node.name)) throw new Error(`missing template value: ${node.name}`)

    if (node.type === 'if') {
      if (isPresent(values[node.name])) rendered.push(...renderNodes(node.children, values, scope))
      continue
    }

    if (node.type === 'each') {
      const items = values[node.name]
      if (!Array.isArray(items)) throw new Error(`template value ${node.name} must be an array`)
      for (const item of items) {
        rendered.push(...renderNodes(node.children, values, { ...scope, '.': item }))
      }
      continue
    }

    throw new Error(`unknown template node type: ${node.type}`)
  }

  return rendered
}

function containsTemplateMarker(rendered) {
  return /^\s*# @template:(?:if|each|endif|endeach)\s+[A-Z0-9_]+\s*$/m.test(rendered)
}

function renderTemplate(source, values) {
  const parsed = parseTemplate(source.split('\n'))
  const rendered = `${renderNodes(parsed.nodes, values).join('\n')}`
  if (rendered.includes('{{') || rendered.includes('}}')) {
    throw new Error('rendered output contains an unresolved placeholder')
  }
  if (containsTemplateMarker(rendered)) {
    throw new Error('rendered output contains an unresolved template marker')
  }
  return rendered
}

function isValidHostname(hostname) {
  if (typeof hostname !== 'string' || hostname.length === 0 || hostname.length > 253) return false
  if (hostname.endsWith('.') || hostname.includes('..') || isIP(hostname)) return false
  return hostname.split('.').every((label) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))
}

function isValidLabel(label) {
  return typeof label === 'string' && /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label)
}

function isValidCidr(cidr) {
  if (typeof cidr !== 'string') return false
  const parts = cidr.split('/')
  if (parts.length !== 2) return false
  const version = isIP(parts[0])
  if (!version) return false
  if (!/^\d+$/.test(parts[1])) return false
  const prefix = Number(parts[1])
  return prefix >= 0 && prefix <= (version === 4 ? 32 : 128)
}

function hostSingleLabelUnderDomain(host, domain) {
  const suffix = `.${domain}`
  if (!host.endsWith(suffix)) return false
  const prefix = host.slice(0, -suffix.length)
  return prefix.length > 0 && !prefix.includes('.')
}

function assertValidInput(input) {
  assert.equal(typeof input.acmeEmail, 'string')
  assert.equal(input.acmeEmail.trim(), input.acmeEmail, 'ACME email must be pre-normalized')
  assert.ok(input.acmeEmail.length > 3 && !/\s/.test(input.acmeEmail), 'invalid ACME email')

  const caServer = new URL(input.acmeCaServer)
  assert.equal(caServer.protocol, 'https:', 'ACME CA server must use HTTPS')

  assert.ok(Array.isArray(input.acmeCaCertificates), 'ACME CA certificates must be an array')
  for (const path of input.acmeCaCertificates) {
    assert.ok(path.startsWith('/'), `CA certificate path must be container-absolute: ${path}`)
    assert.ok(!/\s/.test(path), `CA certificate path must not contain whitespace: ${path}`)
  }

  const dnsProvider = input.acmeDnsProvider ?? 'cloudflare'
  assert.ok(
    ['cloudflare', 'exec'].includes(dnsProvider),
    `unsupported ACME DNS provider: ${dnsProvider}`
  )
  assert.equal(
    typeof (input.acmeDnsPropagationDisableChecks ?? false),
    'boolean',
    'ACME DNS propagation disable marker must be boolean'
  )

  assert.ok(Array.isArray(input.trustedIps), 'trusted IPs must be an array')
  for (const cidr of input.trustedIps) {
    assert.ok(isValidCidr(cidr), `invalid trusted proxy CIDR: ${cidr}`)
    assert.notEqual(cidr, '0.0.0.0/0', 'must not trust every IPv4 proxy')
    assert.notEqual(cidr, '::/0', 'must not trust every IPv6 proxy')
  }

  assert.ok(['DEBUG', 'INFO', 'WARN', 'ERROR'].includes(input.traefikLogLevel))
  assert.ok(isValidHostname(input.consoleHost), `invalid console host: ${input.consoleHost}`)
  if (input.apiHost) {
    assert.ok(isValidHostname(input.apiHost), `invalid API host: ${input.apiHost}`)
    assert.notEqual(input.apiHost, input.consoleHost, 'console and API hosts must differ')
  }
  const githubWebhookHost = input.githubWebhookHost ?? ''
  if (githubWebhookHost) {
    assert.ok(
      isValidHostname(githubWebhookHost),
      `invalid GitHub webhook host: ${githubWebhookHost}`
    )
    assert.notEqual(githubWebhookHost, input.consoleHost, 'webhook and console hosts must differ')
    if (input.apiHost) {
      assert.notEqual(githubWebhookHost, input.apiHost, 'webhook and API hosts must differ')
    }
    assert.notEqual(
      githubWebhookHost,
      input.workerBaseDomain,
      'webhook host must not be the worker base domain'
    )
    if (
      githubWebhookHost.endsWith(`.${input.workerBaseDomain}`) &&
      !hostSingleLabelUnderDomain(githubWebhookHost, input.workerBaseDomain)
    ) {
      assert.fail('webhook host must not be a multi-level name below the worker base domain')
    }
  }
  const buildRegistryHost = input.buildRegistryHost ?? ''
  if (buildRegistryHost) {
    assert.ok(
      isValidHostname(buildRegistryHost),
      `invalid build registry host: ${buildRegistryHost}`
    )
    assert.notEqual(buildRegistryHost, input.consoleHost, 'registry and console hosts must differ')
    if (input.apiHost) {
      assert.notEqual(buildRegistryHost, input.apiHost, 'registry and API hosts must differ')
    }
    if (githubWebhookHost) {
      assert.notEqual(
        buildRegistryHost,
        githubWebhookHost,
        'registry and webhook hosts must differ'
      )
    }
    assert.notEqual(
      buildRegistryHost,
      input.workerBaseDomain,
      'registry host must not be the worker base domain'
    )
    if (
      buildRegistryHost.endsWith(`.${input.workerBaseDomain}`) &&
      !hostSingleLabelUnderDomain(buildRegistryHost, input.workerBaseDomain)
    ) {
      assert.fail('registry host must not be a multi-level name below the worker base domain')
    }
  }
  assert.ok(
    isValidHostname(input.workerBaseDomain),
    `invalid worker base domain: ${input.workerBaseDomain}`
  )
  assert.ok(
    input.workerBaseDomain.includes('.'),
    'worker base domain must be a public-style domain'
  )

  assert.ok(Array.isArray(input.reservedWorkerLabels), 'reserved labels must be an array')
  for (const label of input.reservedWorkerLabels) {
    assert.ok(isValidLabel(label), `invalid reserved worker label: ${label}`)
  }
}

function hostExclusion(hostname) {
  return ' && !Host(`' + hostname + '`)'
}

function tenantHostExclusions(input) {
  const exactHosts = []
  const add = (hostname) => {
    if (hostname && !exactHosts.includes(hostname)) exactHosts.push(hostname)
  }

  add(input.consoleHost)
  add(input.apiHost)
  add(input.githubWebhookHost ?? '')
  add(input.buildRegistryHost ?? '')
  for (const label of input.reservedWorkerLabels) {
    add(`${label}.${input.workerBaseDomain}`)
  }

  return exactHosts.map(hostExclusion).join('')
}

function templateValues(input) {
  assertValidInput(input)
  return {
    OPENFLARE_ACME_EMAIL: input.acmeEmail,
    OPENFLARE_ACME_CA_SERVER: input.acmeCaServer,
    OPENFLARE_ACME_CA_CERTIFICATES: input.acmeCaCertificates,
    OPENFLARE_ACME_CA_SERVER_NAME: input.acmeCaServerName,
    OPENFLARE_ACME_DNS_PROVIDER: input.acmeDnsProvider ?? 'cloudflare',
    OPENFLARE_ACME_DNS_PROPAGATION_DISABLE_CHECKS:
      input.acmeDnsPropagationDisableChecks === true ? 'true' : '',
    OPENFLARE_TRAEFIK_TRUSTED_IPS: input.trustedIps,
    TRAEFIK_LOG_LEVEL: input.traefikLogLevel,
    OPENFLARE_CONSOLE_HOST: input.consoleHost,
    OPENFLARE_API_HOST: input.apiHost,
    OPENFLARE_GITHUB_WEBHOOK_HOST: input.githubWebhookHost ?? '',
    PLANE_BUILD_REGISTRY_HOST: input.buildRegistryHost ?? '',
    OPENFLARE_WORKER_BASE_DOMAIN: input.workerBaseDomain,
    OPENFLARE_TENANT_HOST_EXCLUSIONS: tenantHostExclusions(input),
  }
}

function validateRenderedText(rendered, label) {
  assert.equal(rendered.includes('{{'), false, `${label}: unresolved opening placeholder`)
  assert.equal(rendered.includes('}}'), false, `${label}: unresolved closing placeholder`)
  assert.equal(containsTemplateMarker(rendered), false, `${label}: unresolved template marker`)
  assert.equal(rendered.includes('api.invalid'), false, `${label}: placeholder API TLD emitted`)
  assert.equal(
    rendered.includes('localhost'),
    false,
    `${label}: loopback hostname fallback emitted`
  )
  assert.equal(rendered.includes('PathPrefix(`/`)'), false, `${label}: catch-all route emitted`)
  assert.equal(rendered.includes("PathPrefix('/')"), false, `${label}: catch-all route emitted`)
  assert.equal(
    rendered.includes('HostSuffix('),
    false,
    `${label}: invalid HostSuffix matcher emitted`
  )
}

function validateStaticConfig(config, input) {
  assert.equal(config.entryPoints?.web?.address, ':80')
  assert.deepEqual(config.entryPoints.web.http.redirections.entryPoint, {
    to: 'websecure',
    scheme: 'https',
    permanent: true,
  })
  assert.equal(config.entryPoints?.websecure?.address, ':443')

  const forwardedHeaders = config.entryPoints.websecure.forwardedHeaders
  assert.ok(forwardedHeaders, 'forwarded-header trust must be explicit')
  assert.deepEqual(
    Object.keys(forwardedHeaders),
    ['trustedIPs'],
    'forwardedHeaders must contain only the trusted-IP allowlist, never insecure trust'
  )
  assert.deepEqual(forwardedHeaders.trustedIPs, input.trustedIps)
  if (input.trustedIps.length === 0) {
    assert.deepEqual(
      forwardedHeaders.trustedIPs,
      [],
      'DNS-only mode must explicitly trust no forwarding proxy'
    )
  }

  assert.deepEqual(Object.keys(config.providers ?? {}), ['file'], 'file must be the only provider')
  assert.equal(config.providers.file.directory, '/dynamic')
  assert.equal(config.providers.file.watch, true)

  assert.equal(config.api, undefined, 'Traefik API/dashboard must remain disabled')
  assert.equal(
    config.core?.defaultRuleSyntax,
    undefined,
    'defaultRuleSyntax must be omitted so Traefik uses its native v3 default without a deprecation warning'
  )
  assert.equal(config.log?.level, input.traefikLogLevel)

  const assertCaTrust = (resolver, label) => {
    assert.equal(resolver.email, input.acmeEmail, `${label} email`)
    assert.equal(resolver.storage, '/acme/acme.json', `${label} storage`)
    assert.equal(resolver.caServer, input.acmeCaServer, `${label} CA server`)
    if (input.acmeCaCertificates.length > 0) {
      assert.deepEqual(
        resolver.caCertificates,
        input.acmeCaCertificates,
        `${label} must trust the private ACME CA`
      )
    } else {
      assert.equal(resolver.caCertificates, undefined, `${label} unexpected CA certificates`)
    }
    if (input.acmeCaServerName) {
      assert.equal(resolver.caServerName, input.acmeCaServerName, `${label} CA server name`)
    } else {
      assert.equal(resolver.caServerName, undefined, `${label} unexpected CA server name`)
    }
  }

  const acme = config.certificatesResolvers?.le?.acme
  assert.ok(acme, 'missing le ACME resolver')
  assertCaTrust(acme, 'le')
  assert.equal(acme.httpChallenge, undefined, 'HTTP-01 must not be configured on le')
  assert.equal(acme.tlsChallenge, undefined, 'TLS-ALPN-01 must not be configured')
  assert.equal(acme.dnsChallenge?.provider, input.acmeDnsProvider ?? 'cloudflare')
  if (input.acmeDnsPropagationDisableChecks === true) {
    assert.equal(acme.dnsChallenge?.propagation?.disableChecks, true)
  } else {
    assert.equal(acme.dnsChallenge?.propagation, undefined)
  }

  const httpAcme = config.certificatesResolvers?.['le-http']?.acme
  assert.ok(httpAcme, 'missing le-http ACME resolver')
  assertCaTrust(httpAcme, 'le-http')
  assert.equal(httpAcme.dnsChallenge, undefined, 'DNS-01 must not be configured on le-http')
  assert.equal(httpAcme.tlsChallenge, undefined, 'TLS-ALPN-01 must not be configured on le-http')
  assert.equal(httpAcme.httpChallenge?.entryPoint, 'web')
}

function validateService(service, expectedUrl) {
  assert.equal(service?.loadBalancer?.passHostHeader, true)
  assert.deepEqual(service?.loadBalancer?.servers, [{ url: expectedUrl }])
}

const FORGE_WEBHOOK_PROVIDERS = ['gitlab', 'gitea']

function forgeWebhookRule(host, provider) {
  return `Host(\`${host}\`) && PathRegexp(\`^/api/integrations/${provider}/webhook/gc[a-z0-9]{24}$\`) && Method(\`POST\`)`
}

function validateWebhookRouter(router, expectedRule) {
  assert.equal(router?.rule, expectedRule)
  assert.equal(router.rule.includes('/api/v1'), false, 'management API must not be exposed')
  assert.equal(router.rule.includes('PathPrefix('), false, 'webhook route must not use a prefix')
  assert.deepEqual(router.entryPoints, ['websecure'])
  assert.equal(router.service, 'plane-github-webhook')
  assert.equal(router.tls?.certResolver, 'le')
  assert.equal(router.tls?.domains, undefined, 'webhook exact certificate is inferred from Host()')
}

function validateGithubWebhookConfig(config, input) {
  const host = input.githubWebhookHost ?? ''
  assert.ok(host, 'GitHub webhook config requires an exact host')
  const routers = config.http?.routers ?? {}
  const services = config.http?.services ?? {}
  assert.deepEqual(Object.keys(routers), [
    'github-webhook',
    ...FORGE_WEBHOOK_PROVIDERS.map((provider) => `${provider}-webhook`),
  ])
  assert.deepEqual(Object.keys(services), ['plane-github-webhook'])

  validateWebhookRouter(
    routers['github-webhook'],
    `Host(\`${host}\`) && Path(\`/api/integrations/github/webhook\`) && Method(\`POST\`)`
  )
  for (const provider of FORGE_WEBHOOK_PROVIDERS) {
    validateWebhookRouter(routers[`${provider}-webhook`], forgeWebhookRule(host, provider))
  }
  validateService(services['plane-github-webhook'], 'http://plane:8787')
}

function validateBuildRegistryConfig(config, input) {
  const host = input.buildRegistryHost ?? ''
  assert.ok(host, 'build registry config requires an exact host')
  const routers = config.http?.routers ?? {}
  const services = config.http?.services ?? {}
  const transports = config.http?.serversTransports ?? {}
  assert.deepEqual(Object.keys(routers), ['build-registry'])
  assert.deepEqual(Object.keys(services), ['build-registry'])
  assert.deepEqual(Object.keys(transports), ['build-registry-tls'])

  const router = routers['build-registry']
  assert.equal(router?.rule, `Host(\`${host}\`) && (Path(\`/v2\`) || PathPrefix(\`/v2/\`))`)
  assert.equal(router.rule.includes('/api/v1'), false, 'management API must not be exposed')
  assert.deepEqual(router.entryPoints, ['websecure'])
  assert.equal(router.service, 'build-registry')
  assert.equal(router.tls?.certResolver, 'le')
  assert.equal(router.tls?.domains, undefined, 'registry exact certificate is inferred from Host()')

  // The shim re-terminates TLS with the exported edge certificate, so the
  // upstream hop verifies the public registry identity instead of trusting
  // plain HTTP on the internal network.
  const loadBalancer = services['build-registry']?.loadBalancer
  assert.equal(loadBalancer?.passHostHeader, true)
  assert.equal(loadBalancer?.serversTransport, 'build-registry-tls')
  assert.deepEqual(loadBalancer?.servers, [{ url: 'https://build-registry:5000' }])

  const transport = transports['build-registry-tls']
  assert.equal(transport?.serverName, host)
  assert.equal(transport?.insecureSkipVerify, undefined, 'upstream verification must stay on')
  if (input.acmeCaCertificates.length > 0) {
    assert.deepEqual(
      transport?.rootCAs,
      input.acmeCaCertificates,
      'private ACME CA trusts the same installer-managed bundle upstream'
    )
  } else {
    assert.equal(transport?.rootCAs, undefined, 'public CA uses the system roots upstream')
  }
}

function validateDynamicConfig(config, input) {
  const routers = config.http?.routers ?? {}
  const services = config.http?.services ?? {}
  const expectedNames = ['console', 'tenant-ingress']
  if (input.apiHost) expectedNames.splice(1, 0, 'plane-api')

  assert.deepEqual(Object.keys(routers).sort(), [...expectedNames].sort())
  assert.deepEqual(Object.keys(services).sort(), [...expectedNames].sort())

  const consoleRouter = routers.console
  assert.equal(consoleRouter.rule, `Host(\`${input.consoleHost}\`)`)
  assert.deepEqual(consoleRouter.entryPoints, ['websecure'])
  assert.equal(consoleRouter.service, 'console')
  assert.equal(consoleRouter.tls?.certResolver, 'le')
  assert.equal(
    consoleRouter.tls.domains,
    undefined,
    'console exact certificate is inferred from Host()'
  )
  validateService(services.console, 'http://console:8788')

  if (input.apiHost) {
    const apiRouter = routers['plane-api']
    assert.equal(apiRouter.rule, `Host(\`${input.apiHost}\`) && PathPrefix(\`/api/internal/\`)`)
    assert.equal(apiRouter.rule.includes('/api/v1'), false, 'management API must not be exposed')
    assert.deepEqual(apiRouter.entryPoints, ['websecure'])
    assert.equal(apiRouter.service, 'plane-api')
    assert.equal(apiRouter.tls?.certResolver, 'le')
    assert.equal(apiRouter.tls.domains, undefined, 'API exact certificate is inferred from Host()')
    validateService(services['plane-api'], 'http://plane:8787')
  }

  const tenant = routers['tenant-ingress']
  const wildcard = `*.${input.workerBaseDomain}`
  const expectedRule = `Host(\`${wildcard}\`)${tenantHostExclusions(input)}`
  assert.equal(tenant.rule, expectedRule)
  assert.equal(tenant.rule.includes('PathPrefix('), false, 'tenant router must be host-only')
  assert.equal(tenant.rule.includes('HostRegexp('), false, 'tenant router must not use HostRegexp')
  assert.equal(
    tenant.rule.includes(`Host(\`${input.workerBaseDomain}\`)`),
    false,
    'apex must not match'
  )
  assert.deepEqual(tenant.entryPoints, ['websecure'])
  assert.equal(tenant.priority, 1, 'wildcard tenant router must stay below exact-host routers')
  assert.equal(tenant.service, 'tenant-ingress')
  assert.equal(tenant.tls?.certResolver, 'le')
  assert.deepEqual(
    tenant.tls?.domains,
    [{ main: wildcard }],
    'tenant certificate must be wildcard-only'
  )
  validateService(services['tenant-ingress'], 'http://cell-router:8791')

  // Only the tenant router retries dials across a cell-router restart; the
  // console and API routers keep their plain behaviour.
  assert.deepEqual(Object.keys(config.http?.middlewares ?? {}), ['tenant-upgrade-hold'])
  assert.deepEqual(tenant.middlewares, ['tenant-upgrade-hold'])
  assert.equal(consoleRouter.middlewares, undefined)
  const retry = config.http.middlewares['tenant-upgrade-hold'].retry
  assert.ok(retry, 'tenant-upgrade-hold must be a retry middleware')
  assert.ok(Number.isInteger(retry.attempts) && retry.attempts > 1)
  assert.equal(typeof retry.initialInterval, 'string')
  assert.equal(typeof retry.timeout, 'string', 'the retry window must be bounded')
  assert.equal(
    retry.status,
    undefined,
    'status retries would replay requests the backend already received'
  )
  assert.equal(retry.retryNonIdempotentMethod, false)

  const exclusions = tenantHostExclusions(input)
  if (input.githubWebhookHost) {
    assert.ok(
      exclusions.includes(hostExclusion(input.githubWebhookHost)),
      'missing exact GitHub webhook host exclusion'
    )
  }
  for (const label of input.reservedWorkerLabels) {
    const host = `${label}.${input.workerBaseDomain}`
    assert.ok(exclusions.includes(hostExclusion(host)), `missing reserved-label exclusion: ${host}`)
  }
}

function renderCase(input) {
  const values = templateValues(input)
  return {
    staticConfig: renderTemplate(staticTemplate, values),
    dynamicConfig: renderTemplate(edgeTemplate, values),
    githubWebhookConfig: input.githubWebhookHost
      ? renderTemplate(githubWebhookTemplate, values)
      : null,
    buildRegistryConfig: input.buildRegistryHost
      ? renderTemplate(buildRegistryTemplate, values)
      : null,
  }
}

async function emitRenderedCases(outputRoot) {
  const rootUrl = pathToFileURL(`${resolve(outputRoot)}/`)
  for (const [caseName, input] of Object.entries(renderCases)) {
    const rendered = renderCase(input)
    const directory = new URL(`./${caseName}/`, rootUrl)
    await mkdir(directory, { recursive: true })
    await writeFile(new URL('./traefik.yml', directory), rendered.staticConfig)
    await writeFile(new URL('./edge-routes.yml', directory), rendered.dynamicConfig)
    if (rendered.githubWebhookConfig !== null) {
      await writeFile(new URL('./github-webhook.yml', directory), rendered.githubWebhookConfig)
    }
    if (rendered.buildRegistryConfig !== null) {
      await writeFile(new URL('./build-registry.yml', directory), rendered.buildRegistryConfig)
    }
  }
}

const emitIndex = process.argv.indexOf('--emit')
if (emitIndex !== -1) {
  const outputRoot = process.argv[emitIndex + 1]
  if (!outputRoot) throw new Error('--emit requires an output directory')
  await emitRenderedCases(outputRoot)
} else {
  for (const [caseName, input] of Object.entries(renderCases)) {
    test(`renders and validates ${caseName}`, () => {
      const rendered = renderCase(input)

      validateRenderedText(rendered.staticConfig, `${caseName} static`)
      validateRenderedText(rendered.dynamicConfig, `${caseName} dynamic`)
      validateStaticConfig(parseYaml(rendered.staticConfig), input)
      validateDynamicConfig(parseYaml(rendered.dynamicConfig), input)
      if (rendered.githubWebhookConfig === null) {
        assert.equal(
          input.githubWebhookHost ?? '',
          '',
          'GitHub webhook render must be absent without an exact host'
        )
      } else {
        validateRenderedText(rendered.githubWebhookConfig, `${caseName} GitHub webhook`)
        validateGithubWebhookConfig(parseYaml(rendered.githubWebhookConfig), input)
      }
      if (rendered.buildRegistryConfig === null) {
        assert.equal(
          input.buildRegistryHost ?? '',
          '',
          'build registry render must be absent without an exact host'
        )
      } else {
        validateRenderedText(rendered.buildRegistryConfig, `${caseName} build registry`)
        validateBuildRegistryConfig(parseYaml(rendered.buildRegistryConfig), input)
      }
    })
  }

  test('dns-only mode renders an explicit empty trusted-IP list', () => {
    const input = renderCases.dnsOnlyNoApiIndependentWorkerZone
    const config = parseYaml(renderCase(input).staticConfig)
    assert.deepEqual(config.entryPoints.websecure.forwardedHeaders, { trustedIPs: [] })
    assert.equal(
      config.entryPoints.websecure.forwardedHeaders.insecure,
      undefined,
      'DNS-only mode must never enable Traefik insecure forwarded-header trust'
    )
  })

  test('renderer fails closed for missing values', () => {
    assert.throws(() => renderTemplate(staticTemplate, {}), /missing template value/)
  })

  test('renderer escapes YAML single quotes in scalar values', () => {
    const rendered = renderTemplate("value: '{{X}}'\n", { X: "o'clock" })
    assert.equal(parseYaml(rendered).value, "o'clock")
  })

  test('exec DNS provider render is explicit and scoped to hermetic ACME tests', () => {
    const input = {
      ...renderCases.pebbleTestCa,
      acmeDnsProvider: 'exec',
      acmeDnsPropagationDisableChecks: true,
    }
    const rendered = renderCase(input)
    const config = parseYaml(rendered.staticConfig)
    validateStaticConfig(config, input)
    const dns = config.certificatesResolvers.le.acme.dnsChallenge
    assert.equal(dns.provider, 'exec')
    assert.equal(dns.propagation.disableChecks, true)
  })

  test('template sources remain YAML-parseable before rendering', () => {
    assert.ok(parseYaml(staticTemplate)?.entryPoints)
    assert.ok(parseYaml(edgeTemplate)?.http)
    assert.ok(parseYaml(githubWebhookTemplate)?.http)
    assert.ok(parseYaml(buildRegistryTemplate)?.http)
  })

  test('every entrypoint pins sanitizePath instead of trusting the Traefik default', () => {
    const entryPoints = parseYaml(staticTemplate)?.entryPoints ?? {}
    assert.ok(Object.keys(entryPoints).length > 0, 'no entrypoints parsed')
    for (const [name, entry] of Object.entries(entryPoints)) {
      assert.equal(
        entry?.http?.sanitizePath,
        true,
        `entrypoint ${name} must pin http.sanitizePath: true — the ACME httpChallenge on :80 and the redirect handler both route unsanitized paths otherwise`
      )
    }
  })
}
