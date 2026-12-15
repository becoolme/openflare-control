import { describe, expect, it, vi } from 'vitest'
import { resolveGitHubWebhookSecret } from './githubAppCredentials.js'
import { createSecretsCipher } from './secretsCipher.js'

const secrets = createSecretsCipher('github-webhook-secret-test-key-0001')

interface TestAppRow {
  app_id: string
  status: string
  webhook_secret_enc: string | null
}

function appRow(appId: string, secret: string, status = 'ACTIVE'): TestAppRow {
  return {
    app_id: appId,
    status,
    webhook_secret_enc: secrets.encrypt(secret),
  }
}

function poolWithApps(apps: TestAppRow[]) {
  return {
    query: vi.fn(async (sql: string, params?: unknown[]) => {
      if (sql.includes('select * from plane_github_apps where app_id=$1')) {
        const rows = apps.filter((row) => row.app_id === params?.[0])
        return { rows, rowCount: rows.length }
      }
      if (sql.includes("where status='ACTIVE' and webhook_secret_enc is not null")) {
        const rows = apps
          .filter((row) => row.status === 'ACTIVE' && row.webhook_secret_enc !== null)
          .map((row) => ({ app_id: row.app_id }))
        return { rows, rowCount: rows.length }
      }
      throw new Error(`unexpected query: ${sql}`)
    }),
  }
}

describe('resolveGitHubWebhookSecret', () => {
  it('returns the target App secret together with its App id', async () => {
    const pool = poolWithApps([appRow('987654', 'target-app-secret')])
    await expect(
      resolveGitHubWebhookSecret(pool as never, '987654', undefined, { secrets })
    ).resolves.toEqual({ secret: 'target-app-secret', appId: '987654' })
  })

  it('binds the legacy fallback secret to the configured legacy App id', async () => {
    const pool = poolWithApps([])
    await expect(
      resolveGitHubWebhookSecret(pool as never, undefined, 'legacy-secret', { secrets }, '123456')
    ).resolves.toEqual({ secret: 'legacy-secret', appId: '123456' })
    await expect(
      resolveGitHubWebhookSecret(pool as never, '123456', 'legacy-secret', { secrets }, '123456')
    ).resolves.toEqual({ secret: 'legacy-secret', appId: '123456' })
  })

  it('fails closed when the legacy App id is absent or invalid', async () => {
    const pool = poolWithApps([])
    await expect(
      resolveGitHubWebhookSecret(pool as never, undefined, 'legacy-secret', { secrets })
    ).resolves.toBeUndefined()
    await expect(
      resolveGitHubWebhookSecret(
        pool as never,
        undefined,
        'legacy-secret',
        { secrets },
        'not-an-app'
      )
    ).resolves.toBeUndefined()
  })

  it('keeps the fallback scoped to the legacy App rather than the caller-controlled target header', async () => {
    const pool = poolWithApps([])
    await expect(
      resolveGitHubWebhookSecret(pool as never, '987654', 'legacy-secret', { secrets }, '123456')
    ).resolves.toEqual({ secret: 'legacy-secret', appId: '123456' })
  })

  it('returns the single active stored App for headerless deliveries', async () => {
    const pool = poolWithApps([appRow('987654', 'stored-app-secret')])
    await expect(
      resolveGitHubWebhookSecret(pool as never, undefined, undefined, { secrets })
    ).resolves.toEqual({ secret: 'stored-app-secret', appId: '987654' })
  })

  it('does not use the headerless single-App fallback when a target header is present', async () => {
    const pool = poolWithApps([appRow('987654', 'stored-app-secret')])
    await expect(
      resolveGitHubWebhookSecret(pool as never, '111111', undefined, { secrets })
    ).resolves.toBeUndefined()
  })

  it('does not authenticate webhooks with a removed App row', async () => {
    const pool = poolWithApps([appRow('987654', 'removed-app-secret', 'REMOVED')])
    await expect(
      resolveGitHubWebhookSecret(pool as never, '987654', undefined, { secrets })
    ).resolves.toBeUndefined()
  })
})
