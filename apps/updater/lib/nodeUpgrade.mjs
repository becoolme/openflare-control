/**
 * Remote-node release-train upgrade.
 *
 * The node updater container receives `NODE_UPGRADE { version }` cell ops
 * from the plane over the node's existing cell credential. The op carries
 * only a release tag: every image reference is derived locally from the
 * node's compose model and is verified against the release's signed
 * `image-digests.txt` evidence before any pull or container mutation. Pull
 * all node images (the four cell services plus the updater image) first,
 * recreate the cell services in dependency order with `docker compose up
 * --wait --pull never`, verify the running image identities, and wait for
 * the cell-controller `/readyz/converged` inside the shared network
 * namespace. On any failure after mutation, restore the previous env pin
 * and recreate the previously running release.
 */
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { readEnvValue, upsertEnvValue, writeEnvAtomic } from './envFile.mjs'
import {
  assertPullableImageReference,
  inspectImageDigestEvidence,
  inspectImagePlatformEvidence,
} from './imageDigests.mjs'
import {
  fetchReleaseImageDigests,
  validateReleasePlatformEvidence,
  verifyReleaseImageDigestEntries,
} from './releaseImageDigests.mjs'
import {
  fetchReleaseSignatureBundle,
  sigstoreConfigFromEnv,
  verifyReleaseEvidenceSignature,
} from './releaseSignatureVerification.mjs'
import { parseReleaseVersion } from './semver.mjs'
import { execText as defaultExecText } from './proc.mjs'
import { sleep as defaultSleep } from './timers.mjs'

export const NODE_UPGRADE_OP_KIND = 'NODE_UPGRADE'
// Dependency order for both upgrade and rollback. `of-provider` and
// `cell-controller` join `of-host`'s network namespace
// (`network_mode: service:of-host`); recreating them before of-host leaves
// them in the replaced host's old namespace while every container reports
// healthy. They must follow of-host and be forced so an unchanged config
// still rebinds to the replacement host container.
export const NODE_UPGRADE_SERVICES = Object.freeze([
  'of-sql',
  'of-host',
  'of-provider',
  'cell-controller',
])
const NODE_UPGRADE_HOST_NETNS_DEPENDENTS = new Set(['of-provider', 'cell-controller'])
// Images pulled and digest-verified before the rollout. The updater image is
// verified and pulled so the node's compose pin never points at an
// unverified first-party image on the next operator `compose up`, but the
// running updater container is deliberately not recreated by itself.
const NODE_TARGET_SERVICES = Object.freeze([...NODE_UPGRADE_SERVICES, 'updater'])
export const NODE_REQUIRED_IMAGES = Object.freeze([
  'openflare-sql',
  'openflare-provider',
  'openflare-host',
  'openflare-cell-controller',
  'openflare-updater',
])
const SERVICE_IMAGE = Object.freeze({
  'of-sql': 'openflare-sql',
  'of-provider': 'openflare-provider',
  'of-host': 'openflare-host',
  'cell-controller': 'openflare-cell-controller',
  updater: 'openflare-updater',
})
const SERVICE_NAMES_PINNED = new Set(Object.values(SERVICE_IMAGE))
const COMPOSE_PULL_TIMEOUT_MS = 600_000
const COMPOSE_UP_TIMEOUT_MS = 300_000
const DOCKER_QUERY_TIMEOUT_MS = 30_000
const READY_CONVERGED_TIMEOUT_MS = 180_000
const READY_CONVERGED_POLL_MS = 1_000
const CONTROLLER_PROBE_TIMEOUT_MS = 10_000
const CONTROLLER_READY_URL = 'http://127.0.0.1:9090/readyz/converged'

export class NodeUpgradeFailed extends Error {
  constructor(step, message, { cause = undefined, rolledBack = false, rollbackError = null } = {}) {
    super(message, cause ? { cause } : undefined)
    this.name = 'NodeUpgradeFailed'
    this.step = step
    this.rolledBack = rolledBack
    this.rollbackError = rollbackError
  }
}

function messageOf(error) {
  return error instanceof Error ? error.message : String(error)
}

function assertReleaseVersion(version) {
  if (typeof version !== 'string' || !parseReleaseVersion(version)) {
    throw new NodeUpgradeFailed(
      'preflight',
      `node upgrade version must be a release tag (vX.Y.Z or vX.Y.Z-rc.N), got ${JSON.stringify(version)}`
    )
  }
  return version
}

/** Read the cell identity and plane URL from the node's rendered
 * cell-controller config so the updater needs no extra operator settings. */
