import { statSync, statfsSync } from 'node:fs'
import { hostname, tmpdir } from 'node:os'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import {
  DEFAULT_BUILD_CACHE_MAX_OWNER_LABEL_SETS,
  parseBuildCacheConfig,
} from 'openflare-build-cache'
import { hasControlCharacters } from 'openflare-runner-core'
import { DEFAULT_BUILD_CACHE_METRICS_PORT } from './cacheMetricsServer.mjs'
import { parseDenyCidrs, parseDnsServers, validateNetworkImage } from './networkPolicy.mjs'
import { envSecret } from './secrets.mjs'

/**
 * @typedef {object} BuildRunnerConfig
 * @property {string} planeUrl
 * @property {string} bearerToken
 * @property {string} runnerId
 * @property {number} pollIntervalMs
 * @property {number} heartbeatIntervalMs
 * @property {number} leaseMarginMs
 * @property {number} planeTimeoutMs
 * @property {number} shutdownGraceMs
 * @property {string} workspaceRoot
 * @property {string} cacheRoot
 * @property {'off' | 'per-project'} cacheMode
 * @property {import('openflare-build-cache').BuildCacheConfig} cacheConfig
 * @property {number} cacheWorkerIdleMs
 * @property {number} cacheLeaseMs
 * @property {number} cacheMetricsPort loopback metrics port; 0 disables the endpoint
 * @property {number} cacheMetricsMaxOwnerLabels owner label sets exported before `other` aggregation
 * @property {string | null} [networkImage]
 * @property {string[]} [dnsServers]
 * @property {string[]} [denyCidrs]
 * @property {string | null} registryCaFile host path of the registry CA bundle, or null
 * @property {'runsc' | 'auto' | 'runc'} runtime BuildKit daemon runtime policy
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
  return `build-runner-${host || 'local'}-${process.pid}`.slice(0, 128)
}

/** @param {string} value */
function validRunnerId(value) {
  return /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(value)
}

/**
 * The cache root becomes part of a Docker bind-mount CSV value, so commas
 * are refused for the same reason as in the workspace root. The two roots
 * must also stay disjoint: the workspace sweep removes stale build
 * directories, and the cache sweep must never see workspace files (or the
 * other way round after a misconfigured mount).
 *
 * @param {string} value
 * @returns {string}
 */
function validateCacheRoot(value) {
  const absolute = isAbsolute(value) ? value : resolve(value)
  if (hasControlCharacters(absolute) || absolute.includes(',')) {
    throw new Error('BUILD_CACHE_ROOT must not contain control characters or commas')
  }
  for (const forbidden of ['/opt/openflare', '/var/lib/openflare', '/var/run/docker.sock']) {
    if (absolute === forbidden || absolute.startsWith(`${forbidden}/`)) {
      throw new Error(`BUILD_CACHE_ROOT must not be inside ${forbidden}`)
    }
  }
  return absolute
}

/** @param {string} value */
function validateWorkspaceRoot(value) {
  const absolute = isAbsolute(value) ? value : resolve(value)
  if (hasControlCharacters(absolute) || absolute.includes(',')) {
    throw new Error('BUILD_RUNNER_WORKSPACE_ROOT must not contain control characters or commas')
  }
  for (const forbidden of ['/opt/openflare', '/var/lib/openflare', '/var/run/docker.sock']) {
    if (absolute === forbidden || absolute.startsWith(`${forbidden}/`)) {
      throw new Error(`BUILD_RUNNER_WORKSPACE_ROOT must not be inside ${forbidden}`)
    }
  }
  return absolute
}

/**
 * Total bytes of the filesystem that holds the cache root. The root may not
 * exist yet, so walk up to the nearest existing ancestor.
 *
 * @param {string} path
 * @returns {number}
 */
function filesystemTotalBytes(path) {
  let current = resolve(path)
  for (;;) {
    try {
      const stats = statfsSync(current)
      const total = stats.blocks * stats.bsize
      if (Number.isSafeInteger(total) && total > 0) return total
      throw new Error('cache filesystem size is not a positive safe integer')
    } catch (error) {
      if (
        error !== null &&
        typeof error === 'object' &&
        'code' in error &&
        (error.code === 'ENOENT' || error.code === 'ENOTDIR')
      ) {
        const parent = dirname(current)
        if (parent === current) throw error
        current = parent
        continue
      }
      throw error
    }
  }
}

