/** Scoped bearer authentication for the trusted image-build runner queue API. */
import { createHash, timingSafeEqual } from 'node:crypto'
import type { Context } from 'hono'
import { OfControlError } from 'openflare-control'
import { envSecret } from './envSecret.js'

export interface BuildRunnerAuthConfig {
  adminToken?: string
  gitRunnerToken?: string
  buildRunnerToken?: string
}

/** Resolve the optional plane-side build-runner credential file-first. */
export function resolveBuildRunnerToken(configured?: string): string | undefined {
  if (configured !== undefined) return configured === '' ? undefined : configured
  return envSecret('PLANE_BUILD_RUNNER_TOKEN')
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

export function assertBuildRunnerTokenIsDistinct(config: BuildRunnerAuthConfig): void {
  if (!config.buildRunnerToken) return
  if (config.adminToken && tokenEquals(config.buildRunnerToken, config.adminToken)) {
    throw new Error('PLANE_BUILD_RUNNER_TOKEN must be distinct from PLANE_ADMIN_TOKEN')
  }
  if (config.gitRunnerToken && tokenEquals(config.buildRunnerToken, config.gitRunnerToken)) {
    throw new Error('PLANE_BUILD_RUNNER_TOKEN must be distinct from PLANE_GIT_RUNNER_TOKEN')
  }
}

/**
 * The image-build credential is deliberately dedicated: neither the master
 * admin bearer nor the worker git-runner bearer can claim, fence or fail image
 * builds. Unlike the pre-split git-runner transition there is no admin
 * fallback for this newer queue.
 */
export function requireBuildRunner(c: Context, config: BuildRunnerAuthConfig): void {
  const got = bearerToken(c)
  if (config.buildRunnerToken && tokenEquals(got, config.buildRunnerToken)) return
  throw new OfControlError(401, 'Invalid build runner token', 'OF_BUILD_RUNNER_UNAUTHORIZED')
}
