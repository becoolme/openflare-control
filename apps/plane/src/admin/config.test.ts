import { Hono } from 'hono'
import { OfControlError } from 'openflare-control'
import { describe, expect, it, vi } from 'vitest'
import { createSecretsCipher } from '../secretsCipher.js'
import { registerConfig } from './config.js'
import type { AdminDeps } from './context.js'

interface ErrorBody {
  error: { code: string; message: string }
}

/**
 * The fake pool never returns a worker row, so any request that gets past the
 * platform-worker guard fails the cell lookup with 404. A guarded request
 * must instead be refused with 403 before the pool is queried at all.
 */
function appFor() {
  const query = vi.fn(async () => ({ rows: [] as unknown[] }))
  const app = new Hono()
  app.onError((error, c) =>
    error instanceof OfControlError
      ? c.json({ error: { code: error.errorCode, message: error.message } }, error.status as 403)
      : c.json({ error: { code: 'INTERNAL_ERROR', message: 'internal error' } }, 500)
  )
  registerConfig(app, {
    pool: { query },
    secrets: createSecretsCipher('config-test-secrets-key-00001'),
  } as unknown as AdminDeps)
  return { app, query }
}

async function call(
  app: Hono,
  method: 'PUT' | 'DELETE',
  path: string
): Promise<{ status: number; body: ErrorBody }> {
  const res = await app.request(path, {
    method,
    headers: { 'content-type': 'application/json' },
    body:
      method === 'PUT' ? JSON.stringify({ value: 'attacker-known-value-0123456789' }) : undefined,
  })
  return { status: res.status, body: (await res.json()) as ErrorBody }
}

const envPath = (name: string, kind: 'vars' | 'secrets') =>
  `/api/v1/cells/cell-1/teams/team-1/workers/${name}/${kind}/BROWSER_RUN_TOKEN`

const mutatingRequests: { method: 'PUT' | 'DELETE'; kind: 'vars' | 'secrets' }[] = [
  { method: 'PUT', kind: 'vars' },
  { method: 'DELETE', kind: 'vars' },
  { method: 'PUT', kind: 'secrets' },
  { method: 'DELETE', kind: 'secrets' },
]

describe('worker env routes guard platform-managed Workers', () => {
  it('refuses every mutating var/secret route for a sys-* Worker before any lookup', async () => {
    const { app, query } = appFor()
    for (const { method, kind } of mutatingRequests) {
      const res = await call(app, method, envPath('sys-browser-run-runner', kind))
      expect(res.status, `${method} ${kind}`).toBe(403)
      expect(res.body.error.message, `${method} ${kind}`).toBe(
        'This Worker is managed by the platform'
      )
    }
    // The guard runs before the cell lookup, so no allocation or mutation
    // downstream of it is reachable with a known runner token.
    expect(query).not.toHaveBeenCalled()
  })

  it('refuses every mutating var/secret route for a preview Worker before any lookup', async () => {
    const { app, query } = appFor()
    for (const { method, kind } of mutatingRequests) {
      const res = await call(app, method, envPath('pr-7--app', kind))
      expect(res.status, `${method} ${kind}`).toBe(403)
      expect(res.body.error.code, `${method} ${kind}`).toBe('OF_PREVIEW_MANAGED')
      expect(res.body.error.message, `${method} ${kind}`).toBe(
        'This Worker is a pull request preview; manage it through the previews API'
      )
    }
    expect(query).not.toHaveBeenCalled()
  })

  it('lets an ordinary Worker name through to the cell lookup', async () => {
    const { app, query } = appFor()
    const res = await call(app, 'PUT', envPath('app', 'secrets'))
    expect(res.status).toBe(404)
    expect(res.body.error.message).toBe('Worker not found')
    expect(query).toHaveBeenCalledTimes(1)
  })
})