export function parseNodeControllerConfig(text) {
  const pick = (re, name) => {
    const match = re.exec(text)
    if (!match) throw new Error(`cell-controller config is missing ${name}`)
    return match[1]
  }
  const cellId = pick(/^cell_id\s*=\s*"([^"]+)"/m, 'cell_id')
  if (!/^[a-z0-9][a-z0-9-]{0,62}$/.test(cellId)) {
    throw new Error('cell-controller config has an invalid cell_id')
  }
  const planeUrl = pick(/^control_plane_url\s*=\s*"([^"]+)"/m, 'control_plane_url').replace(
    /\/+$/,
    ''
  )
  let parsed
  try {
    parsed = new URL(planeUrl)
  } catch {
    throw new Error('cell-controller config has an invalid control_plane_url')
  }
  if (parsed.username || parsed.password) {
    throw new Error('control_plane_url must not contain credentials')
  }
  const loopback = ['127.0.0.1', '[::1]', 'localhost'].includes(parsed.hostname)
  if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && loopback)) {
    throw new Error('control_plane_url must use https (loopback http is allowed for local drills)')
  }
  return { cellId, planeUrl }
}

// install-node.sh pins every first-party image to `name:<tag>@sha256:<digest>`
// (scripts/install-node-pin-images.mjs); such a project never interpolates
// OPENFLARE_IMAGE_TAG, so the literal pin is what the node runs.
const PINNED_NODE_IMAGE_PATTERN =
  /(openflare-[a-z0-9-]+):(v[0-9A-Za-z.-]+)@(sha256:[0-9a-f]{64})(?=[\s"'}]|$)/g

/** Release tag of an installer-pinned compose project, or null when the
 * project still interpolates OPENFLARE_IMAGE_TAG. */
export function pinnedComposeVersion(composeText) {
  const tags = new Set()
  for (const match of String(composeText).matchAll(PINNED_NODE_IMAGE_PATTERN)) {
    if (SERVICE_NAMES_PINNED.has(match[1])) tags.add(match[2])
  }
  if (tags.size === 0) return null
  if (tags.size > 1) {
    throw new Error(`node compose pins mixed release tags: ${[...tags].sort().join(', ')}`)
  }
  return [...tags][0]
}

/** Re-pin an installer-pinned compose project to the target release using
 * the signature-verified release evidence; every cell service image must be
 * re-pinned, and any first-party image without evidence fails closed. */
export function repinNodeComposeText(composeText, version, releaseEntries) {
  assertReleaseVersion(version)
  const used = new Set()
  const next = String(composeText).replace(PINNED_NODE_IMAGE_PATTERN, (_match, name) => {
    const digest = releaseEntries.get(name)
    if (typeof digest !== 'string' || !/^sha256:[0-9a-f]{64}$/.test(digest)) {
      throw new Error(`release image digest evidence has no digest for ${name}`)
    }
    used.add(name)
    return `${name}:${version}@${digest}`
  })
  const missing = NODE_UPGRADE_SERVICES.map((service) => SERVICE_IMAGE[service]).filter(
    (name) => !used.has(name)
  )
  if (missing.length > 0) {
    throw new Error(`node compose does not pin ${missing.join(', ')}; refusing to re-pin`)
  }
  return next
}

/** Current release pin: an installer-pinned compose project wins (it is what
 * actually runs), then an explicit env pin, then the compose default. */
export function detectNodeVersion(envText, composeText) {
  const pinned = pinnedComposeVersion(composeText)
  if (pinned) {
    if (!parseReleaseVersion(pinned)) {
      throw new Error(`node release pin is not a readable release tag: ${pinned}`)
    }
    return pinned
  }
  const envPin = readEnvValue(envText, 'OPENFLARE_IMAGE_TAG')
  const composeDefault = /\$\{OPENFLARE_IMAGE_TAG:-([^}\s]+)\}/.exec(composeText)?.[1] ?? null
  const version = envPin ?? composeDefault
  if (!version || !parseReleaseVersion(version)) {
    throw new Error(`node release pin is not a readable release tag: ${version ?? '<missing>'}`)
  }
  return version
}

export function nodeRegistry(envText, composeText) {
  const envRegistry = readEnvValue(envText, 'OPENFLARE_REGISTRY')?.trim()
  const composeDefault = /\$\{OPENFLARE_REGISTRY:-([^}]+)\}/.exec(composeText)?.[1]?.trim()
  const registry = (envRegistry || composeDefault || 'ghcr.io/becoolme').replace(/\/+$/, '')
  if (!/^[A-Za-z0-9][A-Za-z0-9._\-/:]*$/.test(registry)) {
    throw new Error(`node registry is malformed: ${registry}`)
  }
  return registry
}

/** Derive every node image reference locally from registry + release tag;
 * payload data is never an image reference. */
export function nodeTargetImages(registry, version) {
  assertReleaseVersion(version)
  return NODE_TARGET_SERVICES.map((service) => {
    const name = SERVICE_IMAGE[service]
    return {
      service,
      name,
      image: assertPullableImageReference(`${registry}/${name}:${version}`),
    }
  })
}

