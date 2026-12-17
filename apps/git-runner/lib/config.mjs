import { hostname, tmpdir } from 'node:os'
import { isAbsolute, join, resolve } from 'node:path'
import { envSecret } from './secrets.mjs'
import {
  hasControlCharacters,
  parseDenyCidrs,
  parseDnsServers,
  validateNetworkImage,
} from 'openflare-runner-core'
import {
  DEFAULT_WORKSPACE_LIMIT_BYTES,
  DEFAULT_WORKSPACE_LIMIT_ENTRIES,
} from './workspaceBudget.mjs'
import { dockerMemoryBytesWithinCeiling } from './memoryLimit.mjs'

/** Unprivileged identity for untrusted builds (the builder image's `node` user). */
export const DEFAULT_BUILD_USER = '1000:1000'

/**
 * @typedef {object} GitRunnerConfig
 * @property {string} planeUrl
 * @property {string} bearerToken
 * @property {'GIT_RUNNER_TOKEN' | 'PLANE_ADMIN_TOKEN'} bearerTokenName
 * @property {string} runnerId
 * @property {number} pollIntervalMs
 * @property {number} heartbeatIntervalMs
 * @property {number} leaseMarginMs
 * @property {number} planeTimeoutMs
 * @property {number} githubTimeoutMs
 * @property {string} githubAppId
 * @property {string} githubPrivateKey
 * @property {string} githubApiUrl
 * @property {boolean} commitStatusEnabled
 * @property {string | null} consoleBaseUrl
 * @property {string} workspaceRoot
 * @property {string} gitBinary
 * @property {number} cloneTimeoutMs
 * @property {string} builderImage
 * @property {string} dockerBinary
 * @property {string | null} networkImage explicit network-policy holder image, or null to use the runner image
 * @property {string[]} dnsServers pinned public DNS resolvers for bridged builds
 * @property {string[]} denyCidrs additional platform CIDRs denied for bridged builds
 * @property {string} ofBinary
 * @property {number} artifactVerifyTimeoutMs
 * @property {string | null} workerBaseDomain
 * @property {'public' | 'off'} verifyProbeMode
 * @property {number} verifyProbeTimeoutMs
 * @property {number} verifyProbeWindowMs
 * @property {object} build
 * @property {string} build.cpus
 * @property {string} build.memory
 * @property {number} build.pidsLimit
 * @property {number} build.timeoutMs
 * @property {number} build.outputLimitBytes
 * @property {number} build.workspaceLimitBytes writable clone/build workspace byte budget
 * @property {number} build.workspaceLimitEntries writable clone/build workspace entry budget
 * @property {'internal' | 'bridge'} build.networkEgress
 * @property {string} build.user numeric `uid:gid` the untrusted build runs as
 */

/** @param {string} value @param {string} name */
function parseUrl(value, name) {
  let url
  try {
    url = new URL(value)
  } catch {
    throw new Error(`${name} must be a valid URL`)
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error(`${name} must use http or https`)
  }
  if (url.username || url.password || url.search || url.hash) {
    throw new Error(`${name} must not contain credentials, query, or fragment`)
  }
  return url.toString().replace(/\/+$/, '')
}

/** @param {string} value @param {string} name */
function parseGitHubApiUrl(value, name) {
  const parsed = parseUrl(value, name)
  const url = new URL(parsed)
  const loopback =
    url.hostname === 'localhost' ||
    url.hostname === '127.0.0.1' ||
    url.hostname === '::1' ||
    url.hostname === '[::1]'
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback)) {
    throw new Error(`${name} must use https outside loopback test doubles`)
  }
  return parsed
}

/** @param {string | undefined} value @param {string} name @param {number} fallback @param {number} min @param {number} max */
function integerInRange(value, name, fallback, min, max) {
  if (value === undefined || value === '') return fallback
  if (!/^[0-9]+$/.test(value)) throw new Error(`${name} must be an integer`)
  const parsed = Number(value)
  if (!Number.isSafeInteger(parsed) || parsed < min || parsed > max) {
    throw new Error(`${name} must be between ${min} and ${max}`)
  }
  return parsed
}

/** @returns {string} */
function defaultRunnerId() {
  const host = hostname()
    .toLowerCase()
    .replace(/[^a-z0-9_.:-]+/g, '-')
    .replace(/^-+|-+$/g, '')
  return `git-runner-${host || 'local'}-${process.pid}`.slice(0, 128)
}

