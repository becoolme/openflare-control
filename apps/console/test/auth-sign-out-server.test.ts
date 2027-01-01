// @vitest-environment node
import { spawn, type ChildProcess } from 'node:child_process'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer, type Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

/**
 * Boots the real console server against a fake plane whose sign-out answer
 * is controlled per test, then exercises POST /api/v1/auth/sign-out and a
 * sign-in that replaces a previous session: only a plane-confirmed
 * revocation may clear the cookie, report success, or issue a new cookie.
 */

let consoleProc: ChildProcess
let plane: Server
let publicDir = ''
let consolePort = 0
let planeBehavior: { status: number; hang?: boolean } = { status: 200 }
const planeRequests: string[] = []
const PREVIOUS_TOKEN = 'ofs_' + 'a'.repeat(64)
const NEW_TOKEN = 'ofs_' + 'b'.repeat(64)

beforeAll(async () => {
  publicDir = await mkdtemp(join(tmpdir(), 'openflare-console-signout-'))
  await writeFile(join(publicDir, 'index.html'), '<!doctype html><title>console</title>')

  plane = createServer((req, res) => {
    planeRequests.push(`${req.method} ${req.url} ${req.headers.authorization ?? ''}`)
    if (req.url?.includes('/api/v1/auth/sign-in')) {
      res.writeHead(201, { 'content-type': 'application/json' })
      res.end(
        JSON.stringify({
          data: {
            token: NEW_TOKEN,
            principal: { kind: 'admin', login: 'admin' },
            session: { expiresAt: new Date(Date.now() + 3600_000).toISOString() },
            secondFactorRequired: false,
            secondFactorMethods: [],
          },
        })
      )
      return
    }
    if (planeBehavior.hang) {
      // A dead mid-flight connection is the fast, deterministic form of a
      // network failure for the console's fetch.
      req.socket.destroy()
      return
    }
    res.writeHead(planeBehavior.status, { 'content-type': 'application/json' })
    if (planeBehavior.status === 200) {
      res.end(JSON.stringify({ data: { signedOut: true } }))
    } else {
      res.end(JSON.stringify({ error: { code: 'X' } }))
    }
  })
  await new Promise<void>((resolve) => plane.listen(0, '127.0.0.1', resolve))
  const planePort = (plane.address() as { port: number }).port

  consoleProc = spawn(process.execPath, [join(process.cwd(), 'server/main.mjs')], {
    env: {
      ...process.env,
      PORT: '0',
      PLANE_URL: `http://127.0.0.1:${planePort}`,
      PLANE_ADMIN_TOKEN: 'console-signout-token',
      CONSOLE_AUTH_PASSWORD: 'console-signout-password',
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

function signOutRequest() {
  return fetch(`http://127.0.0.1:${consolePort}/api/v1/auth/sign-out`, {
    method: 'POST',
    headers: {
      'x-openflare-console-request': '1',
      cookie: `of_session=${PREVIOUS_TOKEN}`,
    },
  })
}

function signInRequest(withPrevious = true) {
  return fetch(`http://127.0.0.1:${consolePort}/api/v1/auth/sign-in`, {
    method: 'POST',
    headers: {
      'x-openflare-console-request': '1',
      'content-type': 'application/json',
      ...(withPrevious ? { cookie: `of_session=${PREVIOUS_TOKEN}` } : {}),
    },
    body: JSON.stringify({ login: 'admin', password: 'console-signout-password' }),
  })
}

function setCookies(res: Response) {
  const headers = res.headers as Headers & { getSetCookie?: () => string[] }
  return headers.getSetCookie?.().join('\n') ?? res.headers.get('set-cookie') ?? ''
}

function planeSawSignOut(token: string) {
  return planeRequests.some(
    (r) => r.includes('/api/v1/auth/sign-out') && r.includes(`Session ${token}`)
  )
}

describe('console server sign-out', () => {
  it('clears the cookie and reports success when the plane confirms', async () => {
    planeBehavior = { status: 200 }
    const res = await signOutRequest()
    expect(res.status).toBe(200)
    expect((await res.json()).data.signedOut).toBe(true)
    expect(res.headers.get('set-cookie')).toMatch(/of_session=;/)
    expect(planeRequests.some((r) => r.includes('/api/v1/auth/sign-out'))).toBe(true)
  })

  it('treats a plane 4xx as an already-dead session and signs out', async () => {
    planeBehavior = { status: 400 }
    const res = await signOutRequest()
    expect(res.status).toBe(200)
    expect((await res.json()).data.signedOut).toBe(true)
  })

  it('keeps the cookie and answers 502 when the plane fails with a 5xx', async () => {
    planeBehavior = { status: 500 }
    const res = await signOutRequest()
    expect(res.status).toBe(502)
    const body = await res.json()
    expect(body.error.code).toBe('OF_SIGN_OUT_FAILED')
    // The cookie must survive so the user can retry — a cleared cookie here
    // would tell the victim the session ended while the token stays usable.
    expect(res.headers.get('set-cookie') ?? '').not.toMatch(/of_session=;/)
  })

  it('keeps the cookie and answers 502 when the plane connection fails', async () => {
    planeBehavior = { status: 200, hang: true }
    const res = await signOutRequest()
    expect(res.status).toBe(502)
    expect(res.headers.get('set-cookie') ?? '').not.toMatch(/of_session=;/)
  })
})

describe('console server sign-in replacing a previous session', () => {
  it('issues the new cookie when the plane confirms the previous session ended', async () => {
    planeBehavior = { status: 200 }
    planeRequests.length = 0
    const res = await signInRequest()
    expect(res.status).toBe(201)
    const body = await res.json()
    expect(body.data.principal.login).toBe('admin')
    expect(JSON.stringify(body)).not.toContain(NEW_TOKEN)
    expect(setCookies(res)).toContain(`of_session=${NEW_TOKEN}`)
    expect(planeSawSignOut(PREVIOUS_TOKEN)).toBe(true)
  })

  it('issues the new cookie when the plane positively rejects the previous session as dead', async () => {
    planeBehavior = { status: 400 }
    planeRequests.length = 0
    const res = await signInRequest()
    expect(res.status).toBe(201)
    expect(setCookies(res)).toContain(`of_session=${NEW_TOKEN}`)
    expect(planeSawSignOut(PREVIOUS_TOKEN)).toBe(true)
  })

  it('issues no new cookie and answers 502 when the plane does not confirm the previous session ended', async () => {
    planeBehavior = { status: 500 }
    planeRequests.length = 0
    const res = await signInRequest()
    expect(res.status).toBe(502)
    const body = await res.json()
    expect(body.error.code).toBe('OF_SIGN_IN_FAILED')
    const cookies = setCookies(res)
    // No new session reaches the browser, and the previous cookie is kept
    // so the user can retry the sign-in instead of being told it replaced
    // a session that is still live on the plane.
    expect(cookies).not.toContain(NEW_TOKEN)
    expect(cookies).not.toMatch(/of_session=;/)
    expect(planeSawSignOut(PREVIOUS_TOKEN)).toBe(true)
    // The just-issued token is sent back for revocation too (best-effort),
    // instead of simply being dropped while still live on the plane.
    expect(planeSawSignOut(NEW_TOKEN)).toBe(true)
  })

  it('issues no new cookie and answers 502 when revoking the previous session cannot reach the plane', async () => {
    planeBehavior = { status: 200, hang: true }
    planeRequests.length = 0
    const res = await signInRequest()
    expect(res.status).toBe(502)
    expect(setCookies(res)).not.toContain(NEW_TOKEN)
    expect(planeSawSignOut(PREVIOUS_TOKEN)).toBe(true)
  })

  it('signs in without any revocation when there is no previous session', async () => {
    planeBehavior = { status: 500 }
    planeRequests.length = 0
    const res = await signInRequest(false)
    expect(res.status).toBe(201)
    expect(setCookies(res)).toContain(`of_session=${NEW_TOKEN}`)
    expect(planeRequests.some((r) => r.includes('/api/v1/auth/sign-out'))).toBe(false)
  })
})