/** References the four recreated cell services must run for a release. An
 * installer-pinned compose carries the exact digest beside the tag; an
 * env-pinned compose selects the immutable release tag resolved by the
 * registry. The returned references are the input to local image identity
 * inspection, never the verdict of the readiness probe. */
export function nodeDeploymentImages(registry, version, composeText) {
  assertReleaseVersion(version)
  const pinned = pinnedComposeVersion(composeText)
  if (pinned && pinned !== version) {
    throw new Error(`node compose pins ${pinned}, not the expected release ${version}`)
  }
  const digests = new Map()
  if (pinned) {
    for (const match of String(composeText).matchAll(PINNED_NODE_IMAGE_PATTERN)) {
      if (SERVICE_NAMES_PINNED.has(match[1]) && match[2] === version) {
        digests.set(match[1], match[3])
      }
    }
  }
  return NODE_UPGRADE_SERVICES.map((service) => {
    const name = SERVICE_IMAGE[service]
    const digest = pinned ? digests.get(name) : null
    if (pinned && !digest) {
      throw new Error(`node compose does not pin ${name} at ${version}`)
    }
    return {
      service,
      name,
      image: assertPullableImageReference(
        `${registry}/${name}:${version}${digest ? `@${digest}` : ''}`
      ),
    }
  })
}

/** Validate the release evidence covers every node image and, when the
 * signed record names a tag header, that it names the target tag. */
export function assertNodeReleaseEvidenceCovers(evidence, version, images = []) {
  if (!evidence || !(evidence.entries instanceof Map)) {
    throw new Error('release image digest evidence is missing')
  }
  const tagHeaders = String(evidence.text ?? '')
    .split(/\r?\n/)
    .filter((line) => line.startsWith('# tag: '))
  if (tagHeaders.length > 1) {
    throw new Error('release image digest evidence carries duplicate tag headers')
  }
  if (tagHeaders.length === 1 && tagHeaders[0].slice('# tag: '.length) !== version) {
    throw new Error(
      `release image digest evidence names ${tagHeaders[0].slice('# tag: '.length)}, not ${version}`
    )
  }
  validateReleasePlatformEvidence(
    { platforms: evidence.platforms, entries: evidence.platformDigests },
    NODE_REQUIRED_IMAGES
  )
  const required = new Set([...NODE_REQUIRED_IMAGES, ...images.map((image) => image.name)])
  const missing = [...required].filter((name) => !evidence.entries.has(name))
  if (missing.length > 0) {
    throw new Error(
      `release image digest evidence is missing ${missing.join(', ')} for ${version}; refusing to pull anything`
    )
  }
}

export async function verifyNodeReleaseEvidence({
  version,
  fetchImpl = fetch,
  template = undefined,
  execTextImpl = defaultExecText,
  sigstore = null,
  log = async () => {},
}) {
  assertReleaseVersion(version)
  const sigstoreConfig = sigstore ?? sigstoreConfigFromEnv()
  const evidence = await fetchReleaseImageDigests(version, { fetchImpl, template })
  if (sigstoreConfig.allowUnsignedReleaseAssets) {
    await log(
      'preflight: WARNING OPENFLARE_ALLOW_UNSIGNED_RELEASE_ASSETS=1 - release evidence signature verification is DISABLED; node upgrade evidence is unauthenticated'
    )
  } else {
    const bundle = await fetchReleaseSignatureBundle(version, { fetchImpl, template })
    await verifyReleaseEvidenceSignature({
      tag: version,
      digestText: evidence.text,
      bundleText: bundle.text,
      execTextImpl,
      fetchImpl,
      cosignUrl: sigstoreConfig.cosignUrl,
      cosignSha256: sigstoreConfig.cosignSha256,
      cosignBin: sigstoreConfig.cosignBin,
      trustedRoot: sigstoreConfig.trustedRoot,
    })
  }
  assertNodeReleaseEvidenceCovers(evidence, version, [])
  return evidence
}

// Compose's own project-name charset. The updater never derives the name
// from `--project-directory`: inside this container the node root is mounted
// at /node, so the basename would name a fresh `node` project and `up` would
// start a second stack next to the real one instead of upgrading it.
const COMPOSE_PROJECT_NAME_RE = /^[a-z0-9][a-z0-9_-]*$/
const COMPOSE_PROJECT_LABEL = 'com.docker.compose.project'
const CONTAINER_REF_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/
const CONTAINER_ID_RE = /^[0-9a-f]{12,64}$/
const IMAGE_ID_RE = /^sha256:[0-9a-f]{64}$/

