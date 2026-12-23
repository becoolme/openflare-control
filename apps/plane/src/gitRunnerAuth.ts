/** Scoped bearer authentication for the trusted git-runner queue API. */
import { createHash, timingSafeEqual } from 'node:crypto'
import type { Context } from 'hono'
import { OfControlError } from 'openflare-control'
import { envSecret } from './envSecret.js'

export interface GitRunnerAuthConfig {
  adminToken?: string
  gitRunnerToken?: string
}

export type GitRunnerAuthMethod = 'RUNNER_TOKEN' | 'ADMIN_FALLBACK'

export const GIT_RUNNER_ADMIN_FALLBACK_REMOVAL_VERSION = 'v0.22.0'

export interface GitRunnerAuthDiagnostics {
  scopedTokenConfigured: boolean
  adminFallbackActive: boolean
  adminFallbackRemovalVersion: typeof GIT_RUNNER_ADMIN_FALLBACK_REMOVAL_VERSION
  warning: string | null
}

export function gitRunnerAdminFallbackWarning(): string {
  return (
    'PLANE_GIT_RUNNER_TOKEN is not configured; git-runner endpoints accept the master admin token ' +
    `through the deprecated ADMIN_FALLBACK authentication path. ADMIN_FALLBACK is scheduled for removal in ${GIT_RUNNER_ADMIN_FALLBACK_REMOVAL_VERSION}; ` +
    'configure PLANE_GIT_RUNNER_TOKEN on the plane and GIT_RUNNER_TOKEN on the runner as the same ' +
    'scoped credential, distinct from the master admin token, before upgrading.'
  )
}

export function gitRunnerAuthDiagnostics(config: GitRunnerAuthConfig): GitRunnerAuthDiagnostics {
  const adminFallbackActive = !config.gitRunnerToken && Boolean(config.adminToken)
  return {
    scopedTokenConfigured: Boolean(config.gitRunnerToken),
    adminFallbackActive,
    adminFallbackRemovalVersion: GIT_RUNNER_ADMIN_FALLBACK_REMOVAL_VERSION,
    warning: adminFallbackActive ? gitRunnerAdminFallbackWarning() : null,
  }
}

export function warnIfGitRunnerAdminFallbackActive(
  config: GitRunnerAuthConfig,
  warn: (message: string) => void
): void {
  const warning = gitRunnerAuthDiagnostics(config).warning
  if (warning) warn(`[plane] ${warning}`)
}

/** Resolve the optional plane-side runner credential file-first. */
export function resolveGitRunnerToken(configured?: string): string | undefined {
  if (configured !== undefined) return configured === '' ? undefined : configured
  return envSecret('PLANE_GIT_RUNNER_TOKEN')
}

function bearerToken(c: Context): string {
  const header = c.req.header('authorization') ?? ''
  return header.startsWith('Bearer ') ? header.slice(7).trim() : ''
}

function tokenEquals(got: string, expected: string): boolean {
  if (!got || !expected) return false
  const a = createHash('sha256').update(got).digest()
  const b = createHash('sha256').update(expected).digest()
  return timingSafeEqual(a, b)
}

export function assertGitRunnerTokenIsDistinct(config: GitRunnerAuthConfig): void {
  if (
    config.gitRunnerToken &&
    config.adminToken &&
    tokenEquals(config.gitRunnerToken, config.adminToken)
  ) {
    throw new Error('PLANE_GIT_RUNNER_TOKEN must be distinct from PLANE_ADMIN_TOKEN')
  }
}

/**
 * Explicit transition policy: once PLANE_GIT_RUNNER_TOKEN is configured it is
 * the only credential accepted here (even the admin bearer is rejected). When
 * it is absent, the admin bearer remains accepted solely so a pre-split runner
 * can be upgraded without a control-plane/runner lockstep deployment. That
 * fallback is deprecated and scheduled for removal in v0.22.0.
 */
export function requireGitRunner(c: Context, config: GitRunnerAuthConfig): GitRunnerAuthMethod {
  const got = bearerToken(c)
  if (config.gitRunnerToken) {
    if (tokenEquals(got, config.gitRunnerToken)) return 'RUNNER_TOKEN'
  } else if (config.adminToken && tokenEquals(got, config.adminToken)) {
    return 'ADMIN_FALLBACK'
  }
  throw new OfControlError(401, 'Invalid git runner token', 'OF_GIT_RUNNER_UNAUTHORIZED')
}
