// @vitest-environment node
import { spawn, type ChildProcess } from 'node:child_process'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer, type Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'

/**
 * Boots the real console server against a fake plane and exercises the
 * passwordless passkey relay: the options call parks the plane's pending
 * sign-in id in an HttpOnly cookie (never in the page's body), the sign-in
 * call takes it from there, the plane's session token becomes the session
 * cookie and is stripped from the answer, and the pending cookie is cleared
 * whatever the outcome.
 */

let consoleProc: ChildProcess
let plane: Server
let publicDir = ''
let consolePort = 0
const PENDING = 'ofpp_' + 'c'.repeat(64)
const TOKEN = 'ofs_' + 'd'.repeat(64)
const ADMIN = 'console-passkey-admin-token'
interface Seen {
  url: string
  authorization: string
  clientIp: string
  body: string
}
const seen: Seen[] = []
let signInAnswer: { status: number; body: unknown } = { status: 201, body: {} }

beforeAll(async () => {
  publicDir = await mkdtemp(join(tmpdir(), 'openflare-console-passkey-'))
  await writeFile(join(publicDir, 'index.html'), '<!doctype html><title>console</title>')

  plane = createServer((req, res) => {
    let body = ''
    req.on('data', (chunk) => (body += String(chunk)))
    req.on('end', () => {
      seen.push({
        url: req.url ?? '',
        authorization: String(req.headers.authorization ?? ''),
        clientIp: String(req.headers['x-openflare-client-ip'] ?? ''),
        body,
      })
      res.setHeader('content-type', 'application/json')
      if (req.url === '/api/v1/auth/passkey/options') {
        res.writeHead(200)
        res.end(
          JSON.stringify({
            data: {
              pendingId: PENDING,
              options: { challenge: 'abc', allowCredentials: [] },
              expiresAt: new Date(Date.now() + 120_000).toISOString(),
            },
          })
        )
        return
      }
      if (req.url === '/api/v1/auth/passkey/sign-in') {
        res.writeHead(signInAnswer.status)
        res.end(JSON.stringify(signInAnswer.body))
        return
      }
      res.writeHead(404)
      res.end(JSON.stringify({ error: { code: 'OF_NOT_FOUND' } }))
    })
  })
  await new Promise<void>((resolve) => plane.listen(0, '127.0.0.1', resolve))
  const planePort = (plane.address() as { port: number }).port

  consoleProc = spawn(process.execPath, [join(process.cwd(), 'server/main.mjs')], {
    env: {
      ...process.env,
      PORT: '0',
      PLANE_URL: `http://127.0.0.1:${planePort}`,
      PLANE_ADMIN_TOKEN: ADMIN,
      CONSOLE_AUTH_PASSWORD: 'console-passkey-password',
      CONSOLE_PUBLIC_DIR: publicDir,
    },
    stdio: 'pipe',
  })
  consolePort = await new Promise<number>((resolve, reject) => {
    let output = ''
    consoleProc.stdout?.on('data', (chunk) => {
      output += String(chunk)
      const match = output.match(/listening on :(\d+)/)
      if (match) resolve(Number(match[1]))
    })
    consoleProc.stderr?.on('data', (chunk) => {
      output += String(chunk)
    })
    consoleProc.once('exit', (code) => reject(new Error(`console exited early: ${code}`)))
    setTimeout(() => reject(new Error(`console did not start: ${output}`)), 8000)
  })
})

afterAll(async () => {
  if (consoleProc && consoleProc.exitCode === null) {
    const exited = new Promise<void>((resolve) => consoleProc.once('exit', () => resolve()))
    consoleProc.kill('SIGTERM')
    await exited
  }
  await new Promise<void>((resolve) => plane.close(() => resolve()))
  if (publicDir) await rm(publicDir, { recursive: true, force: true })
})

beforeEach(() => {
  seen.length = 0
  signInAnswer = {
    status: 201,
    body: {
      data: {
        token: TOKEN,
        aal: 2,
        principal: { kind: 'admin', login: 'admin' },
        session: { expiresAt: new Date(Date.now() + 3600_000).toISOString() },
        secondFactorRequired: false,
      },
    },
  }
})