function assertComposeProjectName(name, source) {
  if (!COMPOSE_PROJECT_NAME_RE.test(name)) {
    throw new Error(
      `node compose project name from ${source} is invalid (${JSON.stringify(name)}); expected ${COMPOSE_PROJECT_NAME_RE.source}`
    )
  }
  return name
}

async function ownComposeProjectLabel({ env, execTextImpl }) {
  // Docker sets HOSTNAME to the container id unless a hostname is
  // configured; the node compose file sets none for the updater.
  const self = String(env.HOSTNAME ?? '').trim()
  if (!CONTAINER_REF_RE.test(self)) return { label: null, error: 'HOSTNAME is not a container id' }
  try {
    const { stdout } = await execTextImpl(
      'docker',
      ['inspect', '--format', `{{ index .Config.Labels "${COMPOSE_PROJECT_LABEL}" }}`, self],
      { env, timeoutMs: DOCKER_QUERY_TIMEOUT_MS }
    )
    const label = String(stdout ?? '').trim()
    return { label: label && label !== '<no value>' ? label : null, error: null }
  } catch (error) {
    return { label: null, error: messageOf(error) }
  }
}

/**
 * Resolve the Compose project the node stack runs under. The explicit
 * `OF_NODE_COMPOSE_PROJECT` (install-node.sh pins COMPOSE_PROJECT_NAME in the
 * node .env and the compose file hands it to this service) is preferred; the
 * updater container's own `com.docker.compose.project` label covers nodes
 * whose .env predates the pin. When both resolve they must agree. There is
 * no directory-name fallback: an unresolvable name fails the upgrade before
 * any pull or mutation.
 */
export async function resolveNodeComposeProject({
  env = process.env,
  execTextImpl = defaultExecText,
} = {}) {
  const explicitRaw = String(env.OF_NODE_COMPOSE_PROJECT ?? '').trim()
  const explicit = explicitRaw
    ? assertComposeProjectName(explicitRaw, 'OF_NODE_COMPOSE_PROJECT')
    : null
  const { label, error } = await ownComposeProjectLabel({ env, execTextImpl })
  const labelled = label
    ? assertComposeProjectName(label, `the ${COMPOSE_PROJECT_LABEL} label`)
    : null
  if (explicit && labelled && explicit !== labelled) {
    throw new Error(
      `OF_NODE_COMPOSE_PROJECT=${explicit} disagrees with this updater's ${COMPOSE_PROJECT_LABEL}=${labelled}; refusing to touch either stack`
    )
  }
  const name = explicit ?? labelled
  if (!name) {
    throw new Error(
      `cannot determine the node compose project name: OF_NODE_COMPOSE_PROJECT is unset and the updater container's ${COMPOSE_PROJECT_LABEL} label is unavailable (${error ?? 'label missing'}); re-run install-node.sh --with-updater to pin COMPOSE_PROJECT_NAME`
    )
  }
  return name
}

/** argv for every node compose call; `-p` pins the real project. */
export function nodeComposeArgs(project, nodeRoot, ...args) {
  assertComposeProjectName(project, 'the resolved project')
  return [
    'compose',
    '-p',
    project,
    '--profile',
    'update',
    '--project-directory',
    nodeRoot,
    '--env-file',
    join(nodeRoot, '.env'),
    '-f',
    join(nodeRoot, 'docker-compose.yml'),
    ...args,
  ]
}

/** Recreate the node cell services in dependency order for both upgrade and
 * rollback. Services sharing `of-host`'s network namespace are forced after
 * `of-host` so they join the replacement host container's namespace. */
export async function recreateNodeServices({
  project,
  nodeRoot,
  env,
  execTextImpl,
  log = async () => {},
  step,
  target,
}) {
  for (const service of NODE_UPGRADE_SERVICES) {
    if (service === 'of-host') {
      // Docker cannot replace the namespace-owning container cleanly while
      // the network_mode dependents still reference it, even when Compose is
      // asked to recreate only of-host. Stop the two dependents first; they
      // are recreated into the fresh namespace by the ordered ups below.
      for (const dependent of ['cell-controller', 'of-provider']) {
        await execTextImpl('docker', nodeComposeArgs(project, nodeRoot, 'stop', dependent), {
          env,
          timeoutMs: DOCKER_QUERY_TIMEOUT_MS,
        })
      }
    }
    await log(`${step}: ${service} -> ${target}`)
    const args = ['up', '-d', '--wait', '--no-deps', '--pull', 'never']
    if (NODE_UPGRADE_HOST_NETNS_DEPENDENTS.has(service)) args.push('--force-recreate')
    args.push(service)
    await execTextImpl('docker', nodeComposeArgs(project, nodeRoot, ...args), {
      env,
      timeoutMs: COMPOSE_UP_TIMEOUT_MS,
    })
  }
}

