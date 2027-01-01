import { lookup as dnsLookup } from 'node:dns/promises'
import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { isIP } from 'node:net'
import { hostname, tmpdir } from 'node:os'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { BuildKitRawJsonProgressParser, formatBuildCacheSummaryLine } from 'openflare-build-cache'
import {
  conciseText,
  FileSystemSpaceWatcher,
  fileSystemSpaceExceeded,
  fileSystemSpaceUsageExceeded,
  hasControlCharacters,
  RunnerError,
  sampleFileSystemSpace,
  SpawnProcessRunner,
} from 'openflare-runner-core'
import { claimCacheEnabled, deriveCacheIdentityForClaim } from './cacheIdentity.mjs'
import {
  BUILD_CACHE_MEASURE_MAX_ENTRIES,
  buildCacheSlotContainerName,
  measureBuildCacheStateSize,
} from './cacheSlots.mjs'
import { RegistryClient } from './registryClient.mjs'
import {
  findImageSecretLeaks,
  redactedLeakReport,
  SECRET_LEAK_ERROR_CODE,
  SECRET_LEAK_MESSAGE,
  SECRET_SCAN_ERROR_CODE,
} from './secretLeak.mjs'
import {
  buildEgressRuleset,
  buildNetworkCreateArguments,
  buildNetworkHolderName,
  buildNetworkHolderRunArguments,
  buildNetworkInspectArguments,
  buildNetworkName,
  buildNetworkDisconnectArguments,
  buildNetworkEndpointsArguments,
  buildNetworkRemoveArguments,
  buildNetworkRulesExecArguments,
  buildNetworkVerifyExecArguments,
  isCloudMetadataAddress,
  isGloballyRoutableAddress,
  isLoopbackAddress,
  localRegistryAttachArguments,
  localRegistryInspectArguments,
  localRegistryListArguments,
  parseDnsServers,
  parseIpAddress,
  parseLocalRegistryInspect,
  parseNetworkGatewayAddresses,
  parseRegistryEndpoint,
  validateNetworkImage,
  verifyEgressRuleset,
} from './networkPolicy.mjs'

const IMAGE_NAME = /^[A-Za-z0-9._:/-]+$/

/** Emit the auto-mode runc fallback warning at most once per process. */
let runcFallbackWarningEmitted = false

/** Test-only reset for the process-wide runc fallback warning latch. */
export function resetBuildKitRuntimeWarningForTests() {
  runcFallbackWarningEmitted = false
}

/**
 * @typedef {import('./claim.mjs').BuildClaim} BuildClaim
 * @typedef {import('./executor.mjs').BuildExecutor} BuildExecutor
 * @typedef {import('./executor.mjs').BuildExecutorInput} BuildExecutorInput
 * @typedef {import('./executor.mjs').BuildSuccess} BuildSuccess
 * @typedef {import('openflare-runner-core').ProcessResult} ProcessResult
 */

/** Exact bytes accepted by plane_image_builds.effective_dockerfile. */
export const EFFECTIVE_DOCKERFILE_BYTES = 256 * 1024

/**
 * Hard per-build allocation ceiling for filesystem entries under a persistent
 * cache-state filesystem. It matches the runner's default retrospective cache
 * measurement bound: larger trees are already treated as unmeasurable and
 * unsafe to retain.
 */
export const BUILD_CACHE_FILESYSTEM_MAX_ENTRIES = BUILD_CACHE_MEASURE_MAX_ENTRIES

/**
 * The executor image and the client binary copied into the runner image are
 * the same immutable upstream release. Digest pinning is mandatory: a mutable
 * builder tag would let a registry-or-tag compromise change the sandbox.
 */
export const DEFAULT_BUILDKIT_IMAGE =
  'moby/buildkit:v0.35.1-rootless@sha256:7d02292556e66feea6d2d89b7ec143503b57e4f59a4efc6b7ece8547e4d3e5be'

export const BUILDKIT_USER = '1000:1000'
export const BUILDKIT_UID = 1000
export const BUILDKIT_GID = 1000
/**
 * In-daemon path of the persistent BuildKit state root. In cache mode this
 * is the one bind mount the daemon may receive (§7.1): the owner's own
 * state directory under the runner cache root, replacing the bounded
 * tmpfs scratch state used for cache-off builds.
 */
export const BUILDKIT_STATE_TARGET = '/home/user/.local/share/buildkit'
/**
 * In-daemon path of the optional first-party registry CA bundle. When the
 * operator configures `BUILD_RUNNER_REGISTRY_CA_FILE`, exactly this one
 * read-only file mount is added to the daemon (on top of the cache-state
 * mount in cache mode) and `SSL_CERT_FILE` points the daemon's TLS stack
 * at it, so a registry served with a private-CA certificate verifies.
 */
export const REGISTRY_CA_TARGET = '/etc/ssl/openflare/build-registry-ca.pem'
const REGISTRY_CA_FILE_MAX = 1024

/**
 * Validate an operator-supplied registry CA host path. The path becomes one
 * CSV-free bind-mount source in `docker run` argv, so commas and control
 * characters are refused; the file must be absolute because the host
 * daemon, not the runner container, resolves mount sources.
 *
 * @param {string} value
 * @returns {string}
 */
export function validateRegistryCaFile(value) {
  if (
    typeof value !== 'string' ||
    value.length === 0 ||
    value.length > REGISTRY_CA_FILE_MAX ||
    !isAbsolute(value) ||
    value.includes(',') ||
    hasControlCharacters(value)
  ) {
    throw new RunnerError(
      'BUILD_SANDBOX_INVALID',
      'registry CA file must be an absolute path without commas or control characters',
      { step: 'build' }
    )
  }
  return value
}

const CACHE_STORAGE_ID = /^[0-9a-f]{64}$/

const DIGEST = /^sha256:[0-9a-f]{64}$/
const NUMERIC_USER = /^([1-9][0-9]*):([1-9][0-9]*)$/
const SAFE_IMAGE = /^[A-Za-z0-9][A-Za-z0-9._/:@+-]{0,511}$/
/**
 * rawjson wraps every status tick and every log chunk (base64) in a JSON
 * envelope, so the raw capture is several times larger than the plain log
 * it reconstructs. The claim's output limit is enforced on the reconstructed
 * log; the raw capture only gets this bounded multiple of it.
 */
const RAWJSON_CAPTURE_FACTOR = 8
const LIMIT_OUTPUT =
  /no space left on device|disk quota exceeded|out of memory|oom[- ]killed|cannot allocate memory|resource temporarily unavailable|too many processes/i

/**
 * @typedef {object} BuildKitDaemonSpec
 * @property {string} containerName
 * @property {string} image
 * @property {'runsc' | null} runtime
 * @property {string} user
 * @property {string} networkName
 * @property {string[]} dnsServers
 * @property {string} buildId
 * @property {string} runnerId
 * @property {{ cpus: string, memory: string, pidsLimit: number, diskMb: number }} resources
 * @property {{ target: string, sizeMb: number, mode: string, uid?: number, gid?: number }[]} tmpfs
 * @property {{ type: 'bind', source: string, target: string, readOnly?: boolean }[]} mounts
 * @property {string | null} cacheRoot cache root when a state mount is bound
 * @property {string | null} cacheStateDir owner state directory when bound
 * @property {{ hostname: string, address: string }[]} addHosts registry name→address pins for the daemon
 * @property {{ source: string, target: string } | null} registryCa registry CA mount when configured
 * @property {Record<string, string>} env daemon environment (only SSL_CERT_FILE for the registry CA)
 */

/** @param {string} buildId */
export function buildKitContainerName(buildId) {
  return `ofbk-${buildId.slice(4)}`
}

/**
 * Network scope of a per-owner cache worker. Its build network and holder
 * live as long as the worker, so they are named after the slot container
 * (`ofbk-<hex>`) rather than any one build.
 *
 * @param {string} workerName
 * @returns {string} a build-id shaped scope accepted by the network helpers
 */
export function cacheSlotNetworkScope(workerName) {
  if (!/^ofbk-[0-9a-f]{24}$/.test(workerName)) {
    throw new RunnerError('BUILD_SANDBOX_INVALID', 'cache worker name is invalid', {
      step: 'build',
    })
  }
  return `bld_${workerName.slice(5)}`
}

/**
 * Parse a `<docker id>\t<build label>` listing. The Docker label filter
 * already restricts the result to this runner; the build label is retained so
 * an explicitly supplied active attempt can be spared.
 *
 * @param {string} stdout
 * @param {string} label human-readable resource kind for the error message
 * @returns {{ containerId: string, buildId: string }[]}
 */
function parseLabeledContainerList(stdout, label) {
  /** @type {{ containerId: string, buildId: string }[]} */
  const entries = []
  for (const line of stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)) {
    const separator = line.indexOf('\t')
    const containerId = separator === -1 ? line : line.slice(0, separator)
    const buildId = separator === -1 ? '' : line.slice(separator + 1).trim()
    if (!/^[0-9a-f]{12,64}$/.test(containerId)) {
      throw new RunnerError(
        'BUILD_INFRASTRUCTURE_FAILED',
        `Docker returned an invalid ${label} id during startup reconciliation`,
        { step: 'build' }
      )
    }
    if (buildId !== '' && !/^bld_[0-9a-f]{24}$/.test(buildId)) {
      throw new RunnerError(
        'BUILD_INFRASTRUCTURE_FAILED',
        `Docker returned an invalid ${label} build label during startup reconciliation`,
        { step: 'build' }
      )
    }
    entries.push({ containerId, buildId })
  }
  return entries
}

/**
 * Parse the startup daemon listing. The Docker filter already restricts the
 * result to this runner; the build label is retained only so an explicitly
 * supplied active attempt can be spared.
 *
 * @param {string} stdout
 * @returns {{ containerId: string, buildId: string }[]}
 */
export function parseBuildKitDaemonList(stdout) {
  return parseLabeledContainerList(stdout, 'BuildKit container')
}

/** @param {string} image */
export function validateBuildKitImage(image) {
  if (!SAFE_IMAGE.test(image) || !image.includes('@sha256:')) {
    throw new RunnerError(
      'BUILD_SANDBOX_INVALID',
      'BuildKit image must be an immutable digest-pinned rootless image reference',
      { step: 'build' }
    )
  }
  const digest = image.slice(image.indexOf('@sha256:') + 1)
  if (!DIGEST.test(digest)) {
    throw new RunnerError('BUILD_SANDBOX_INVALID', 'BuildKit image digest is invalid', {
      step: 'build',
    })
  }
  return image
}

/**
 * Construct the declarative boundary of the per-build BuildKit daemon. The
 * daemon deliberately has no bind mounts in cache-off mode: `buildctl`
 * streams the context, secret files and registry session from the trusted
 * runner side, so even the daemon cannot host-path escape through a mount.
 * Scratch space is bounded tmpfs and disappears with the one-build
 * container.
 *
 * In cache mode the daemon is the owner's reusable worker instead: its
 * state tmpfs is replaced by exactly one bind mount of the owner's state
 * directory (§4.2, §7.1), created by the cache slot manager from a hex
 * storage id under the configured cache root. Every other mount stays
 * forbidden, and `assertBuildKitDaemonSpecIsolated` rejects any other
 * shape.
 *
 * @param {{ claim: BuildClaim, image: string, runtime: 'runsc' | null, networkName: string, dnsServers: string[], cacheStateDir?: string | null, cacheRoot?: string | null, containerName?: string, registryEndpoint?: { hostname: string, port: number, addresses: string[] } | null, registryCaFile?: string | null }} input
 * @returns {BuildKitDaemonSpec}
 */
export function createBuildKitDaemonSpec(input) {
  const limits = input.claim.limits
  const cacheStateDir = input.cacheStateDir ?? null
  const registryEndpoint = input.registryEndpoint ?? null
  const registryCaFile =
    input.registryCaFile === undefined || input.registryCaFile === null
      ? null
      : validateRegistryCaFile(input.registryCaFile)
  /** @type {BuildKitDaemonSpec['tmpfs']} */
  const tmpfs = [
    { target: '/tmp', sizeMb: 64, mode: '1777' },
    {
      target: '/run/user/1000',
      sizeMb: 16,
      mode: '0700',
      uid: BUILDKIT_UID,
      gid: BUILDKIT_GID,
    },
    {
      target: '/home/user/.local/tmp',
      sizeMb: 256,
      mode: '0700',
      uid: BUILDKIT_UID,
      gid: BUILDKIT_GID,
    },
  ]
  if (cacheStateDir === null) {
    tmpfs.push({
      target: BUILDKIT_STATE_TARGET,
      sizeMb: limits.diskMb,
      mode: '0700',
      uid: BUILDKIT_UID,
      gid: BUILDKIT_GID,
    })
  }
  return {
    containerName: input.containerName ?? buildKitContainerName(input.claim.buildId),
    image: validateBuildKitImage(input.image),
    runtime: input.runtime,
    user: BUILDKIT_USER,
    networkName: input.networkName,
    dnsServers: input.dnsServers,
    buildId: input.claim.buildId,
    runnerId: input.claim.runnerId,
    resources: {
      cpus: limits.cpus,
      memory: limits.memory,
      pidsLimit: limits.pidsLimit,
      diskMb: limits.diskMb,
    },
    tmpfs,
    mounts: [
      ...(cacheStateDir === null
        ? []
        : [
            {
              type: /** @type {'bind'} */ ('bind'),
              source: cacheStateDir,
              target: BUILDKIT_STATE_TARGET,
            },
          ]),
      ...(registryCaFile === null
        ? []
        : [
            {
              type: /** @type {'bind'} */ ('bind'),
              source: registryCaFile,
              target: REGISTRY_CA_TARGET,
              readOnly: true,
            },
          ]),
    ],
    cacheRoot: input.cacheRoot ?? null,
    cacheStateDir,
    addHosts:
      registryEndpoint === null
        ? []
        : registryEndpoint.addresses.map((address) => ({
            hostname: registryEndpoint.hostname,
            address,
          })),
    registryCa:
      registryCaFile === null ? null : { source: registryCaFile, target: REGISTRY_CA_TARGET },
    env: registryCaFile === null ? {} : { SSL_CERT_FILE: REGISTRY_CA_TARGET },
  }
}

