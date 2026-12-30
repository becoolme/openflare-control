import { describe, expect, it, vi } from 'vitest'
import { Hono } from 'hono'
import { Pool } from 'pg'
import { OfControlError, type BundleStore, type OfControlStore } from 'openflare-control'
import { gitRunnerAuthDiagnostics, requireGitRunner } from './gitRunnerAuth.js'
import { createApp } from './routes.js'
import { createSecretsCipher } from './secretsCipher.js'
import { testMetricsStore } from './metrics/testing.js'

const ADMIN_TOKEN = 'git-runner-auth-admin-token-0123456789abcdef'
const RUNNER_TOKEN = 'git-runner-auth-scoped-token-0123456789abcdef'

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

function guardedApp(config: { adminToken?: string; gitRunnerToken?: string }) {
  const app = new Hono()
  app.onError((error, c) => {
    if (error instanceof OfControlError) {
      return c.json({ error: { code: error.errorCode } }, error.status as 401)
    }
    return c.json({ error: { code: 'INTERNAL_ERROR' } }, 500)
  })
  app.get('/runner', (c) => c.json({ method: requireGitRunner(c, config) }))
  return app
}

async function callRunner(
  config: { adminToken?: string; gitRunnerToken?: string },
  bearer?: string
): Promise<{ status: number; body: { method?: string; error?: { code?: string } } }> {
  const response = await guardedApp(config).request('/runner', {
    headers: bearer === undefined ? {} : { authorization: `Bearer ${bearer}` },
  })
  return { status: response.status, body: await response.json() }
}

describe('git runner authentication', () => {
  it('accepts only the scoped runner token when it is configured', async () => {
    const config = { adminToken: ADMIN_TOKEN, gitRunnerToken: RUNNER_TOKEN }
    expect(await callRunner(config, RUNNER_TOKEN)).toEqual({
      status: 200,
      body: { method: 'RUNNER_TOKEN' },
    })
    for (const bearer of [ADMIN_TOKEN, `${RUNNER_TOKEN}x`, '', undefined]) {
      const denied = await callRunner(config, bearer)
      expect(denied.status).toBe(401)
      expect(denied.body.error?.code).toBe('OF_GIT_RUNNER_UNAUTHORIZED')
    }
  })

  it('rejects the master admin token when no scoped runner token is configured', async () => {
    for (const config of [
      { adminToken: ADMIN_TOKEN },
      { adminToken: ADMIN_TOKEN, gitRunnerToken: '' },
    ]) {
      for (const bearer of [ADMIN_TOKEN, RUNNER_TOKEN, '', undefined]) {
        const denied = await callRunner(config, bearer)
        expect(denied.status).toBe(401)
        expect(denied.body.error?.code).toBe('OF_GIT_RUNNER_UNAUTHORIZED')
      }
    }
  })

  it('reports only whether the scoped token is configured', () => {
    expect(
      gitRunnerAuthDiagnostics({ adminToken: ADMIN_TOKEN, gitRunnerToken: RUNNER_TOKEN })
    ).toEqual({ scopedTokenConfigured: true })
    expect(gitRunnerAuthDiagnostics({ adminToken: ADMIN_TOKEN })).toEqual({
      scopedTokenConfigured: false,
    })
    expect(gitRunnerAuthDiagnostics({})).toEqual({ scopedTokenConfigured: false })
  })

  it('exposes the sanitized state on the plane health surface', async () => {
    const unset = await healthApp('').request('/healthz')
    expect(unset.status).toBe(200)
    const unsetBody = await unset.json()
    expect(unsetBody).toMatchObject({ ok: true })
    expect(unsetBody.diagnostics.gitRunnerAuth).toEqual({ scopedTokenConfigured: false })
    expect(JSON.stringify(unsetBody)).not.toContain(ADMIN_TOKEN)

    const scoped = await healthApp(RUNNER_TOKEN).request('/healthz')
    expect(scoped.status).toBe(200)
    const scopedBody = await scoped.json()
    expect(scopedBody.diagnostics.gitRunnerAuth).toEqual({ scopedTokenConfigured: true })
    expect(JSON.stringify(scopedBody)).not.toContain(ADMIN_TOKEN)
    expect(JSON.stringify(scopedBody)).not.toContain(RUNNER_TOKEN)
  })
})