/** @param {string} value */
function validRunnerId(value) {
  return /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(value)
}

/** @param {string} value @param {string} name */
function printable(value, name) {
  if (!/^[!-~]+$/.test(value)) throw new Error(`${name} must be printable ASCII without whitespace`)
  return value
}

/** @param {string} value */
function validateBuilderImage(value) {
  if (
    value.length > 255 ||
    value.startsWith('-') ||
    !/^[A-Za-z0-9][A-Za-z0-9._/:@+-]*$/.test(value)
  ) {
    throw new Error('GIT_BUILDER_IMAGE has an invalid image reference shape')
  }
  return value
}

/**
 * Operator-configured worker base domain used only for the post-deploy HTTPS
 * reachability probe. Canonical form: lowercase ASCII labels, no trailing
 * root dot, never an IP literal. A single label is accepted for parity with
 * the plane's base-domain normalization (local/dev zones).
 *
 * @param {string} value
 * @returns {string}
 */
function validateWorkerBaseDomain(value) {
  if (typeof value !== 'string' || value.length === 0 || value.length > 253) {
    throw new Error('GIT_RUNNER_WORKER_BASE_DOMAIN must be a DNS name of at most 253 characters')
  }
  if (/\s/.test(value) || value.includes(':') || value.includes('/') || value.includes('\\')) {
    throw new Error(
      'GIT_RUNNER_WORKER_BASE_DOMAIN must not include a scheme, port, path, or whitespace'
    )
  }
  const input = value.endsWith('.') ? value.slice(0, -1) : value
  const normalized = input.toLowerCase()
  if (!normalized || normalized.endsWith('.')) {
    throw new Error('GIT_RUNNER_WORKER_BASE_DOMAIN has an empty label')
  }
  for (const label of normalized.split('.')) {
    if (
      label.length < 1 ||
      label.length > 63 ||
      !/^[a-z0-9-]+$/.test(label) ||
      label.startsWith('-') ||
      label.endsWith('-')
    ) {
      throw new Error(
        'GIT_RUNNER_WORKER_BASE_DOMAIN labels must be 1-63 lowercase letters, digits, or hyphens'
      )
    }
  }
  if (/^[0-9.]+$/.test(normalized) && normalized.includes('.')) {
    throw new Error('GIT_RUNNER_WORKER_BASE_DOMAIN must not be an IP address')
  }
  return normalized
}

/**
 * Operator-controlled verification probe mode. `public` is the default HTTPS
 * reachability probe; `off` is the deliberate escape hatch for hosts where no
 * public path back to the managed ingress exists. Any other value fails
 * closed at startup rather than silently picking a behavior.
 *
 * @param {string | undefined} value
 * @returns {'public' | 'off'}
 */
function validateVerifyProbeMode(value) {
  if (value === undefined || value === '') return 'public'
  if (value !== 'public' && value !== 'off') {
    throw new Error('GIT_RUNNER_VERIFY_PROBE must be public or off')
  }
  return value
}

/** @param {string} value */
function validateOfBinary(value) {
  if (!isAbsolute(value)) {
    throw new Error(
      'GIT_RUNNER_OF_BIN must be an absolute path so the trusted verifier identity is unambiguous'
    )
  }
  if (!/^[!-~]+$/.test(value) || value.includes('\0')) {
    throw new Error('GIT_RUNNER_OF_BIN must be printable ASCII without whitespace')
  }
  return value
}

/** @param {string} value */
function validateWorkspaceRoot(value) {
  const absolute = isAbsolute(value) ? value : resolve(value)
  if (hasControlCharacters(absolute)) {
    throw new Error('GIT_RUNNER_WORKSPACE_ROOT must not contain control characters')
  }
  for (const forbidden of ['/opt/openflare', '/var/lib/openflare', '/var/run/docker.sock']) {
    if (absolute === forbidden || absolute.startsWith(`${forbidden}/`)) {
      throw new Error(`GIT_RUNNER_WORKSPACE_ROOT must not be inside ${forbidden}`)
    }
  }
  return absolute
}