/**
 * Fail closed if the sandbox shape regresses. Cache-off daemons receive no
 * mounts at all: the executor streams inputs through the BuildKit session
 * instead. A cache-mode daemon may bind its owner's state directory
 * directly under `<cacheRoot>/state/<storage-id>`. The only other mount
 * ever allowed is the read-only registry CA bundle at its fixed target,
 * and only when the spec declares it, so a host path can never enter
 * through a mount option.
 *
 * @param {BuildKitDaemonSpec & { mounts?: unknown[], env?: Record<string, string> }} spec
 */
export function assertBuildKitDaemonSpecIsolated(spec) {
  /** @type {(message: string) => never} */
  const fail = (message) => {
    throw new RunnerError('BUILD_SANDBOX_INVALID', message, { step: 'build' })
  }
  if (!NUMERIC_USER.test(spec.user)) fail('BuildKit daemon must use a numeric non-root uid:gid')
  if (!/^ofbn-[0-9a-f]{24}$/.test(spec.networkName)) {
    fail('BuildKit daemon must use the runner-owned build network')
  }
  if (!Array.isArray(spec.dnsServers) || spec.dnsServers.length === 0) {
    fail('BuildKit daemon must receive public resolvers')
  }
  const mounts = Array.isArray(spec.mounts) ? spec.mounts : []
  const rejectMounts = () =>
    fail(
      'BuildKit daemon must not receive host mounts other than its cache state directory and registry CA file'
    )
  if (mounts.length > 2) rejectMounts()
  /** @type {Set<unknown>} */
  const mountTargets = new Set()
  let cacheMountSeen = false
  let registryCaMountSeen = false
  for (const rawMount of mounts) {
    const mount = /** @type {Record<string, unknown>} */ (rawMount)
    if (
      mount === null ||
      typeof mount !== 'object' ||
      mount.type !== 'bind' ||
      typeof mount.source !== 'string' ||
      !isAbsolute(mount.source) ||
      mount.source.includes(',') ||
      mountTargets.has(mount.target)
    ) {
      rejectMounts()
    }
    mountTargets.add(mount.target)
    const source = /** @type {string} */ (mount.source)
    if (mount.target === BUILDKIT_STATE_TARGET) {
      if (mount.readOnly === true) rejectMounts()
      if (
        typeof spec.cacheRoot !== 'string' ||
        spec.cacheRoot.length === 0 ||
        spec.cacheStateDir !== source ||
        dirname(resolve(source)) !== resolve(spec.cacheRoot, 'state') ||
        !CACHE_STORAGE_ID.test(source.split('/').pop() ?? '')
      ) {
        rejectMounts()
      }
      if (spec.tmpfs.some((entry) => entry.target === BUILDKIT_STATE_TARGET)) {
        fail('BuildKit daemon cache state mount conflicts with its tmpfs state directory')
      }
      cacheMountSeen = true
    } else if (mount.target === REGISTRY_CA_TARGET) {
      if (
        mount.readOnly !== true ||
        spec.registryCa?.source !== source ||
        spec.registryCa?.target !== REGISTRY_CA_TARGET ||
        spec.env?.SSL_CERT_FILE !== REGISTRY_CA_TARGET
      ) {
        rejectMounts()
      }
      registryCaMountSeen = true
    } else {
      rejectMounts()
    }
  }
  if (spec.cacheStateDir && !cacheMountSeen) {
    fail('BuildKit daemon cache state directory is not bound as a mount')
  }
  if (spec.registryCa && !registryCaMountSeen) {
    fail('BuildKit daemon registry CA file is not bound as a read-only mount')
  }
  if (!spec.registryCa && spec.env?.SSL_CERT_FILE !== undefined) {
    fail('BuildKit daemon SSL_CERT_FILE requires the registry CA mount')
  }
  if (spec.addHosts !== undefined) {
    if (!Array.isArray(spec.addHosts)) fail('BuildKit daemon registry add-host entries are invalid')
    for (const entry of spec.addHosts) {
      if (
        !/^[a-z0-9][a-z0-9.-]{0,251}$/i.test(entry.hostname ?? '') ||
        parseIpAddress(entry.address ?? '') === null
      ) {
        fail('BuildKit daemon registry add-host entries are invalid')
      }
    }
  }
  if (spec.env) {
    for (const [key, value] of Object.entries(spec.env)) {
      if (/(TOKEN|SECRET|PASSWORD|CREDENTIAL|PRIVATE_KEY|ACCESS_?KEY|_KEY|PLANE)/i.test(key)) {
        fail('BuildKit daemon environment contains a credential-shaped key')
      }
      if (
        /github_pat_|gh[pousr]_[A-Za-z0-9]{20,}|eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\./.test(value)
      ) {
        fail('BuildKit daemon environment contains credential-shaped material')
      }
    }
  }
  validateBuildKitImage(spec.image)
  if (!Number.isSafeInteger(spec.resources.pidsLimit) || spec.resources.pidsLimit < 1) {
    fail('BuildKit daemon pid limit is invalid')
  }
  if (!Number.isSafeInteger(spec.resources.diskMb) || spec.resources.diskMb < 1) {
    fail('BuildKit daemon scratch limit is invalid')
  }
}

/**
 * Docker CLI argv for the one-build rootless daemon. `no-new-privileges` is
 * deliberately absent: rootlesskit uses the setuid newuidmap/newgidmap helpers
 * to establish the unprivileged subordinate uid map. Those helpers cannot even
 * exec when the bounding set is empty, so CAP_SETUID/CAP_SETGID — both part of
 * Docker's default capability set — are added back after dropping everything.
 * They serve the sandbox mechanism itself: the subordinate uid map is what
 * keeps every build step unprivileged on the host. All other capabilities,
 * including powerful ones such as SYS_ADMIN or NET_ADMIN the default set does
 * not grant either, stay dropped.
 *
 * @param {BuildKitDaemonSpec} spec
 * @returns {string[]}
 */
export function buildKitDaemonRunArguments(spec) {
  assertBuildKitDaemonSpecIsolated(spec)
  const args = [
    'run',
    '--detach',
    `--name=${spec.containerName}`,
    '--label',
    'openflare.component=image-buildkit',
    '--label',
    `openflare.build=${spec.buildId}`,
    '--label',
    `openflare.runner=${spec.runnerId}`,
    ...(spec.runtime === 'runsc' ? ['--runtime=runsc'] : []),
    `--network=${spec.networkName}`,
    ...spec.dnsServers.map((server) => `--dns=${server}`),
    ...(spec.addHosts ?? []).map((entry) => `--add-host=${entry.hostname}:${entry.address}`),
    ...Object.entries(spec.env ?? {})
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([key, value]) => `--env=${key}=${value}`),
    `--user=${spec.user}`,
    '--read-only',
    '--cap-drop=ALL',
    '--cap-add=SETUID',
    '--cap-add=SETGID',
    // rootlesskit creates a user namespace, which the engine's default
    // seccomp profile refuses without CAP_SYS_ADMIN, so both runtimes run the
    // daemon without that profile. Under runsc the profile would only filter
    // syscalls inside the gVisor sandbox: the host kernel keeps gVisor's own
    // filter, and AppArmor and the masked /proc paths stay in place. runc
    // additionally needs the AppArmor and /proc relaxations for rootlesskit and
    // the per-step /proc mounts.
    ...(spec.runtime === 'runsc'
      ? ['--security-opt=seccomp=unconfined']
      : [
          '--security-opt=seccomp=unconfined',
          '--security-opt=apparmor=unconfined',
          '--security-opt=systempaths=unconfined',
        ]),
    `--pids-limit=${spec.resources.pidsLimit}`,
    `--memory=${spec.resources.memory}`,
    `--cpus=${spec.resources.cpus}`,
    '--log-driver=json-file',
    '--log-opt=max-size=2m',
    '--log-opt=max-file=1',
    '--stop-timeout=5',
  ]
  for (const mount of spec.tmpfs) {
    // Docker mounts --tmpfs noexec unless told otherwise, so the flag is
    // always explicit. Only the cache-off state directory is executable:
    // BuildKit unpacks image layers there, and when the daemon cannot mount
    // overlayfs (rootless under runsc) the native snapshotter runs each RUN
    // step straight from that directory, which a noexec mount refuses with
    // `exec /bin/sh: permission denied`. Scratch tmpfs stays noexec.
    const exec = mount.target === BUILDKIT_STATE_TARGET ? 'exec' : 'noexec'
    args.push(
      `--tmpfs=${mount.target}:rw,${exec},nosuid,nodev,size=${mount.sizeMb}m,mode=${mount.mode}` +
        (mount.uid === undefined ? '' : `,uid=${mount.uid},gid=${mount.gid}`)
    )
  }
  for (const mount of spec.mounts) {
    // `assertBuildKitDaemonSpecIsolated` has already proven the source is a
    // hex storage directory under the cache root (or the fixed registry CA
    // file) with no CSV characters.
    args.push(
      `--mount=type=bind,src=${mount.source},dst=${mount.target}` +
        (mount.readOnly === true ? ',readonly' : '')
    )
  }
  args.push(spec.image)
  return args
}

const BUILDCTL_ERROR_LINE = /^(?:#\d+\s+)?error\b/i
const BUILDCTL_TAIL_CHARS = 400

/**
 * buildctl prints its step progress first and the reason for a failure last,
 * on a trailing `error:` line (or a step's `#N ERROR:` line). A summary cut
 * from the start of the output would only ever show the first progress
 * steps, so keep everything from the last error line on, or the output's
 * tail when there is none.
 *
 * @param {string} output redacted buildctl output
 * @returns {string}
 */
export function buildctlFailureReason(output) {
  const lines = output.split(/\r?\n/)
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    if (BUILDCTL_ERROR_LINE.test(lines[index].trim())) {
      return lines.slice(index).join('\n')
    }
  }
  const text = output.trim()
  return text.length <= BUILDCTL_TAIL_CHARS ? text : text.slice(-BUILDCTL_TAIL_CHARS)
}

/**
 * Parse and validate the image config. A digest alone does not prove the
 * image is the rootless BuildKit variant, so startup fails closed unless the
 * daemon identity and entrypoint are both rootless.
 *
 * @param {string} stdout docker image inspect output
 * @returns {{ user: string, entrypoint: string[] }}
 */
export function parseRootlessImageConfig(stdout) {
  /** @type {unknown} */
  let decoded
  try {
    decoded = JSON.parse(stdout.trim())
  } catch {
    throw new RunnerError('BUILD_SANDBOX_INVALID', 'BuildKit image inspect output is invalid', {
      step: 'build',
    })
  }
  if (decoded === null || typeof decoded !== 'object' || Array.isArray(decoded)) {
    throw new RunnerError('BUILD_SANDBOX_INVALID', 'BuildKit image config has an invalid shape', {
      step: 'build',
    })
  }
  const config = /** @type {Record<string, unknown>} */ (decoded)
  const user = config.User
  const entrypoint = config.Entrypoint
  if (typeof user !== 'string' || !NUMERIC_USER.test(user)) {
    throw new RunnerError(
      'BUILD_SANDBOX_INVALID',
      'BuildKit image does not use a numeric non-root user',
      { step: 'build' }
    )
  }
  if (
    !Array.isArray(entrypoint) ||
    entrypoint.length < 2 ||
    typeof entrypoint[0] !== 'string' ||
    typeof entrypoint[1] !== 'string' ||
    !entrypoint[0].endsWith('rootlesskit') ||
    !entrypoint[1].endsWith('buildkitd')
  ) {
    throw new RunnerError(
      'BUILD_SANDBOX_INVALID',
      'BuildKit image entrypoint is not rootlesskit buildkitd',
      { step: 'build' }
    )
  }
  return { user, entrypoint: /** @type {string[]} */ (entrypoint) }
}

/**
 * @param {string} stdout docker info runtimes JSON
 * @returns {boolean}
 */
export function hasRunscRuntime(stdout) {
  try {
    const decoded = JSON.parse(stdout.trim())
    return (
      decoded !== null &&
      typeof decoded === 'object' &&
      !Array.isArray(decoded) &&
      Object.prototype.hasOwnProperty.call(decoded, 'runsc')
    )
  } catch {
    return false
  }
}

