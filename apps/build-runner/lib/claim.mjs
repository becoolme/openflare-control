/**
 * Validation for one image-build claim (docs/image-build-pipeline.md §4.2,
 * §13.2). The plane is trusted, but the runner re-checks every field it turns
 * into a path, command argument or redaction input so a plane regression
 * cannot widen the sandbox.
 */
import { hasControlCharacters, RunnerError } from 'openflare-runner-core'

/**
 * @typedef {object} BuildVariable
 * @property {string} name
 * @property {string} value
 * @property {boolean} secret
 */

/**
 * @typedef {object} BuildLimits
 * @property {string} cpus
 * @property {string} memory
 * @property {number} memoryMb
 * @property {number} pidsLimit
 * @property {number} diskMb
 * @property {number} timeoutMs
 * @property {number} outputLimitBytes
 * @property {number} maxImageBytes
 */

/**
 * @typedef {object} BuildClaim
 * @property {string} buildId
 * @property {string} runnerId
 * @property {'PREPARING'} status
 * @property {string} deploymentId
 * @property {string} teamId
 * @property {string | null} projectId
 * @property {string | null} environmentId
 * @property {string} cellId
 * @property {string | null} containerId
 * @property {string} containerName
 * @property {string} strategy
 * @property {string} strategyVersion
 * @property {string | null} templateId
 * @property {{ mode: 'off' | 'per-project' }} cachePolicy
 * @property {{ teamId: string, projectId: string, environmentId: string, containerId: string }[]} protectedOwners
 * @property {boolean} protectedOwnersAvailable false when the claim carried no
 *   queue snapshot, so eviction must fall back to leases and workers only
 * @property {'auto' | 'dockerfile' | 'generated'} strategyPreference
 * @property {import('openflare-app-build').AppBuildOverrides} overrides
 * @property {{ sha256: string, bytes: number, expiresAt: string }} context
 * @property {string} dockerfile
 * @property {string | null} target
 * @property {Record<string, string>} buildArgs
 * @property {BuildVariable[]} buildEnvironment
 * @property {{ registry: string, username: string, password: string, repository: string, tag: string }} push
 * @property {BuildLimits} limits
 * @property {number} attempt
 * @property {string} leaseExpiresAt
 * @property {number} heartbeatIntervalMs
 */

/**
 * Hard upper bounds. Each equals the documented platform default, so an
 * operator override may lower a limit but can never widen the sandbox.
 */
export const BUILD_LIMIT_BOUNDS = Object.freeze({
  cpus: { min: 1, max: 2 },
  memoryMb: { min: 256, max: 2048 },
  pidsLimit: { min: 64, max: 512 },
  diskMb: { min: 1024, max: 10_240 },
  timeoutMs: { min: 60_000, max: 1_200_000 },
  outputLimitBytes: { min: 64 * 1024, max: 2 * 1024 * 1024 },
  maxImageBytes: { min: 64 * 1024 * 1024, max: 5 * 1024 * 1024 * 1024 },
})

const CONTEXT_SHA256 = /^[0-9a-f]{64}$/
const BUILD_ID = /^bld_[0-9a-f]{24}$/
// The plane mints container deployment ids as `dep_` + 20 hex chars
// (standaloneContainers `newDeploymentId`); a claim carrying any other
// shape is not a deployment this runner may execute against.
const DEPLOYMENT_ID = /^dep_[0-9a-f]{20}$/
const RUNNER_ID = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/
const PRINTABLE_ID = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/
const VARIABLE_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/
const REGISTRY = /^[A-Za-z0-9][A-Za-z0-9.-]{0,251}(?::[0-9]{1,5})?$/
const STRATEGY = /^[a-z][a-z0-9-]{0,31}$/
const STRATEGY_PREFERENCES = new Set(['auto', 'dockerfile', 'generated'])
// Mirrors the plane container-name rule. The name becomes a registry
// repository component and part of the BuildKit `--output` CSV value, so the
// runner re-checks it instead of trusting the claim.
const CONTAINER_NAME = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/

/** @param {unknown} value @returns {value is Record<string, unknown>} */
function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/** @param {unknown} value @param {number} max @returns {value is string} */
function isText(value, max) {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= max &&
    !value.includes('\0') &&
    !hasControlCharacters(value)
  )
}

/** @param {unknown} value @param {number} max @returns {value is string} */
function isCredentialText(value, max) {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    Buffer.byteLength(value, 'utf8') <= max &&
    !value.includes('\0') &&
    !/[\r\n]/.test(value)
  )
}