async function composeServiceContainerId({ project, nodeRoot, service, env, execTextImpl }) {
  const { stdout } = await execTextImpl(
    'docker',
    nodeComposeArgs(project, nodeRoot, 'ps', '-q', service),
    { env, timeoutMs: DOCKER_QUERY_TIMEOUT_MS }
  )
  const ids = String(stdout ?? '')
    .trim()
    .split(/\s+/)
    .filter(Boolean)
  if (ids.length !== 1 || !CONTAINER_ID_RE.test(ids[0])) {
    throw new Error(
      `compose service ${service} did not resolve to exactly one container id in project ${project}`
    )
  }
  return ids[0]
}

async function inspectLocalImageId({ image, env, execTextImpl }) {
  const { stdout } = await execTextImpl(
    'docker',
    ['image', 'inspect', image, '--format', '{{.Id}}'],
    { env, timeoutMs: DOCKER_QUERY_TIMEOUT_MS }
  )
  const imageId = String(stdout ?? '').trim()
  if (!IMAGE_ID_RE.test(imageId)) {
    throw new Error(
      `docker recorded malformed image identity for ${image}: ${imageId || '(empty)'}`
    )
  }
  return imageId
}

async function inspectExpectedLocalImageIds({ expectedImages, env, execTextImpl }) {
  const imageIds = new Map()
  for (const { service, image } of expectedImages) {
    imageIds.set(service, await inspectLocalImageId({ image, env, execTextImpl }))
  }
  return imageIds
}

async function inspectServiceContainerImage({ project, nodeRoot, service, env, execTextImpl }) {
  const containerId = await composeServiceContainerId({
    project,
    nodeRoot,
    service,
    env,
    execTextImpl,
  })
  const { stdout } = await execTextImpl(
    'docker',
    ['inspect', '--format', '{{.Image}} {{.State.Status}}', containerId],
    { env, timeoutMs: DOCKER_QUERY_TIMEOUT_MS }
  )
  const match = /^(sha256:[0-9a-f]{64}) ([a-z]+)$/.exec(String(stdout ?? '').trim())
  if (!match) {
    throw new Error(`docker recorded malformed container image evidence for ${service}`)
  }
  return { containerId, imageId: match[1], status: match[2] }
}

/** Independent deployment check: the readiness response only says the
 * controller's desired worker revision converged; it does not identify the
 * release bits the four recreated cell containers run. Compare each running
 * container's image identity with the exact local image identity admitted
 * before mutation. This catches a stale container even when its controller
 * happens to report a converged tenant revision, and never re-resolves a
 * mutable local tag at verification time. */
async function verifyDeployedNodeImages({
  project,
  nodeRoot,
  env,
  execTextImpl,
  expectedImageIds,
  version,
}) {
  for (const service of NODE_UPGRADE_SERVICES) {
    const expectedImageId = expectedImageIds.get(service)
    if (!IMAGE_ID_RE.test(expectedImageId ?? '')) {
      throw new Error(`missing verified image identity for ${service} at ${version}`)
    }
    const actual = await inspectServiceContainerImage({
      project,
      nodeRoot,
      service,
      env,
      execTextImpl,
    })
    if (actual.status !== 'running') {
      throw new Error(`${service} container is ${actual.status}, not running`)
    }
    if (actual.imageId !== expectedImageId) {
      throw new Error(
        `${service} is running image ${actual.imageId}, but ${version} was verified as ${expectedImageId}`
      )
    }
  }
}

// Executed inside a short-lived container attached to of-host's network
// namespace. Keeping the probe self-contained avoids depending on tools in
// the cell images; the updater image is already pulled and release-verified.
const CONTROLLER_PROBE_SCRIPT = `const main = async () => {
  const response = await fetch(process.env.OF_NODE_CONTROLLER_READY_URL, {
    headers: { accept: 'application/json' },
    redirect: 'error',
    signal: AbortSignal.timeout(4500),
  })
  const reader = response.body?.getReader()
  let text = ''
  if (reader) {
    const decoder = new TextDecoder()
    let bytes = 0
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      bytes += value.byteLength
      if (bytes > 4096) throw new Error('response body exceeds 4096 bytes')
      text += decoder.decode(value, { stream: true })
    }
    text += decoder.decode()
  } else {
    text = await response.text()
    if (text.length > 4096) throw new Error('response body exceeds 4096 bytes')
  }
  if (response.status !== 200) throw new Error('HTTP ' + response.status)
  const contentType = (response.headers.get('content-type') || '').split(';', 1)[0].trim().toLowerCase()
  if (contentType !== 'application/json') {
    throw new Error('response is not application/json')
  }
  let body
  try {
    body = JSON.parse(text)
  } catch {
    throw new Error('response is not valid JSON')
  }
  if (!body || typeof body !== 'object' || Array.isArray(body) || body.status !== 'ready') {
    throw new Error('response JSON does not report status ready')
  }
}
main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error))
  process.exit(1)
})
`

