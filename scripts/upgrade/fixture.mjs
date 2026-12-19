// Release fixture for the previous-release upgrade e2e.
//
// A fixture freezes the parts of a release that an upgrade test must hold
// still: the rendered all-in-one compose model, the release configuration
// manifest, the published image-digest evidence, and a deterministic env
// template. The fixture is published next to image-digests.txt in the GitHub
// release so older tags can be replayed without rebuilding this repository.
//
// Fixtures contain no secrets and no deployment-specific values. Secret and
// path placeholders are materialized by the e2e harness.

import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  parseReleaseImageDigestRecord,
  validateReleaseImageDigestTrainCompleteness,
} from '../../apps/updater/lib/releaseImageDigests.mjs'
import { readBoundedResponseText } from '../../apps/updater/lib/httpResponse.mjs'

export const FIXTURE_SCHEMA_VERSION = 1
export const COMPOSE_PATH = 'docker-compose.all-in-one.yml'
export const REQUIREMENTS_PATH = 'apps/updater/release-requirements.json'
export const UPGRADE_FIXTURE_MAX_BYTES = 1024 * 1024
export const IMAGE_DIGEST_RECORD_MAX_BYTES = 64 * 1024

const RELEASE_TAG = /^v(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)(?:-rc\.(0|[1-9][0-9]*))?$/
const PLACEHOLDER = /^__([A-Z0-9_]+)__$/

// Compose environment-backed secrets that are not interpolated in the compose
// file itself (the value reaches the container only through the `environment:`
// secret definition) and therefore do not appear in either key scan.
const ALWAYS_REQUIRED_KEYS = ['PLANE_BACKUP_TOKEN']

const SECRET_KEYS = new Set([
  'POSTGRES_PASSWORD',
  'REDIS_PASSWORD',
  'OF_CACHE_PURGE_TOKEN',
  'OF_TRAFFIC_ANALYTICS_TOKEN',
  'OF_R2_ACCESS_KEY',
  'OF_R2_SECRET_KEY',
  'OF_R2_BINDING_ACCESS_KEY',
  'OF_R2_BINDING_SECRET_KEY',
  'PLANE_ADMIN_TOKEN',
  'PLANE_SIGNING_SECRET',
  'PLANE_SECRETS_KEY',
  'PLANE_BACKUP_TOKEN',
  'CONSOLE_AUTH_PASSWORD',
  'OPENFLARE_UPDATER_TOKEN',
])

// Non-secret values that depend on the test deployment rather than the
// release. The harness replaces these; the fixture keeps them visible so a
// reviewer can see exactly which inputs are site-specific.
const DEPLOYMENT_TOKENS = new Map([
  ['OPENFLARE_VERSION', '__VERSION__'],
  ['OPENFLARE_IMAGE_TAG', '__VERSION__'],
  ['OPENFLARE_INSTALL_DIR', '__INSTALL_DIR__'],
  ['OPENFLARE_CONFIG_ROOT', '__CONFIG_ROOT__'],
  ['OPENFLARE_ENV_FILE', '__ENV_FILE__'],
  ['OPENFLARE_TRAEFIK_STATIC_CONFIG', '__TRAEFIK_STATIC_CONFIG__'],
  ['OPENFLARE_TRAEFIK_DYNAMIC_DIR', '__TRAEFIK_DYNAMIC_DIR__'],
  ['OPENFLARE_BASE_DOMAIN', '__BASE_DOMAIN__'],
  ['OPENFLARE_WORKER_BASE_DOMAIN', '__WORKER_BASE_DOMAIN__'],
  ['WORKERS_DOMAIN', '__WORKER_BASE_DOMAIN__'],
  ['OPENFLARE_CONSOLE_HOST', '__CONSOLE_HOST__'],
  ['CONSOLE_HOST', '__CONSOLE_HOST__'],
  ['OPENFLARE_API_HOST', '__API_HOST__'],
  ['OPENFLARE_ACME_EMAIL', '__ACME_EMAIL__'],
  ['OF_TLS_EMAIL', '__ACME_EMAIL__'],
])

