import { Hono, type Context } from 'hono'
import { OfControlError } from 'openflare-control'
import { describe, expect, it } from 'vitest'
import { opSubmitter, requireBearerMasterToken, requireMasterToken, workerName } from './context.js'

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

describe('workerName schema', () => {
  it('accepts canonical names up to 63 characters', () => {
    for (const name of ['a', '1', 'api', 'a-b', 'a-1-b', 'a'.repeat(63), 'a-' + 'b'.repeat(61)]) {
      expect(workerName.safeParse(name).success, name).toBe(true)
    }
  })

  it('rejects `--` and leading/trailing hyphens the snapshot validator excludes', () => {
    // `--` is the `<worker>--<team>` separator: `a--b` used to be created and
    // then silently dropped from every snapshot. Trailing hyphens are
    // excluded by the same canonical rule.
    for (const name of ['a--b', 'a---b', 'a-', 'ab-', '-a', 'a'.repeat(64), 'Api', 'a_b', '']) {
      expect(workerName.safeParse(name).success, name).toBe(false)
    }
  })
})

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

describe('requireBearerMasterToken', () => {
  function bearerGate(deps: { adminToken?: string }, options: GateOptions = {}): Hono {
    const app = new Hono()
    app.use('/gate', async (c, next) => {
      if (options.masterPrincipal) c.set('masterPrincipal', true)
      await next()
    })
    app.post('/gate', (c) => {
      requireBearerMasterToken(c, deps, options.code, options.message)
      return c.json({ ok: true })
    })
    app.onError((error, c) => {
      if (!(error instanceof OfControlError)) throw error
      return c.json({ code: error.errorCode, message: error.message }, error.status as 403)
    })
    return app
  }

  it('accepts only the configured master bearer token', async () => {
    const res = await call(bearerGate({ adminToken: ADMIN }), {
      authorization: `Bearer ${ADMIN}`,
    })
    expect(res.status).toBe(200)
    expect(res.body).toEqual({ ok: true })
  })

  it('rejects an admin console session resolved to the master principal', async () => {
    // A session principal carries `Authorization: Session …`, never a
    // master bearer, and must not pass even though isMaster(c) is true.
    const headerSets: Record<string, string>[] = [
      { authorization: 'Session ofs_0123456789abcdef0123456789abcdef0123456789abcdef0123456789' },
      {},
    ]
    for (const headers of headerSets) {
      const res = await call(bearerGate({ adminToken: ADMIN }, { masterPrincipal: true }), headers)
      expect(res.status, JSON.stringify(headers)).toBe(403)
      expect(res.body.code).toBe('OF_CREDENTIAL_MASTER_ONLY')
    }
  })

  it('rejects every bearer when the deployment has no admin token', async () => {
    const res = await call(bearerGate({}, { masterPrincipal: true }), {
      authorization: `Bearer ${ADMIN}`,
    })
    expect(res.status).toBe(403)
    expect(res.body.code).toBe('OF_CREDENTIAL_MASTER_ONLY')
  })

  it('uses the caller-provided error code and message', async () => {
    const res = await call(
      bearerGate({ adminToken: ADMIN }, { masterPrincipal: true, code: 'OF_AUDIT_MASTER_ONLY' }),
      { authorization: 'Session ofs_0123456789abcdef0123456789abcdef0123456789abcdef0123456789' }
    )
    expect(res.status).toBe(403)
    expect(res.body.code).toBe('OF_AUDIT_MASTER_ONLY')
  })
})

describe('opSubmitter', () => {
  async function submitterFor(setup: (c: Context) => void) {
    const app = new Hono()
    app.get('/submitter', (c) => {
      setup(c)
      return c.json(opSubmitter(c))
    })
    const res = await app.request('/submitter')
    return res.json()
  }

  it('records scoped operator keys before broader principals', async () => {
    const body = await submitterFor((c) => {
      c.set('masterPrincipal', true)
      c.set('apiKey', {
        id: 'key-id',
        label: 'deploy key',
        scopes: ['kv:write'],
        createdAt: null,
        expiresAt: null,
        lastUsedAt: null,
      })
    })
    expect(body).toEqual({ kind: 'api_key', id: 'key-id', label: 'deploy key' })
  })

  it('records member API keys before the owning member identity', async () => {
    const body = await submitterFor((c) => {
      c.set('member', { login: 'alice' } as never)
      c.set('memberApiKey', {
        id: 'member-key-id',
        login: 'alice',
        label: 'alice automation',
        prefix: 'ofp_abcd',
        scopes: ['observability:read'],
        teams: null,
        createdAt: null,
        expiresAt: null,
        lastUsedAt: null,
      })
    })
    expect(body).toEqual({ kind: 'member_api_key', id: 'member-key-id', label: 'alice automation' })
  })

  it('records member sessions and the master principal distinctly', async () => {
    await expect(
      submitterFor((c) => c.set('member', { login: 'alice' } as never))
    ).resolves.toEqual({ kind: 'member', id: 'alice', label: null })
    await expect(submitterFor((c) => c.set('masterPrincipal', true))).resolves.toEqual({
      kind: 'admin',
      id: 'master',
      label: null,
    })
  })
})