/**
 * Load build-runner configuration. The bearer credential is file-first so
 * Docker Compose secrets and systemd credentials need no environment copy.
 * The service has no admin or git-runner token fallback: the plane accepts
 * only the dedicated build-runner credential for `/api/internal/image-builds`.
 *
 * @param {Record<string, string | undefined>} [env]
 * @returns {BuildRunnerConfig}
 */
export function loadConfig(env = process.env) {
  const planeUrl = parseUrl(
    env.BUILD_RUNNER_PLANE_URL ?? env.PLANE_URL ?? 'http://plane:8787',
    'BUILD_RUNNER_PLANE_URL'
  )

  const bearerToken = envSecret('BUILD_RUNNER_TOKEN', { env })
  if (!bearerToken) {
    throw new Error('BUILD_RUNNER_TOKEN_FILE/BUILD_RUNNER_TOKEN is required')
  }
  if (bearerToken.length < 32) {
    throw new Error('BUILD_RUNNER_TOKEN must be at least 32 characters')
  }

  const runnerId = env.BUILD_RUNNER_ID ?? defaultRunnerId()
  if (!validRunnerId(runnerId)) throw new Error('BUILD_RUNNER_ID has an invalid shape')

  const workspaceRoot = validateWorkspaceRoot(
    env.BUILD_RUNNER_WORKSPACE_ROOT ?? join(tmpdir(), `openflare-build-runner-${process.pid}`)
  )
  const cacheRoot = validateCacheRoot(
    env.BUILD_CACHE_ROOT ?? join(tmpdir(), 'openflare-build-cache')
  )
  if (
    cacheRoot === workspaceRoot ||
    cacheRoot.startsWith(`${workspaceRoot}/`) ||
    workspaceRoot.startsWith(`${cacheRoot}/`)
  ) {
    throw new Error('BUILD_CACHE_ROOT must not overlap BUILD_RUNNER_WORKSPACE_ROOT')
  }

  const cacheModeRaw = env.BUILD_CACHE_MODE ?? 'off'
  if (cacheModeRaw !== 'off' && cacheModeRaw !== 'per-project') {
    throw new Error('BUILD_CACHE_MODE must be "off" or "per-project"')
  }
  const cacheConfigResult = parseBuildCacheConfig(
    { ...env, BUILD_CACHE_MODE: cacheModeRaw },
    filesystemTotalBytes(cacheRoot)
  )
  if (!cacheConfigResult.ok) throw new Error(cacheConfigResult.error.message)
  const cacheConfig = cacheConfigResult.config

  const runtime = env.BUILD_RUNNER_RUNTIME ?? 'auto'
  if (runtime !== 'runsc' && runtime !== 'auto' && runtime !== 'runc') {
    throw new Error('BUILD_RUNNER_RUNTIME must be "runsc", "auto" or "runc"')
  }

  return {
    planeUrl,
    bearerToken,
    runnerId,
    pollIntervalMs: integerInRange(
      env.BUILD_RUNNER_POLL_INTERVAL_MS,
      'BUILD_RUNNER_POLL_INTERVAL_MS',
      2000,
      100,
      60_000
    ),
    // The plane sends the heartbeat cadence it derived from the lease. This
    // is the runner's ceiling; a shorter plane cadence always wins.
    heartbeatIntervalMs: integerInRange(
      env.BUILD_RUNNER_HEARTBEAT_INTERVAL_MS,
      'BUILD_RUNNER_HEARTBEAT_INTERVAL_MS',
      10_000,
      500,
      60_000
    ),
    leaseMarginMs: integerInRange(
      env.BUILD_RUNNER_LEASE_MARGIN_MS,
      'BUILD_RUNNER_LEASE_MARGIN_MS',
      5000,
      0,
      60_000
    ),
    planeTimeoutMs: integerInRange(
      env.BUILD_RUNNER_PLANE_TIMEOUT_MS,
      'BUILD_RUNNER_PLANE_TIMEOUT_MS',
      10_000,
      500,
      60_000
    ),
    // On SIGTERM/SIGINT the runner stops claiming and lets the in-flight
    // attempt finish for this long; after that it aborts the attempt and
    // releases the lease for requeue instead of failing the build.
    shutdownGraceMs: integerInRange(
      env.BUILD_RUNNER_SHUTDOWN_GRACE_MS,
      'BUILD_RUNNER_SHUTDOWN_GRACE_MS',
      30_000,
      0,
      300_000
    ),
    workspaceRoot,
    cacheRoot,
    cacheMode: cacheModeRaw,
    // Cap, target, TTL, per-owner ceiling and eviction interval come from the
    // pure policy module so the runner and the policy tests cannot drift.
    cacheConfig,
    // Stop an idle per-owner worker without deleting its state (§4.2).
    cacheWorkerIdleMs: cacheConfig.workerIdleMs,
    // Protection-lease lifetime for attached caches (§8.4). The lease is
    // renewed on every plane heartbeat, so this only bounds how long a
    // crashed runner's lease survives before the sweep may clear it.
    cacheLeaseMs: integerInRange(
      env.BUILD_CACHE_LEASE_TTL_MS,
      'BUILD_CACHE_LEASE_TTL_MS',
      120_000,
      5_000,
      3_600_000
    ),
    // Loopback-only Prometheus endpoint (§9.2). Port 0 disables it; the
    // owner-label cap bounds `openflare_build_cache_size_bytes` cardinality
    // (owners beyond the cap aggregate into `other`).
    cacheMetricsPort: integerInRange(
      env.BUILD_CACHE_METRICS_PORT,
      'BUILD_CACHE_METRICS_PORT',
      DEFAULT_BUILD_CACHE_METRICS_PORT,
      0,
      65_535
    ),
    cacheMetricsMaxOwnerLabels: integerInRange(
      env.BUILD_CACHE_METRICS_MAX_OWNER_LABELS,
      'BUILD_CACHE_METRICS_MAX_OWNER_LABELS',
      DEFAULT_BUILD_CACHE_MAX_OWNER_LABEL_SETS,
      0,
      10_000
    ),
    // The network holder is the runner's own image by default so it carries
    // the pinned nftables userspace. An operator can name an explicit
    // immutable image instead; resolution happens at the first build and
    // fails closed if the runner cannot prove its own image.
    networkImage:
      env.BUILD_RUNNER_NETWORK_IMAGE === undefined || env.BUILD_RUNNER_NETWORK_IMAGE === ''
        ? null
        : validateNetworkImage(env.BUILD_RUNNER_NETWORK_IMAGE),
    dnsServers: parseDnsServers(env.BUILD_RUNNER_DNS_SERVERS),
    // Plane, cell, registry and any other platform-internal networks the
    // operator wants denied in addition to the fixed public-only ranges.
    denyCidrs: parseDenyCidrs(env.BUILD_RUNNER_DENY_CIDRS),
    registryCaFile: registryCaFileFromEnv(env.BUILD_RUNNER_REGISTRY_CA_FILE),
    runtime,
  }
}

/**
 * The optional registry CA bundle lives at the same absolute path inside
 * and outside the runner (the host daemon resolves the daemon's bind
 * mount), must be a regular file, and may not contain commas (the mount
 * is one CSV argv entry).
 *
 * @param {string | undefined} value
 * @returns {string | null}
 */
function registryCaFileFromEnv(value) {
  if (value === undefined || value === '') return null
  if (!isAbsolute(value) || value.includes(',') || hasControlCharacters(value)) {
    throw new Error(
      'BUILD_RUNNER_REGISTRY_CA_FILE must be an absolute path without commas or control characters'
    )
  }
  let stats
  try {
    stats = statSync(value)
  } catch {
    throw new Error('BUILD_RUNNER_REGISTRY_CA_FILE does not name an existing file')
  }
  if (!stats.isFile()) {
    throw new Error('BUILD_RUNNER_REGISTRY_CA_FILE does not name an existing file')
  }
  return value
}