async function probeControllerConvergence({ project, nodeRoot, env, execTextImpl, probeImage }) {
  const hostContainer = await composeServiceContainerId({
    project,
    nodeRoot,
    service: 'of-host',
    env,
    execTextImpl,
  })
  try {
    await execTextImpl(
      'docker',
      [
        'run',
        '--rm',
        '--pull',
        'never',
        '--network',
        `container:${hostContainer}`,
        '--read-only',
        '--cap-drop',
        'ALL',
        '--security-opt',
        'no-new-privileges',
        '--user',
        '1000:1000',
        '--env',
        `OF_NODE_CONTROLLER_READY_URL=${CONTROLLER_READY_URL}`,
        '--entrypoint',
        'node',
        probeImage,
        '-e',
        CONTROLLER_PROBE_SCRIPT,
      ],
      { env, timeoutMs: CONTROLLER_PROBE_TIMEOUT_MS }
    )
  } catch (error) {
    // ExecTimeoutError's message embeds the whole docker argv, including this
    // multiline probe script; its last line is useless as operator evidence.
    // Timeouts are already concise, bounded facts, so report them directly.
    const detail =
      error?.code === 'EXEC_TIMEOUT'
        ? `probe execution timed out after ${error.timeoutMs ?? CONTROLLER_PROBE_TIMEOUT_MS}ms`
        : String(error?.stderr || error?.stdout || messageOf(error))
            .trim()
            .split('\n')
            .filter(Boolean)
            .at(-1)
    throw new Error(`controller probe in the of-host network namespace failed: ${detail}`, {
      cause: error,
    })
  }
}

async function waitForNodeConvergence({
  probeImpl,
  timeoutMs = READY_CONVERGED_TIMEOUT_MS,
  pollMs = READY_CONVERGED_POLL_MS,
  sleepImpl = defaultSleep,
}) {
  const deadline = Date.now() + timeoutMs
  let last
  while (true) {
    try {
      await probeImpl()
      return
    } catch (error) {
      last = messageOf(error)
    }
    if (Date.now() >= deadline) {
      throw new Error(
        `cell-controller did not report /readyz/converged within ${timeoutMs}ms (${last})`
      )
    }
    await sleepImpl(pollMs)
  }
}

function snapshotImageIds(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const imageIds = new Map()
  for (const service of NODE_UPGRADE_SERVICES) {
    const imageId = value[service]
    if (!IMAGE_ID_RE.test(imageId ?? '')) return null
    imageIds.set(service, imageId)
  }
  return imageIds
}

function snapshotImageIdRecord(imageIds) {
  return Object.fromEntries(
    NODE_UPGRADE_SERVICES.map((service) => {
      const imageId = imageIds.get(service)
      if (!IMAGE_ID_RE.test(imageId ?? '')) {
        throw new Error(`missing rollback image identity for ${service}`)
      }
      return [service, imageId]
    })
  )
}

async function readSnapshot(file, readFileImpl) {
  if (!file) return null
  try {
    const parsed = JSON.parse(await readFileImpl(file, 'utf8'))
    if (!parsed || typeof parsed !== 'object') throw new Error('invalid snapshot')
    return parsed
  } catch (error) {
    if (error?.code === 'ENOENT') return null
    throw new NodeUpgradeFailed('preflight', 'cannot read the interrupted upgrade snapshot')
  }
}