/** @param {unknown} value @returns {value is string} */
function isIsoTimestamp(value) {
  return typeof value === 'string' && value.length > 0 && Number.isFinite(Date.parse(value))
}

/** @param {unknown} value */
function normalizeDockerfilePath(value) {
  if (!isText(value, 1024) || value.startsWith('/') || value.includes('\\')) return null
  const parts = value.split('/')
  if (parts.some((part) => part === '' || part === '.' || part === '..')) return null
  return value
}

/** @param {unknown} value @returns {number | null} memory in MiB */
function memoryMb(value) {
  if (typeof value !== 'string') return null
  const match = /^([1-9][0-9]*)([bkmg])$/i.exec(value)
  if (!match) return null
  const amount = Number(match[1])
  if (!Number.isSafeInteger(amount)) return null
  const unit = match[2].toLowerCase()
  const mb =
    unit === 'g'
      ? amount * 1024
      : unit === 'm'
        ? amount
        : unit === 'k'
          ? amount / 1024
          : amount / (1024 * 1024)
  return Number.isSafeInteger(mb) ? mb : null
}

/** @param {number} value @param {{min:number,max:number}} bounds */
function inBounds(value, bounds) {
  return Number.isSafeInteger(value) && value >= bounds.min && value <= bounds.max
}

/** @param {unknown} input @returns {BuildLimits} */
export function validateBuildLimits(input) {
  const invalid = () =>
    new RunnerError('BUILD_LIMITS_INVALID', 'image build claim has missing or invalid limits', {
      step: 'claim',
    })
  if (!isRecord(input)) throw invalid()

  const cpus = input.cpus
  if (typeof cpus !== 'string' || !/^([1-9][0-9]*(\.[0-9]+)?|0\.[0-9]*[1-9][0-9]*)$/.test(cpus)) {
    throw invalid()
  }
  const cpuCores = Number(cpus)
  if (!Number.isFinite(cpuCores) || !inBounds(cpuCores, BUILD_LIMIT_BOUNDS.cpus)) throw invalid()

  const memory = input.memory
  const memoryMiB = memoryMb(memory)
  if (memoryMiB === null || !inBounds(memoryMiB, BUILD_LIMIT_BOUNDS.memoryMb)) throw invalid()

  const pidsLimit = input.pidsLimit
  const diskMb = input.diskMb
  const timeoutMs = input.timeoutMs
  const outputLimitBytes = input.outputLimitBytes
  const maxImageBytes = input.maxImageBytes
  if (typeof pidsLimit !== 'number' || !inBounds(pidsLimit, BUILD_LIMIT_BOUNDS.pidsLimit)) {
    throw invalid()
  }
  if (typeof diskMb !== 'number' || !inBounds(diskMb, BUILD_LIMIT_BOUNDS.diskMb)) throw invalid()
  if (typeof timeoutMs !== 'number' || !inBounds(timeoutMs, BUILD_LIMIT_BOUNDS.timeoutMs)) {
    throw invalid()
  }
  if (
    typeof outputLimitBytes !== 'number' ||
    !inBounds(outputLimitBytes, BUILD_LIMIT_BOUNDS.outputLimitBytes)
  ) {
    throw invalid()
  }
  if (
    typeof maxImageBytes !== 'number' ||
    !inBounds(maxImageBytes, BUILD_LIMIT_BOUNDS.maxImageBytes)
  ) {
    throw invalid()
  }

  return {
    cpus,
    memory: /** @type {string} */ (memory),
    memoryMb: memoryMiB,
    pidsLimit,
    diskMb,
    timeoutMs,
    outputLimitBytes,
    maxImageBytes,
  }
}