/** @param {string} path @param {string} name */
function validateWorkspacePath(path, name) {
  if (!isAbsolute(path) || path.includes('\0') || path.includes(',')) {
    throw new RunnerError('BUILD_INPUT_INVALID', `${name} is not a safe absolute workspace path`, {
      step: 'build',
    })
  }
}

/**
 * Write the build environment outside the context. Every entry travels through
 * the same protected channel — matching the git-runner executor, where the
 * `secret` flag controls redaction rather than delivery — because BuildKit has
 * no other value channel that stays out of image metadata. Names are already
 * constrained to shell-variable-shaped identifiers by claim validation, so
 * they cannot escape this directory; the file mode is enforced after writing
 * as well as at creation.
 *
 * @param {string} directory
 * @param {import('./claim.mjs').BuildVariable[]} variables
 * @returns {Promise<{ id: string, path: string }[]>}
 */
export async function writeBuildSecretFiles(directory, variables) {
  await mkdir(directory, { recursive: true, mode: 0o700 })
  await chmod(directory, 0o700)
  /** @type {{ id: string, path: string }[]} */
  const files = []
  for (const variable of [...variables].sort((a, b) => a.name.localeCompare(b.name))) {
    const path = join(directory, variable.name)
    await writeFile(path, variable.value, { mode: 0o600 })
    await chmod(path, 0o600)
    files.push({ id: variable.name, path })
  }
  return files
}

/**
 * Read the exact Dockerfile bytes that will be handed to BuildKit. The plane
 * stores at most 256 KiB; an oversized file is a limit failure rather than a
 * truncated reproducibility record. `stat` follows a symlinked Dockerfile:
 * the context extractor already guarantees every link stays inside the
 * extraction root, and BuildKit itself builds from the link target.
 *
 * @param {string} repoDir
 * @param {string} dockerfile
 * @returns {Promise<string>}
 */
export async function readEffectiveDockerfile(repoDir, dockerfile) {
  const path = join(repoDir, dockerfile)
  /** @type {Awaited<ReturnType<typeof stat>>} */
  let info
  try {
    info = await stat(path)
  } catch (cause) {
    throw new RunnerError('BUILD_INPUT_INVALID', 'Dockerfile is missing or unreadable', {
      cause,
      step: 'build',
    })
  }
  if (!info.isFile()) {
    throw new RunnerError('BUILD_INPUT_INVALID', 'Dockerfile must be a regular file', {
      step: 'build',
    })
  }
  if (info.size > EFFECTIVE_DOCKERFILE_BYTES) {
    throw new RunnerError(
      'BUILD_LIMIT_EXCEEDED',
      'effective Dockerfile exceeds the 256 KiB limit',
      {
        step: 'build',
        metadata: { dockerfileBytes: info.size, limitBytes: EFFECTIVE_DOCKERFILE_BYTES },
      }
    )
  }

  let bytes
  try {
    bytes = await readFile(path)
  } catch (cause) {
    throw new RunnerError('BUILD_INPUT_INVALID', 'Dockerfile is missing or unreadable', {
      cause,
      step: 'build',
    })
  }
  if (bytes.byteLength > EFFECTIVE_DOCKERFILE_BYTES) {
    throw new RunnerError(
      'BUILD_LIMIT_EXCEEDED',
      'effective Dockerfile exceeds the 256 KiB limit',
      {
        step: 'build',
        metadata: { dockerfileBytes: bytes.byteLength, limitBytes: EFFECTIVE_DOCKERFILE_BYTES },
      }
    )
  }
  const text = bytes.toString('utf8')
  if (!Buffer.from(text, 'utf8').equals(bytes)) {
    throw new RunnerError('BUILD_INPUT_INVALID', 'Dockerfile must be valid UTF-8', {
      step: 'build',
    })
  }
  return text
}

/**
 * Exact buildctl argv. Inputs are discrete argv entries and never shell
 * fragments. Build args are public; secrets are represented only by their
 * outside-context file paths. The first solve omits `--output` entirely —
 * buildctl then executes every build stage and keeps the result only in the
 * daemon cache. The second uses the same clean per-build daemon cache and is
 * the sole push invocation, which lets the runner report BUILDING and PUSHING
 * at the real boundary.
 *
 * @param {{
 *   claim: BuildClaim,
 *   repoDir: string,
 *   dockerfileDir?: string,
 *   dockerfilePath?: string,
 *   containerName: string,
 *   secretFiles: { id: string, path: string }[],
 *   metadataFile: string | null,
 *   output: 'cacheonly' | 'image',
 *   progress?: 'plain' | 'rawjson',
 * }} input
 * @returns {string[]}
 */
export function buildctlBuildArguments(input) {
  const { claim } = input
  const dockerfileDir = input.dockerfileDir ?? input.repoDir
  const dockerfilePath = input.dockerfilePath ?? claim.dockerfile
  const imageName = `${claim.push.registry}/${claim.push.repository}:${claim.push.tag}`
  // The image name is embedded in a CSV exporter attribute; a comma, quote or
  // `=` would add or rewrite exporter options.
  if (!IMAGE_NAME.test(imageName)) {
    throw new RunnerError('PLANE_JOB_INVALID', 'push image name has unsupported characters', {
      step: 'build',
    })
  }
  const args = [
    '--addr',
    `docker-container://${input.containerName}`,
    '--timeout',
    '10',
    '--wait',
    'build',
    '--progress',
    input.progress ?? 'plain',
    '--frontend',
    'dockerfile.v0',
    '--local',
    `context=${input.repoDir}`,
    '--local',
    `dockerfile=${dockerfileDir}`,
    '--opt',
    `filename=${dockerfilePath}`,
  ]
  if (claim.target !== null) args.push('--opt', `target=${claim.target}`)
  for (const [name, value] of Object.entries(claim.buildArgs).sort(([a], [b]) =>
    a.localeCompare(b)
  )) {
    args.push('--opt', `build-arg:${name}=${value}`)
  }
  for (const secret of input.secretFiles) {
    args.push('--secret', `id=${secret.id},src=${secret.path}`)
  }
  if (input.metadataFile !== null) args.push('--metadata-file', input.metadataFile)
  if (input.output === 'image') {
    args.push('--output', `type=image,name=${imageName},push=true`)
  }
  return args
}

/**
 * @param {string} metadataText
 * @param {string} expectedImageName
 * @returns {string}
 */
export function parseBuildMetadataDigest(metadataText, expectedImageName) {
  /** @type {unknown} */
  let decoded
  try {
    decoded = JSON.parse(metadataText)
  } catch {
    throw new RunnerError('BUILD_RESULT_INVALID', 'BuildKit metadata is not valid JSON', {
      step: 'push',
    })
  }
  if (decoded === null || typeof decoded !== 'object' || Array.isArray(decoded)) {
    throw new RunnerError('BUILD_RESULT_INVALID', 'BuildKit metadata has an invalid shape', {
      step: 'push',
    })
  }
  const metadata = /** @type {Record<string, unknown>} */ (decoded)
  const digest = metadata['containerimage.digest']
  if (typeof digest !== 'string' || !DIGEST.test(digest)) {
    throw new RunnerError('BUILD_RESULT_INVALID', 'BuildKit did not report a sha256 image digest', {
      step: 'push',
    })
  }
  const imageName = metadata['image.name']
  if (typeof imageName === 'string' && imageName !== expectedImageName) {
    throw new RunnerError('BUILD_RESULT_INVALID', 'BuildKit pushed an unexpected image name', {
      step: 'push',
    })
  }
  return digest
}

/**
 * Allowlisted host environment for docker/buildctl. DOCKER_CONFIG is a fresh
 * per-build directory containing only this build's registry credential; the
 * plane token, runner environment and unrelated Docker credentials are never
 * inherited. `extraEnv` is the one deliberate addition: buildctl is also the
 * OAuth token client for the push, so when the operator configured a
 * registry CA file the caller pins `SSL_CERT_FILE` to the runner-side path
 * (the daemon receives the same bundle through its read-only mount).
 *
 * @param {Record<string, string | undefined>} env
 * @param {string | null} dockerConfigDir
 * @param {Record<string, string>} [extraEnv]
 * @returns {Record<string, string>}
 */
export function buildkitClientEnvironment(env, dockerConfigDir, extraEnv = {}) {
  /** @type {Record<string, string>} */
  const clean = {
    PATH: env.PATH ?? '/usr/local/bin:/usr/bin:/bin',
  }
  if (dockerConfigDir !== null) clean.DOCKER_CONFIG = dockerConfigDir
  for (const key of [
    'HOME',
    'DOCKER_HOST',
    'DOCKER_CERT_PATH',
    'DOCKER_TLS_VERIFY',
    'DOCKER_API_VERSION',
    'XDG_RUNTIME_DIR',
  ]) {
    const value = env[key]
    if (value !== undefined) clean[key] = value
  }
  return { ...clean, ...extraEnv }
}

/**
 * Real rootless BuildKit executor. Docker is used only as the container
 * control plane on the trusted runner side. Neither the Docker socket nor any
 * host path is mounted into the BuildKit container; `buildctl` reaches the
 * daemon through Docker's `docker-container://` stdio connection helper.
 *
 * @implements {BuildExecutor}
 */
export class BuildKitExecutor {
  /**
   * @param {{
   *   processRunner?: { run(command: string, args: readonly string[], options?: object): Promise<ProcessResult> },
   *   dockerBinary?: string,
   *   buildctlBinary?: string,
   *   image?: string,
   *   runtime?: 'runsc' | 'auto' | 'runc' | null,
   *   hostEnv?: Record<string, string | undefined>,
   *   networkImage?: string | null,
   *   dnsServers?: string[],
   *   denyCidrs?: string[],
   *   registryCaFile?: string | null,
   *   resolveHost?: (hostname: string) => Promise<string[]>,
   *   redactor?: { redact(input: unknown): string, containsRegisteredSecret?(input: unknown): boolean },
   *   registryClient?: import('./registryClient.mjs').RegistryClientPort,
   *   clock?: () => number,
   *   cacheSlots?: import('./cacheSlots.mjs').BuildCacheSlotManager | null,
   *   runnerCacheKey?: Uint8Array | null,
   *   cacheAdmission?: { admitNewWrites(): boolean } | null,
   *   cacheMetrics?: import('openflare-build-cache').BuildCacheMetrics | null,
   *   sampleFilesystemSpace?: typeof sampleFileSystemSpace,
   *   filesystemMonitorIntervalMs?: number,
   *   logger?: { info(message: string): void, warn(message: string): void, error(message: string): void },
   * }} [options]
   */
  constructor(options = {}) {
    this.processRunner = options.processRunner ?? new SpawnProcessRunner()
    this.dockerBinary = options.dockerBinary ?? 'docker'
    this.buildctlBinary = options.buildctlBinary ?? 'buildctl'
    this.image = validateBuildKitImage(options.image ?? DEFAULT_BUILDKIT_IMAGE)
    const runtime =
      options.runtime === undefined ? 'auto' : options.runtime === null ? 'runc' : options.runtime
    if (runtime !== 'runsc' && runtime !== 'auto' && runtime !== 'runc') {
      throw new Error('BuildKitExecutor runtime must be "runsc", "auto" or "runc"')
    }
    this.runtime = runtime
    this.hostEnv = options.hostEnv
    this.redactor = options.redactor
    this.registryClient = options.registryClient ?? new RegistryClient()
    this.clock = options.clock ?? (() => Date.now())
    this.cacheSlots = options.cacheSlots ?? null
    this.runnerCacheKey = options.runnerCacheKey ?? null
    this.cacheAdmission = options.cacheAdmission ?? null
    this.cacheMetrics = options.cacheMetrics ?? null
    this.sampleFilesystemSpace = options.sampleFilesystemSpace ?? sampleFileSystemSpace
    this.filesystemMonitorIntervalMs = options.filesystemMonitorIntervalMs
    this.logger = options.logger ?? { info: () => {}, warn: () => {}, error: () => {} }
    if (this.cacheSlots !== null && this.runnerCacheKey === null) {
      throw new Error('BuildKitExecutor cache slots require the runner cache key')
    }
    this.networkImage =
      options.networkImage === undefined || options.networkImage === null
        ? null
        : validateNetworkImage(options.networkImage)
    this.dnsServers = parseDnsServers(options.dnsServers)
    this.denyCidrs = options.denyCidrs ?? []
    this.registryCaFile =
      options.registryCaFile === undefined || options.registryCaFile === null
        ? null
        : validateRegistryCaFile(options.registryCaFile)
    this.resolveHost =
      options.resolveHost ??
      (async (hostname) =>
        (await dnsLookup(hostname, { all: true, verbatim: true })).map((entry) => entry.address))
  }