const url = (path: string) => `http://127.0.0.1:${consolePort}${path}`
const csrf = { 'x-openflare-console-request': '1', 'content-type': 'application/json' }

function setCookies(res: Response) {
  const headers = res.headers as Headers & { getSetCookie?: () => string[] }
  return headers.getSetCookie?.() ?? []
}

function startOptions(headers: Record<string, string> = csrf) {
  return fetch(url('/api/v1/auth/passkey/options'), { method: 'POST', headers, body: '{}' })
}

function finish(cookie: string | null, body: unknown = { response: { id: 'cred' } }) {
  return fetch(url('/api/v1/auth/passkey/sign-in'), {
    method: 'POST',
    headers: { ...csrf, ...(cookie ? { cookie } : {}) },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  })
}

describe('console server passwordless passkey relay', () => {
  it('parks the pending sign-in id in an HttpOnly cookie, not in the body', async () => {
    const res = await startOptions()
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.data.options.challenge).toBe('abc')
    expect(JSON.stringify(body)).not.toContain(PENDING)
    const cookie = setCookies(res).find((c) => c.startsWith('of_passkey_signin='))
    expect(cookie).toContain(PENDING)
    expect(cookie).toMatch(/HttpOnly/)
    expect(cookie).toMatch(/SameSite=Strict/)
    expect(cookie).toMatch(/Max-Age=\d+/)
    // Relayed with the console's admin bearer and the browser's address.
    expect(seen[0].authorization).toBe(`Bearer ${ADMIN}`)
    expect(seen[0].clientIp).not.toBe('')
  })

  it('refuses the options call without the console request header', async () => {
    const res = await startOptions({ 'content-type': 'application/json' })
    expect(res.status).toBe(403)
    expect(seen).toHaveLength(0)
  })

  it('relays the assertion with the cookie id and sets the session cookie', async () => {
    const res = await finish(`of_passkey_signin=${PENDING}`)
    expect(res.status).toBe(201)
    const body = await res.json()
    expect(body.data.principal.login).toBe('admin')
    expect(JSON.stringify(body)).not.toContain(TOKEN)
    const cookies = setCookies(res)
    expect(cookies.some((c) => c.startsWith(`of_session=${TOKEN}`))).toBe(true)
    expect(cookies.some((c) => /^of_passkey_signin=;.*Max-Age=0/.test(c))).toBe(true)
    const relayed = seen.find((s) => s.url === '/api/v1/auth/passkey/sign-in')!
    expect(JSON.parse(relayed.body)).toEqual({ pendingId: PENDING, response: { id: 'cred' } })
    expect(relayed.authorization).toBe(`Bearer ${ADMIN}`)
  })

  it('answers a sign-in with no pending cookie as expired, without asking the plane', async () => {
    const res = await finish(null)
    expect(res.status).toBe(401)
    expect((await res.json()).error.code).toBe('OF_PASSKEY_SIGN_IN_EXPIRED')
    expect(seen).toHaveLength(0)
  })

  it('ignores a malformed pending cookie', async () => {
    const res = await finish('of_passkey_signin=ofpp_short')
    expect(res.status).toBe(401)
    expect(seen).toHaveLength(0)
  })

  it.each([['not json'], [{}], [{ response: null }], [{ response: [] }]])(
    'rejects a body without an assertion object (%j)',
    async (body) => {
      const res = await finish(`of_passkey_signin=${PENDING}`, body)
      expect(res.status).toBe(400)
      expect((await res.json()).error.code).toBe('OF_INVALID_REQUEST')
      expect(seen).toHaveLength(0)
    }
  )

  it('passes a plane refusal through and still clears the pending cookie', async () => {
    signInAnswer = {
      status: 401,
      body: { data: null, error: { code: 'OF_PASSKEY_SIGN_IN_FAILED', message: 'no' } },
    }
    const res = await finish(`of_passkey_signin=${PENDING}`)
    expect(res.status).toBe(401)
    expect((await res.json()).error.code).toBe('OF_PASSKEY_SIGN_IN_FAILED')
    const cookies = setCookies(res)
    expect(cookies.some((c) => /^of_passkey_signin=;.*Max-Age=0/.test(c))).toBe(true)
    expect(cookies.some((c) => c.startsWith(`of_session=${TOKEN}`))).toBe(false)
  })
})