/** @param {unknown} value @returns {BuildVariable[]} */
function validateBuildEnvironment(value) {
  if (value === undefined) return []
  if (!Array.isArray(value) || value.length > 100) {
    throw new RunnerError('PLANE_JOB_INVALID', 'build environment has an invalid shape', {
      step: 'claim',
    })
  }
  const names = new Set()
  return value.map((entry) => {
    if (!isRecord(entry)) {
      throw new RunnerError('PLANE_JOB_INVALID', 'build environment has an invalid entry', {
        step: 'claim',
      })
    }
    const name = entry.name
    const secret = entry.secret
    const secretValue = entry.value
    if (!isText(name, 128) || !VARIABLE_NAME.test(name) || names.has(name)) {
      throw new RunnerError('PLANE_JOB_INVALID', 'build environment has an invalid name', {
        step: 'claim',
      })
    }
    if (typeof secret !== 'boolean' || typeof secretValue !== 'string') {
      throw new RunnerError('PLANE_JOB_INVALID', 'build environment has an invalid value', {
        step: 'claim',
      })
    }
    if (Buffer.byteLength(secretValue, 'utf8') > 64 * 1024) {
      throw new RunnerError('PLANE_JOB_INVALID', 'build environment value is too large', {
        step: 'claim',
      })
    }
    names.add(name)
    return { name, value: secretValue, secret }
  })
}

/** @param {unknown} value @returns {Record<string, string>} */
function validateBuildArgs(value) {
  if (value === undefined) return {}
  if (!isRecord(value)) {
    throw new RunnerError('PLANE_JOB_INVALID', 'build arguments have an invalid shape', {
      step: 'claim',
    })
  }
  const entries = Object.entries(value)
  if (entries.length > 100) {
    throw new RunnerError('PLANE_JOB_INVALID', 'too many build arguments', { step: 'claim' })
  }
  /** @type {Record<string, string>} */
  const args = {}
  for (const [name, argument] of entries) {
    if (!VARIABLE_NAME.test(name) || typeof argument !== 'string' || argument.includes('\0')) {
      throw new RunnerError('PLANE_JOB_INVALID', 'build argument has an invalid shape', {
        step: 'claim',
      })
    }
    if (Buffer.byteLength(argument, 'utf8') > 4096) {
      throw new RunnerError('PLANE_JOB_INVALID', 'build argument value is too large', {
        step: 'claim',
      })
    }
    args[name] = argument
  }
  return args
}

/**
 * One cache-owner identifier part (§4.1 of the build-cache design). Missing
 * and empty values mean "no complete owner", which the cache layer treats
 * as cache-off; a present value of the wrong shape is a malformed claim.
 *
 * @param {unknown} value
 * @returns {string | null}
 */
function cacheOwnerPart(value) {
  if (value === undefined || value === null || value === '') return null
  if (typeof value !== 'string' || !PRINTABLE_ID.test(value)) {
    throw new RunnerError('PLANE_JOB_INVALID', 'build cache owner has an invalid shape', {
      step: 'claim',
    })
  }
  return value
}

/**
 * Normalize the recorded cache policy. Anything missing or malformed reads
 * as `off` (build-cache design §12): caching is an optimization and must
 * never break a build or silently widen when the plane regresses.
 *
 * @param {unknown} value
 * @returns {{ mode: 'off' | 'per-project' }}
 */
function normalizeCachePolicy(value) {
  if (isRecord(value) && value.mode === 'per-project') return { mode: 'per-project' }
  return { mode: 'off' }
}

/**
 * Normalize the bounded queued-owner snapshot (§8.4). Incomplete entries
 * are dropped, duplicates collapse, and the result is sorted and capped at
 * 256 owners. Entries carry identifier fields only, copied one by one, so
 * no claim value outside the owner tuple can ride along.
 *
 * @param {unknown} value
 * @returns {{ teamId: string, projectId: string, environmentId: string, containerId: string }[]}
 */
function normalizeProtectedOwners(value) {
  if (!Array.isArray(value)) return []
  /** @type {Map<string, { teamId: string, projectId: string, environmentId: string, containerId: string }>} */
  const seen = new Map()
  for (const entry of value) {
    if (!isRecord(entry)) continue
    /** @type {{ teamId: string | null, projectId: string | null, environmentId: string | null, containerId: string | null }} */
    let owner
    try {
      owner = {
        teamId: cacheOwnerPart(entry.teamId),
        projectId: cacheOwnerPart(entry.projectId),
        environmentId: cacheOwnerPart(entry.environmentId),
        containerId: cacheOwnerPart(entry.containerId),
      }
    } catch {
      continue
    }
    if (!owner.teamId || !owner.projectId || !owner.environmentId || !owner.containerId) continue
    const key = JSON.stringify([
      owner.teamId,
      owner.projectId,
      owner.environmentId,
      owner.containerId,
    ])
    if (!seen.has(key)) {
      seen.set(
        key,
        /** @type {{ teamId: string, projectId: string, environmentId: string, containerId: string }} */ (
          owner
        )
      )
    }
  }
  const fields = ['teamId', 'projectId', 'environmentId', 'containerId']
  return [...seen.values()]
    .sort((left, right) => {
      for (const field of fields) {
        const a = left[/** @type {'teamId'} */ (field)]
        const b = right[/** @type {'teamId'} */ (field)]
        if (a !== b) return a < b ? -1 : 1
      }
      return 0
    })
    .slice(0, 256)
}