  /**
   * Resolve the claim's push registry from the runner's own network
   * perspective (the runner sits on the plane<->registry network, so an
   * in-network registry alias resolves there) and pin the answers for the
   * daemon: one `--add-host` entry per address plus one narrow egress
   * allow rule per address on the registry port. Resolution runs here,
   * before any daemon starts, and every failure is a closed
   * `BUILD_NETWORK_POLICY_FAILED` — a build that cannot prove where its
   * registry is must not run unfiltered instead.
   *
   * @param {BuildClaim} claim
   * @returns {Promise<{ hostname: string, port: number, addresses: string[] }>}
   */
  async registryAccessForClaim(claim) {
    const endpoint = parseRegistryEndpoint(claim.push.registry)
    /** @type {string[]} */
    let addresses
    if (isIP(endpoint.hostname)) {
      addresses = [endpoint.hostname]
    } else {
      try {
        addresses = await this.resolveHost(endpoint.hostname)
      } catch (cause) {
        throw new RunnerError(
          'BUILD_NETWORK_POLICY_FAILED',
          `push registry host ${endpoint.hostname} could not be resolved`,
          { step: 'build', cause }
        )
      }
    }
    /** @param {string} message */
    const failure = (message) =>
      new RunnerError('BUILD_NETWORK_POLICY_FAILED', message, { step: 'build' })
    if (!Array.isArray(addresses) || addresses.length === 0 || addresses.length > 16) {
      throw failure(`push registry host ${endpoint.hostname} did not resolve to an address`)
    }
    /** @type {string[]} */
    const unique = []
    for (const address of addresses) {
      if (parseIpAddress(address ?? '') === null) {
        throw failure(`push registry host ${endpoint.hostname} resolved to an invalid address`)
      }
      if (isCloudMetadataAddress(address)) {
        throw failure(`push registry host ${endpoint.hostname} resolved to a metadata address`)
      }
      if (isLoopbackAddress(address)) {
        throw failure(`push registry host ${endpoint.hostname} resolved to a loopback address`)
      }
      if (!unique.includes(address)) unique.push(address)
    }
    return { hostname: endpoint.hostname, port: endpoint.port, addresses: unique }
  }

  /**
   * The cache identity for one claim, or null when this build runs uncached
   * (no slot manager configured, the claim policy is `off`, or the owner
   * tuple is incomplete). Derivation failures are real claim defects and
   * fail the build instead of silently widening or narrowing the cache.
   *
   * @param {BuildClaim} claim
   * @returns {import('./cacheIdentity.mjs').DerivedCacheIdentity | null}
   */
  cacheIdentityForClaim(claim) {
    if (this.cacheSlots === null || this.runnerCacheKey === null) return null
    if (!claimCacheEnabled(claim)) return null
    return deriveCacheIdentityForClaim(claim, this.runnerCacheKey, this.image)
  }

  /**
   * Filesystem floors for one cache-enabled build. `diskMb` is the claim's
   * per-build scratch budget. The same size is also enforced as allocation
   * since the fixed pre-build baseline. Those filesystem-wide counters charge
   * blocks held through unlinked open files, unlike a directory walk. They are
   * conservative rather than perfect attribution: unrelated writes can fail the
   * build closed, while the absolute floor still bounds host impact when
   * unrelated frees move the counters in the other direction.
   *
   * @param {BuildClaim} claim
   * @returns {import('openflare-runner-core').FileSystemSpaceLimits}
   */
  cacheFilesystemLimits(claim) {
    return {
      minFreeBytes: claim.limits.diskMb * 1024 * 1024,
      minFreeInodes: BUILD_CACHE_FILESYSTEM_MAX_ENTRIES,
    }
  }

  /**
   * @param {BuildClaim} claim
   * @returns {import('openflare-runner-core').FileSystemSpaceUsageLimits}
   */
  cacheFilesystemUsageLimits(claim) {
    return {
      maxBytes: claim.limits.diskMb * 1024 * 1024,
      maxEntries: BUILD_CACHE_FILESYSTEM_MAX_ENTRIES,
    }
  }

  /**
   * @param {import('openflare-runner-core').FileSystemSpace} space
   * @param {BuildClaim} claim
   * @param {import('openflare-runner-core').FileSystemSpaceUsageTracker | null} usageTracker
   * @returns {import('openflare-runner-core').FileSystemSpaceDimension | null}
   */
  cacheFilesystemBreach(space, claim, usageTracker) {
    if (usageTracker !== null) {
      const usageBreach = fileSystemSpaceUsageExceeded(
        usageTracker.observe(space),
        this.cacheFilesystemUsageLimits(claim)
      )
      if (usageBreach !== null) return usageBreach
    }
    return fileSystemSpaceExceeded(space, this.cacheFilesystemLimits(claim))
  }

  /**
   * @param {import('openflare-runner-core').FileSystemSpaceDimension} dimension
   * @param {BuildClaim} claim
   * @returns {RunnerError}
   */
  cacheFilesystemFailure(dimension, claim) {
    const filesystemDimension =
      dimension === 'filesystem-bytes' || dimension === 'filesystem-entries'
    const floors = this.cacheFilesystemLimits(claim)
    const usageLimits = this.cacheFilesystemUsageLimits(claim)
    return new RunnerError(
      'BUILD_LIMIT_EXCEEDED',
      filesystemDimension
        ? `build cache exceeded its filesystem-accounted ${dimension === 'filesystem-entries' ? 'entry' : 'byte'} budget; the build was stopped before it could fill the runner filesystem`
        : 'build cache exhausted the runner filesystem safety margin; the build was stopped before it could fill the runner filesystem',
      {
        step: 'build',
        metadata: {
          cacheFilesystemBudget: {
            dimension,
            minFreeBytes: floors.minFreeBytes,
            minFreeInodes: floors.minFreeInodes,
            maxAllocatedBytes: usageLimits.maxBytes,
            maxAllocatedEntries: usageLimits.maxEntries,
          },
        },
      }
    )
  }

  /**
   * Measure cache filesystem headroom as part of the enforcement boundary.
   * Unsupported or unreadable counters fail closed rather than silently
   * re-enabling the directory-accounting blind spot.
   *
   * @param {string} stateDir
   * @returns {Promise<import('openflare-runner-core').FileSystemSpace>}
   */
  async measureCacheFilesystemSpace(stateDir) {
    try {
      return await this.sampleFilesystemSpace([stateDir])
    } catch (cause) {
      throw new RunnerError(
        'BUILD_INFRASTRUCTURE_FAILED',
        'build cache filesystem usage could not be measured',
        { cause, step: 'build' }
      )
    }
  }

  /**
   * @param {string} stateDir
   * @param {BuildClaim} claim
   * @param {import('openflare-runner-core').FileSystemSpaceUsageTracker | null} [usageTracker]
   * @returns {Promise<import('openflare-runner-core').FileSystemSpace>}
   */
  async assertCacheFilesystemSpace(stateDir, claim, usageTracker = null) {
    const space = await this.measureCacheFilesystemSpace(stateDir)
    /** @type {import('openflare-runner-core').FileSystemSpaceDimension | null} */
    let breach
    try {
      breach = this.cacheFilesystemBreach(space, claim, usageTracker)
    } catch (cause) {
      throw new RunnerError(
        'BUILD_INFRASTRUCTURE_FAILED',
        'build cache filesystem usage could not be measured',
        { cause, step: 'build' }
      )
    }
    if (breach !== null) throw this.cacheFilesystemFailure(breach, claim)
    return space
  }

