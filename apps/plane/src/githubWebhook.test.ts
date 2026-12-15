import { createHmac, randomUUID } from 'node:crypto'
import { Hono } from 'hono'
import { OfControlError } from 'openflare-control'
import type { Pool } from 'pg'
import { describe, expect, it, vi } from 'vitest'
import { registerGitHubWebhook } from './githubWebhook.js'
import { createSecretsCipher } from './secretsCipher.js'
import { secretContexts } from './secretContexts.js'

const secrets = createSecretsCipher('github-webhook-route-test-key-0001')

function signedPush(secret: string): { raw: string; signature: string } {
  const raw = JSON.stringify({
    ref: 'refs/heads/main',
    before: 'a'.repeat(40),
    after: 'b'.repeat(40),
    repository: {
      name: 'site',
      full_name: 'victim-org/site',
      owner: { login: 'victim-org' },
    },
    installation: { id: 444444 },
    sender: { login: 'octocat' },
    head_commit: { id: 'b'.repeat(40) },
  })
  return {
    raw,
    signature: `sha256=${createHmac('sha256', secret).update(raw).digest('hex')}`,
  }
}

function testApp(pool: Pool): Hono {
  const app = new Hono()
  app.onError((error, c) => {
    if (error instanceof OfControlError) {
      return c.json(
        { error: { code: error.errorCode ?? 'REQUEST_REJECTED', message: error.message } },
        error.status as 400
      )
    }
    return c.json({ error: { code: 'INTERNAL', message: 'internal' } }, 500)
  })
  registerGitHubWebhook(app, { pool, secrets })
  return app
}

describe('GitHub webhook installation/App binding', () => {
  it('rejects a correctly signed delivery when the payload installation belongs to another App', async () => {
    const attackerSecret = 'attacker-webhook-secret'
    const connect = vi.fn()
    const query = vi.fn(async (sql: string, params?: unknown[]) => {
      if (sql.includes('select * from plane_github_apps where app_id=$1')) {
        const rows =
          params?.[0] === '777777'
            ? [
                {
                  app_id: '777777',
                  status: 'ACTIVE',
                  webhook_secret_enc: secrets.encrypt(
                    attackerSecret,
                    secretContexts.githubAppWebhookSecret('777777')
                  ),
                },
              ]
            : []
        return { rows, rowCount: rows.length }
      }
      if (sql.includes('select app_id from plane_github_installations where installation_id=$1')) {
        return { rows: [{ app_id: '123456' }], rowCount: 1 }
      }
      throw new Error(`unexpected query: ${sql}`)
    })
    const pool = { query, connect } as unknown as Pool
    const app = testApp(pool)
    const delivery = signedPush(attackerSecret)

    const response = await app.request('/api/integrations/github/webhook', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-github-delivery': randomUUID(),
        'x-github-event': 'push',
        'x-github-hook-installation-target-id': '777777',
        'x-hub-signature-256': delivery.signature,
      },
      body: delivery.raw,
    })

    expect(response.status).toBe(401)
    expect(((await response.json()) as { error: { code: string } }).error.code).toBe(
      'OF_GITHUB_SIGNATURE_INVALID'
    )
    expect(connect).not.toHaveBeenCalled()
  })

  it('rejects a payload installation that is not registered instead of ignoring it as unbound', async () => {
    const appSecret = 'app-webhook-secret'
    const connect = vi.fn()
    const query = vi.fn(async (sql: string, params?: unknown[]) => {
      if (sql.includes('select * from plane_github_apps where app_id=$1')) {
        return {
          rows: [
            {
              app_id: String(params?.[0]),
              status: 'ACTIVE',
              webhook_secret_enc: secrets.encrypt(
                appSecret,
                secretContexts.githubAppWebhookSecret(String(params?.[0]))
              ),
            },
          ],
          rowCount: 1,
        }
      }
      if (sql.includes('select app_id from plane_github_installations where installation_id=$1')) {
        return { rows: [], rowCount: 0 }
      }
      throw new Error(`unexpected query: ${sql}`)
    })
    const pool = { query, connect } as unknown as Pool
    const app = testApp(pool)
    const delivery = signedPush(appSecret)

    const response = await app.request('/api/integrations/github/webhook', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-github-delivery': randomUUID(),
        'x-github-event': 'push',
        'x-github-hook-installation-target-id': '777777',
        'x-hub-signature-256': delivery.signature,
      },
      body: delivery.raw,
    })

    expect(response.status).toBe(401)
    expect(connect).not.toHaveBeenCalled()
  })
})