/**
 * The requested strategy. Older plane payloads omit `strategyPreference`; the
 * stored `strategy` is the preference until a runner resolves it, so fall back
 * to that while keeping an unknown legacy value on `auto`.
 *
 * @param {unknown} value
 * @param {string} strategy
 * @returns {'auto' | 'dockerfile' | 'generated'}
 */
function validateStrategyPreference(value, strategy) {
  if (value === undefined) {
    return STRATEGY_PREFERENCES.has(strategy)
      ? /** @type {'auto' | 'dockerfile' | 'generated'} */ (strategy)
      : 'auto'
  }
  if (typeof value !== 'string' || !STRATEGY_PREFERENCES.has(value)) {
    throw new RunnerError('PLANE_JOB_INVALID', 'build strategy preference is invalid', {
      step: 'claim',
    })
  }
  return /** @type {'auto' | 'dockerfile' | 'generated'} */ (value)
}

/**
 * App-build overrides are rendered into the generated Dockerfile, so the
 * runner re-checks their shape before the package validator sees them. The
 * package owns the final bounds and messages.
 *
 * @param {unknown} value
 * @returns {import('openflare-app-build').AppBuildOverrides}
 */
function validateOverrides(value) {
  if (value === undefined || value === null) return {}
  if (!isRecord(value)) {
    throw new RunnerError('PLANE_JOB_INVALID', 'build overrides have an invalid shape', {
      step: 'claim',
    })
  }
  /** @type {Record<string, string | number>} */
  const overrides = {}
  /** @type {(readonly [string, number])[]} */
  const textFields = [
    ['framework', 64],
    ['install', 512],
    ['build', 512],
    ['start', 512],
    ['outputDir', 256],
    ['runtimeVersion', 32],
  ]
  for (const [field, max] of textFields) {
    const entry = value[field]
    if (entry === undefined || entry === null) continue
    if (!isText(entry, max)) {
      throw new RunnerError('PLANE_JOB_INVALID', `build override ${field} is invalid`, {
        step: 'claim',
      })
    }
    overrides[field] = entry
  }
  const port = value.port
  if (port !== undefined && port !== null) {
    if (typeof port !== 'number' || !Number.isInteger(port) || port < 1 || port > 65_535) {
      throw new RunnerError('PLANE_JOB_INVALID', 'build override port is invalid', {
        step: 'claim',
      })
    }
    overrides.port = port
  }
  return /** @type {import('openflare-app-build').AppBuildOverrides} */ (overrides)
}

/**
 * Validate a claimed image build. Throws typed errors before any workspace or
 * secret is created; the caller reports the failure to the plane when enough
 * identity fields are trustworthy.
 *
 * @param {unknown} input decoded claim response job
 * @param {string} expectedRunnerId configured runner identity
 * @returns {BuildClaim}
 */
