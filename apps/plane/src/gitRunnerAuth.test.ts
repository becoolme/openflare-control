import { readFileSync } from 'node:fs'
import { describe, expect, it, vi } from 'vitest'
import { Pool } from 'pg'
import type { BundleStore, OfControlStore } from 'openflare-control'
import {
  GIT_RUNNER_ADMIN_FALLBACK_REMOVAL_VERSION,
  gitRunnerAdminFallbackWarning,
  gitRunnerAuthDiagnostics,
  warnIfGitRunnerAdminFallbackActive,
} from './gitRunnerAuth.js'
import { createApp } from './routes.js'
import { createSecretsCipher } from './secretsCipher.js'
import { testMetricsStore } from './metrics/testing.js'

const ADMIN_TOKEN = 'git-runner-auth-admin-token-0123456789abcdef'
const RUNNER_TOKEN = 'git-runner-auth-scoped-token-0123456789abcdef'

function releaseParts(version: string): [number, number, number] {
  const match = /^v?(\d+)\.(\d+)\.(\d+)(?:[-+].*)?$/.exec(version)
  if (!match) throw new Error(`not a release version: ${version}`)
  return [Number(match[1]), Number(match[2]), Number(match[3])]
}

function releaseAtLeast(version: string, target: string): boolean {
  const left = releaseParts(version)
  const right = releaseParts(target)
  for (let index = 0; index < 3; index += 1) {
    if (left[index]! !== right[index]!) return left[index]! > right[index]!
  }
  return true
}

function healthApp(gitRunnerToken: string) {
  return createApp({
    metrics: testMetricsStore(),
    store: {} as OfControlStore,
    pool: { query: vi.fn() } as unknown as Pool,
    bundleStore: {} as BundleStore,
    adminToken: ADMIN_TOKEN,
    gitRunnerToken,
    secrets: createSecretsCipher('git-runner-auth-test-secrets-key'),
  })
}

describe('git runner admin fallback deprecation', () => {
  it('pins the removal release and operator warning', () => {
    expect(GIT_RUNNER_ADMIN_FALLBACK_REMOVAL_VERSION).toBe('v0.22.0')
    const warning = gitRunnerAdminFallbackWarning()
    expect(warning).toContain('master admin token')
    expect(warning).toContain('deprecated ADMIN_FALLBACK')
    expect(warning).toContain('v0.22.0')
    expect(warning).toContain('PLANE_GIT_RUNNER_TOKEN')
    expect(warning).toContain('GIT_RUNNER_TOKEN on the runner')
    expect(warning).toContain('same scoped credential')
  })

  it('expires this compatibility implementation at the pinned removal release', () => {
    const control = JSON.parse(
      readFileSync(new URL('../../../packages/control/package.json', import.meta.url), 'utf8')
    ) as { version?: unknown }
    if (
      typeof control.version !== 'string' ||
      releaseAtLeast(control.version, GIT_RUNNER_ADMIN_FALLBACK_REMOVAL_VERSION)
    ) {
      throw new Error(
        `ADMIN_FALLBACK must be removed before ${GIT_RUNNER_ADMIN_FALLBACK_REMOVAL_VERSION} is prepared`
      )
    }
  })

  it('reports the fallback only when it can actually authenticate', () => {
    expect(
      gitRunnerAuthDiagnostics({ adminToken: ADMIN_TOKEN, gitRunnerToken: RUNNER_TOKEN })
    ).toEqual({
      scopedTokenConfigured: true,
      adminFallbackActive: false,
      adminFallbackRemovalVersion: 'v0.22.0',
      warning: null,
    })

    expect(gitRunnerAuthDiagnostics({ adminToken: ADMIN_TOKEN })).toEqual({
      scopedTokenConfigured: false,
      adminFallbackActive: true,
      adminFallbackRemovalVersion: 'v0.22.0',
      warning: gitRunnerAdminFallbackWarning(),
    })

    expect(gitRunnerAuthDiagnostics({})).toEqual({
      scopedTokenConfigured: false,
      adminFallbackActive: false,
      adminFallbackRemovalVersion: 'v0.22.0',
      warning: null,
    })
  })

  it('emits the startup warning only while the fallback is active', () => {
    const warn = vi.fn()
    warnIfGitRunnerAdminFallbackActive({ adminToken: ADMIN_TOKEN }, warn)
    expect(warn).toHaveBeenCalledOnce()
    expect(String(warn.mock.calls[0]?.[0])).toBe(`[plane] ${gitRunnerAdminFallbackWarning()}`)

    warn.mockClear()
    warnIfGitRunnerAdminFallbackActive(
      { adminToken: ADMIN_TOKEN, gitRunnerToken: RUNNER_TOKEN },
      warn
    )
    warnIfGitRunnerAdminFallbackActive({}, warn)
    expect(warn).not.toHaveBeenCalled()
  })

  it('exposes the fallback state on the plane health surface', async () => {
    const fallback = await healthApp('').request('/healthz')
    expect(fallback.status).toBe(200)
    const fallbackBody = await fallback.json()
    expect(fallbackBody).toMatchObject({ ok: true })
    expect(fallbackBody.diagnostics.gitRunnerAuth).toEqual({
      scopedTokenConfigured: false,
      adminFallbackActive: true,
      adminFallbackRemovalVersion: 'v0.22.0',
      warning: expect.stringContaining('master admin token'),
    })
    expect(JSON.stringify(fallbackBody)).not.toContain(ADMIN_TOKEN)

    const scoped = await healthApp(RUNNER_TOKEN).request('/healthz')
    expect(scoped.status).toBe(200)
    const scopedBody = await scoped.json()
    expect(scopedBody.diagnostics.gitRunnerAuth).toEqual({
      scopedTokenConfigured: true,
      adminFallbackActive: false,
      adminFallbackRemovalVersion: 'v0.22.0',
      warning: null,
    })
    expect(JSON.stringify(scopedBody)).not.toContain(ADMIN_TOKEN)
    expect(JSON.stringify(scopedBody)).not.toContain(RUNNER_TOKEN)
  })
})
