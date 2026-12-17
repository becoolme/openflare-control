#!/usr/bin/env node
// Controlled configuration reconcile for a Docker Compose all-in-one release
// checkout. This file deliberately uses only Node core modules: the updater
// invokes it inside a release image/container where repository devDependencies
// are not installed.
//
// The authoritative inputs are the external env file and the templates in the
// checked-out target release. The env file is not rewritten, with one narrow
// exception: a missing OF_DOCKER_SOCKET_GID is detected from the mounted
// Docker socket and recorded (see ensureDockerSocketGid). Secrets are never
// rotated and OPENFLARE_IMAGE_TAG is never replaced here — the updater owns
// that pin and this script fail-closes if it does not match the target passed
// by the updater. A derived secret file missing from an older install
// (postgres_password) may be materialized from its existing source env value;
// an existing file is never rewritten.

import { spawnSync } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import {
  chmodSync,
  chownSync,
  closeSync,
  existsSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeSync,
} from 'node:fs'
import { isIP } from 'node:net'
import { basename, dirname, isAbsolute, join, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

const DEFAULT_ENV_FILE = '/var/lib/openflare/.env'
const STATIC_TEMPLATE = 'deploy/docker/all-in-one/traefik/traefik.template.yml'
const DYNAMIC_TEMPLATE = 'deploy/docker/all-in-one/traefik/edge-routes.template.yml'
const GITHUB_WEBHOOK_TEMPLATE = 'deploy/docker/all-in-one/traefik/github-webhook.template.yml'
const COMPOSE_FILE = 'docker-compose.all-in-one.yml'
// Opt-in overlay; must accompany every compose call while the env file sets
// OPENFLARE_ENABLE_CONTAINERS=1 (it moves the cell services to the host netns).
const CONTAINERS_OVERLAY = 'docker-compose.all-in-one.containers.yml'
// Layered after it when OPENFLARE_ENABLE_STANDALONE_CONTAINERS=1 as well.
const STANDALONE_CONTAINERS_OVERLAY = 'docker-compose.all-in-one.standalone-containers.yml'
const GENERATED_CONFIG_BACKUP_LIMIT = 2 * 1024 * 1024

// Key-material names: the R2 access keys (OF_R2_ACCESS_KEY and the binding
// pair) end in ACCESS_KEY, not in one of the classic secret words, yet their
// values are half of a credential pair that compose failure output can echo
// after interpolation. `_KEY` covers them and every other key-shaped secret;
// over-redacting a rare non-secret `_KEY` value in an error is the safe
// direction.
const SECRET_KEY_PATTERN = /(?:TOKEN|SECRET|PASSWORD|PRIVATE_KEY|_KEY)/

// Fixed group shared with the unprivileged updater/backup-runner containers.
// The installer/storage-init normalize the config root to this group; legacy
// owner-only layouts remain accepted for the first upgrade reconcile.
export const STATE_GID = 10002

function processHasStateGroup() {
  if (typeof process.getgroups === 'function' && process.getgroups().includes(STATE_GID)) {
    return true
  }
  return typeof process.getgid === 'function' && process.getgid() === STATE_GID
}

function hasStateGroupReadableMode(info, mode) {
  if ((mode & 0o077) === 0) return true
  return mode === 0o640 && info.gid === STATE_GID
}

export class ReconcileError extends Error {
  constructor(code, message, options = {}) {
    super(message, options)
    this.name = 'ReconcileError'
    this.code = code
  }
}

function fail(code, message) {
  throw new ReconcileError(code, message)
}

function hasOwn(object, key) {
  return Object.prototype.hasOwnProperty.call(object, key)
}

function pathWithin(child, parent) {
  const childPath = resolve(child)
  const parentPath = resolve(parent)
  const prefix = parentPath.endsWith(sep) ? parentPath : `${parentPath}${sep}`
  return childPath === parentPath || childPath.startsWith(prefix)
}

function pathsEqual(left, right) {
  return resolve(left) === resolve(right)
}

function assertAbsoluteNormalizedPath(path, key) {
  if (typeof path !== 'string' || path.length === 0 || !isAbsolute(path)) {
    fail('E_RECONCILE_PATH', `${key} must be an absolute path`)
  }
  if (path.includes('\0') || path.includes('\n') || path.includes('\r')) {
    fail('E_RECONCILE_PATH', `${key} contains a control character`)
  }
  if (
    path.includes('//') ||
    path.includes('/../') ||
    path.endsWith('/..') ||
    path.includes('/./') ||
    path.endsWith('/.') ||
    (path !== '/' && path.endsWith('/'))
  ) {
    fail('E_RECONCILE_PATH', `${key} must be a normalized absolute path: ${path}`)
  }
}

function assertStableReleaseTag(tag, key = 'OPENFLARE_IMAGE_TAG') {
  if (
    typeof tag !== 'string' ||
    !/^v(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)(-[0-9A-Za-z]+([.-][0-9A-Za-z]+)*)?$/.test(
      tag
    ) ||
    tag.length > 128
  ) {
    fail('E_RECONCILE_INPUT', `${key} must be an exact stable release tag, got ${tag || '(empty)'}`)
  }
}

function trimDotenvWhitespace(text) {
  return text.replace(/^\s+/, '').replace(/\s+$/, '')
}

/** Parse the installer-managed dotenv subset without executing it. Duplicate
 * active keys are ambiguous and therefore fatal. Values are intentionally not
 * included in parse errors because this file carries secrets. */
export function parseDotenv(text, source = 'env file') {
  const values = new Map()
  const lines = text.split(/\r?\n/)

  for (const [index, rawLine] of lines.entries()) {
    const lineNumber = index + 1
    let line = rawLine.replace(/\r$/, '')
    if (/^\s*$/.test(line) || /^\s*#/.test(line)) continue
    line = trimDotenvWhitespace(line)
    if (/^export\s+/.test(line)) line = trimDotenvWhitespace(line.replace(/^export\s+/, ''))

    const equals = line.indexOf('=')
    if (equals < 1) {
      fail('E_RECONCILE_ENV', `${source}: unsupported dotenv syntax at line ${lineNumber}`)
    }
    const key = line.slice(0, equals).replace(/\s+/g, '')
    let value = trimDotenvWhitespace(line.slice(equals + 1))
    if (!/^[A-Z][A-Z0-9_]*$/.test(key)) {
      fail('E_RECONCILE_ENV', `${source}: unsupported dotenv key at line ${lineNumber}`)
    }
    if (
      value.length >= 2 &&
      ((value.startsWith('"') && value.endsWith('"')) ||
        (value.startsWith("'") && value.endsWith("'")))
    ) {
      value = value.slice(1, -1)
    }
    if (values.has(key)) {
      fail('E_RECONCILE_ENV', `${source}: duplicate active ${key} entries`)
    }
    values.set(key, value)
  }

  return values
}

function secretValues(values) {
  const secrets = []
  for (const [key, value] of values.entries()) {
    if (SECRET_KEY_PATTERN.test(key) && value.length >= 8 && !secrets.includes(value)) {
      secrets.push(value)
    }
  }
  // Longest first avoids partially redacting one secret with a prefix of
  // another. Values are never printed merely because they are short.
  return secrets.sort((left, right) => right.length - left.length)
}

export function redactSecrets(text, secrets) {
  let redacted = String(text)
  for (const secret of secrets) redacted = redacted.split(secret).join('[redacted]')
  return redacted
}

function assertReadableRegularFile(path, key, { refuseSymlink = true } = {}) {
  let info
  try {
    info = lstatSync(path)
  } catch (error) {
    fail(
      'E_RECONCILE_FILE',
      `${key} is not accessible at ${path}: ${error instanceof Error ? error.message : String(error)}`
    )
  }
  if (refuseSymlink && info.isSymbolicLink()) {
    fail('E_RECONCILE_FILE', `${key} must not be a symlink: ${path}`)
  }
  if (!info.isFile()) fail('E_RECONCILE_FILE', `${key} is not a regular file: ${path}`)
  return info
}

export function readAuthoritativeEnv(envFile) {
  assertAbsoluteNormalizedPath(envFile, 'OPENFLARE_ENV_FILE')
  const info = assertReadableRegularFile(envFile, 'authoritative env file')
  if (!hasStateGroupReadableMode(info, info.mode & 0o777)) {
    fail(
      'E_RECONCILE_ENV',
      `authoritative env file ${envFile} must be mode 0600 (or 0640 with the fixed state group), not group/other-readable`
    )
  }
  let text
  try {
    text = readFileSync(envFile, 'utf8')
  } catch (error) {
    fail(
      'E_RECONCILE_ENV',
      `unable to read authoritative env file ${envFile}: ${error instanceof Error ? error.message : String(error)}`
    )
  }
  const values = parseDotenv(text, envFile)
  return { text, values, secrets: secretValues(values) }
}

function envValue(values, key) {
  return values.has(key) ? values.get(key) : null
}

function requiredEnv(values, key, missing) {
  const value = envValue(values, key)
  if (value === null || value === '') missing.push(key)
  return value
}

function aliasedEnv(values, primary, alias, key, missing, { required = true } = {}) {
  const primaryValue = envValue(values, primary)
  const aliasValue = envValue(values, alias)
  if (
    primaryValue !== null &&
    aliasValue !== null &&
    primaryValue !== '' &&
    aliasValue !== '' &&
    primaryValue !== aliasValue
  ) {
    fail('E_RECONCILE_ENV', `${primary} and ${alias} disagree; reconcile the env file explicitly`)
  }
  if (
    (primaryValue === '' && aliasValue !== null && aliasValue !== '') ||
    (aliasValue === '' && primaryValue !== null && primaryValue !== '')
  ) {
    fail('E_RECONCILE_ENV', `${primary} and ${alias} disagree; reconcile the env file explicitly`)
  }
  const value = primaryValue !== null && primaryValue !== '' ? primaryValue : aliasValue
  if (required && (value === null || value === '')) missing.push(key)
  return value ?? ''
}

function parseCommaList(value, key) {
  if (value === null || value === '') return []
  if (/\s/.test(value)) fail('E_RECONCILE_INPUT', `${key} must not contain whitespace`)
  const items = value.split(',')
  if (items.some((item) => item.length === 0)) {
    fail('E_RECONCILE_INPUT', `${key} contains an empty list item`)
  }
  return items
}

function validateHostname(hostname, key, { fqdn = true } = {}) {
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

function hostSingleLabelUnderDomain(host, domain) {
  const suffix = `.${domain}`
  if (!host.endsWith(suffix)) return false
  const prefix = host.slice(0, -suffix.length)
  return prefix.length > 0 && !prefix.includes('.')
}

function validateManagementHost(host, key, workerBaseDomain) {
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

function validateCidr(cidr) {
  const parts = cidr.split('/')
  if (parts.length !== 2 || !/^\d+$/.test(parts[1])) {
    fail('E_RECONCILE_INPUT', `invalid trusted proxy CIDR: ${cidr}`)
  }
  const version = isIP(parts[0])
  if (!version) fail('E_RECONCILE_INPUT', `invalid trusted proxy CIDR: ${cidr}`)
  const prefix = Number(parts[1])
  if (prefix < 1 || prefix > (version === 4 ? 32 : 128)) {
    fail('E_RECONCILE_INPUT', `refusing over-broad trusted proxy CIDR: ${cidr}`)
  }
  if (cidr === '0.0.0.0/0' || cidr === '::/0') {
    fail('E_RECONCILE_INPUT', `refusing to trust every proxy address: ${cidr}`)
  }
}

function dedupePreservingOrder(items) {
  return [...new Set(items)]
}

function hostExclusion(hostname) {
  return ` && !Host(\`${hostname}\`)`
}

export function tenantHostExclusions({
  consoleHost,
  apiHost,
  githubWebhookHost,
  workerBaseDomain,
  reservedWorkerLabels,
}) {
  const exactHosts = []
  const add = (hostname) => {
    if (hostname && !exactHosts.includes(hostname)) exactHosts.push(hostname)
  }
  add(consoleHost)
  add(apiHost)
  // Exact GitHub webhook ingress must not be swallowed by the tenant wildcard;
  // empty when gitdeploy ingress preparation is disabled.
  add(githubWebhookHost)
  for (const label of reservedWorkerLabels) add(`${label}.${workerBaseDomain}`)
  return exactHosts.map(hostExclusion).join('')
}

function validateTemplateInputs(input) {
  validateHostname(input.baseDomain, 'OPENFLARE_BASE_DOMAIN')
  validateHostname(input.workerBaseDomain, 'OPENFLARE_WORKER_BASE_DOMAIN')
  validateManagementHost(input.consoleHost, 'OPENFLARE_CONSOLE_HOST', input.workerBaseDomain)
  if (input.apiHost) {
    validateManagementHost(input.apiHost, 'OPENFLARE_API_HOST', input.workerBaseDomain)
    if (input.apiHost === input.consoleHost) {
      fail('E_RECONCILE_INPUT', 'OPENFLARE_API_HOST must differ from OPENFLARE_CONSOLE_HOST')
    }
  }

  // The webhook host is validated only when gitdeploy ingress preparation is
  // enabled; a disabled installation ignores the key entirely because the
  // installer never writes it in that state. The conflict rules mirror the
  // installer input validation exactly so an operator-edited env file cannot
  // weaken the exact-host ingress contract during an upgrade.
  if (input.gitDeployEnabled) {
    const key = 'OPENFLARE_GITHUB_WEBHOOK_HOST'
    const host = input.githubWebhookHost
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

  if (!/^[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+$/.test(input.acmeEmail) || /\s/.test(input.acmeEmail)) {
    fail('E_RECONCILE_INPUT', 'OPENFLARE_ACME_EMAIL is not a valid email address')
  }
  let caServer
  try {
    caServer = new URL(input.acmeCaServer)
  } catch {
    fail('E_RECONCILE_INPUT', 'OPENFLARE_ACME_CA_SERVER is not a valid URL')
  }
  if (caServer.protocol !== 'https:' || caServer.username || caServer.password) {
    fail('E_RECONCILE_INPUT', 'OPENFLARE_ACME_CA_SERVER must be a credential-less HTTPS URL')
  }

  for (const path of input.acmeCaCertificates) {
    if (!path.startsWith('/') || /\s/.test(path)) {
      fail(
        'E_RECONCILE_INPUT',
        `ACME CA certificate path must be container-absolute without whitespace: ${path}`
      )
    }
  }
  if (input.acmeCaServerName)
    validateHostname(input.acmeCaServerName, 'OPENFLARE_ACME_CA_SERVER_NAME', { fqdn: false })

  if (!['DEBUG', 'INFO', 'WARN', 'ERROR'].includes(input.traefikLogLevel)) {
    fail('E_RECONCILE_INPUT', 'TRAEFIK_LOG_LEVEL must be DEBUG, INFO, WARN, or ERROR')
  }

  for (const label of input.reservedWorkerLabels) {
    if (!/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label)) {
      fail('E_RECONCILE_INPUT', `invalid reserved worker label: ${label}`)
    }
  }
  for (const cidr of input.trustedIps) validateCidr(cidr)

  if (!['dns-only', 'proxied', 'mixed'].includes(input.edgeMode)) {
    fail(
      'E_RECONCILE_INPUT',
      `OPENFLARE_CLOUDFLARE_EDGE_MODE must be dns-only, proxied, or mixed (got ${input.edgeMode || '(empty)'})`
    )
  }
  if (input.edgeMode === 'dns-only' && input.trustedIps.length !== 0) {
    fail(
      'E_RECONCILE_INPUT',
      'OPENFLARE_TRAEFIK_TRUSTED_IPS must be empty when OPENFLARE_CLOUDFLARE_EDGE_MODE=dns-only'
    )
  }
  if (input.edgeMode !== 'dns-only' && input.trustedIps.length === 0) {
    fail(
      'E_RECONCILE_INPUT',
      `OPENFLARE_TRAEFIK_TRUSTED_IPS is required when OPENFLARE_CLOUDFLARE_EDGE_MODE=${input.edgeMode}`
    )
  }
}

export function extractReconcileConfig({ values, envFile, configRoot, targetVersion }) {
  const missing = []
  const imageTag = requiredEnv(values, 'OPENFLARE_IMAGE_TAG', missing)
  requiredEnv(values, 'OPENFLARE_CONFIG_ROOT', missing)
  requiredEnv(values, 'OPENFLARE_ENV_FILE', missing)
  requiredEnv(values, 'OPENFLARE_TRAEFIK_STATIC_CONFIG', missing)
  requiredEnv(values, 'OPENFLARE_TRAEFIK_DYNAMIC_DIR', missing)
  requiredEnv(values, 'OPENFLARE_BASE_DOMAIN', missing)
  requiredEnv(values, 'OPENFLARE_ACME_CA_SERVER', missing)
  requiredEnv(values, 'TRAEFIK_LOG_LEVEL', missing)
  requiredEnv(values, 'PLANE_RESERVED_WORKER_LABELS', missing)
  requiredEnv(values, 'COMPOSE_PROFILES', missing)
  requiredEnv(values, 'OPENFLARE_CLOUDFLARE_EDGE_MODE', missing)

  const workerBaseDomain = aliasedEnv(
    values,
    'OPENFLARE_WORKER_BASE_DOMAIN',
    'WORKERS_DOMAIN',
    'OPENFLARE_WORKER_BASE_DOMAIN',
    missing
  )
  const consoleHost = aliasedEnv(
    values,
    'OPENFLARE_CONSOLE_HOST',
    'CONSOLE_HOST',
    'OPENFLARE_CONSOLE_HOST',
    missing
  )
  const apiHost = aliasedEnv(
    values,
    'OPENFLARE_API_HOST',
    'PLANE_API_HOST',
    'OPENFLARE_API_HOST',
    missing,
    { required: false }
  )
  const acmeEmail = aliasedEnv(
    values,
    'OPENFLARE_ACME_EMAIL',
    'OF_TLS_EMAIL',
    'OPENFLARE_ACME_EMAIL',
    missing
  )

  // Gitdeploy ingress preparation is strictly opt-in. The key is absent in
  // env files written before the feature existed, which means disabled; any
  // other non-binary value is operator corruption and fails closed rather
  // than silently dropping previously enabled webhook ingress.
  const gitDeployRaw = envValue(values, 'OPENFLARE_ENABLE_GIT_DEPLOY')
  let gitDeployEnabled = false
  if (gitDeployRaw !== null) {
    if (gitDeployRaw === '1') {
      gitDeployEnabled = true
    } else if (gitDeployRaw !== '0') {
      fail('E_RECONCILE_INPUT', 'OPENFLARE_ENABLE_GIT_DEPLOY must be exactly 0 or 1')
    }
  }
  // The installer always writes the concrete derived webhook host into the
  // env file when gitdeploy is enabled. Reconcile never re-derives installer
  // defaults, so an enabled installation without the exact host is incomplete
  // input and fails closed before any generated file is touched.
  const githubWebhookHost = gitDeployEnabled
    ? requiredEnv(values, 'OPENFLARE_GITHUB_WEBHOOK_HOST', missing)
    : ''

  if (missing.length) {
    fail(
      'E_RECONCILE_ENV',
      `missing required non-empty env value(s): ${[...new Set(missing)].join(', ')}`
    )
  }

  assertStableReleaseTag(imageTag)
  if (targetVersion) {
    assertStableReleaseTag(targetVersion, 'OPENFLARE_TARGET_VERSION')
    if (imageTag !== targetVersion) {
      fail(
        'E_RECONCILE_VERSION',
        `OPENFLARE_IMAGE_TAG=${imageTag} does not match updater target ${targetVersion}; refusing to overwrite the updater-owned pin`
      )
    }
  }

  const declaredEnvFile = envValue(values, 'OPENFLARE_ENV_FILE')
  if (!pathsEqual(declaredEnvFile, envFile)) {
    fail(
      'E_RECONCILE_ENV',
      `env file location mismatch: reading ${envFile}, but it declares OPENFLARE_ENV_FILE=${declaredEnvFile}`
    )
  }
  const declaredConfigRoot = envValue(values, 'OPENFLARE_CONFIG_ROOT')
  if (!pathsEqual(declaredConfigRoot, configRoot)) {
    fail(
      'E_RECONCILE_ENV',
      `config root mismatch: using ${configRoot}, but env declares OPENFLARE_CONFIG_ROOT=${declaredConfigRoot}`
    )
  }

  const staticConfig = envValue(values, 'OPENFLARE_TRAEFIK_STATIC_CONFIG')
  const dynamicDir = envValue(values, 'OPENFLARE_TRAEFIK_DYNAMIC_DIR')
  for (const [key, path] of [
    ['OPENFLARE_CONFIG_ROOT', configRoot],
    ['OPENFLARE_TRAEFIK_STATIC_CONFIG', staticConfig],
    ['OPENFLARE_TRAEFIK_DYNAMIC_DIR', dynamicDir],
  ]) {
    assertAbsoluteNormalizedPath(path, key)
  }
  if (staticConfig === dynamicDir || pathWithin(staticConfig, dynamicDir)) {
    fail(
      'E_RECONCILE_PATH',
      'Traefik static config and dynamic directory must be distinct, non-nested paths'
    )
  }
  if (pathWithin(envFile, dynamicDir)) {
    fail('E_RECONCILE_PATH', 'env file must not be inside the Traefik dynamic directory')
  }

  const trustedIps = parseCommaList(
    envValue(values, 'OPENFLARE_TRAEFIK_TRUSTED_IPS') ?? '',
    'OPENFLARE_TRAEFIK_TRUSTED_IPS'
  )
  const acmeCaCertificates = parseCommaList(
    envValue(values, 'OPENFLARE_ACME_CA_CERTIFICATES') ?? '',
    'OPENFLARE_ACME_CA_CERTIFICATES'
  )
  const reservedWorkerLabels = dedupePreservingOrder(
    parseCommaList(envValue(values, 'PLANE_RESERVED_WORKER_LABELS'), 'PLANE_RESERVED_WORKER_LABELS')
  )
  const profiles = dedupePreservingOrder(
    parseCommaList(envValue(values, 'COMPOSE_PROFILES'), 'COMPOSE_PROFILES')
  )
  for (const profile of profiles) {
    if (!/^[a-z0-9][a-z0-9_.-]*$/.test(profile)) {
      fail('E_RECONCILE_INPUT', `invalid compose profile name: ${profile}`)
    }
  }
  if (!profiles.includes('tls')) {
    fail('E_RECONCILE_INPUT', 'COMPOSE_PROFILES must include tls for the one-click edge deployment')
  }

  const input = {
    imageTag,
    targetVersion: targetVersion || imageTag,
    envFile,
    configRoot,
    staticConfig,
    dynamicDir,
    baseDomain: envValue(values, 'OPENFLARE_BASE_DOMAIN'),
    workerBaseDomain,
    consoleHost,
    apiHost,
    gitDeployEnabled,
    githubWebhookHost: githubWebhookHost ?? '',
    acmeEmail,
    acmeCaServer: envValue(values, 'OPENFLARE_ACME_CA_SERVER'),
    acmeCaCertificates,
    acmeCaServerName: envValue(values, 'OPENFLARE_ACME_CA_SERVER_NAME') ?? '',
    traefikLogLevel: envValue(values, 'TRAEFIK_LOG_LEVEL').toUpperCase(),
    reservedWorkerLabels,
    trustedIps,
    edgeMode: envValue(values, 'OPENFLARE_CLOUDFLARE_EDGE_MODE'),
    profiles,
    overlays: !['1', 'true'].includes(envValue(values, 'OPENFLARE_ENABLE_CONTAINERS') ?? '')
      ? []
      : ['1', 'true'].includes(envValue(values, 'OPENFLARE_ENABLE_STANDALONE_CONTAINERS') ?? '')
        ? [CONTAINERS_OVERLAY, STANDALONE_CONTAINERS_OVERLAY]
        : [CONTAINERS_OVERLAY],
  }
  validateTemplateInputs(input)
  input.tenantExclusions = tenantHostExclusions(input)
  if (!input.tenantExclusions) fail('E_RECONCILE_RENDER', 'tenant host exclusion suffix is empty')
  return input
}

const openMarker = /^\s*# @template:(if|each) ([A-Z0-9_]+)\s*$/
const closeMarker = /^\s*# @template:end(if|each) ([A-Z0-9_]+)\s*$/
const malformedMarker = /^\s*#\s*@template:/

function parseTemplate(lines, start = 0, closing = null) {
  const nodes = []
  let index = start

  while (index < lines.length) {
    const line = lines[index]
    const close = line.match(closeMarker)
    if (close) {
      if (!closing || close[1] !== closing.type || close[2] !== closing.name) {
        fail('E_RECONCILE_RENDER', `unexpected template close marker at line ${index + 1}`)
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
    if (malformedMarker.test(line)) {
      fail('E_RECONCILE_RENDER', `malformed template marker at line ${index + 1}`)
    }

    nodes.push({ type: 'line', text: line })
    index += 1
  }

  if (closing)
    fail('E_RECONCILE_RENDER', `unclosed template ${closing.type} block: ${closing.name}`)
  return { nodes, next: index }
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
      fail('E_RECONCILE_RENDER', 'template values must be single-line printable text')
    }
  }
  return text.replace(/'/g, "''")
}

function substituteTemplateLine(line, values, scope) {
  return line.replace(/\{\{\s*(\.|[A-Z0-9_]+)\s*\}\}/g, (_match, key) => {
    const value = key === '.' ? scope['.'] : values[key]
    if (value === undefined || value === null)
      fail('E_RECONCILE_RENDER', `missing template value: ${key}`)
    if (typeof value === 'object')
      fail('E_RECONCILE_RENDER', `template value ${key} must be scalar`)
    return escapeTemplateValue(value)
  })
}

function renderTemplateNodes(nodes, values, scope = {}) {
  const rendered = []
  for (const node of nodes) {
    if (node.type === 'line') {
      rendered.push(substituteTemplateLine(node.text, values, scope))
      continue
    }
    if (!hasOwn(values, node.name))
      fail('E_RECONCILE_RENDER', `missing template value: ${node.name}`)
    if (node.type === 'if') {
      if (isPresent(values[node.name]))
        rendered.push(...renderTemplateNodes(node.children, values, scope))
      continue
    }
    if (node.type === 'each') {
      const items = values[node.name]
      if (!Array.isArray(items))
        fail('E_RECONCILE_RENDER', `template value ${node.name} must be an array`)
      for (const item of items) {
        rendered.push(...renderTemplateNodes(node.children, values, { ...scope, '.': item }))
      }
      continue
    }
    fail('E_RECONCILE_RENDER', `unknown template node type: ${node.type}`)
  }
  return rendered
}

function containsTemplateMarker(rendered) {
  return /^\s*#\s*@template:/m.test(rendered)
}

export function renderTemplate(source, values) {
  const parsed = parseTemplate(source.split('\n'))
  const rendered = renderTemplateNodes(parsed.nodes, values).join('\n')
  if (rendered.includes('{{') || rendered.includes('}}')) {
    fail('E_RECONCILE_RENDER', 'rendered output contains an unresolved placeholder')
  }
  if (containsTemplateMarker(rendered)) {
    fail('E_RECONCILE_RENDER', 'rendered output contains an unresolved template marker')
  }
  if (!rendered.trim()) fail('E_RECONCILE_RENDER', 'rendered output is empty')
  return rendered
}

function templateValues(input) {
  return {
    OPENFLARE_ACME_EMAIL: input.acmeEmail,
    OPENFLARE_ACME_CA_SERVER: input.acmeCaServer,
    OPENFLARE_ACME_CA_CERTIFICATES: input.acmeCaCertificates,
    OPENFLARE_ACME_CA_SERVER_NAME: input.acmeCaServerName,
    // Reconcile is a production/installer path: it always renders the
    // Cloudflare DNS-01 provider. The template's exec branch is reserved for
    // hermetic ACME integration tests with their own challenge helper.
    OPENFLARE_ACME_DNS_PROVIDER: 'cloudflare',
    OPENFLARE_ACME_DNS_PROPAGATION_DISABLE_CHECKS: '',
    OPENFLARE_TRAEFIK_TRUSTED_IPS: input.trustedIps,
    TRAEFIK_LOG_LEVEL: input.traefikLogLevel,
    OPENFLARE_CONSOLE_HOST: input.consoleHost,
    OPENFLARE_API_HOST: input.apiHost,
    OPENFLARE_GITHUB_WEBHOOK_HOST: input.githubWebhookHost,
    OPENFLARE_WORKER_BASE_DOMAIN: input.workerBaseDomain,
    OPENFLARE_TENANT_HOST_EXCLUSIONS: input.tenantExclusions,
  }
}

function validateRenderedCommon(rendered, label) {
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

function validateRenderedStatic(rendered) {
  validateRenderedCommon(rendered, 'Traefik static config')
  for (const needle of [
    "directory: '/dynamic'",
    "storage: '/acme/acme.json'",
    "provider: 'cloudflare'",
  ]) {
    if (!rendered.includes(needle))
      fail('E_RECONCILE_RENDER', `Traefik static config is missing ${needle}`)
  }
  if (rendered.includes('tlsChallenge') || rendered.includes('tlschallenge')) {
    fail('E_RECONCILE_RENDER', 'Traefik static config enables a TLS challenge; DNS-01 is required')
  }
}

function validateRenderedDynamic(rendered, input) {
  validateRenderedCommon(rendered, 'Traefik dynamic config')
  const consoleRule = `rule: 'Host(\`${input.consoleHost}\`)'`
  const tenantRule = `rule: 'Host(\`*.${input.workerBaseDomain}\`)${input.tenantExclusions}'`
  const wildcardCert = `main: '*.${input.workerBaseDomain}'`
  for (const needle of [consoleRule, tenantRule, wildcardCert, 'priority: 1']) {
    if (!rendered.includes(needle))
      fail('E_RECONCILE_RENDER', `Traefik dynamic config is missing ${needle}`)
  }

  const apiRouter = `rule: 'Host(\`${input.apiHost}\`) && PathPrefix(\`/api/internal/\`)'`
  if (input.apiHost) {
    if (!rendered.includes(apiRouter))
      fail(
        'E_RECONCILE_RENDER',
        'Traefik dynamic config is missing the restricted plane-api router'
      )
  } else if (/^\s*plane-api:\s*$/m.test(rendered)) {
    fail(
      'E_RECONCILE_RENDER',
      'Traefik dynamic config contains plane-api although OPENFLARE_API_HOST is empty'
    )
  }

  const ruleLines = rendered.split('\n').filter((line) => /^\s*rule:/.test(line))
  if (ruleLines.some((line) => line.includes('/api/v1'))) {
    fail('E_RECONCILE_RENDER', 'a Traefik rule exposes the plane management API path')
  }
}

function validateRenderedGithubWebhook(rendered, input) {
  validateRenderedCommon(rendered, 'GitHub webhook route')
  if (rendered.includes('/api/v1')) {
    fail('E_RECONCILE_RENDER', 'GitHub webhook route exposes the plane management API path')
  }
  const exactRule = `Host(\`${input.githubWebhookHost}\`) && Path(\`/api/integrations/github/webhook\`) && Method(\`POST\`)`
  if (!rendered.includes(exactRule)) {
    fail(
      'E_RECONCILE_RENDER',
      'GitHub webhook route render is not limited to the exact POST webhook path'
    )
  }
  for (const provider of ['gitlab', 'gitea']) {
    const forgeRule = `Host(\`${input.githubWebhookHost}\`) && PathRegexp(\`^/api/integrations/${provider}/webhook/gc[a-z0-9]{24}$\`) && Method(\`POST\`)`
    if (!rendered.includes(forgeRule)) {
      fail(
        'E_RECONCILE_RENDER',
        `${provider} webhook route render is not limited to the exact POST connection webhook path`
      )
    }
  }
  for (const needle of [
    'service: plane-github-webhook',
    "url: 'http://plane:8787'",
    'certResolver: le',
  ]) {
    if (!rendered.includes(needle)) {
      fail('E_RECONCILE_RENDER', `GitHub webhook route is missing ${needle}`)
    }
  }
  const ruleLines = rendered.split('\n').filter((line) => /^\s*rule:/.test(line))
  if (ruleLines.some((line) => line.includes('PathPrefix('))) {
    fail('E_RECONCILE_RENDER', 'GitHub webhook route must not use a path prefix')
  }
}

export function renderTraefikConfigurations({ repo, input }) {
  const staticTemplatePath = join(repo, STATIC_TEMPLATE)
  const dynamicTemplatePath = join(repo, DYNAMIC_TEMPLATE)
  assertReadableRegularFile(staticTemplatePath, 'Traefik static template')
  assertReadableRegularFile(dynamicTemplatePath, 'Traefik dynamic route template')

  const values = templateValues(input)
  const staticRendered = renderTemplate(readFileSync(staticTemplatePath, 'utf8'), values)
  const dynamicRendered = renderTemplate(readFileSync(dynamicTemplatePath, 'utf8'), values)
  validateRenderedStatic(staticRendered)
  validateRenderedDynamic(dynamicRendered, input)

  // The optional webhook route is rendered only for an enabled installation;
  // when disabled it must be absent from the dynamic directory, so no render
  // is produced here and the publish step removes any stale file instead. The
  // template is required to exist in the target checkout exactly when enabled,
  // mirroring the installer.
  let webhookRendered = null
  if (input.gitDeployEnabled) {
    const webhookTemplatePath = join(repo, GITHUB_WEBHOOK_TEMPLATE)
    assertReadableRegularFile(webhookTemplatePath, 'GitHub webhook route template')
    webhookRendered = renderTemplate(readFileSync(webhookTemplatePath, 'utf8'), values)
    validateRenderedGithubWebhook(webhookRendered, input)
  }
  return { staticRendered, dynamicRendered, webhookRendered }
}

function validateExistingDirectory(path, allowedModes) {
  const modes = Array.isArray(allowedModes) ? allowedModes : [allowedModes]
  const info = lstatSync(path)
  if (info.isSymbolicLink() || !info.isDirectory()) {
    fail('E_RECONCILE_FILE', `required directory is not a real directory: ${path}`)
  }
  const expectedOwner = typeof process.getuid === 'function' ? process.getuid() : 0
  const rootGroupLayout =
    expectedOwner !== 0 && info.uid === 0 && info.gid === STATE_GID && processHasStateGroup()
  if (info.uid !== expectedOwner && !rootGroupLayout) {
    fail(
      'E_RECONCILE_PATH',
      `required directory must be owned by uid ${expectedOwner} (or root with the fixed state group) when reusing an existing directory (owner uid ${info.uid}, gid ${info.gid}): ${path}`
    )
  }
  const actualMode = info.mode & 0o777
  if (!modes.includes(actualMode)) {
    const expected = modes.map((mode) => mode.toString(8).padStart(4, '0')).join(' or ')
    fail(
      'E_RECONCILE_PATH',
      `required directory must be mode ${expected} when reusing an existing directory (mode ${actualMode.toString(8)}); fix it yourself — reconcile never chmods a pre-existing directory: ${path}`
    )
  }
  if (rootGroupLayout && info.gid !== STATE_GID) {
    fail(
      'E_RECONCILE_PATH',
      `required directory must belong to the fixed state group when root-owned: ${path}`
    )
  }
}

function ensureDirectory(
  path,
  allowedModes,
  createMode = Array.isArray(allowedModes) ? Math.max(...allowedModes) : allowedModes
) {
  if (existsSync(path)) {
    validateExistingDirectory(path, allowedModes)
    return
  }

  // mkdir(recursive: true) treats an already-existing target as success, which
  // would make a creation race indistinguishable from our own fresh mkdir and
  // could lead to chmodding an operator directory. Create parents recursively,
  // then use one non-recursive mkdir as the atomic create-or-validate boundary,
  // mirroring the shell installer contract.
  mkdirSync(dirname(path), { recursive: true })
  try {
    mkdirSync(path, { mode: createMode })
  } catch (error) {
    if (error && error.code === 'EEXIST') {
      validateExistingDirectory(path, allowedModes)
      return
    }
    throw error
  }
  // mkdir mode is filtered through umask. Tightening a directory we just
  // created is safe; only pre-existing operator paths are validate-only.
  chmodSync(path, createMode)
}

function validateSecretFile(path) {
  const info = assertReadableRegularFile(path, 'required secret file')
  if (info.size === 0) fail('E_RECONCILE_FILE', `required secret file is empty: ${path}`)
  if (!hasStateGroupReadableMode(info, info.mode & 0o777)) {
    fail(
      'E_RECONCILE_FILE',
      `required secret file must be mode 0600 (or 0640 with the fixed state group), not group/other-readable: ${path}`
    )
  }
}

export function ensureRequiredLayout(input) {
  if (resolve(input.configRoot) === '/')
    fail('E_RECONCILE_PATH', 'OPENFLARE_CONFIG_ROOT must not be /')
  ensureDirectory(input.configRoot, [0o700, 0o770], 0o770)
  ensureDirectory(join(input.configRoot, 'secrets'), [0o700, 0o750], 0o750)
  ensureDirectory(join(input.configRoot, 'config'), [0o755, 0o775], 0o775)
  ensureDirectory(dirname(input.staticConfig), [0o755, 0o775], 0o775)
  ensureDirectory(input.dynamicDir, [0o755, 0o775], 0o775)
  validateSecretFile(join(input.configRoot, 'secrets', 'cloudflare_zone_api_token'))
  validateSecretFile(join(input.configRoot, 'secrets', 'cloudflare_dns_api_token'))
}

// The backup-runner consumes the Postgres password as a file-backed compose
// secret. Older installations upgrading through the updater predate that
// file, so materialize it from the already-required POSTGRES_PASSWORD when it
// is absent. An existing file is never rewritten or rotated: identical
// content is accepted, anything else fails closed. The installer, manual
// setup script and CI lanes write the same bytes deliberately. This is done
// in the target release's reconcile hook rather than a new updater manifest
// requirement, so an older updater still completes the upgrade automatically.
export function ensurePostgresPasswordSecret(input, values) {
  const password = envValue(values, 'POSTGRES_PASSWORD')
  if (!password) {
    fail('E_RECONCILE_ENV', 'POSTGRES_PASSWORD is required before materializing postgres_password')
  }
  const path = join(input.configRoot, 'secrets', 'postgres_password')
  let info
  try {
    info = lstatSync(path)
  } catch (error) {
    if (error?.code !== 'ENOENT') {
      fail(
        'E_RECONCILE_FILE',
        `unable to inspect postgres_password secret file ${path}: ${error instanceof Error ? error.message : String(error)}`
      )
    }
    writeFileAtomic(path, password, 0o600)
    return { path, created: true }
  }
  if (info.isSymbolicLink() || !info.isFile()) {
    fail('E_RECONCILE_FILE', `postgres_password secret path is not a regular file: ${path}`)
  }
  let current
  try {
    current = readFileSync(path, 'utf8')
  } catch (error) {
    fail(
      'E_RECONCILE_FILE',
      `unable to read postgres_password secret file ${path}: ${error instanceof Error ? error.message : String(error)}`
    )
  }
  if (current.trim() === '') {
    fail('E_RECONCILE_FILE', `postgres_password secret file is empty: ${path}`)
  }
  if (current !== password && current.trim() !== password) {
    fail(
      'E_SECRET_ROTATION',
      `${path} already exists and differs from POSTGRES_PASSWORD; automatic secret rotation is not supported`
    )
  }
  // storage-init hands secrets to the fixed state group (0640) so the
  // unprivileged backup-runner can read this file; accept that mode only.
  if (!hasStateGroupReadableMode(info, info.mode & 0o777)) {
    fail(
      'E_RECONCILE_FILE',
      `postgres_password secret file must be mode 0600 (or 0640 with the fixed state group), not group/other-readable: ${path}`
    )
  }
  return { path, created: false }
}

function controlledComposeEnvironment({ envFile, configRoot, profiles, baseEnv = process.env }) {
  /** @type {NodeJS.ProcessEnv} */
  const env = {}
  for (const key of ['PATH', 'HOME', 'COMPOSE_PROJECT_NAME']) {
    if (typeof baseEnv[key] === 'string') env[key] = baseEnv[key]
  }
  for (const [key, value] of Object.entries(baseEnv)) {
    if (key.startsWith('DOCKER_') && typeof value === 'string') env[key] = value
  }
  env.OPENFLARE_ENV_FILE = envFile
  env.OPENFLARE_CONFIG_ROOT = configRoot
  env.COMPOSE_PROFILES = profiles.join(',')
  return env
}

function boundedRedactedOutput(result, secrets) {
  const raw = `${result.stderr || ''}\n${result.stdout || ''}`.trim()
  if (!raw) return ''
  const bounded = raw.length > 1800 ? `…${raw.slice(-1800)}` : raw
  return redactSecrets(bounded, secrets)
}

export function validateComposeConfiguration({ repo, input, secrets, spawnImpl = spawnSync }) {
  const composePath = join(repo, COMPOSE_FILE)
  assertReadableRegularFile(composePath, 'all-in-one compose file')
  const args = ['compose', '--env-file', input.envFile, '-f', composePath]
  for (const overlay of input.overlays ?? []) {
    const overlayPath = join(repo, overlay)
    assertReadableRegularFile(overlayPath, 'all-in-one compose overlay')
    args.push('-f', overlayPath)
  }
  for (const profile of input.profiles) args.push('--profile', profile)
  args.push('config')

  const result = spawnImpl('docker', args, {
    cwd: repo,
    encoding: 'utf8',
    env: controlledComposeEnvironment({
      envFile: input.envFile,
      configRoot: input.configRoot,
      profiles: input.profiles,
    }),
    maxBuffer: 16 * 1024 * 1024,
  })
  if (result.error) {
    fail('E_RECONCILE_COMPOSE', `unable to execute docker compose config: ${result.error.message}`)
  }
  if (result.status !== 0) {
    const output = boundedRedactedOutput(result, secrets)
    fail('E_RECONCILE_COMPOSE', `docker compose config failed${output ? `:\n${output}` : ''}`)
  }

  const rendered = result.stdout ?? ''
  /** @type {Array<[RegExp, string]>} */
  const forbidden = [
    [/<cloudflare-ip-range>|REPLACE_ME|\.invalid/, 'an unresolved placeholder'],
    [/--providers\.docker/, 'the legacy Traefik Docker provider'],
    [/PathPrefix\(`?\/`?\)/, 'a PathPrefix tenant catch-all'],
  ]
  for (const [pattern, description] of forbidden) {
    if (pattern.test(rendered)) {
      fail('E_RECONCILE_COMPOSE', `docker compose config contains ${description}`)
    }
  }
  if (!rendered.includes(`openflare-plane:${input.imageTag}`)) {
    fail(
      'E_RECONCILE_COMPOSE',
      `docker compose config does not resolve openflare-plane:${input.imageTag}; refusing to continue with a mismatched image pin`
    )
  }
  return rendered
}

/** Re-create only the edge container after a static-config content change.
 * A restart is not enough in every deployment because the static file is a
 * single-file bind mount whose mounted inode can predate reconcile's atomic
 * rename; recreating the container re-establishes the mount and makes Traefik
 * read --configFile again. --no-deps keeps this from touching the platform
 * chain during the reconcile hook. */
export function recreateTraefikService({ repo, input, secrets, spawnImpl = spawnSync }) {
  const composePath = join(repo, COMPOSE_FILE)
  assertReadableRegularFile(composePath, 'all-in-one compose file')
  const args = ['compose', '--env-file', input.envFile, '-f', composePath]
  for (const overlay of input.overlays ?? []) {
    const overlayPath = join(repo, overlay)
    assertReadableRegularFile(overlayPath, 'all-in-one compose overlay')
    args.push('-f', overlayPath)
  }
  for (const profile of input.profiles) args.push('--profile', profile)
  args.push('up', '-d', '--force-recreate', '--no-deps', 'traefik')

  const result = spawnImpl('docker', args, {
    cwd: repo,
    encoding: 'utf8',
    env: controlledComposeEnvironment({
      envFile: input.envFile,
      configRoot: input.configRoot,
      profiles: input.profiles,
    }),
    maxBuffer: 16 * 1024 * 1024,
    timeout: 120_000,
  })
  if (result.error) {
    fail(
      'E_RECONCILE_TRAEFIK_RECREATE',
      `Traefik static config was published, but force-recreating the traefik service could not start: ${result.error.message}`
    )
  }
  if (result.status !== 0) {
    const output = boundedRedactedOutput(result, secrets)
    fail(
      'E_RECONCILE_TRAEFIK_RECREATE',
      `Traefik static config was published, but force-recreating the traefik service failed; the running edge may still use the previous static config${output ? `:\n${output}` : ''}`
    )
  }
  return result
}

function fsyncDirectory(path) {
  const fd = openSync(path, 'r')
  try {
    fsyncSync(fd)
  } finally {
    closeSync(fd)
  }
}

export function writeFileAtomic(path, content, mode = 0o644, { owner = null } = {}) {
  assertAbsoluteNormalizedPath(path, 'atomic write target')
  if (existsSync(path) && lstatSync(path).isSymbolicLink()) {
    fail('E_RECONCILE_FILE', `refusing symlink write target: ${path}`)
  }
  const directory = dirname(path)
  const temporary = join(
    directory,
    `.${basename(path)}.reconcile-${process.pid}-${randomBytes(6).toString('hex')}.tmp`
  )
  let fd = null
  let renamed = false
  try {
    fd = openSync(temporary, 'wx', mode)
    const buffer = Buffer.isBuffer(content) ? content : Buffer.from(String(content), 'utf8')
    let written = 0
    while (written < buffer.length) {
      written += writeSync(fd, buffer, written, buffer.length - written, written)
    }
    fsyncSync(fd)
    closeSync(fd)
    fd = null
    if (owner) {
      try {
        chownSync(temporary, owner.uid, owner.gid)
      } catch {
        // An unprivileged caller can still keep the shared group; some Docker
        // Desktop filesystems expose no chown semantics at all.
        try {
          chownSync(temporary, -1, owner.gid)
        } catch {
          // Content and mode are still correct.
        }
      }
    }
    chmodSync(temporary, mode)
    renameSync(temporary, path)
    renamed = true
    fsyncDirectory(directory)
  } catch (error) {
    if (fd !== null) {
      try {
        closeSync(fd)
      } catch {
        // The original error is the actionable one.
      }
    }
    try {
      unlinkSync(temporary)
    } catch {
      // Already renamed or never created.
    }
    if (error instanceof ReconcileError) throw error
    const wrapped = new ReconcileError(
      'E_RECONCILE_WRITE',
      `atomic write failed for ${path}: ${error instanceof Error ? error.message : String(error)}`
    )
    Object.assign(wrapped, { atomicPublished: renamed })
    throw wrapped
  }
}

// The unprivileged socket consumers (updater, git-runner, build-runner) join
// the Docker socket group through `group_add: ['${OF_DOCKER_SOCKET_GID:-999}']`.
// Installs that predate them reach the new release through the previous
// updater, which knows nothing about that key, and this hook is the only
// target-release code that runs before compose recreates services. Without a
// recorded value compose would fall back to 999 and every socket consumer
// would lose Docker access on hosts whose docker group differs.
export const DOCKER_SOCKET_GID_ENV = 'OF_DOCKER_SOCKET_GID'
export const DEFAULT_DOCKER_SOCKET_PATH = '/var/run/docker.sock'

function parseGid(value) {
  if (!/^(?:0|[1-9][0-9]{0,9})$/.test(value)) return null
  const gid = Number(value)
  return gid <= 0xfffffffe ? gid : null
}

function upsertDotenvLine(text, key, value) {
  const activeRe = new RegExp(String.raw`^\s*(?:export\s+)?${key}\s*=`)
  const lines = text.split('\n')
  const index = lines.findIndex((line) => !/^\s*#/.test(line) && activeRe.test(line))
  if (index >= 0) {
    lines[index] = `${key}=${value}${lines[index].endsWith('\r') ? '\r' : ''}`
    return lines.join('\n')
  }
  const prefix = text === '' ? '' : text.endsWith('\n') ? text : `${text}\n`
  return `${prefix}${key}=${value}\n`
}

/** Record the Docker socket group in the env file when it is absent or empty.
 *  A recorded value is validated and kept. Detection fails closed when the
 *  socket is missing rather than letting compose use its 999 fallback. */
export function ensureDockerSocketGid({
  envFile,
  text,
  values,
  socketPath = DEFAULT_DOCKER_SOCKET_PATH,
  statImpl = statSync,
}) {
  const recorded = (envValue(values, DOCKER_SOCKET_GID_ENV) ?? '').trim()
  if (recorded) {
    const gid = parseGid(recorded)
    if (gid === null) {
      fail(
        'E_RECONCILE_ENV',
        `${DOCKER_SOCKET_GID_ENV} in ${envFile} is not a numeric group id; set it to the group id of the host Docker socket`
      )
    }
    return { gid, written: false }
  }
  let info
  try {
    info = statImpl(socketPath)
  } catch (error) {
    fail(
      'E_RECONCILE_ENV',
      `cannot determine the Docker socket group: ${socketPath} is not accessible (${error instanceof Error ? error.message : String(error)}); set ${DOCKER_SOCKET_GID_ENV} in ${envFile}`
    )
  }
  if (typeof info?.isSocket !== 'function' || !info.isSocket()) {
    fail(
      'E_RECONCILE_ENV',
      `cannot determine the Docker socket group: ${socketPath} is not a socket; set ${DOCKER_SOCKET_GID_ENV} in ${envFile}`
    )
  }
  const gid = parseGid(String(info.gid))
  if (gid === null) {
    fail(
      'E_RECONCILE_ENV',
      `cannot determine the Docker socket group: ${socketPath} reports an invalid gid`
    )
  }
  const prior = assertReadableRegularFile(envFile, 'authoritative env file')
  writeFileAtomic(
    envFile,
    upsertDotenvLine(text, DOCKER_SOCKET_GID_ENV, String(gid)),
    prior.mode & 0o777,
    {
      owner: { uid: prior.uid, gid: prior.gid },
    }
  )
  return { gid, written: true }
}

function backupGeneratedFile(path) {
  if (!existsSync(path)) return null
  const info = assertReadableRegularFile(path, 'existing generated config')
  if (info.size > GENERATED_CONFIG_BACKUP_LIMIT) {
    fail('E_RECONCILE_FILE', `existing generated config is unexpectedly large: ${path}`)
  }
  return readFileSync(path)
}

function sha256Hex(content) {
  return createHash('sha256').update(content).digest('hex')
}

/** Backup for a stale route file that reconcile is about to remove because
 *  the feature it belongs to is disabled. Unlike a managed generated output,
 *  the file is not supposed to exist at all, so operator-created symlinks are
 *  removed as symlinks exactly like the installer does — but the link target
 *  is recorded so a validation failure can restore the pre-upgrade state
 *  instead of silently losing it. Directories and other non-file types are
 *  ambiguous operator state and refuse the removal before anything mutates. */
function backupRemovableStaleRoute(path) {
  let info
  try {
    info = lstatSync(path)
  } catch (error) {
    if (error?.code === 'ENOENT') return null
    fail(
      'E_RECONCILE_FILE',
      `unable to inspect stale GitHub webhook route at ${path}: ${error instanceof Error ? error.message : String(error)}`
    )
  }
  if (info.isSymbolicLink()) {
    let target
    try {
      target = readlinkSync(path)
    } catch (error) {
      fail(
        'E_RECONCILE_FILE',
        `unable to read stale GitHub webhook route symlink at ${path}: ${error instanceof Error ? error.message : String(error)}`
      )
    }
    return { symlinkTarget: target }
  }
  if (!info.isFile()) {
    fail('E_RECONCILE_FILE', `refusing to remove non-file GitHub webhook route: ${path}`)
  }
  if (info.size > GENERATED_CONFIG_BACKUP_LIMIT) {
    fail('E_RECONCILE_FILE', `existing generated config is unexpectedly large: ${path}`)
  }
  return readFileSync(path)
}

function removeStaleRouteFile(path) {
  try {
    unlinkSync(path)
  } catch (error) {
    if (error?.code === 'ENOENT') return false
    fail(
      'E_RECONCILE_WRITE',
      `unable to remove disabled GitHub webhook route: ${path}: ${error instanceof Error ? error.message : String(error)}`
    )
  }
  fsyncDirectory(dirname(path))
  return true
}

function rollbackPublishedFiles(published, backups) {
  const errors = []
  for (const path of [...published].reverse()) {
    try {
      const backup = backups.get(path)
      if (backup === null || backup === undefined) {
        rmSync(path, { force: true })
        fsyncDirectory(dirname(path))
      } else if (Buffer.isBuffer(backup)) {
        writeFileAtomic(path, backup, 0o644)
      } else {
        symlinkSync(backup.symlinkTarget, path)
        fsyncDirectory(dirname(path))
      }
    } catch (error) {
      errors.push(`${path}: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
  return errors
}

export function publishRenderedConfigurations({
  input,
  rendered,
  repo,
  secrets,
  spawnImpl = spawnSync,
}) {
  const staticPath = input.staticConfig
  const dynamicPath = join(input.dynamicDir, 'edge-routes.yml')
  const webhookPath = join(input.dynamicDir, 'github-webhook.yml')
  const renderWebhook = typeof rendered.webhookRendered === 'string'
  // The optional webhook route participates in the same atomic transaction as
  // the mandatory outputs: an enabled installation publishes it like any other
  // managed generated file, while a disabled installation removes the stale
  // route — both backed up first, so a failed post-publish validation restores
  // the exact pre-upgrade state of the whole dynamic directory.
  const backups = new Map([
    [staticPath, backupGeneratedFile(staticPath)],
    [dynamicPath, backupGeneratedFile(dynamicPath)],
    [
      webhookPath,
      renderWebhook ? backupGeneratedFile(webhookPath) : backupRemovableStaleRoute(webhookPath),
    ],
  ])
  const previousStatic = backups.get(staticPath)
  const previousStaticSha256 = previousStatic === null ? null : sha256Hex(previousStatic)
  const renderedStaticSha256 = sha256Hex(rendered.staticRendered)
  // Traefik reads --configFile only at startup, and a single-file bind mount
  // does not follow atomic replacement of the host file. This hash comparison
  // is therefore the restart decision: any static content difference requires
  // a targeted service recreation, while dynamic-only changes never do.
  const staticConfigChanged = previousStaticSha256 !== renderedStaticSha256

  // When a previous render exists, validate the compose/env contract before
  // touching it. A first-time migration may not have both bind sources yet;
  // its post-publish validation is still mandatory and rolls back on failure.
  if (backups.get(staticPath) !== null && backups.get(dynamicPath) !== null) {
    validateComposeConfiguration({ repo, input, secrets, spawnImpl })
  }

  const published = []
  try {
    try {
      writeFileAtomic(staticPath, rendered.staticRendered, 0o644)
    } catch (error) {
      if (error?.atomicPublished) published.push(staticPath)
      throw error
    }
    published.push(staticPath)

    try {
      writeFileAtomic(dynamicPath, rendered.dynamicRendered, 0o644)
    } catch (error) {
      if (error?.atomicPublished) published.push(dynamicPath)
      throw error
    }
    published.push(dynamicPath)

    if (renderWebhook) {
      try {
        writeFileAtomic(webhookPath, rendered.webhookRendered, 0o644)
      } catch (error) {
        if (error?.atomicPublished) published.push(webhookPath)
        throw error
      }
      published.push(webhookPath)
    } else if (removeStaleRouteFile(webhookPath)) {
      published.push(webhookPath)
    }

    validateComposeConfiguration({ repo, input, secrets, spawnImpl })
  } catch (error) {
    const rollbackErrors = rollbackPublishedFiles(published, backups)
    if (rollbackErrors.length) {
      fail(
        'E_RECONCILE_ROLLBACK',
        `${error instanceof Error ? error.message : String(error)}\nadditionally, generated-config rollback was incomplete: ${rollbackErrors.join('; ')}`
      )
    }
    if (error instanceof ReconcileError) throw error
    fail('E_RECONCILE_WRITE', error instanceof Error ? error.message : String(error))
  }

  return {
    staticConfigChanged,
    previousStaticSha256,
    renderedStaticSha256,
  }
}

// Exported so the updater manifest coverage test can probe the authoritative
// secret contract instead of duplicating it.
export function validateRequiredSecrets(values, profiles) {
  const required = [
    'PLANE_ADMIN_TOKEN',
    'PLANE_SIGNING_SECRET',
    'PLANE_SECRETS_KEY',
    'CONSOLE_AUTH_PASSWORD',
    'POSTGRES_PASSWORD',
    'REDIS_PASSWORD',
    // Compose fails closed on these credentials since the predictable
    // defaults were removed; naming them here turns a cryptic interpolation
    // error into an actionable preflight message.
    'OF_CACHE_PURGE_TOKEN',
    'OF_R2_ACCESS_KEY',
    'OF_R2_SECRET_KEY',
    'OF_R2_BINDING_ACCESS_KEY',
    'OF_R2_BINDING_SECRET_KEY',
  ]
  if (profiles.includes('update')) required.push('OPENFLARE_UPDATER_TOKEN')
  const missing = required.filter((key) => !envValue(values, key))
  if (missing.length) {
    fail(
      'E_RECONCILE_ENV',
      `missing required secret env value(s): ${missing.join(', ')}; reconcile never creates or rotates secrets`
    )
  }
}

function validateOutsideCheckout(repo, input) {
  for (const [key, path] of [
    ['OPENFLARE_ENV_FILE', input.envFile],
    ['OPENFLARE_CONFIG_ROOT', input.configRoot],
    ['OPENFLARE_TRAEFIK_STATIC_CONFIG', input.staticConfig],
    ['OPENFLARE_TRAEFIK_DYNAMIC_DIR', input.dynamicDir],
  ]) {
    if (pathWithin(path, repo)) {
      fail('E_RECONCILE_PATH', `${key} must be outside the exact release checkout: ${path}`)
    }
  }
}

function defaultRepoDir() {
  return resolve(join(dirname(fileURLToPath(import.meta.url)), '..'))
}

function assertReleaseCheckout(repo, { validateScriptRepo = true } = {}) {
  let info
  try {
    info = statSync(repo)
  } catch (error) {
    fail(
      'E_RECONCILE_CHECKOUT',
      `release checkout is not accessible at ${repo}: ${error instanceof Error ? error.message : String(error)}`
    )
  }
  if (!info.isDirectory())
    fail('E_RECONCILE_CHECKOUT', `release checkout is not a directory: ${repo}`)
  assertReadableRegularFile(join(repo, COMPOSE_FILE), 'all-in-one compose file')
  assertReadableRegularFile(join(repo, STATIC_TEMPLATE), 'Traefik static template')
  assertReadableRegularFile(join(repo, DYNAMIC_TEMPLATE), 'Traefik dynamic route template')

  // Updater path translation may expose the same checkout through a symlinked
  // daemon alias. Compare real paths rather than lexical strings.
  const scriptRepo = realpathSync(defaultRepoDir())
  const realRepo = realpathSync(repo)
  if (validateScriptRepo && scriptRepo !== realRepo) {
    fail(
      'E_RECONCILE_CHECKOUT',
      `reconcile must run the copy contained in the target release checkout (script repo ${scriptRepo}, requested ${realRepo})`
    )
  }
}

export function runReconcile(options = {}) {
  const envFile = resolve(options.envFile ?? process.env.OPENFLARE_ENV_FILE ?? DEFAULT_ENV_FILE)
  const { text: envText, values, secrets } = readAuthoritativeEnv(envFile)
  const configRoot = resolve(
    options.configRoot ??
      process.env.OPENFLARE_CONFIG_ROOT ??
      envValue(values, 'OPENFLARE_CONFIG_ROOT') ??
      dirname(envFile)
  )
  const targetVersion = options.targetVersion ?? process.env.OPENFLARE_TARGET_VERSION ?? null
  const repo = resolve(options.repo ?? process.env.OPENFLARE_REPO_DIR ?? defaultRepoDir())
  const log = options.log ?? (() => {})
  const spawnImpl = options.spawnImpl ?? spawnSync

  assertAbsoluteNormalizedPath(envFile, 'OPENFLARE_ENV_FILE')
  assertAbsoluteNormalizedPath(configRoot, 'OPENFLARE_CONFIG_ROOT')
  assertReleaseCheckout(repo, {
    validateScriptRepo: options.validateScriptRepo !== false,
  })

  const input = extractReconcileConfig({ values, envFile, configRoot, targetVersion })
  validateOutsideCheckout(repo, input)
  validateRequiredSecrets(values, input.profiles)
  ensureRequiredLayout(input)
  const socketGroup = ensureDockerSocketGid({
    envFile,
    text: envText,
    values,
    socketPath: options.dockerSocketPath ?? DEFAULT_DOCKER_SOCKET_PATH,
    statImpl: options.dockerSocketStatImpl ?? statSync,
  })
  if (socketGroup.written) {
    log(`reconcile: recorded ${DOCKER_SOCKET_GID_ENV}=${socketGroup.gid} from the Docker socket`)
  }
  const postgresPasswordSecret = ensurePostgresPasswordSecret(input, values)
  if (postgresPasswordSecret.created) {
    log('reconcile: materialized missing postgres_password secret file')
  }

  const rendered = renderTraefikConfigurations({ repo, input })
  log('reconcile: rendered Traefik configuration candidates')
  const publication = publishRenderedConfigurations({ input, rendered, repo, secrets, spawnImpl })
  let traefikRecreated = false
  if (publication.staticConfigChanged) {
    recreateTraefikService({ repo, input, secrets, spawnImpl })
    traefikRecreated = true
    log('reconcile: Traefik static config changed; traefik force-recreated')
  }
  log('reconcile: generated configuration published and docker compose config validated')
  if (rendered.webhookRendered !== null) {
    log('reconcile: GitHub webhook ingress route published')
  } else {
    log('reconcile: GitHub webhook ingress disabled; stale route absent or removed')
  }

  return {
    envFile,
    configRoot,
    repo,
    input,
    rendered,
    publication,
    traefikRecreated,
    staticConfig: input.staticConfig,
    dynamicConfig: join(input.dynamicDir, 'edge-routes.yml'),
    webhookConfig:
      rendered.webhookRendered !== null ? join(input.dynamicDir, 'github-webhook.yml') : null,
  }
}

export function parseCliArgs(argv) {
  const result = { envFile: null, configRoot: null, targetVersion: null, help: false }
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    const readValue = () => {
      index += 1
      if (index >= argv.length) fail('E_RECONCILE_CLI', `${arg} requires a value`)
      return argv[index]
    }
    if (arg === '--help' || arg === '-h') {
      result.help = true
    } else if (arg === '--env-file') {
      result.envFile = readValue()
    } else if (arg.startsWith('--env-file=')) {
      result.envFile = arg.slice('--env-file='.length)
    } else if (arg === '--config-root') {
      result.configRoot = readValue()
    } else if (arg.startsWith('--config-root=')) {
      result.configRoot = arg.slice('--config-root='.length)
    } else if (arg === '--target-version') {
      result.targetVersion = readValue()
    } else if (arg.startsWith('--target-version=')) {
      result.targetVersion = arg.slice('--target-version='.length)
    } else {
      fail('E_RECONCILE_CLI', `unknown argument: ${arg}`)
    }
  }
  return result
}

function printUsage() {
  console.log(`Usage: node scripts/all-in-one-reconcile.mjs [--env-file PATH] [--config-root PATH] [--target-version TAG]

Re-render generated all-in-one Traefik configuration from the authoritative
external env file, validate docker compose, and force-recreate only the
traefik service when the static config content changes. The env file and
secrets are never rewritten.`)
}

function main() {
  try {
    const args = parseCliArgs(process.argv.slice(2))
    if (args.help) {
      printUsage()
      return
    }
    const result = runReconcile({
      envFile: args.envFile ?? undefined,
      configRoot: args.configRoot ?? undefined,
      targetVersion: args.targetVersion ?? undefined,
      log: (line) => console.log(line),
    })
    console.log(
      `reconcile: target ${result.input.targetVersion}; edge mode ${result.input.edgeMode}`
    )
  } catch (error) {
    const code = error instanceof ReconcileError ? error.code : 'E_RECONCILE_INTERNAL'
    const message = error instanceof Error ? error.message : String(error)
    console.error(`error[${code}]: ${message}`)
    process.exitCode = 1
  }
}

const invokedAsScript =
  process.argv[1] &&
  existsSync(process.argv[1]) &&
  realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))
if (invokedAsScript) main()
