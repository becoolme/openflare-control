import { Hono } from 'hono'
import { OfControlError } from 'openflare-control'
import { describe, expect, it } from 'vitest'
import { requireMasterToken } from './context.js'

const ADMIN = 'context-admin-token-0123456789'

interface GateOptions {
  masterPrincipal?: boolean
  code?: string
  message?: string
}

/** A minimal app whose only route runs the shared master-token gate. */
function gate(deps: { adminToken?: string }, options: GateOptions = {}): Hono {
  const app = new Hono()
  app.use('/gate', async (c, next) => {
    if (options.masterPrincipal) c.set('masterPrincipal', true)
    await next()
  })
  app.post('/gate', (c) => {
    requireMasterToken(c, deps, options.code, options.message)
    return c.json({ ok: true })
  })
  app.onError((error, c) => {
    if (!(error instanceof OfControlError)) throw error
    return c.json({ code: error.errorCode, message: error.message }, error.status as 403)
  })
  return app
}

async function call(
  app: Hono,
  headers: Record<string, string> = {}
): Promise<{ status: number; body: { ok?: boolean; code?: string; message?: string } }> {
  const res = await app.request('/gate', { method: 'POST', headers })
  return { status: res.status, body: (await res.json()) as { ok?: boolean; code?: string } }
}

describe('requireMasterToken', () => {
  it('refuses every bearer when the deployment has no admin token', async () => {
    const res = await call(gate({}), { authorization: `Bearer ${ADMIN}` })
    expect(res.status).toBe(403)
    expect(res.body.code).toBe('OF_CREDENTIAL_MASTER_ONLY')
  })

  it('refuses a wrong bearer token', async () => {
    const res = await call(gate({ adminToken: ADMIN }), {
      authorization: 'Bearer not-the-master-token',
    })
    expect(res.status).toBe(403)
    expect(res.body.code).toBe('OF_CREDENTIAL_MASTER_ONLY')
  })

  it('refuses an empty bearer or a missing Authorization header', async () => {
    const headersToTry: Record<string, string>[] = [
      { authorization: 'Bearer ' },
      { authorization: 'Bearer' },
      { authorization: '' },
      {},
    ]
    for (const headers of headersToTry) {
      const res = await call(gate({ adminToken: ADMIN }), headers)
      expect(res.status, JSON.stringify(headers)).toBe(403)
      expect(res.body.code).toBe('OF_CREDENTIAL_MASTER_ONLY')
    }
  })

  it('accepts the configured master token', async () => {
    const res = await call(gate({ adminToken: ADMIN }), { authorization: `Bearer ${ADMIN}` })
    expect(res.status).toBe(200)
    expect(res.body).toEqual({ ok: true })
  })

  it('accepts an admin console session resolved to the master principal', async () => {
    const res = await call(gate({ adminToken: ADMIN }, { masterPrincipal: true }))
    expect(res.status).toBe(200)
    expect(res.body).toEqual({ ok: true })
  })

  it('uses the caller-provided error code and message', async () => {
    const res = await call(
      gate(
        { adminToken: ADMIN },
        { code: 'OF_CUSTOM_MASTER_ONLY', message: 'This surface is master-only' }
      ),
      { authorization: 'Bearer nope' }
    )
    expect(res.status).toBe(403)
    expect(res.body).toEqual({
      code: 'OF_CUSTOM_MASTER_ONLY',
      message: 'This surface is master-only',
    })
  })
})
