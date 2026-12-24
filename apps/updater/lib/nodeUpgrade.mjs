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
 * --wait`, wait for `/readyz/converged`, and on any failure after mutation
 * restore the previous env pin and recreate the previously running release.
 */
import { readFile } from 'node:fs/promises'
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
export const NODE_UPGRADE_SERVICES = Object.freeze([
  'of-sql',
  'of-provider',
  'of-host',
  'cell-controller',
])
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
const COMPOSE_PULL_TIMEOUT_MS = 600_000
const COMPOSE_UP_TIMEOUT_MS = 300_000
const DOCKER_QUERY_TIMEOUT_MS = 30_000
const READY_CONVERGED_TIMEOUT_MS = 180_000
const READY_CONVERGED_POLL_MS = 1_000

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

/** Current release pin: explicit env wins, compose default is the fallback. */
export function detectNodeVersion(envText, composeText) {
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

function composeArgs(nodeRoot, ...args) {
  return [
    'compose',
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

async function waitForNodeConvergence({
  url,
  timeoutMs = READY_CONVERGED_TIMEOUT_MS,
  pollMs = READY_CONVERGED_POLL_MS,
  fetchImpl = fetch,
  sleepImpl = defaultSleep,
}) {
  const deadline = Date.now() + timeoutMs
  let last
  while (true) {
    try {
      const response = await fetchImpl(url, {
        headers: { accept: 'application/json' },
        signal: AbortSignal.timeout(5_000),
      })
      if (response.ok) return
      last = `HTTP ${response.status}`
    } catch (error) {
      last = messageOf(error)
    }
    if (Date.now() >= deadline) {
      throw new Error(`of-host did not report /readyz/converged within ${timeoutMs}ms (${last})`)
    }
    await sleepImpl(pollMs)
  }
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
  execTextImpl = defaultExecText,
  fetchImpl = fetch,
  sigstore = null,
  readyzUrl = env.OPENFLARE_NODE_READYZ_URL || 'http://of-host:8080/readyz/converged',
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
  let mutated = false
  let currentStep = 'preflight'
  try {
    assertReleaseVersion(version)
    const sigstoreConfig = sigstore ?? sigstoreConfigFromEnv(env)
    envText = await readFileImpl(envFile, 'utf8')
    originalEnvText = envText
    composeText = await readFileImpl(composeFile, 'utf8')
    previousVersion = detectNodeVersion(envText, composeText)
    const registry = nodeRegistry(envText, composeText)
    const images = nodeTargetImages(registry, version)
    await log(`preflight: node upgrade ${previousVersion} -> ${version} (${images.length} images)`)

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
    if (verifyPulledImpl) {
      await verifyPulledImpl({ images, evidence, execTextImpl })
    } else {
      const imageRefs = images.map((item) => item.image)
      const digestEntries = await inspectImageDigestEvidence(imageRefs, execTextImpl, {
        timeoutMs: DOCKER_QUERY_TIMEOUT_MS,
      })
      const platformEvidence =
        evidence.platforms.length > 0
          ? await inspectImagePlatformEvidence(imageRefs, execTextImpl, {
              timeoutMs: DOCKER_QUERY_TIMEOUT_MS,
            })
          : []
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
    await log(`verify: pulled node images match ${version} release evidence`)

    currentStep = 'recreate'
    const nextEnvText = upsertEnvValue(originalEnvText, 'OPENFLARE_IMAGE_TAG', version)
    await writeEnvImpl(envFile, nextEnvText)
    mutated = true
    for (const service of NODE_UPGRADE_SERVICES) {
      await log(`recreate: ${service} -> ${version}`)
      await execTextImpl(
        'docker',
        composeArgs(nodeRoot, 'up', '-d', '--wait', '--no-deps', service),
        {
          env,
          timeoutMs: COMPOSE_UP_TIMEOUT_MS,
        }
      )
    }

    currentStep = 'readyz'
    await waitForNodeConvergence({
      url: readyzUrl,
      timeoutMs: readyTimeoutMs,
      pollMs: readyPollMs,
      fetchImpl,
      sleepImpl,
    })
    await log(`readyz: of-host converged on ${version}`)
    return { version, trainVersion: version, previousVersion }
  } catch (error) {
    const failedStep = error instanceof NodeUpgradeFailed ? error.step : currentStep
    const wrapped =
      error instanceof NodeUpgradeFailed
        ? error
        : new NodeUpgradeFailed(failedStep, messageOf(error), { cause: error })
    if (!mutated) throw wrapped

    // Roll back the env pin and recreate the previous release. Previous
    // images stay local, so the daemon selects the old release by tag after
    // the env restore; any error here is reported alongside the original
    // failure instead of being hidden.
    let rolledBack = false
    let rollbackError = null
    try {
      await log(`rollback: restoring ${previousVersion} after ${failedStep} failure`)
      await writeEnvImpl(envFile, originalEnvText)
      for (const service of NODE_UPGRADE_SERVICES) {
        await execTextImpl(
          'docker',
          composeArgs(nodeRoot, 'up', '-d', '--wait', '--no-deps', service),
          { env, timeoutMs: COMPOSE_UP_TIMEOUT_MS }
        )
      }
      await waitForNodeConvergence({
        url: readyzUrl,
        timeoutMs: readyTimeoutMs,
        pollMs: readyPollMs,
        fetchImpl,
        sleepImpl,
      })
      rolledBack = true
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