const FIXED_VALUES = new Map([
  ['OPENFLARE_REGISTRY', 'ghcr.io/becoolme'],
  ['OPENFLARE_ACME_CA_SERVER', 'https://acme-v02.api.letsencrypt.org/directory'],
  ['OPENFLARE_CLOUDFLARE_EDGE_MODE', 'dns-only'],
  // The one-click deployment is a TLS edge; reconcile refuses anything else.
  // The upgrade e2e starts the same profile set an installed deployment has.
  ['COMPOSE_PROFILES', 'update,tls'],
  ['TRAEFIK_LOG_LEVEL', 'WARN'],
  [
    'PLANE_RESERVED_WORKER_LABELS',
    'console,api,www,mail,smtp,imap,pop,auth,admin,status,traefik,dashboard,hooks',
  ],
  ['PLANE_HOST_METRICS', 'off'],
  ['OPENFLARE_SCALE_TO_ZERO', '1'],
  ['OPENFLARE_SCALE_TO_ZERO_IDLE_MS', '600000'],
  ['OF_PORT', '8080'],
  ['WORKERS_DNS_PORT', '15353'],
  ['OPENFLARE_BACKUP_AGE_RECIPIENTS', ''],
])

function sha256(text) {
  return createHash('sha256').update(text).digest('hex')
}

export function assertReleaseTag(tag) {
  if (typeof tag !== 'string' || !RELEASE_TAG.test(tag)) {
    throw new Error(`release fixture requires a vX.Y.Z or vX.Y.Z-rc.N tag, got ${tag || '(empty)'}`)
  }
  return tag
}

function readJson(text, source) {
  try {
    return JSON.parse(text)
  } catch (error) {
    throw new Error(
      `${source} is not valid JSON: ${error instanceof Error ? error.message : error}`,
      { cause: error }
    )
  }
}

export function parseRequirements(text) {
  const manifest = readJson(text, REQUIREMENTS_PATH)
  if (manifest?.schemaVersion !== 1) {
    throw new Error(`${REQUIREMENTS_PATH} schemaVersion must be 1`)
  }
  if (!Array.isArray(manifest.requiredEnv)) {
    throw new Error(`${REQUIREMENTS_PATH} requiredEnv must be an array`)
  }
  return manifest
}

/** Every env key the compose model interpolates. Nested `${A:-${B}}` forms
 *  contribute both A and B, which is exactly what a replay must supply. */
