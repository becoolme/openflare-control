import { Hono } from 'hono'
import { describe, expect, it } from 'vitest'
import type { AdminDeps } from './context.js'
import { registerGitHubApps } from './githubApps.js'

describe('GitHub App inventory route', () => {
  it('selects explicit columns and bounds the list', async () => {
    const queries: Array<{ sql: string; values: unknown[] }> = []
    const row = {
      app_id: '987654',
      slug: 'openflare-console',
      owner_login: 'openflare',
      owner_type: 'Organization',
      credential_source: 'MANIFEST',
      status: 'ACTIVE',
      private_key_enc: 'enc:private',
      webhook_secret_enc: 'enc:webhook',
      client_id: 'Iv1.client',
      client_secret_enc: null,
      created_at: '2026-01-01T00:00:00.000Z',
      updated_at: '2026-01-01T00:00:00.000Z',
    }
    const deps = {
      adminToken: 'github-apps-admin',
      pool: {
        query: async (sql: string, values: unknown[] = []) => {
          queries.push({ sql, values })
          if (sql.includes('from plane_github_apps')) return { rows: [row], rowCount: 1 }
          return { rows: [], rowCount: 0 }
        },
      },
    } as unknown as AdminDeps
    const app = new Hono()
    registerGitHubApps(app, deps)
    const res = await app.request('/api/v1/git-deploy/github-app', {
      headers: { authorization: 'Bearer github-apps-admin' },
    })
    expect(res.status).toBe(200)
    const body = (await res.json()) as {
      data: { apps: Array<{ appId: string; hasPrivateKey: boolean; hasClientSecret: boolean }> }
    }
    expect(body.data.apps).toHaveLength(1)
    expect(body.data.apps[0]).toMatchObject({
      appId: '987654',
      hasPrivateKey: true,
      hasWebhookSecret: true,
      hasClientSecret: false,
    })
    const list = queries.find((q) => q.sql.includes('from plane_github_apps'))
    expect(list?.sql).not.toMatch(/\bselect\s+\*/i)
    expect(list?.sql).toContain('private_key_enc')
    expect(list?.sql).toMatch(/\blimit \d+\b/i)
  })
})