/**
 * Load runner configuration. Secrets are file-first. Credential precedence is
 * exact: `GIT_RUNNER_TOKEN` (the narrow scoped runner credential) always wins
 * when present; `PLANE_ADMIN_TOKEN` is only used when the narrow token is
 * absent, as the documented transitional fallback for planes that do not yet
 * issue scoped runner tokens. Both variables are always resolved so a broken
 * secret file fails closed instead of being silently ignored. When both are
 * present they must differ: the plane enforces the same distinctness rule, and
 * a same-value deployment would indicate the scoped token was never actually
 * split from the admin credential.
 *
 * @param {Record<string, string | undefined>} [env]
 * @returns {GitRunnerConfig}
 */
export function loadConfig(env = process.env) {
  const planeUrl = parseUrl(
    env.GIT_RUNNER_PLANE_URL ?? env.PLANE_URL ?? 'http://plane:8787',
    'PLANE_URL'
  )

  const runnerToken = envSecret('GIT_RUNNER_TOKEN', { env })
  const adminToken = envSecret('PLANE_ADMIN_TOKEN', { env })
  if (runnerToken && adminToken && runnerToken === adminToken) {
    throw new Error('GIT_RUNNER_TOKEN and PLANE_ADMIN_TOKEN must differ when both are configured')
  }
  const bearerToken = runnerToken ?? adminToken
  const bearerTokenName = runnerToken ? 'GIT_RUNNER_TOKEN' : 'PLANE_ADMIN_TOKEN'
  if (!bearerToken) {
    throw new Error(
      'GIT_RUNNER_TOKEN_FILE/GIT_RUNNER_TOKEN or PLANE_ADMIN_TOKEN_FILE/PLANE_ADMIN_TOKEN is required'
    )
  }
  if (bearerToken.length < 32) throw new Error(`${bearerTokenName} must be at least 32 characters`)

  const runnerId = env.GIT_RUNNER_ID ?? defaultRunnerId()
  if (!validRunnerId(runnerId)) throw new Error('GIT_RUNNER_ID has an invalid shape')

  const githubAppId = env.GITHUB_APP_ID ?? ''
  const githubPrivateKey = envSecret('GITHUB_APP_PRIVATE_KEY', { env }) ?? ''
  // A runner with neither a configured App id nor a key mints installation
  // tokens through the plane. That is the console-managed App path: the key
  // stays in the control plane and never enters the runner container.
  if ((githubAppId === '') !== (githubPrivateKey === '')) {
    throw new Error(
      'GITHUB_APP_ID and GITHUB_APP_PRIVATE_KEY_FILE/GITHUB_APP_PRIVATE_KEY must be set together'
    )
  }
  if (githubAppId !== '' && !/^[0-9]{1,39}$/.test(githubAppId)) {
    throw new Error('GITHUB_APP_ID must be numeric')
  }

  const builderImage = env.GIT_BUILDER_IMAGE ?? ''
  if (!builderImage) throw new Error('GIT_BUILDER_IMAGE is required')

  const egress = env.GIT_BUILDER_EGRESS ?? 'internal'
  if (egress !== 'internal' && egress !== 'bridge') {
    throw new Error('GIT_BUILDER_EGRESS must be internal or bridge')
  }
  const dnsServersInput = env.GIT_RUNNER_DNS_SERVERS === '' ? undefined : env.GIT_RUNNER_DNS_SERVERS
  const denyCidrsInput = env.GIT_RUNNER_DENY_CIDRS === '' ? undefined : env.GIT_RUNNER_DENY_CIDRS
  const networkImageInput =
    env.GIT_RUNNER_NETWORK_IMAGE === undefined || env.GIT_RUNNER_NETWORK_IMAGE === ''
      ? null
      : env.GIT_RUNNER_NETWORK_IMAGE

  const cpus = env.GIT_BUILDER_CPUS ?? '1'
  if (!/^([1-9][0-9]*(\.[0-9]+)?|0\.[0-9]*[1-9][0-9]*)$/.test(cpus) || Number(cpus) > 16) {
    throw new Error('GIT_BUILDER_CPUS must be a positive decimal no greater than 16')
  }
  const memory = env.GIT_BUILDER_MEMORY ?? '512m'
  if (dockerMemoryBytesWithinCeiling(memory) === null) {
    throw new Error(
      'GIT_BUILDER_MEMORY must be a Docker byte limit such as 512m or 1g and no greater than 16g'
    )
  }

  // Untrusted build commands run as an unprivileged numeric identity by
  // default (1000 is the image's `node` user). A bare uid gets the same gid
  // rather than Docker's root-group fallback. `0:0` is an explicit,
  // discouraged opt-out for builds that cannot run unprivileged.
  const rawUser = env.GIT_BUILDER_USER || DEFAULT_BUILD_USER
  const userMatch = /^([0-9]{1,10})(?::([0-9]{1,10}))?$/.exec(rawUser)
  if (!userMatch || Number(userMatch[1]) > 2 ** 31 - 1 || Number(userMatch[2] ?? 0) > 2 ** 31 - 1) {
    throw new Error('GIT_BUILDER_USER must be numeric uid or uid:gid')
  }
  const user = `${Number(userMatch[1])}:${Number(userMatch[2] ?? userMatch[1])}`

  const workspaceRoot = validateWorkspaceRoot(
    env.GIT_RUNNER_WORKSPACE_ROOT ?? join(tmpdir(), `openflare-git-runner-${process.pid}`)
  )
  const commitStatusValue = (env.GIT_RUNNER_COMMIT_STATUS ?? '1').toLowerCase()
  if (!['0', '1', 'false', 'true'].includes(commitStatusValue)) {
    throw new Error('GIT_RUNNER_COMMIT_STATUS must be 0/1 or false/true')
  }
  const consoleBaseUrl = env.CONSOLE_BASE_URL
    ? parseUrl(env.CONSOLE_BASE_URL, 'CONSOLE_BASE_URL')
    : null

  return {
    planeUrl,
    bearerToken,
    bearerTokenName,
    runnerId,
    pollIntervalMs: integerInRange(
      env.GIT_RUNNER_POLL_INTERVAL_MS,
      'GIT_RUNNER_POLL_INTERVAL_MS',
      2000,
      100,
      60_000
    ),
    // Must be well below the plane execution lease (default fifteen minutes,
    // minimum thirty seconds plane-side) so several heartbeats land inside
    // every lease window.
    heartbeatIntervalMs: integerInRange(
      env.GIT_RUNNER_HEARTBEAT_INTERVAL_MS,
      'GIT_RUNNER_HEARTBEAT_INTERVAL_MS',
      10_000,
      500,
      60_000
    ),
    // When the plane is unreachable, work is aborted once the last known lease
    // deadline is closer than this margin. Must stay below the plane lease or
    // every phase checkpoint would trip immediately.
    leaseMarginMs: integerInRange(
      env.GIT_RUNNER_LEASE_MARGIN_MS,
      'GIT_RUNNER_LEASE_MARGIN_MS',
      5_000,
      0,
      60_000
    ),
    planeTimeoutMs: integerInRange(
      env.GIT_RUNNER_PLANE_TIMEOUT_MS,
      'GIT_RUNNER_PLANE_TIMEOUT_MS',
      10_000,
      500,
      60_000
    ),
    githubTimeoutMs: integerInRange(
      env.GIT_RUNNER_GITHUB_TIMEOUT_MS,
      'GIT_RUNNER_GITHUB_TIMEOUT_MS',
      10_000,
      500,
      60_000
    ),
    githubAppId,
    githubPrivateKey,
    githubApiUrl: parseGitHubApiUrl(
      env.GITHUB_API_URL ?? 'https://api.github.com',
      'GITHUB_API_URL'
    ),
    commitStatusEnabled: commitStatusValue === '1' || commitStatusValue === 'true',
    consoleBaseUrl,
    workspaceRoot,
    gitBinary: printable(env.GIT_BINARY ?? 'git', 'GIT_BINARY'),
    cloneTimeoutMs: integerInRange(
      env.GIT_CLONE_TIMEOUT_MS,
      'GIT_CLONE_TIMEOUT_MS',
      120_000,
      1000,
      10 * 60_000
    ),
    builderImage: validateBuilderImage(printable(builderImage, 'GIT_BUILDER_IMAGE')),
    dockerBinary: printable(env.DOCKER_BINARY ?? 'docker', 'DOCKER_BINARY'),
    // The network holder is the runner's own image by default so it carries
    // the pinned nftables userspace. An operator can name an explicit trusted image
    // instead; resolution fails closed when the runner cannot prove one.
    networkImage: networkImageInput === null ? null : validateNetworkImage(networkImageInput),
    dnsServers: parseDnsServers(dnsServersInput, 'GIT_RUNNER_DNS_SERVERS'),
    denyCidrs: parseDenyCidrs(denyCidrsInput),
    // Trusted `of` binary used for artifact verification. This is the
    // runner-operator-pinned verifier identity; builder-supplied executables
    // are never consulted.
    ofBinary: validateOfBinary(env.GIT_RUNNER_OF_BIN ?? '/usr/local/bin/of'),
    artifactVerifyTimeoutMs: integerInRange(
      env.GIT_RUNNER_ARTIFACT_VERIFY_TIMEOUT_MS,
      'GIT_RUNNER_ARTIFACT_VERIFY_TIMEOUT_MS',
      120_000,
      5000,
      10 * 60_000
    ),
    workerBaseDomain:
      env.GIT_RUNNER_WORKER_BASE_DOMAIN !== undefined && env.GIT_RUNNER_WORKER_BASE_DOMAIN !== ''
        ? validateWorkerBaseDomain(env.GIT_RUNNER_WORKER_BASE_DOMAIN)
        : null,
    // Deliberate operator escape hatch for NAT/hairpin-restricted hosts where
    // the public HTTPS probe cannot succeed even though activation committed.
    // `off` never fabricates reachability: verification records state the
    // probe was disabled. The default stays the honest public probe; nothing
    // auto-disables it on failure.
    verifyProbeMode: validateVerifyProbeMode(env.GIT_RUNNER_VERIFY_PROBE),
    verifyProbeTimeoutMs: integerInRange(
      env.GIT_RUNNER_VERIFY_PROBE_TIMEOUT_MS,
      'GIT_RUNNER_VERIFY_PROBE_TIMEOUT_MS',
      5000,
      500,
      30_000
    ),
    verifyProbeWindowMs: integerInRange(
      env.GIT_RUNNER_VERIFY_PROBE_WINDOW_MS,
      'GIT_RUNNER_VERIFY_PROBE_WINDOW_MS',
      60_000,
      0,
      5 * 60_000
    ),
    build: {
      cpus,
      memory,
      pidsLimit: integerInRange(
        env.GIT_BUILDER_PIDS_LIMIT,
        'GIT_BUILDER_PIDS_LIMIT',
        128,
        32,
        4096
      ),
      timeoutMs: integerInRange(
        env.GIT_BUILDER_TIMEOUT_MS,
        'GIT_BUILDER_TIMEOUT_MS',
        10 * 60_000,
        1000,
        60 * 60_000
      ),
      outputLimitBytes: integerInRange(
        env.GIT_BUILDER_OUTPUT_LIMIT_BYTES,
        'GIT_BUILDER_OUTPUT_LIMIT_BYTES',
        256 * 1024,
        1024,
        4 * 1024 * 1024
      ),
      // A failed budget terminates the job with GIT_CLONE_LIMIT_EXCEEDED or
      // BUILD_LIMIT_EXCEEDED. Bounds are wide enough for a large monorepo but
      // always finite. Clone-time host directories have no quota of their own,
      // so the clone is sampled against this budget. The build sizes its
      // per-job tmpfs workspace volume from it; unlike a bind mount, that
      // kernel filesystem accounts bytes and inodes even while an unlinked
      // file remains open. Because tmpfs is memory-backed, large values also
      // require memory/swap headroom rather than ordinary runner disk space;
      // the build container's --memory is GIT_BUILDER_MEMORY plus this value
      // (and the /tmp and /dev/shm sizes), see buildContainerMemoryBytes.
      workspaceLimitBytes: integerInRange(
        env.GIT_BUILDER_WORKSPACE_LIMIT_BYTES,
        'GIT_BUILDER_WORKSPACE_LIMIT_BYTES',
        DEFAULT_WORKSPACE_LIMIT_BYTES,
        1024 * 1024,
        1024 * 1024 * 1024 * 1024
      ),
      workspaceLimitEntries: integerInRange(
        env.GIT_BUILDER_WORKSPACE_LIMIT_ENTRIES,
        'GIT_BUILDER_WORKSPACE_LIMIT_ENTRIES',
        DEFAULT_WORKSPACE_LIMIT_ENTRIES,
        1000,
        10_000_000
      ),
      networkEgress: egress,
      user,
    },
  }
}