export function composeEnvKeys(composeText) {
  const keys = new Set()
  for (const match of composeText.matchAll(/\$\{([A-Z][A-Z0-9_]*)/g)) keys.add(match[1])
  return [...keys].sort()
}

export function generatedSecretKeys(manifest) {
  if (manifest.generatedSecrets !== undefined && !Array.isArray(manifest.generatedSecrets)) {
    throw new Error(`${REQUIREMENTS_PATH} generatedSecrets must be an array`)
  }
  const keys = new Set()
  for (const entry of manifest.generatedSecrets ?? []) {
    if (typeof entry?.key !== 'string' || !/^[A-Z][A-Z0-9_]*$/.test(entry.key)) {
      throw new Error(`${REQUIREMENTS_PATH} contains an invalid generatedSecrets key`)
    }
    if (keys.has(entry.key)) {
      throw new Error(`${REQUIREMENTS_PATH} contains duplicate generatedSecrets key ${entry.key}`)
    }
    keys.add(entry.key)
  }
  return [...keys].sort()
}

export function requirementsEnvKeys(manifest) {
  const keys = new Set()
  for (const requirement of manifest.requiredEnv ?? []) {
    if (typeof requirement?.key !== 'string' || !/^[A-Z][A-Z0-9_]*$/.test(requirement.key)) {
      throw new Error(`${REQUIREMENTS_PATH} contains an invalid requiredEnv key`)
    }
    keys.add(requirement.key)
    for (const alias of requirement.aliases ?? []) {
      if (typeof alias !== 'string' || !/^[A-Z][A-Z0-9_]*$/.test(alias)) {
        throw new Error(`${REQUIREMENTS_PATH} contains an invalid requiredEnv alias`)
      }
      keys.add(alias)
    }
  }
  return [...keys].sort()
}

/** Keys whose presence is release-level contract, not deployment choice. */
export function upgradeEnvKeys(manifest, composeText) {
  return [
    ...new Set([
      ...requirementsEnvKeys(manifest),
      ...generatedSecretKeys(manifest),
      ...composeEnvKeys(composeText),
      ...ALWAYS_REQUIRED_KEYS,
    ]),
  ].sort()
}

function templateValue(key, generatedSecrets) {
  if (SECRET_KEYS.has(key) || generatedSecrets.has(key)) return '__SECRET__'
  if (DEPLOYMENT_TOKENS.has(key)) return DEPLOYMENT_TOKENS.get(key)
  if (FIXED_VALUES.has(key)) return FIXED_VALUES.get(key)
  // Compose keys with a committed default stay absent so the default is what
  // the release actually ships. Unknown keys are explicit placeholders rather
  // than silently-empty values.
  if (key.startsWith('OPENFLARE_') || key.startsWith('PLANE_') || key.startsWith('OF_')) {
    return ''
  }
  return ''
}

export function buildEnvTemplate({ version, manifest, composeText }) {
  assertReleaseTag(version)
  const keys = upgradeEnvKeys(manifest, composeText)
  const generatedSecrets = new Set(generatedSecretKeys(manifest))
  const lines = [
    '# Generated by scripts/upgrade/fixture.mjs — do not edit.',
    `# Release: ${version}`,
    '# Secret values are intentionally not in this file. The upgrade e2e',
    '# materializes every secret placeholder from a fresh random value per run.',
  ]
  for (const key of keys) lines.push(`${key}=${templateValue(key, generatedSecrets)}`)
  return `${lines.join('\n')}\n`
}

export function materializeEnvTemplate(template, context) {
  const replacements = {
    VERSION: context.version,
    INSTALL_DIR: context.installDir,
    CONFIG_ROOT: context.configRoot,
    ENV_FILE: context.envFile,
    TRAEFIK_STATIC_CONFIG: context.traefikStaticConfig,
    TRAEFIK_DYNAMIC_DIR: context.traefikDynamicDir,
    BASE_DOMAIN: context.baseDomain,
    WORKER_BASE_DOMAIN: context.workerBaseDomain,
    CONSOLE_HOST: context.consoleHost,
    API_HOST: context.apiHost,
    ACME_EMAIL: context.acmeEmail,
  }
  const rendered = []
  for (const line of template.split(/\r?\n/)) {
    if (!line || line.startsWith('#')) {
      rendered.push(line)
      continue
    }
    const equals = line.indexOf('=')
    if (equals < 1) throw new Error(`env template has a malformed line: ${line}`)
    const key = line.slice(0, equals)
    const raw = line.slice(equals + 1)
    if (raw === '__SECRET__') {
      const secret = context.secretFor(key)
      if (typeof secret !== 'string' || secret.length === 0) {
        throw new Error(`materialized secret for ${key} is empty`)
      }
      rendered.push(`${key}=${secret}`)
      continue
    }
    const placeholder = PLACEHOLDER.exec(raw)
    if (placeholder) {
      const replacement = replacements[placeholder[1]]
      if (typeof replacement !== 'string' || replacement.length === 0) {
        throw new Error(`env template placeholder ${raw} for ${key} has no materialized value`)
      }
      rendered.push(`${key}=${replacement}`)
      continue
    }
    rendered.push(line)
  }
  return `${rendered.join('\n').replace(/\n*$/, '\n')}`
}

export function createReleaseFixture({
  version,
  commit,
  composeText,
  requirementsText,
  imageDigestsText,
}) {
  assertReleaseTag(version)
  if (typeof commit !== 'string' || !/^[0-9a-f]{40}$/.test(commit)) {
    throw new Error('release fixture requires the exact 40-character commit')
  }
  if (typeof composeText !== 'string' || composeText.length === 0) {
    throw new Error('release fixture requires the compose model')
  }
  const manifest = parseRequirements(requirementsText)
  const fullDigests = parseReleaseImageDigestRecord(imageDigestsText)
  validateReleaseImageDigestTrainCompleteness(fullDigests)
  const images = Object.fromEntries(
    [...fullDigests.entries()].sort(([a], [b]) => a.localeCompare(b))
  )
  const envTemplate = buildEnvTemplate({ version, manifest, composeText })
  return {
    schemaVersion: FIXTURE_SCHEMA_VERSION,
    version,
    commit,
    compose: {
      path: COMPOSE_PATH,
      sha256: sha256(composeText),
      text: composeText,
    },
    requirements: {
      path: REQUIREMENTS_PATH,
      sha256: sha256(requirementsText),
      text: requirementsText,
    },
    imageDigests: {
      sha256: sha256(imageDigestsText),
      text: imageDigestsText,
      images,
    },
    envTemplate: {
      sha256: sha256(envTemplate),
      text: envTemplate,
    },
  }
}

export function validateReleaseFixture(fixture) {
  if (fixture?.schemaVersion !== FIXTURE_SCHEMA_VERSION) {
    throw new Error(`unsupported upgrade fixture schemaVersion: ${fixture?.schemaVersion}`)
  }
  assertReleaseTag(fixture.version)
  if (!/^[0-9a-f]{40}$/.test(fixture.commit ?? '')) throw new Error('fixture commit is invalid')
  for (const part of ['compose', 'requirements', 'imageDigests', 'envTemplate']) {
    if (typeof fixture[part]?.text !== 'string' || typeof fixture[part]?.sha256 !== 'string') {
      throw new Error(`fixture ${part} is incomplete`)
    }
    if (sha256(fixture[part].text) !== fixture[part].sha256) {
      throw new Error(`fixture ${part} content does not match its sha256`)
    }
  }
  const expectedDigests = parseReleaseImageDigestRecord(fixture.imageDigests.text)
  validateReleaseImageDigestTrainCompleteness(expectedDigests)
  if (
    JSON.stringify(fixture.imageDigests.images) !==
    JSON.stringify(
      Object.fromEntries([...expectedDigests.entries()].sort(([a], [b]) => a.localeCompare(b)))
    )
  ) {
    throw new Error('fixture imageDigests.images does not match imageDigests.text')
  }
  parseRequirements(fixture.requirements.text)
  return fixture
}

export function readReleaseFixture(text, source = 'release fixture') {
  return validateReleaseFixture(readJson(text, source))
}

export function fixtureFromCheckout({ version, checkoutDir, imageDigestsText }) {
  assertReleaseTag(version)
  const dir = resolve(checkoutDir)
  const composeText = readFileSync(join(dir, COMPOSE_PATH), 'utf8')
  const requirementsText = readFileSync(join(dir, REQUIREMENTS_PATH), 'utf8')
  const commit = execFileSync('git', ['-C', dir, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim()
  return createReleaseFixture({ version, commit, composeText, requirementsText, imageDigestsText })
}

export function writeReleaseFixture(fixture, path) {
  validateReleaseFixture(fixture)
  writeFileSync(path, `${JSON.stringify(fixture, null, 2)}\n`, { mode: 0o644 })
  return path
}

export function releaseFixtureUrl(tag, template) {
  assertReleaseTag(tag)
  const effective =
    template ??
    `https://github.com/becoolme/openflare-control/releases/download/{tag}/upgrade-fixture.json`
  if ((effective.match(/\{tag\}/g) ?? []).length !== 1) {
    throw new Error('upgrade fixture URL template must contain exactly one {tag}')
  }
  const url = new URL(effective.replace('{tag}', tag))
  if (url.protocol !== 'https:') throw new Error(`upgrade fixture URL must be HTTPS: ${url}`)
  return url.toString()
}

export async function fetchReleaseFixture(tag, { fetchImpl = fetch, template = undefined } = {}) {
  const url = releaseFixtureUrl(tag, template)
  let response
  try {
    response = await fetchImpl(url, {
      redirect: 'follow',
      signal: AbortSignal.timeout(15_000),
    })
  } catch (error) {
    throw new Error(
      `unable to download upgrade fixture for ${tag}: ${error instanceof Error ? error.message : error}`,
      { cause: error }
    )
  }
  if (!response?.ok) {
    throw new Error(
      `unable to download upgrade fixture for ${tag}: HTTP ${response?.status ?? 'no response'}`
    )
  }
  const text = await readBoundedResponseText(
    response,
    UPGRADE_FIXTURE_MAX_BYTES,
    `upgrade fixture for ${tag}`
  )
  return readReleaseFixture(text, url)
}

export async function fetchReleaseImageDigests(
  tag,
  { fetchImpl = fetch, template = undefined } = {}
) {
  assertReleaseTag(tag)
  const effective =
    template ??
    `https://github.com/becoolme/openflare-control/releases/download/{tag}/image-digests.txt`
  if ((effective.match(/\{tag\}/g) ?? []).length !== 1) {
    throw new Error('image digest URL template must contain exactly one {tag}')
  }
  const response = await fetchImpl(effective.replace('{tag}', tag), {
    redirect: 'follow',
    signal: AbortSignal.timeout(15_000),
  })
  if (!response.ok) {
    throw new Error(`unable to download image-digest evidence for ${tag}: HTTP ${response.status}`)
  }
  return readBoundedResponseText(
    response,
    IMAGE_DIGEST_RECORD_MAX_BYTES,
    `image-digest evidence for ${tag}`
  )
}

/** CLI entry point used by the release workflow and by local fixture capture.
 *
 *   node scripts/upgrade/fixture.mjs --tag vX.Y.Z \
 *     --checkout . --digests dist/release-assets/image-digests.txt \
 *     --out dist/release-assets/upgrade-fixture.json
 */
export async function main(argv = process.argv.slice(2)) {
  const flags = new Map()
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (!arg.startsWith('--')) throw new Error(`unexpected argument: ${arg}`)
    const [name, inline] = arg.slice(2).split('=', 2)
    const value = inline ?? argv[++index]
    if (!value) throw new Error(`--${name} requires a value`)
    flags.set(name, value)
  }
  const tag = flags.get('tag')
  if (!tag) throw new Error('--tag is required')
  assertReleaseTag(tag)
  const checkoutDir = resolve(flags.get('checkout') ?? '.')
  const digestPath = flags.get('digests')
  const digests = digestPath
    ? readFileSync(resolve(digestPath), 'utf8')
    : await fetchReleaseImageDigests(tag)
  const fixture = fixtureFromCheckout({ version: tag, checkoutDir, imageDigestsText: digests })
  const out = flags.get('out')
  if (out) {
    writeReleaseFixture(fixture, resolve(out))
    process.stdout.write(`wrote ${out}\n`)
  } else {
    process.stdout.write(`${JSON.stringify(fixture, null, 2)}\n`)
  }
  return fixture
}

const invokedDirectly =
  process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))

if (invokedDirectly) {
  main().catch((error) => {
    process.stderr.write(`upgrade fixture: ${error instanceof Error ? error.message : error}\n`)
    process.exit(1)
  })
}
