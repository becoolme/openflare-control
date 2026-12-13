// @vitest-environment node
import { spawn, type ChildProcess } from 'node:child_process'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer, type Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

/**
 * Boots the real console server against a fake plane whose sign-out answer
 * is controlled per test, then exercises POST /api/v1/auth/sign-out: only a
 * plane-confirmed revocation may clear the cookie and report success.
 */

let consoleProc: ChildProcess
let plane: Server
let publicDir = ''
let consolePort = 0
let planeBehavior: { status: number; hang?: boolean } = { status: 200 }
const planeRequests: string[] = []

beforeAll(async () => {
  publicDir = await mkdtemp(join(tmpdir(), 'openflare-console-signout-'))
  await writeFile(join(publicDir, 'index.html'), '<!doctype html><title>console</title>')

  plane = createServer((req, res) => {
    planeRequests.push(`${req.method} ${req.url}`)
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
      cookie: 'of_session=ofs_' + 'a'.repeat(64),
    },
  })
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