  /**
   * Stop a cache worker for a safety breach. Removal is idempotent, so one
   * immediate retry covers a partially removed worker or a transient Docker
   * client failure; a repeated failure is surfaced instead of being treated
   * as successful enforcement.
   *
   * @param {import('./cacheSlots.mjs').BuildCacheSlotHandle} slotHandle
   * @returns {Promise<void>}
   */
  async stopCacheWorkerForEnforcement(slotHandle) {
    if (this.cacheSlots === null) return
    /** @type {unknown} */
    let lastError = null
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        await this.cacheSlots.stopWorkerForBuild(slotHandle)
        return
      } catch (error) {
        lastError = error
      }
    }
    throw lastError
  }

  /**
   * A terminal sample can be the first sample that observes a breach. The
   * long-lived worker is the writer boundary in cache mode, so it is stopped
   * whenever enforcement fails instead of being left active without a
   * watcher.
   *
   * @param {import('./cacheSlots.mjs').BuildCacheSlotHandle} slotHandle
   * @param {BuildClaim} claim
   * @param {import('openflare-runner-core').FileSystemSpaceUsageTracker | null} [usageTracker]
   * @returns {Promise<import('openflare-runner-core').FileSystemSpace>}
   */
  async enforceCacheFilesystemSpace(slotHandle, claim, usageTracker = null) {
    try {
      return await this.assertCacheFilesystemSpace(slotHandle.stateDir, claim, usageTracker)
    } catch (error) {
      if (this.cacheSlots !== null) {
        try {
          await this.stopCacheWorkerForEnforcement(slotHandle)
        } catch (stopError) {
          if (stopError instanceof RunnerError) throw stopError
          throw new RunnerError(
            'BUILD_INFRASTRUCTURE_FAILED',
            'build cache writer could not be stopped after filesystem enforcement',
            { cause: stopError, step: 'build' }
          )
        }
      }
      throw error
    }
  }

  /**
   * Poll cache filesystem headroom while tenant-controlled build steps can
   * write through the owner's state mount. A breach stops the worker through
   * the slot manager (preserving the state directory), which closes the open
   * files that made the allocation invisible to a directory walk.
   *
   * @param {import('./cacheSlots.mjs').BuildCacheSlotHandle} slotHandle
   * @param {BuildClaim} claim
   * @param {import('openflare-runner-core').FileSystemSpace} baseline
   * @returns {FileSystemSpaceWatcher}
   */
  startCacheFilesystemWatcher(slotHandle, claim, baseline) {
    return new FileSystemSpaceWatcher({
      roots: [slotHandle.stateDir],
      limits: this.cacheFilesystemLimits(claim),
      baseline,
      usageLimits: this.cacheFilesystemUsageLimits(claim),
      intervalMs: this.filesystemMonitorIntervalMs,
      sample: this.sampleFilesystemSpace,
      onExceeded: async () => {
        if (this.cacheSlots !== null) await this.stopCacheWorkerForEnforcement(slotHandle)
      },
    }).start()
  }

  /**
   * @param {{ breach: import('openflare-runner-core').FileSystemSpaceDimension | null, measurementError: unknown, actionError?: unknown }} watch
   * @param {BuildClaim} claim
   * @returns {RunnerError | null}
   */
  cacheFilesystemWatchFailure(watch, claim) {
    if (watch.actionError !== null && watch.actionError !== undefined) {
      return new RunnerError(
        'BUILD_INFRASTRUCTURE_FAILED',
        'build cache writer could not be stopped after filesystem enforcement',
        { cause: watch.actionError, step: 'build' }
      )
    }
    if (watch.measurementError !== null && watch.measurementError !== undefined) {
      return new RunnerError(
        'BUILD_INFRASTRUCTURE_FAILED',
        'build cache filesystem usage could not be measured',
        { cause: watch.measurementError, step: 'build' }
      )
    }
    if (watch.breach !== null) return this.cacheFilesystemFailure(watch.breach, claim)
    return null
  }

  /**
   * Count one completed cache solve in the §9.2 counters. Classification
   * follows the slot attachment decision: no cache identity is `skipped`,
   * an attached pre-existing state is a `hit` (even when a source change
   * misses its dependent steps), and a fresh state is `cold`. Step counts
   * come from the raw progress parse; an unavailable parse contributes
   * zeros instead of guessed numbers.
   *
   * @param {{
   *   cacheIdentity: import('./cacheIdentity.mjs').DerivedCacheIdentity | null,
   *   slotHandle: import('./cacheSlots.mjs').BuildCacheSlotHandle | null,
   *   stats: import('openflare-build-cache').BuildKitCacheProgressResult,
   * }} input
   */
  recordCacheMetrics(input) {
    if (this.cacheMetrics === null) return
    try {
      const outcome =
        input.cacheIdentity === null
          ? 'skipped'
          : input.slotHandle?.cacheValidation.attached === true
            ? 'hit'
            : 'cold'
      const unavailable = input.stats.cacheStatsUnavailable === true
      this.cacheMetrics.recordBuild({
        outcome,
        hitSteps: unavailable ? 0 : input.stats.hitSteps,
        missSteps: unavailable ? 0 : input.stats.missSteps,
      })
    } catch (error) {
      // Metrics are observability only: a broken counter must never fail a
      // build whose cache solve already succeeded.
      this.logger.warn(`build cache metrics could not be recorded: ${this.describeError(error)}`)
    }
  }

  /**
   * Scan the just-pushed candidate image for a claimed secret before its
   * digest can be reported (docs/build-cache.md §6.3). A match deletes the
   * candidate tag, quarantines the owner's current cache state through the
   * scoped one-id deletion path and fails with a report that names only the
   * fixed metadata location and encoding. The matched value never enters an
   * error, log or audit payload.
   *
   * The registry reads are bounded by the claim's remaining wall-clock time
   * as well as the shutdown/cancellation signal: a stalled registry must not
   * hold the slot past the claim timeout.
   *
   * @param {{
   *   claim: BuildClaim,
   *   digest: string,
   *   slotHandle: import('./cacheSlots.mjs').BuildCacheSlotHandle | null,
   *   signal: AbortSignal,
   *   deadline: number,
   *   cacheSizeBytes?: number | null,
   * }} input
   * @returns {Promise<void>}
   */
  async enforceSecretLeakGuard(input) {
    const secretValues = input.claim.buildEnvironment
      .filter((variable) => variable.secret)
      .map((variable) => variable.value)
    if (secretValues.length === 0) return

    const deadlineSignal = AbortSignal.timeout(this.remainingMs(input.deadline))
    const signal = AbortSignal.any([input.signal, deadlineSignal])
    let imageConfig
    try {
      const inspected = await this.registryClient.readImageConfiguration({
        registry: input.claim.push.registry,
        repository: input.claim.push.repository,
        reference: input.claim.push.tag,
        username: input.claim.push.username,
        password: input.claim.push.password,
        signal,
      })
      imageConfig = inspected.imageConfig
    } catch (cause) {
      if (input.signal.aborted) {
        throw new RunnerError('BUILD_ABORTED', 'build aborted before the secret scan completed', {
          step: 'push',
        })
      }
      if (deadlineSignal.aborted) {
        throw new RunnerError('BUILD_TIMEOUT', 'build exceeded the configured wall-clock timeout', {
          step: 'push',
        })
      }
      if (cause instanceof RunnerError && cause.code === SECRET_SCAN_ERROR_CODE) {
        throw new RunnerError(SECRET_SCAN_ERROR_CODE, cause.message, { cause, step: 'push' })
      }
      throw new RunnerError(
        SECRET_SCAN_ERROR_CODE,
        'the pushed image metadata could not be read for the secret-leak scan',
        { cause, step: 'push' }
      )
    }

    const scan = findImageSecretLeaks({
      imageConfig,
      buildArgs: input.claim.buildArgs,
      secretValues,
    })
    if (!scan.leaked) return

    let candidateTagDeleted = false
    try {
      candidateTagDeleted =
        (await this.registryClient.deleteCandidateTag({
          registry: input.claim.push.registry,
          repository: input.claim.push.repository,
          tag: input.claim.push.tag,
          digest: input.digest,
          username: input.claim.push.username,
          password: input.claim.push.password,
          signal,
        })) !== null
    } catch (error) {
      this.logger.warn(
        `build ${input.claim.buildId} could not delete the leaked candidate tag: ${this.describeError(error)}`
      )
    }
    let cacheQuarantined = true
    if (input.slotHandle !== null && this.cacheSlots !== null) {
      try {
        await this.cacheSlots.quarantineStorageState(input.slotHandle)
        if (this.cacheMetrics !== null) {
          try {
            this.cacheMetrics.recordEvictions([
              {
                reason: 'secret_leak',
                sizeBytes:
                  input.cacheSizeBytes !== null && input.cacheSizeBytes !== undefined
                    ? input.cacheSizeBytes
                    : 0,
              },
            ])
          } catch (metricsError) {
            this.logger.warn(
              `build ${input.claim.buildId} secret-leak eviction could not be recorded: ${this.describeError(metricsError)}`
            )
          }
        }
      } catch (error) {
        cacheQuarantined = false
        this.logger.warn(
          `build ${input.claim.buildId} could not quarantine its cache state: ${this.describeError(error)}`
        )
      }
    }
    const report = redactedLeakReport(scan)
    this.logger.warn(
      `build ${input.claim.buildId} failed ${SECRET_LEAK_ERROR_CODE}: fields=${report.fields.join(',') || 'none'} ` +
        `encodings=${report.encodings.join(',') || 'none'} candidateTagDeleted=${candidateTagDeleted}`
    )
    throw new RunnerError(SECRET_LEAK_ERROR_CODE, SECRET_LEAK_MESSAGE, {
      step: 'push',
      metadata: {
        secretLeak: {
          ...report,
          candidateTagDeleted,
          cacheQuarantined,
        },
      },
    })
  }

  /** @param {unknown} error @returns {string} */
  describeError(error) {
    return (
      this.redactor?.redact(error instanceof Error ? error.message : 'unknown error') ??
      'unknown error'
    )
  }

  /** @param {number} deadline */
  remainingMs(deadline) {
    const remaining = deadline - this.clock()
    if (remaining <= 0) {
      throw new RunnerError('BUILD_TIMEOUT', 'build exceeded the configured wall-clock timeout', {
        step: 'build',
      })
    }
    return remaining
  }

  /**
   * @param {readonly string[]} args
   * @param {number} timeoutMs
   * @param {string | null} envDir
   * @param {AbortSignal} signal
   * @returns {Promise<ProcessResult>}
   */
  async runDocker(args, timeoutMs, envDir, signal) {
    return this.processRunner.run(this.dockerBinary, args, {
      env: buildkitClientEnvironment(this.hostEnv ?? process.env, envDir),
      timeoutMs,
      maxOutputBytes: 64 * 1024,
      signal,
    })
  }

  /**
   * Docker command with bounded stdin, used to feed the nftables ruleset
   * without a shell, host path or argv copy.
   *
   * @param {readonly string[]} args
   * @param {string} stdin
   * @param {number} timeoutMs
   * @param {string} envDir
   * @param {AbortSignal} signal
   * @returns {Promise<ProcessResult>}
   */
  async runDockerWithInput(args, stdin, timeoutMs, envDir, signal) {
    return this.processRunner.run(this.dockerBinary, args, {
      env: buildkitClientEnvironment(this.hostEnv ?? process.env, envDir),
      timeoutMs,
      maxOutputBytes: 64 * 1024,
      stdin,
      signal,
    })
  }

  /**
   * Every build-network setup failure is a closed failure: the build must not
   * run without the policy in place.
   *
   * @param {ProcessResult} result
   * @param {string} operation
   */
  assertNetworkOutcome(result, operation) {
    if (result.aborted) {
      throw new RunnerError('BUILD_ABORTED', 'build aborted by runner shutdown or cancellation', {
        step: 'build',
      })
    }
    if (result.timedOut) {
      throw new RunnerError(
        'BUILD_NETWORK_POLICY_FAILED',
        `${operation} timed out before the build could start`,
        { step: 'build' }
      )
    }
    if (result.code !== 0) {
      throw new RunnerError('BUILD_NETWORK_POLICY_FAILED', this.failureDetail(result, operation), {
        step: 'build',
      })
    }
  }

  /**
   * @param {number} deadline
   * @param {string} envDir
   * @param {AbortSignal} signal
   * @returns {Promise<string>}
   */
  async resolveNetworkImage(deadline, envDir, signal) {
    if (this.networkImage !== null) return this.networkImage
    let inspect
    try {
      inspect = await this.runDocker(
        ['inspect', '--format', '{{.Image}}', hostname()],
        Math.min(10_000, this.remainingMs(deadline)),
        envDir,
        signal
      )
    } catch (cause) {
      throw new RunnerError(
        'BUILD_NETWORK_POLICY_FAILED',
        'the runner image for the build-network holder could not be resolved',
        { cause, step: 'build' }
      )
    }
    this.assertNetworkOutcome(inspect, 'build-network holder image lookup')
    return validateNetworkImage(inspect.stdout.trim())
  }

  /**
   * @param {string} networkName
   * @param {string | null} envDir
   * @returns {Promise<boolean>}
   */
  async cleanupNetwork(networkName, envDir) {
    const remove = async () => {
      const result = await this.runDocker(
        buildNetworkRemoveArguments(networkName),
        15_000,
        envDir,
        new AbortController().signal
      )
      const missing = /no such network|network .* not found/i.test(result.stderr)
      return {
        removed: (result.code === 0 && !result.timedOut) || missing,
        attached: /active endpoints/i.test(result.stderr),
      }
    }
    try {
      const first = await remove()
      if (first.removed || !first.attached) return first.removed
      // The daemon and holder are gone by now, so a remaining endpoint is
      // the local registry this runner attached (possibly by a crashed
      // runner process). Detach it, then remove the bridge.
      const endpoints = await this.runDocker(
        buildNetworkEndpointsArguments(networkName),
        15_000,
        envDir,
        new AbortController().signal
      )
      if (endpoints.code !== 0 || endpoints.timedOut) return false
      for (const id of endpoints.stdout.split(/\s+/).filter(Boolean)) {
        const detached = await this.runDocker(
          buildNetworkDisconnectArguments(networkName, id),
          15_000,
          envDir,
          new AbortController().signal
        )
        if (
          (detached.code !== 0 || detached.timedOut) &&
          !/is not connected/i.test(detached.stderr)
        )
          return false
      }
      return (await remove()).removed
    } catch {
      return false
    }
  }

  /**
   * Run one Docker call of the local-registry path; every failure is a
   * closed `BUILD_NETWORK_POLICY_FAILED`.
   *
   * @param {string[]} args
   * @param {string} operation
   * @param {{ envDir: string, signal: AbortSignal, deadline: number }} context
   * @returns {Promise<string>} stdout
   */
  async registryDocker(args, operation, context) {
    let result
    try {
      result = await this.runDocker(
        args,
        Math.min(15_000, this.remainingMs(context.deadline)),
        context.envDir,
        context.signal
      )
    } catch (cause) {
      throw new RunnerError('BUILD_NETWORK_POLICY_FAILED', `${operation} failed`, {
        cause,
        step: 'build',
      })
    }
    this.assertNetworkOutcome(result, operation)
    return result.stdout
  }

  /**
   * The labelled build registry container on this Docker host whose address
   * the claim's registry host resolved to, or null when the registry is not
   * such a local container (a remote registry is reached through the bridge
   * NAT like any public destination).
   *
   * @param {{ hostname: string, port: number, addresses: string[] }} registryAccess
   * @param {{ envDir: string, signal: AbortSignal, deadline: number }} context
   * @returns {Promise<string | null>}
   */
  async findLocalRegistryContainer(registryAccess, context) {
    // A container on a local bridge only ever has a private address; a
    // publicly routable registry is remote and needs no Docker lookup.
    if (registryAccess.addresses.every((address) => isGloballyRoutableAddress(address))) {
      return null
    }
    const ids = (
      await this.registryDocker(localRegistryListArguments(), 'local registry lookup', context)
    )
      .split(/\s+/)
      .filter(Boolean)
    if (ids.length === 0) return null
    const containers = parseLocalRegistryInspect(
      await this.registryDocker(
        localRegistryInspectArguments(ids),
        'local registry inspect',
        context
      )
    )
    const matches = containers.filter((container) =>
      [...container.networks.values()].some((addresses) =>
        addresses.some((address) => registryAccess.addresses.includes(address))
      )
    )
    if (matches.length > 1) {
      throw new RunnerError(
        'BUILD_NETWORK_POLICY_FAILED',
        `push registry host ${registryAccess.hostname} matches more than one local registry container`,
        { step: 'build' }
      )
    }
    return matches[0]?.id ?? null
  }

  /**
   * Attach the local registry container to a build bridge and return the
   * registry endpoint as the daemon on that bridge must reach it: the same
   * hostname and port, pinned to the registry's address on this bridge.
   *
   * @param {{
   *   containerId: string,
   *   networkName: string,
   *   registryAccess: { hostname: string, port: number, addresses: string[] },
   *   envDir: string,
   *   signal: AbortSignal,
   *   deadline: number,
   * }} input
   * @returns {Promise<{ hostname: string, port: number, addresses: string[] }>}
   */
  async attachLocalRegistry(input) {
    await this.registryDocker(
      localRegistryAttachArguments(input.networkName, input.containerId),
      'local registry attach',
      input
    )
    const [container] = parseLocalRegistryInspect(
      await this.registryDocker(
        localRegistryInspectArguments([input.containerId]),
        'local registry readback',
        input
      )
    )
    const addresses =
      container?.id === input.containerId ? container.networks.get(input.networkName) : undefined
    if (addresses === undefined || addresses.length === 0) {
      throw new RunnerError(
        'BUILD_NETWORK_POLICY_FAILED',
        'local registry has no address on the build network after attach',
        { step: 'build' }
      )
    }
    for (const address of addresses) {
      if (
        parseIpAddress(address) === null ||
        isCloudMetadataAddress(address) ||
        isLoopbackAddress(address)
      ) {
        throw new RunnerError(
          'BUILD_NETWORK_POLICY_FAILED',
          'local registry build-network address is not a usable registry address',
          { step: 'build' }
        )
      }
    }
    return {
      hostname: input.registryAccess.hostname,
      port: input.registryAccess.port,
      addresses,
    }
  }

  /**
   * Create the per-build bridge and read back its gateway before the daemon
   * starts. A failed create or inspect leaves no daemon behind.
   *
   * `scopeId` names the network and holder; it defaults to the build id. A
   * per-owner cache worker passes its own slot scope instead, because its
   * network lives as long as the worker, not one build.
   *
   * @param {{
   *   claim: BuildClaim,
   *   scopeId?: string,
   *   allowRegistryPeer?: boolean,
   *   envDir: string,
   *   signal: AbortSignal,
   *   deadline: number,
   * }} input
   * @returns {Promise<{ networkName: string, gatewayAddresses: string[] }>}
   */
  async prepareBuildNetwork(input) {
    const scopeId = input.scopeId ?? input.claim.buildId
    const networkName = buildNetworkName(scopeId)
    const holderName = buildNetworkHolderName(scopeId)

    // Fixed names reconcile a runner crash between network creation and the
    // cleanup path. Remove the holder before its network.
    const holderClean = await this.cleanupContainer(holderName, input.envDir)
    const networkClean = await this.cleanupNetwork(networkName, input.envDir)
    if (!holderClean || !networkClean) {
      throw new RunnerError(
        'BUILD_NETWORK_POLICY_FAILED',
        'stale build-network resources could not be removed before the build',
        { step: 'build' }
      )
    }

    try {
      const create = await this.runDocker(
        buildNetworkCreateArguments({
          networkName,
          buildId: input.claim.buildId,
          runnerId: input.claim.runnerId,
          allowRegistryPeer: input.allowRegistryPeer === true,
        }),
        Math.min(15_000, this.remainingMs(input.deadline)),
        input.envDir,
        input.signal
      )
      this.assertNetworkOutcome(create, 'build-network create')

      const inspect = await this.runDocker(
        buildNetworkInspectArguments(networkName),
        Math.min(15_000, this.remainingMs(input.deadline)),
        input.envDir,
        input.signal
      )
      this.assertNetworkOutcome(inspect, 'build-network inspect')
      return {
        networkName,
        gatewayAddresses: parseNetworkGatewayAddresses(inspect.stdout),
      }
    } catch (error) {
      await this.cleanupNetwork(networkName, input.envDir)
      throw error
    }
  }

  /**
   * Start the idle holder in the already-running daemon's namespace, install
   * the nftables output chain and verify the readback. The daemon is trusted
   * upstream code and does no build work before BuildKit is invoked, so this
   * ordering does not expose build input to an unfiltered path.
   *
   * @param {{
   *   claim: BuildClaim,
   *   scopeId?: string,
   *   envDir: string,
   *   signal: AbortSignal,
   *   deadline: number,
   *   daemonName: string,
   *   gatewayAddresses: string[],
   *   allowTcp?: { address: string, port: number }[],
   * }} input
   * @returns {Promise<string>} holder container name
   */
  async installBuildNetworkPolicy(input) {
    const holderName = buildNetworkHolderName(input.scopeId ?? input.claim.buildId)
    const image = await this.resolveNetworkImage(input.deadline, input.envDir, input.signal)
    if (!(await this.cleanupContainer(holderName, input.envDir))) {
      throw new RunnerError(
        'BUILD_NETWORK_POLICY_FAILED',
        'stale build-network holder could not be removed before the build',
        { step: 'build' }
      )
    }

    try {
      const holder = await this.runDocker(
        buildNetworkHolderRunArguments({
          holderName,
          image,
          networkName: `container:${input.daemonName}`,
          buildId: input.claim.buildId,
          runnerId: input.claim.runnerId,
        }),
        Math.min(15_000, this.remainingMs(input.deadline)),
        input.envDir,
        input.signal
      )
      this.assertNetworkOutcome(holder, 'build-network holder start')

      const ruleset = buildEgressRuleset({
        denyCidrs: this.denyCidrs,
        resolvers: this.dnsServers,
        gatewayAddresses: input.gatewayAddresses,
        allowTcp: input.allowTcp ?? [],
      })
      const apply = await this.runDockerWithInput(
        buildNetworkRulesExecArguments(holderName),
        ruleset,
        Math.min(15_000, this.remainingMs(input.deadline)),
        input.envDir,
        input.signal
      )
      this.assertNetworkOutcome(apply, 'build-network rule installation')

      const verify = await this.runDocker(
        buildNetworkVerifyExecArguments(holderName),
        Math.min(15_000, this.remainingMs(input.deadline)),
        input.envDir,
        input.signal
      )
      this.assertNetworkOutcome(verify, 'build-network rule verification')
      if (
        !verifyEgressRuleset(verify.stdout, {
          denyCidrs: this.denyCidrs,
          resolvers: this.dnsServers,
          gatewayAddresses: input.gatewayAddresses,
          allowTcp: input.allowTcp ?? [],
        })
      ) {
        throw new RunnerError(
          'BUILD_NETWORK_POLICY_FAILED',
          'the installed build-network ruleset did not match the requested policy',
          { step: 'build' }
        )
      }
      return holderName
    } catch (error) {
      await this.cleanupContainer(holderName, input.envDir)
      if (!input.signal.aborted) await this.logExitedDaemon(input.daemonName, input.envDir)
      throw error
    }
  }

  /**
   * Operator diagnostics for a BuildKit daemon that stopped before the build
   * network was installed. The redacted log tail goes to the runner log only,
   * never into the tenant-visible build error. A running daemon logs nothing.
   *
   * @param {string} daemonName
   * @param {string} envDir
   */
  async logExitedDaemon(daemonName, envDir) {
    const signal = AbortSignal.timeout(12_000)
    try {
      const state = await this.runDocker(
        [
          'inspect',
          '--format',
          '{{.State.Status}} exit={{.State.ExitCode}} {{.State.Error}}',
          daemonName,
        ],
        5_000,
        envDir,
        signal
      )
      const status = state.code === 0 ? state.stdout.trim() : ''
      if (!status.startsWith('exited') && !status.startsWith('dead')) return
      let tail = ''
      if (this.redactor) {
        const logs = await this.runDocker(
          ['logs', '--tail', '40', daemonName],
          5_000,
          envDir,
          signal
        )
        tail = conciseText(this.redactor.redact(`${logs.stdout}\n${logs.stderr}`), 4000)
      }
      console.warn(
        `[openflare-build-runner] BuildKit daemon ${daemonName} stopped during startup (${conciseText(status, 200)})${tail ? `: ${tail}` : ''}`
      )
    } catch {
      // Diagnostics only: the caller already reports the build failure.
    }
  }

  /**
   * @param {readonly string[]} args
   * @param {number} timeoutMs
   * @param {string} envDir
   * @param {number} outputLimitBytes
   * @param {AbortSignal} signal
   * @returns {Promise<ProcessResult>}
   */
  async runBuildctl(args, timeoutMs, envDir, outputLimitBytes, signal) {
    return this.processRunner.run(this.buildctlBinary, args, {
      env: buildkitClientEnvironment(
        this.hostEnv ?? process.env,
        envDir,
        this.registryCaFile === null ? {} : { SSL_CERT_FILE: this.registryCaFile }
      ),
      timeoutMs,
      maxOutputBytes: outputLimitBytes,
      signal,
    })
  }

  /** @param {ProcessResult} result @param {string} operation */
  failureDetail(result, operation) {
    const detail = conciseText(
      buildctlFailureReason(this.redactor?.redact(result.stderr || result.stdout) ?? ''),
      400
    )
    return `${operation} exited with code ${result.code ?? 'unknown'}${detail ? `: ${detail}` : ''}`
  }

  /**
   * @param {ProcessResult} result
   * @param {'build' | 'push'} step
   * @param {string} operation
   */
  assertBuildctlOutcome(result, step, operation) {
    if (result.aborted) {
      throw new RunnerError('BUILD_ABORTED', 'build aborted by runner shutdown or cancellation', {
        step,
      })
    }
    if (result.timedOut) {
      throw new RunnerError('BUILD_TIMEOUT', 'build exceeded the configured wall-clock timeout', {
        step,
      })
    }
    if (result.outputTruncated) {
      throw new RunnerError('BUILD_LIMIT_EXCEEDED', 'build output exceeded the configured limit', {
        step,
      })
    }
    if (result.code === 0) return
    if (LIMIT_OUTPUT.test(result.stderr) || LIMIT_OUTPUT.test(result.stdout)) {
      throw new RunnerError(
        'BUILD_LIMIT_EXCEEDED',
        'build exceeded a configured container resource limit',
        { step, metadata: { detail: conciseText(result.stderr || result.stdout, 300) } }
      )
    }
    throw new RunnerError(
      step === 'push' ? 'BUILD_PUSH_FAILED' : 'BUILD_FAILED',
      this.failureDetail(result, operation),
      { step }
    )
  }

  /** @param {ProcessResult} result @param {string} operation */
  assertInfrastructureOutcome(result, operation) {
    if (result.aborted) {
      throw new RunnerError('BUILD_ABORTED', 'build aborted by runner shutdown or cancellation', {
        step: 'build',
      })
    }
    if (result.timedOut) {
      throw new RunnerError(
        'BUILD_INFRASTRUCTURE_TIMEOUT',
        `${operation} timed out before the build could start`,
        { step: 'build' }
      )
    }
    if (result.code !== 0) {
      throw new RunnerError('BUILD_INFRASTRUCTURE_FAILED', this.failureDetail(result, operation), {
        step: 'build',
      })
    }
  }

  /**
   * @param {number} deadline
   * @param {string} envDir
   * @param {AbortSignal} signal
   */
  async ensureRootlessImage(deadline, envDir, signal) {
    const inspectArgs = ['image', 'inspect', '--format', '{{json .Config}}', this.image]
    let inspect
    try {
      inspect = await this.runDocker(
        inspectArgs,
        Math.min(15_000, this.remainingMs(deadline)),
        envDir,
        signal
      )
    } catch (cause) {
      throw new RunnerError('BUILD_INFRASTRUCTURE_FAILED', 'BuildKit image inspect failed', {
        cause,
        step: 'build',
      })
    }
    if (inspect.code !== 0 && !inspect.timedOut && !inspect.aborted) {
      let pull
      try {
        pull = await this.runDocker(
          ['pull', this.image],
          this.remainingMs(deadline),
          envDir,
          signal
        )
      } catch (cause) {
        throw new RunnerError('BUILD_INFRASTRUCTURE_FAILED', 'BuildKit image pull failed', {
          cause,
          step: 'build',
        })
      }
      this.assertInfrastructureOutcome(pull, 'BuildKit image pull')
      try {
        inspect = await this.runDocker(
          inspectArgs,
          Math.min(15_000, this.remainingMs(deadline)),
          envDir,
          signal
        )
      } catch (cause) {
        throw new RunnerError('BUILD_INFRASTRUCTURE_FAILED', 'BuildKit image inspect failed', {
          cause,
          step: 'build',
        })
      }
    }
    this.assertInfrastructureOutcome(inspect, 'BuildKit image inspect')
    parseRootlessImageConfig(inspect.stdout)
  }

  /**
   * Resolve the BuildKit daemon runtime from BUILD_RUNNER_RUNTIME:
   * - `runc` is an explicit no-sandbox choice and never probes dockerd.
   * - `runsc` requires dockerd to register gVisor and fails closed otherwise.
   * - `auto` keeps the historical probe-and-fallback behavior but warns once.
   *
   * @param {number} deadline
   * @param {string} envDir
   * @param {AbortSignal} signal
   * @returns {Promise<'runsc' | null>}
   */
  async detectRuntime(deadline, envDir, signal) {
    if (this.runtime === 'runc') return null
    let info
    try {
      info = await this.runDocker(
        ['info', '--format', '{{json .Runtimes}}'],
        Math.min(10_000, this.remainingMs(deadline)),
        envDir,
        signal
      )
    } catch (cause) {
      throw new RunnerError('BUILD_INFRASTRUCTURE_FAILED', 'Docker runtime detection failed', {
        cause,
        step: 'build',
      })
    }
    this.assertInfrastructureOutcome(info, 'Docker runtime detection')
    if (hasRunscRuntime(info.stdout)) return 'runsc'
    if (this.runtime === 'runsc') {
      throw new RunnerError(
        'BUILD_INFRASTRUCTURE_FAILED',
        'BUILD_RUNNER_RUNTIME=runsc requires the gVisor runsc Docker runtime, but dockerd has no runsc runtime',
        { step: 'build' }
      )
    }
    if (!runcFallbackWarningEmitted) {
      runcFallbackWarningEmitted = true
      this.logger.warn(
        'BUILD_RUNNER_RUNTIME=auto: dockerd has no runsc runtime; falling back to runc, which relaxes seccomp, AppArmor and masked /proc paths for BuildKit daemons. Install gVisor or set BUILD_RUNNER_RUNTIME=runsc to fail closed.'
      )
    }
    return null
  }

  /**
   * @param {string} containerName
   * @param {string | null} envDir
   * @returns {Promise<boolean>}
   */
  async cleanupContainer(containerName, envDir) {
    try {
      const result = await this.runDocker(
        ['rm', '--force', containerName],
        15_000,
        envDir,
        new AbortController().signal
      )
      const missing = /no such container|not found/i.test(result.stderr)
      return (result.code === 0 && !result.timedOut) || missing
    } catch {
      return false
    }
  }

  /**
   * Remove a daemon and the build-network resources it runs behind, daemon
   * first so a stale container cannot keep the network attached.
   *
   * @param {string} daemonName
   * @param {{ networkName: string | null, holderName: string | null }} network
   * @param {string | null} envDir
   * @returns {Promise<string[]>} labels of the resources that could not be removed
   */
  async removeDaemonResources(daemonName, network, envDir) {
    /** @type {string[]} */
    const failures = []
    if (!(await this.cleanupContainer(daemonName, envDir))) failures.push('buildkit-container')
    if (network.holderName !== null && !(await this.cleanupContainer(network.holderName, envDir))) {
      failures.push('build-network-holder')
    }
    if (network.networkName !== null && !(await this.cleanupNetwork(network.networkName, envDir))) {
      failures.push('build-network')
    }
    return failures
  }

  /**
   * List this runner's containers that carry one component label.
   *
   * @param {string} component
   * @param {string} runnerId
   * @param {AbortSignal} signal
   * @param {string} label human-readable resource kind for error messages
   * @returns {Promise<{ containerId: string, buildId: string }[]>}
   */
  async listSweepContainers(component, runnerId, signal, label) {
    const list = await this.runDocker(
      [
        'ps',
        '--all',
        '--no-trunc',
        '--format',
        '{{.ID}}\t{{.Label "openflare.build"}}',
        '--filter',
        `label=openflare.component=${component}`,
        '--filter',
        `label=openflare.runner=${runnerId}`,
      ],
      15_000,
      null,
      signal
    )
    this.assertInfrastructureOutcome(list, `orphaned ${label} listing`)
    return parseLabeledContainerList(list.stdout, label)
  }

  /**
   * List this runner's build bridges. The build label is read from the
   * network itself so an active attempt's bridge is spared.
   *
   * @param {string} runnerId
   * @param {AbortSignal} signal
   * @returns {Promise<{ containerId: string, buildId: string }[]>}
   */
  async listSweepNetworks(runnerId, signal) {
    const list = await this.runDocker(
      [
        'network',
        'ls',
        '--no-trunc',
        '--format',
        '{{.ID}}\t{{.Label "openflare.build"}}',
        '--filter',
        'label=openflare.component=image-build-network',
        '--filter',
        `label=openflare.runner=${runnerId}`,
      ],
      15_000,
      null,
      signal
    )
    this.assertInfrastructureOutcome(list, 'orphaned build-network listing')
    return parseLabeledContainerList(list.stdout, 'build network')
  }

  /**
   * Remove the build resources owned by this runner that no active attempt
   * owns: one-build daemon containers, build-network holders and build
   * bridges. A crash between creating the network, holder and daemon leaves
   * all three behind, and a sweep that only removes the daemon accumulates
   * idle holders and bridges until the Docker IPAM pool is exhausted.
   *
   * Startup passes an empty active set: a freshly started runner process
   * cannot legitimately own any pre-existing resource. Resources are removed
   * in dependency order — daemons, then holders, then bridges — so a stale
   * container cannot keep its network attached. Docker label filters confine
   * the sweep to this runner id, so another runner sharing the Docker host is
   * never touched.
   *
   * @param {{ runnerId: string, activeBuildIds?: readonly string[], signal?: AbortSignal }} input
   * @returns {Promise<{
   *   listed: number,
   *   removed: string[],
   *   skipped: number,
   *   failed: string[],
   *   holders: { listed: number, removed: string[], skipped: number, failed: string[] },
   *   networks: { listed: number, removed: string[], skipped: number, failed: string[] },
   * }>}
   */
  async sweepOrphanedDaemons(input) {
    const signal = input.signal ?? new AbortController().signal
    const active = new Set(input.activeBuildIds ?? [])

    const daemons = await this.listSweepContainers(
      'image-buildkit',
      input.runnerId,
      signal,
      'BuildKit daemon'
    )
    /** @type {{ listed: number, removed: string[], skipped: number, failed: string[] }} */
    const daemonSweep = { listed: daemons.length, removed: [], skipped: 0, failed: [] }
    for (const daemon of daemons) {
      if (active.has(daemon.buildId)) {
        daemonSweep.skipped += 1
        continue
      }
      if (await this.cleanupContainer(daemon.containerId, null)) {
        daemonSweep.removed.push(daemon.containerId)
      } else {
        daemonSweep.failed.push(daemon.containerId)
      }
    }

    const holders = await this.listSweepContainers(
      'image-build-network-holder',
      input.runnerId,
      signal,
      'build-network holder'
    )
    /** @type {{ listed: number, removed: string[], skipped: number, failed: string[] }} */
    const holderSweep = { listed: holders.length, removed: [], skipped: 0, failed: [] }
    for (const holder of holders) {
      if (active.has(holder.buildId)) {
        holderSweep.skipped += 1
        continue
      }
      if (await this.cleanupContainer(holder.containerId, null)) {
        holderSweep.removed.push(holder.containerId)
      } else {
        holderSweep.failed.push(holder.containerId)
      }
    }

    const networks = await this.listSweepNetworks(input.runnerId, signal)
    /** @type {{ listed: number, removed: string[], skipped: number, failed: string[] }} */
    const networkSweep = { listed: networks.length, removed: [], skipped: 0, failed: [] }
    for (const network of networks) {
      if (active.has(network.buildId)) {
        networkSweep.skipped += 1
        continue
      }
      if (await this.cleanupNetwork(network.containerId, null)) {
        networkSweep.removed.push(network.containerId)
      } else {
        networkSweep.failed.push(network.containerId)
      }
    }

    return { ...daemonSweep, holders: holderSweep, networks: networkSweep }
  }

  /** @param {readonly string[]} args @param {Record<string, string>} env */
  assertNoRegisteredSecretInProcessInterface(args, env) {
    if (!this.redactor?.containsRegisteredSecret) return
    const argvText = args.join('\n')
    const envText = Object.entries(env)
      .map(([key, value]) => `${key}=${value}`)
      .join('\n')
    if (
      this.redactor.containsRegisteredSecret(argvText) ||
      this.redactor.containsRegisteredSecret(envText)
    ) {
      throw new RunnerError(
        'BUILD_SANDBOX_INVALID',
        'a trusted secret would be exposed in builder argv or environment',
        { step: 'build' }
      )
    }
  }

  /**
   * Parse one rawjson build capture and turn it back into human-readable
   * stage output. buildctl writes progress to stderr, not stdout; process
   * diagnostics that are not JSON events are preserved by the parser while
   * the raw event envelopes are removed.
   *
   * The reconstructed log is held to `outputLimitBytes`, the same budget a
   * plain capture gets: over it, the log is cut to the limit and marked
   * truncated so the build fails with BUILD_LIMIT_EXCEEDED as before.
   *
   * @param {ProcessResult} result
   * @param {number} outputLimitBytes
   * @returns {{ stats: import('openflare-build-cache').BuildKitCacheProgressResult, logOutput: ProcessResult }}
   */
  rawJsonBuildLog(result, outputLimitBytes) {
    const parser = new BuildKitRawJsonProgressParser()
    parser.write(result.stderr)
    const stats = parser.finish()
    let stdout = `${result.stdout}${result.stdout.length === 0 || result.stdout.endsWith('\n') ? '' : '\n'}${stats.stdout}`
    let stderr = stats.stderr
    let outputTruncated = result.outputTruncated
    const stdoutBytes = Buffer.byteLength(stdout)
    if (stdoutBytes + Buffer.byteLength(stderr) > outputLimitBytes) {
      outputTruncated = true
      stdout = truncateUtf8(stdout, outputLimitBytes)
      stderr = truncateUtf8(stderr, Math.max(0, outputLimitBytes - Buffer.byteLength(stdout)))
    }
    return { stats, logOutput: { ...result, stdout, stderr, outputTruncated } }
  }

  /**
   * Execute one claim in a rootless BuildKit daemon. Cache-off claims get a
   * fresh per-build daemon with tmpfs state, removed unconditionally after
   * the build. Cache-enabled claims instead acquire the owner's worker
   * slot (§4.2): the daemon is started once per owner and cache identity,
   * reused across builds, and stopped by the slot manager after its idle
   * timeout — releasing the slot never removes the container. Secret/auth
   * cleanup is unconditional on every path in both modes.
   *
   * @param {BuildExecutorInput} input
   * @returns {Promise<BuildSuccess>}
   */
  async execute(input) {
    const { claim, workspace, signal } = input
    for (const [path, name] of [
      [workspace.rootDir, 'workspace root'],
      [workspace.repoDir, 'context directory'],
      [workspace.artifactDir, 'artifact directory'],
    ]) {
      validateWorkspacePath(path, name)
    }
    const dockerfileDir = input.dockerfile?.directory ?? workspace.repoDir
    const dockerfilePath = input.dockerfile?.filename ?? claim.dockerfile
    validateWorkspacePath(dockerfileDir, 'dockerfile directory')

    const deadline = this.clock() + claim.limits.timeoutMs
    const secretDir = join(workspace.rootDir, 'build-secrets')
    const authDir = join(workspace.rootDir, 'registry-auth')
    const metadataFile = join(workspace.artifactDir, 'buildkit-metadata.json')
    let cacheIdentity = this.cacheIdentityForClaim(claim)
    if (
      cacheIdentity !== null &&
      this.cacheAdmission !== null &&
      !this.cacheAdmission.admitNewWrites()
    ) {
      // Admission is closed when protected state fills the cache cap or when
      // measurement cannot establish capacity (§8.3 step 7, §8.5). Running
      // without cache writes keeps the attached caches intact; it never evicts
      // them to make room for this build.
      this.logger.warn(
        'cache_over_capacity: cache capacity is over the cap or cannot be established; running this build without cache writes'
      )
      cacheIdentity = null
    }
    const containerName =
      cacheIdentity === null
        ? buildKitContainerName(claim.buildId)
        : buildCacheSlotContainerName(cacheIdentity.owner, cacheIdentity.storageId)
    const imageName = `${claim.push.registry}/${claim.push.repository}:${claim.push.tag}`

    /** @type {BuildSuccess | null} */
    let success = null
    /** @type {unknown} */
    let primaryError = null
    /** @type {{ networkName: string | null, holderName: string | null } | null} */
    let buildNetwork = null
    /** @type {string[]} */
    const cleanupFailures = []
    /** @type {import('./cacheSlots.mjs').BuildCacheSlotHandle | null} */
    let slotHandle = null
    /** @type {FileSystemSpaceWatcher | null} */
    let cacheFilesystemWatcher = null
    /** @type {import('openflare-runner-core').FileSystemSpaceUsageTracker | null} */
    let cacheFilesystemUsageTracker = null

    try {
      input.assertActive('build')
      this.remainingMs(deadline)
      // Prove the push registry endpoint before any daemon starts: the
      // daemon gets the resolved addresses pinned as `--add-host` entries
      // and the build network allows exactly those addresses on the
      // registry port (see registryAccessForClaim).
      const registryAccess = await this.registryAccessForClaim(claim)
      const effectiveDockerfile = await readEffectiveDockerfile(dockerfileDir, dockerfilePath)
      const secretFiles = await writeBuildSecretFiles(secretDir, claim.buildEnvironment)
      await mkdir(authDir, { recursive: true, mode: 0o700 })
      await chmod(authDir, 0o700)
      await writeFile(
        join(authDir, 'config.json'),
        JSON.stringify({
          auths: {
            [claim.push.registry]: {
              auth: Buffer.from(`${claim.push.username}:${claim.push.password}`, 'utf8').toString(
                'base64'
              ),
              username: claim.push.username,
              password: claim.push.password,
            },
          },
        }),
        { mode: 0o600 }
      )
      await chmod(join(authDir, 'config.json'), 0o600)

      const runtime = await this.detectRuntime(deadline, authDir, signal)
      // A registry running as a labelled container on this Docker host is
      // attached to each build bridge instead of dialled across bridges,
      // which Linux Docker drops (see findLocalRegistryContainer).
      const localRegistry = await this.findLocalRegistryContainer(registryAccess, {
        envDir: authDir,
        signal,
        deadline,
      })
      const clientEnv = buildkitClientEnvironment(
        this.hostEnv ?? process.env,
        authDir,
        this.registryCaFile === null ? {} : { SSL_CERT_FILE: this.registryCaFile }
      )
      let daemonContainerName = containerName

      /**
       * Start one daemon behind its own policed build network: verify the
       * rootless image, reconcile a stale daemon under the fixed name (a
       * runner crash between creation and cleanup), create the network,
       * `docker run` the exact hardened argv, then install and verify the
       * egress policy. Each resource is recorded in `created` as soon as it
       * exists so the caller can remove it. Shared by the per-build and
       * per-owner worker paths.
       *
       * @param {{ containerName: string, scopeId: string, cacheStateDir?: string | null, cacheRoot?: string | null, registryAccess: { hostname: string, port: number, addresses: string[] } }} target
       * @param {{ networkName: string | null, holderName: string | null }} created
       * @returns {Promise<void>}
       */
      const startDaemon = async (target, created) => {
        await this.ensureRootlessImage(deadline, authDir, signal)

        // Remove the daemon before its holder and network so a stale
        // container cannot keep the network attached.
        if (!(await this.cleanupContainer(target.containerName, authDir))) {
          throw new RunnerError(
            'BUILD_INFRASTRUCTURE_FAILED',
            'stale BuildKit container could not be removed before the build',
            { step: 'build' }
          )
        }

        const prepared = await this.prepareBuildNetwork({
          claim,
          scopeId: target.scopeId,
          allowRegistryPeer: localRegistry !== null,
          envDir: authDir,
          signal,
          deadline,
        })
        created.networkName = prepared.networkName
        const registryEndpoint =
          localRegistry === null
            ? target.registryAccess
            : await this.attachLocalRegistry({
                containerId: localRegistry,
                networkName: prepared.networkName,
                registryAccess: target.registryAccess,
                envDir: authDir,
                signal,
                deadline,
              })

        const spec = createBuildKitDaemonSpec({
          claim,
          image: this.image,
          runtime,
          networkName: prepared.networkName,
          dnsServers: this.dnsServers,
          cacheStateDir: target.cacheStateDir ?? null,
          cacheRoot: target.cacheRoot ?? null,
          containerName: target.containerName,
          registryEndpoint,
          registryCaFile: this.registryCaFile,
        })
        const runArgs = buildKitDaemonRunArguments(spec)
        this.assertNoRegisteredSecretInProcessInterface(runArgs, clientEnv)

        input.assertActive('build')
        let started
        try {
          started = await this.runDocker(
            runArgs,
            Math.min(15_000, this.remainingMs(deadline)),
            authDir,
            signal
          )
        } catch (cause) {
          throw new RunnerError('BUILD_INFRASTRUCTURE_FAILED', 'BuildKit container start failed', {
            cause,
            step: 'build',
          })
        }
        this.assertInfrastructureOutcome(started, 'BuildKit container start')

        created.holderName = await this.installBuildNetworkPolicy({
          claim,
          scopeId: target.scopeId,
          envDir: authDir,
          signal,
          deadline,
          daemonName: spec.containerName,
          gatewayAddresses: prepared.gatewayAddresses,
          allowTcp: registryEndpoint.addresses.map((address) => ({
            address,
            port: registryEndpoint.port,
          })),
        })
      }

      if (cacheIdentity !== null && this.cacheSlots !== null) {
        // Every input that changes the daemon argv restarts the slot worker
        // instead of reusing a container started with different bounds.
        const workerKey = JSON.stringify({
          image: this.image,
          runtime,
          user: BUILDKIT_USER,
          registryAccess,
          // A recreated registry container is not attached to a running
          // worker's bridge, so a new registry id restarts the worker.
          localRegistry,
          registryCaFile: this.registryCaFile,
          resources: {
            cpus: claim.limits.cpus,
            memory: claim.limits.memory,
            pidsLimit: claim.limits.pidsLimit,
            diskMb: claim.limits.diskMb,
          },
        })
        const acquiredHandle = await this.cacheSlots.acquire({
          owner: cacheIdentity.owner,
          storageId: cacheIdentity.storageId,
          buildId: claim.buildId,
          deploymentId: claim.deploymentId,
          metadata: cacheIdentity.metadata,
          workerKey,
          signal,
          startWorker: async (context) => {
            const workerName = buildCacheSlotContainerName(context.owner, context.storageId)
            /** @type {{ networkName: string | null, holderName: string | null }} */
            const created = { networkName: null, holderName: null }
            try {
              await startDaemon(
                {
                  containerName: workerName,
                  scopeId: cacheSlotNetworkScope(workerName),
                  cacheStateDir: context.stateDir,
                  cacheRoot: context.cacheRoot,
                  registryAccess,
                },
                created
              )
            } catch (error) {
              // The slot never records a worker whose start failed, so this
              // build owns the half-started resources and removes them.
              await this.removeDaemonResources(workerName, created, authDir)
              throw error
            }
            return { containerName: workerName }
          },
          stopWorker: async (context) => {
            const workerName = buildCacheSlotContainerName(context.owner, context.storageId)
            const scopeId = cacheSlotNetworkScope(workerName)
            // Removal needs no registry credentials; a throwaway Docker
            // config directory keeps the host's config out of the call.
            const envDir = await mkdtemp(join(tmpdir(), 'openflare-buildkit-stop-'))
            let failures
            try {
              failures = await this.removeDaemonResources(
                workerName,
                {
                  networkName: buildNetworkName(scopeId),
                  holderName: buildNetworkHolderName(scopeId),
                },
                envDir
              )
            } finally {
              await rm(envDir, { recursive: true, force: true }).catch(() => {})
            }
            if (failures.length > 0) {
              throw new RunnerError(
                'BUILD_INFRASTRUCTURE_FAILED',
                `cache BuildKit worker could not be stopped: ${failures.join(', ')}`,
                { step: 'build' }
              )
            }
          },
        })
        slotHandle = acquiredHandle
        daemonContainerName = containerName
        input.registerCacheLeaseRenewal?.(() => acquiredHandle.renewLease())
      } else {
        buildNetwork = { networkName: null, holderName: null }
        await startDaemon(
          {
            containerName,
            scopeId: claim.buildId,
            cacheStateDir: null,
            cacheRoot: null,
            registryAccess,
          },
          buildNetwork
        )
        daemonContainerName = containerName
      }

      if (slotHandle !== null) {
        // Cache mode replaced the kernel-sized tmpfs with a persistent bind
        // mount, so diskMb no longer has a hard mount enforcement boundary.
        // Prove headroom before tenant steps run, then keep polling it while
        // they can write through BuildKit's state mount.
        const baseline = await this.enforceCacheFilesystemSpace(slotHandle, claim)
        cacheFilesystemWatcher = this.startCacheFilesystemWatcher(slotHandle, claim, baseline)
        cacheFilesystemUsageTracker = cacheFilesystemWatcher.usageTracker
      }

      const shared = {
        claim,
        repoDir: workspace.repoDir,
        dockerfileDir,
        dockerfilePath,
        containerName: daemonContainerName,
        secretFiles,
      }
      const buildArgs = buildctlBuildArguments({
        ...shared,
        metadataFile: null,
        output: 'cacheonly',
        progress: 'rawjson',
      })
      this.assertNoRegisteredSecretInProcessInterface(buildArgs, clientEnv)
      input.assertActive('build')
      let buildResult
      try {
        buildResult = await this.runBuildctl(
          buildArgs,
          this.remainingMs(deadline),
          authDir,
          claim.limits.outputLimitBytes * RAWJSON_CAPTURE_FACTOR,
          signal
        )
      } catch (cause) {
        throw new RunnerError('BUILD_INFRASTRUCTURE_FAILED', 'buildctl build could not execute', {
          cause,
          step: 'build',
        })
      }
      if (cacheFilesystemWatcher !== null) {
        const limit = this.cacheFilesystemWatchFailure(
          {
            breach: cacheFilesystemWatcher.breach,
            measurementError: cacheFilesystemWatcher.measurementError,
            actionError: cacheFilesystemWatcher.actionError,
          },
          claim
        )
        if (limit !== null) throw limit
      }
      if (slotHandle !== null) {
        await this.enforceCacheFilesystemSpace(slotHandle, claim, cacheFilesystemUsageTracker)
      }
      const { stats: cacheStats, logOutput: buildLogOutput } = this.rawJsonBuildLog(
        buildResult,
        claim.limits.outputLimitBytes
      )
      /** @type {number | null} */
      let cacheSizeBytes = null
      if (slotHandle !== null) {
        try {
          const measurement = await measureBuildCacheStateSize(slotHandle.stateDir)
          cacheSizeBytes = measurement.measurable ? measurement.sizeBytes : null
        } catch {
          cacheSizeBytes = null
        }
      }
      const cacheSummary = formatBuildCacheSummaryLine({
        skipped: cacheIdentity === null,
        cacheScope: cacheIdentity?.metadata.cacheScope ?? null,
        stats: cacheStats,
        sizeBytes: cacheSizeBytes,
        secretGenerationChanged: slotHandle?.cacheValidation.secretGenerationChanged === true,
        evictions: 0,
      })
      buildLogOutput.stdout = `${buildLogOutput.stdout}${buildLogOutput.stdout.length === 0 || buildLogOutput.stdout.endsWith('\n') ? '' : '\n'}${cacheSummary}\n`
      await input.recordOutput('build', buildLogOutput)
      this.assertBuildctlOutcome(buildLogOutput, 'build', 'buildctl build')
      this.recordCacheMetrics({ cacheIdentity, slotHandle, stats: cacheStats })

      input.assertActive('push')
      await input.enterPhase('PUSHING', { step: 'push', message: 'image push started' })
      const pushArgs = buildctlBuildArguments({
        ...shared,
        metadataFile,
        output: 'image',
      })
      this.assertNoRegisteredSecretInProcessInterface(pushArgs, clientEnv)
      input.assertActive('push')
      let pushResult
      try {
        pushResult = await this.runBuildctl(
          pushArgs,
          this.remainingMs(deadline),
          authDir,
          claim.limits.outputLimitBytes,
          signal
        )
      } catch (cause) {
        throw new RunnerError('BUILD_INFRASTRUCTURE_FAILED', 'buildctl push could not execute', {
          cause,
          step: 'push',
        })
      }
      await input.recordOutput('push', pushResult)
      if (cacheFilesystemWatcher !== null) {
        const live = this.cacheFilesystemWatchFailure(
          {
            breach: cacheFilesystemWatcher.breach,
            measurementError: cacheFilesystemWatcher.measurementError,
            actionError: cacheFilesystemWatcher.actionError,
          },
          claim
        )
        if (live !== null) throw live
        const watch = await cacheFilesystemWatcher.stop()
        cacheFilesystemWatcher = null
        const terminal = this.cacheFilesystemWatchFailure(watch, claim)
        if (terminal !== null) throw terminal
        if (slotHandle !== null) {
          await this.enforceCacheFilesystemSpace(slotHandle, claim, cacheFilesystemUsageTracker)
        }
      }
      this.assertBuildctlOutcome(pushResult, 'push', 'buildctl push')
      this.remainingMs(deadline)

      const metadataText = await readFile(metadataFile, 'utf8')
      const digest = parseBuildMetadataDigest(metadataText, imageName)
      await this.enforceSecretLeakGuard({
        claim,
        digest,
        slotHandle,
        signal,
        deadline,
        cacheSizeBytes,
      })
      if (slotHandle !== null && this.cacheSlots !== null) {
        // Cache bookkeeping is deliberately best-effort: the image digest is
        // already proven, while a local accounting write must not turn a
        // successful build into a failure. The next attach still validates
        // every identity field before reusing the state.
        await this.cacheSlots
          .recordBuildCompletion(slotHandle, {
            ...(cacheSizeBytes === null ? {} : { sizeBytes: cacheSizeBytes }),
          })
          .catch(() => false)
      }
      input.assertActive('complete')
      success = {
        outcome: 'succeeded',
        digest,
        image: imageName,
        effectiveDockerfile,
      }
    } catch (error) {
      primaryError = error
      // Infrastructure commands are additionally bounded by short per-command
      // caps. Once the claim wall-clock is what actually expired, the outcome
      // is the build timeout rather than an infrastructure fault.
      if (
        primaryError instanceof RunnerError &&
        primaryError.code === 'BUILD_INFRASTRUCTURE_TIMEOUT' &&
        this.clock() >= deadline
      ) {
        primaryError = new RunnerError(
          'BUILD_TIMEOUT',
          'build exceeded the configured wall-clock timeout',
          { step: primaryError.step ?? 'build' }
        )
      }
    } finally {
      if (cacheFilesystemWatcher !== null) {
        const watch = await cacheFilesystemWatcher.stop()
        const limit = this.cacheFilesystemWatchFailure(watch, claim)
        // A stopped worker often makes buildctl fail as an ordinary build or
        // infrastructure error. The safety measurement is the primary fact:
        // it must win over that secondary symptom, and even over a nonzero
        // tenant build result, because the runner can no longer prove the
        // write stayed within the host-safety boundary.
        if (limit !== null) {
          primaryError = limit
        } else if (slotHandle !== null) {
          // A cache worker outlives its client-side build command, so measure
          // once after every terminal path as well as on the success path.
          try {
            await this.enforceCacheFilesystemSpace(slotHandle, claim, cacheFilesystemUsageTracker)
          } catch (error) {
            primaryError = error
          }
        }
      }
    }

    if (slotHandle !== null) {
      // Release, never remove: the slot worker stays running for the next
      // build of this owner until the idle timeout stops it. The state
      // directory and metadata stay on disk either way.
      input.registerCacheLeaseRenewal?.(null)
      try {
        await slotHandle.release()
      } catch {
        cleanupFailures.push('cache-slot')
      }
    } else if (cacheIdentity === null) {
      // Cache-off builds remove their per-build daemon and build network
      // unconditionally, including a failure before the daemon started.
      cleanupFailures.push(
        ...(await this.removeDaemonResources(
          containerName,
          buildNetwork ?? { networkName: null, holderName: null },
          authDir
        ))
      )
    }
    // A cache build that failed before its slot was acquired removes
    // nothing here: `containerName` is the owner's shared slot worker, which
    // may be live and still referenced by the slot for the next build. A
    // worker that failed mid-start was already removed by `startWorker`.
    for (const [directory, label] of [
      [secretDir, 'secret-files'],
      [authDir, 'registry-auth'],
    ]) {
      try {
        await rm(directory, { recursive: true, force: true })
      } catch {
        cleanupFailures.push(label)
      }
    }

    if (primaryError) {
      if (primaryError instanceof RunnerError && cleanupFailures.length > 0) {
        primaryError.metadata = {
          ...primaryError.metadata,
          cleanupFailed: cleanupFailures,
        }
      }
      throw primaryError
    }
    if (cleanupFailures.length > 0) {
      throw new RunnerError(
        'BUILD_CLEANUP_FAILED',
        `build cleanup failed for: ${cleanupFailures.join(', ')}`,
        { step: 'build' }
      )
    }
    if (!success) {
      throw new RunnerError('BUILD_INFRASTRUCTURE_FAILED', 'BuildKit did not produce a result', {
        step: 'build',
      })
    }
    return success
  }
}

/**
 * Cut `text` to at most `maxBytes` UTF-8 bytes without splitting a code point.
 *
 * @param {string} text
 * @param {number} maxBytes
 * @returns {string}
 */
function truncateUtf8(text, maxBytes) {
  const bytes = Buffer.from(text, 'utf8')
  if (bytes.length <= maxBytes) return text
  let end = maxBytes
  while (end > 0 && (bytes[end] & 0xc0) === 0x80) end -= 1
  return bytes.subarray(0, end).toString('utf8')
}