async function writeSnapshot(file, snapshot) {
  if (!file) return
  await mkdir(join(file, '..'), { recursive: true, mode: 0o700 })
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}`
  await writeFile(tmp, `${JSON.stringify(snapshot)}\n`, { mode: 0o600 })
  await rename(tmp, file)
}

async function clearSnapshot(file) {
  if (file) await rm(file, { force: true })
}

/**
 * Perform one node upgrade op. Returns `{ version, trainVersion, previousVersion }`
 * on success; throws `NodeUpgradeFailed` carrying the failing step and whether
 * rollback restored the previous release.
 */
export async function performNodeUpgrade({
  version,
  nodeRoot = '/node',
  env = process.env,
  readFileImpl = readFile,
  writeEnvImpl = writeEnvAtomic,
  writeComposeImpl = writeEnvAtomic,
  // Durable pre-upgrade snapshot: if the updater dies after mutating the
  // node and the op is redelivered, rollback still targets the release that
  // ran before the first attempt, not the half-applied target.
  snapshotFile = null,
  beforeMutation = async () => {},
  execTextImpl = defaultExecText,
  fetchImpl = fetch,
  sigstore = null,
  readyTimeoutMs = READY_CONVERGED_TIMEOUT_MS,
  readyPollMs = READY_CONVERGED_POLL_MS,
  sleepImpl = defaultSleep,
  log = async () => {},
  verifyPulledImpl = null,
}) {
  const envFile = join(nodeRoot, '.env')
  const composeFile = join(nodeRoot, 'docker-compose.yml')
  let envText
  let composeText
  let previousVersion
  let originalEnvText
  let originalComposeText
  let composeMutated = false
  let project
  let mutated = false
  let currentStep = 'preflight'
  let probeImage
  let targetImageIds
  let rollbackImageIds
  let rollbackUnavailable = false
  try {
    assertReleaseVersion(version)
    const sigstoreConfig = sigstore ?? sigstoreConfigFromEnv(env)
    envText = await readFileImpl(envFile, 'utf8')
    originalEnvText = envText
    composeText = await readFileImpl(composeFile, 'utf8')
    originalComposeText = composeText
    previousVersion = detectNodeVersion(envText, composeText)
    // Resolve the compose project before anything else, including the
    // crash-resume path: rollback must target the same stack.
    project = await resolveNodeComposeProject({ env, execTextImpl })
    const snapshot = await readSnapshot(snapshotFile, readFileImpl)
    if (
      snapshot?.version === version &&
      typeof snapshot.envText === 'string' &&
      typeof snapshot.composeText === 'string' &&
      typeof snapshot.previousVersion === 'string'
    ) {
      // A previous attempt at this target mutated the node and never
      // finished: roll back to what ran before it, if it comes to that.
      originalEnvText = snapshot.envText
      originalComposeText = snapshot.composeText
      previousVersion = snapshot.previousVersion
      mutated = true
      composeMutated = snapshot.composeText !== composeText
      rollbackImageIds = snapshotImageIds(snapshot.imageIds)
      if (!rollbackImageIds) {
        rollbackUnavailable = true
        throw new Error(
          'interrupted upgrade snapshot is missing the recorded previous-release image identities; refusing to mutate the node again'
        )
      }
      await log(`preflight: resuming an interrupted upgrade from ${previousVersion}`)
    } else if (snapshot) {
      throw new NodeUpgradeFailed('preflight', 'cannot replace an unresolved upgrade snapshot')
    }
    const pinnedCompose = pinnedComposeVersion(composeText) !== null
    const registry = nodeRegistry(envText, composeText)
    const images = nodeTargetImages(registry, version)
    await log(
      `preflight: node upgrade ${previousVersion} -> ${version} (${images.length} images, compose project ${project})`
    )

    const template = env.OPENFLARE_RELEASE_IMAGE_DIGESTS_URL_TEMPLATE || undefined
    const evidence = await verifyNodeReleaseEvidence({
      version,
      fetchImpl,
      template,
      execTextImpl,
      sigstore: sigstoreConfig,
      log,
    })
    // Re-check with the runtime registry before pulling.
    assertNodeReleaseEvidenceCovers(evidence, version, images)
    await log(`preflight: release evidence verified for ${version}`)

    currentStep = 'pull'
    for (const { image } of images) {
      await log(`pull: pulling ${image}`)
      await execTextImpl('docker', ['pull', image], {
        env,
        timeoutMs: COMPOSE_PULL_TIMEOUT_MS,
      })
    }

    currentStep = 'verify'
    const imageRefs = images.map((item) => item.image)
    // Capture the daemon's platform/image-ID evidence before digest admission.
    // The IDs are then fixed for the whole rollout: deployment verification
    // never re-resolves what a mutable local tag names after mutation.
    const platformEvidence = await inspectImagePlatformEvidence(imageRefs, execTextImpl, {
      timeoutMs: DOCKER_QUERY_TIMEOUT_MS,
    })
    const digestEntries = await inspectImageDigestEvidence(imageRefs, execTextImpl, {
      timeoutMs: DOCKER_QUERY_TIMEOUT_MS,
    })
    if (verifyPulledImpl) {
      await verifyPulledImpl({ images, evidence, execTextImpl })
    } else {
      const verified = verifyReleaseImageDigestEntries({
        entries: digestEntries,
        releaseEntries: evidence.entries,
        releasePlatforms: evidence.platforms,
        platformDigests: evidence.platformDigests,
        platformEvidence,
      })
      if (verified.length !== images.length) {
        throw new Error(
          `verified ${verified.length} of ${images.length} node images against release evidence`
        )
      }
    }
    const platformEvidenceByImage = new Map(platformEvidence.map((entry) => [entry.image, entry]))
    targetImageIds = new Map()
    for (const item of images) {
      const imageId = platformEvidenceByImage.get(item.image)?.imageId
      if (!IMAGE_ID_RE.test(imageId ?? '')) {
        throw new Error(`missing pulled image identity for ${item.image}`)
      }
      if (item.service === 'updater') probeImage = imageId
      else targetImageIds.set(item.service, imageId)
    }
    await log(`verify: pulled node images match ${version} release evidence`)

    try {
      if (!rollbackImageIds) {
        rollbackImageIds = await inspectExpectedLocalImageIds({
          expectedImages: nodeDeploymentImages(
            nodeRegistry(originalEnvText, originalComposeText),
            previousVersion,
            originalComposeText
          ),
          env,
          execTextImpl,
        })
      }
    } catch (error) {
      throw new Error(
        `cannot verify the local previous-release images needed for rollback: ${messageOf(error)}`,
        { cause: error }
      )
    }

    currentStep = 'recreate'
    await beforeMutation()
    await writeSnapshot(snapshotFile, {
      version,
      previousVersion,
      envText: originalEnvText,
      composeText: originalComposeText,
      imageIds: snapshotImageIdRecord(rollbackImageIds),
    })
    if (pinnedCompose) {
      // The project names literal digests; moving it means re-pinning those
      // digests to the verified target evidence (the env tag is ignored).
      const nextComposeText = repinNodeComposeText(composeText, version, evidence.entries)
      mutated = true
      composeMutated = true
      await writeComposeImpl(composeFile, nextComposeText)
      composeText = nextComposeText
    } else {
      const nextEnvText = upsertEnvValue(envText, 'OPENFLARE_IMAGE_TAG', version)
      mutated = true
      await writeEnvImpl(envFile, nextEnvText)
      envText = nextEnvText
    }
    await recreateNodeServices({
      project,
      nodeRoot,
      env,
      execTextImpl,
      log,
      step: 'recreate',
      target: version,
    })

    currentStep = 'verify-deployment'
    await verifyDeployedNodeImages({
      project,
      nodeRoot,
      env,
      execTextImpl,
      expectedImageIds: targetImageIds,
      version,
    })
    await log(`verify-deployment: cell services run the verified ${version} images`)

    currentStep = 'readyz'
    await waitForNodeConvergence({
      probeImpl: () =>
        probeControllerConvergence({
          project,
          nodeRoot,
          env,
          execTextImpl,
          probeImage,
        }),
      timeoutMs: readyTimeoutMs,
      pollMs: readyPollMs,
      sleepImpl,
    })
    await log(`readyz: cell-controller converged on ${version}`)
    await clearSnapshot(snapshotFile)
    return { version, trainVersion: version, previousVersion }
  } catch (error) {
    const failedStep = error instanceof NodeUpgradeFailed ? error.step : currentStep
    const wrapped =
      error instanceof NodeUpgradeFailed
        ? error
        : new NodeUpgradeFailed(failedStep, messageOf(error), { cause: error })
    if (!mutated || rollbackUnavailable) throw wrapped

    // Roll back the env pin and recreate the previous release. Previous
    // images stay local, so the daemon selects the old release by tag after
    // the env restore; any error here is reported alongside the original
    // failure instead of being hidden.
    let rolledBack = false
    let rollbackError = null
    try {
      await log(`rollback: restoring ${previousVersion} after ${failedStep} failure`)
      await writeEnvImpl(envFile, originalEnvText)
      if (composeMutated) await writeComposeImpl(composeFile, originalComposeText)
      await recreateNodeServices({
        project,
        nodeRoot,
        env,
        execTextImpl,
        log,
        step: 'rollback',
        target: previousVersion,
      })
      await verifyDeployedNodeImages({
        project,
        nodeRoot,
        env,
        execTextImpl,
        expectedImageIds: rollbackImageIds,
        version: previousVersion,
      })
      await waitForNodeConvergence({
        probeImpl: () =>
          probeControllerConvergence({
            project,
            nodeRoot,
            env,
            execTextImpl,
            probeImage,
          }),
        timeoutMs: readyTimeoutMs,
        pollMs: readyPollMs,
        sleepImpl,
      })
      rolledBack = true
      await clearSnapshot(snapshotFile)
      await log(`rollback: restored ${previousVersion}`)
    } catch (rollbackFailure) {
      rollbackError = messageOf(rollbackFailure)
      await log(`rollback: FAILED: ${rollbackError}`)
    }
    throw new NodeUpgradeFailed(failedStep, wrapped.message, {
      cause: wrapped.cause ?? wrapped,
      rolledBack,
      rollbackError,
    })
  }
}

export function nodeUpgradeFailureResult(error) {
  return {
    step: error instanceof NodeUpgradeFailed ? error.step : 'unknown',
    rolledBack: error instanceof NodeUpgradeFailed ? error.rolledBack : false,
    ...(error instanceof NodeUpgradeFailed && error.rollbackError
      ? { rollbackError: error.rollbackError.slice(0, 512) }
      : {}),
  }
}