export function validateBuildClaim(input, expectedRunnerId) {
  const invalid = (message = 'claimed image build has an invalid shape') =>
    new RunnerError('PLANE_JOB_INVALID', message, { step: 'claim' })
  if (!isRecord(input)) throw invalid()

  const buildId = input.buildId
  const runnerId = input.runnerId
  const deploymentId = input.deploymentId
  const teamId = input.teamId
  const cellId = input.cellId
  const containerName = input.containerName
  if (typeof buildId !== 'string' || !BUILD_ID.test(buildId)) throw invalid()
  if (typeof runnerId !== 'string' || !RUNNER_ID.test(runnerId)) throw invalid()
  if (runnerId !== expectedRunnerId) throw invalid('claimed image build is owned by another runner')
  if (typeof deploymentId !== 'string' || !DEPLOYMENT_ID.test(deploymentId)) throw invalid()
  if (typeof teamId !== 'string' || !PRINTABLE_ID.test(teamId)) throw invalid()
  if (typeof cellId !== 'string' || !PRINTABLE_ID.test(cellId)) throw invalid()
  if (typeof containerName !== 'string' || !CONTAINER_NAME.test(containerName)) throw invalid()
  if (input.status !== 'PREPARING') throw invalid('claimed image build is not PREPARING')

  // Build-cache owner fields (§4.1): nullable for legacy containers. Any
  // null part makes the build cache-off downstream; the runner must never
  // invent the missing identifier.
  const projectId = cacheOwnerPart(input.projectId)
  const environmentId = cacheOwnerPart(input.environmentId)
  const containerId = cacheOwnerPart(input.containerId)

  const strategy = input.strategy
  const strategyVersion = input.strategyVersion
  if (typeof strategy !== 'string' || !STRATEGY.test(strategy)) throw invalid()
  if (typeof strategyVersion !== 'string' || !STRATEGY.test(strategyVersion)) throw invalid()
  /** @type {string | null} */
  let templateId = null
  if (input.templateId !== undefined && input.templateId !== null) {
    if (typeof input.templateId !== 'string' || !PRINTABLE_ID.test(input.templateId)) {
      throw invalid()
    }
    templateId = input.templateId
  }
  const strategyPreference = validateStrategyPreference(input.strategyPreference, strategy)
  const overrides = validateOverrides(input.overrides)

  if (!isRecord(input.context)) throw invalid()
  const context = input.context
  if (typeof context.sha256 !== 'string' || !CONTEXT_SHA256.test(context.sha256)) throw invalid()
  if (!Number.isSafeInteger(context.bytes) || Number(context.bytes) < 1) throw invalid()
  if (!isIsoTimestamp(context.expiresAt)) throw invalid()

  const dockerfile = normalizeDockerfilePath(input.dockerfile)
  if (dockerfile === null) throw invalid()
  const target = input.target === null || input.target === undefined ? null : input.target
  if (target !== null && (typeof target !== 'string' || !/^[A-Za-z0-9_.-]{1,128}$/.test(target))) {
    throw invalid()
  }

  const buildArgs = validateBuildArgs(input.buildArgs)
  const buildEnvironment = validateBuildEnvironment(input.buildEnvironment)
  const secrets = new Set(buildEnvironment.filter((entry) => entry.secret).map((e) => e.name))
  for (const name of Object.keys(buildArgs)) {
    if (secrets.has(name)) {
      throw invalid('build argument collides with a build secret')
    }
  }

  if (!isRecord(input.push)) throw invalid()
  const push = input.push
  if (typeof push.registry !== 'string' || !REGISTRY.test(push.registry)) throw invalid()
  if (!isCredentialText(push.username, 512) || !isCredentialText(push.password, 4096)) {
    throw invalid()
  }
  if (push.repository !== `${teamId}/${containerName}`) {
    throw invalid('push repository does not match the claimed team and container')
  }
  if (push.tag !== `build-${buildId}`) throw invalid('push tag does not match the claimed build')

  const limits = validateBuildLimits(input.limits)

  const attempt = input.attempt
  if (!Number.isSafeInteger(attempt) || Number(attempt) < 1) throw invalid()
  if (!isIsoTimestamp(input.leaseExpiresAt)) throw invalid()
  const heartbeatIntervalMs = input.heartbeatIntervalMs
  if (
    !Number.isSafeInteger(heartbeatIntervalMs) ||
    Number(heartbeatIntervalMs) < 100 ||
    Number(heartbeatIntervalMs) > 60 * 60_000
  ) {
    throw invalid()
  }

  return {
    buildId,
    runnerId,
    status: 'PREPARING',
    deploymentId,
    teamId,
    projectId,
    environmentId,
    cellId,
    containerId,
    containerName,
    strategy,
    strategyVersion,
    templateId,
    cachePolicy: normalizeCachePolicy(input.cachePolicy),
    protectedOwners: normalizeProtectedOwners(input.protectedOwners),
    protectedOwnersAvailable: Array.isArray(input.protectedOwners),
    strategyPreference,
    overrides,
    context: {
      sha256: context.sha256,
      bytes: Number(context.bytes),
      expiresAt: String(context.expiresAt),
    },
    dockerfile,
    target,
    buildArgs,
    buildEnvironment,
    push: {
      registry: push.registry,
      username: push.username,
      password: push.password,
      repository: push.repository,
      tag: push.tag,
    },
    limits,
    attempt: Number(attempt),
    leaseExpiresAt: String(input.leaseExpiresAt),
    heartbeatIntervalMs: Number(heartbeatIntervalMs),
  }
}
