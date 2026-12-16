// @vitest-environment node
import { spawn, type ChildProcess } from 'node:child_process'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer, type IncomingHttpHeaders, type Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'

/**
 * Boots the real console server against a fake plane and exercises the
 * signed-out account routes (first-run setup, invitations, password resets):
 * relayed without a session, with the admin token and the browser address,
 * never with the browser's cookie, and only for the listed routes.
 */

let consoleProc: ChildProcess
let plane: Server
let publicDir = ''
let consolePort = 0
const ADMIN_TOKEN = 'console-account-links-admin-token'
const SESSION = 'ofs_' + 'c'.repeat(64)
interface Seen {
  method: string
  url: string
  headers: IncomingHttpHeaders
  body: string
}
let seen: Seen[] = []
let answer: { status: number; body: unknown; headers?: Record<string, string> } = {
  status: 200,
  body: { data: { required: true } },
}

beforeAll(async () => {
  publicDir = await mkdtemp(join(tmpdir(), 'openflare-console-account-'))
  await writeFile(join(publicDir, 'index.html'), '<!doctype html><title>console</title>')
  plane = createServer((req, res) => {
    let body = ''
    req.on('data', (chunk) => (body += String(chunk)))
    req.on('end', () => {
      seen.push({ method: req.method ?? '', url: req.url ?? '', headers: req.headers, body })
      res.writeHead(answer.status, { 'content-type': 'application/json', ...answer.headers })
      res.end(JSON.stringify(answer.body))
    })
  })
  await new Promise<void>((resolve) => plane.listen(0, '127.0.0.1', resolve))
  const planePort = (plane.address() as { port: number }).port
  consoleProc = spawn(process.execPath, [join(process.cwd(), 'server/main.mjs')], {
    env: {
      ...process.env,
      PORT: '0',
      PLANE_URL: `http://127.0.0.1:${planePort}`,
      PLANE_ADMIN_TOKEN: ADMIN_TOKEN,
      CONSOLE_AUTH_PASSWORD: 'console-account-links-password',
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
  seen = []
  answer = { status: 200, body: { data: { required: true } } }
})

const at = (path: string) => `http://127.0.0.1:${consolePort}${path}`
const post = (path: string, body: unknown, headers: Record<string, string> = {}) =>
  fetch(at(path), {
    method: 'POST',
    redirect: 'manual',
    headers: {
      'content-type': 'application/json',
      'x-openflare-console-request': '1',
      ...headers,
    },
    body: JSON.stringify(body),
  })

describe('signed-out account routes', () => {
  it('relays the setup status without a session', async () => {
    const res = await fetch(at('/api/v1/setup'))
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ data: { required: true } })
    expect(seen).toHaveLength(1)
    expect(seen[0]!.method).toBe('GET')
    expect(seen[0]!.url).toBe('/api/v1/setup')
    expect(seen[0]!.headers.authorization).toBe(`Bearer ${ADMIN_TOKEN}`)
    expect(seen[0]!.headers['x-openflare-client-ip']).toBeTruthy()
  })

  it('relays every listed POST with its body, without the browser cookie or credentials', async () => {
    const paths = [
      '/api/v1/setup/verify',
      '/api/v1/setup/complete',
      '/api/v1/invites/inspect',
      '/api/v1/invites/accept',
      '/api/v1/auth/password-reset',
      '/api/v1/auth/password-reset/complete',
    ]
    for (const path of paths) {
      const res = await post(
        path,
        { token: 'x' },
        { cookie: `of_session=${SESSION}`, authorization: 'Bearer ofw_' + 'd'.repeat(64) }
      )
      expect(res.status, path).toBe(200)
    }
    expect(seen.map((s) => s.url)).toEqual(paths)
    for (const s of seen) {
      expect(s.method).toBe('POST')
      expect(s.body).toBe('{"token":"x"}')
      expect(s.headers.cookie).toBeUndefined()
      expect(s.headers.authorization).toBe(`Bearer ${ADMIN_TOKEN}`)
    }
  })

  it('passes the plane status, error and Retry-After through', async () => {
    answer = {
      status: 429,
      body: { data: null, error: { code: 'OF_RATE_LIMITED', message: 'slow down' } },
      headers: { 'retry-after': '42' },
    }
    const res = await post('/api/v1/setup/verify', { token: 'x' })
    expect(res.status).toBe(429)
    expect(res.headers.get('retry-after')).toBe('42')
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe('OF_RATE_LIMITED')
  })

  it('needs the console request header on POSTs', async () => {
    const res = await fetch(at('/api/v1/invites/accept'), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    })
    expect(res.status).toBe(403)
    expect(seen).toHaveLength(0)
  })

  it('refuses an oversized body', async () => {
    const res = await post('/api/v1/invites/accept', { token: 'x'.repeat(20 * 1024) })
    expect(res.status).toBe(413)
    expect(seen).toHaveLength(0)
  })

  it('relays only the listed method and path pairs', async () => {
    // A GET of a POST-only route, an unlisted neighbour and a session route
    // all stay behind the session check.
    for (const res of [
      await fetch(at('/api/v1/setup/complete')),
      await post('/api/v1/invites', { email: 'a@example.com' }),
      await post('/api/v1/auth/invites/accept', { token: 'x' }),
      await post('/api/v1/setup', {}),
    ]) {
      expect(res.status).toBe(401)
    }
    expect(seen).toHaveLength(0)
  })

  it('matches the canonical path the plane routes', async () => {
    const res = await fetch(at('/api/v1//SETUP/'))
    expect(res.status).toBe(200)
    expect(seen[0]!.url).toBe('/api/v1/setup')
  })

  it('reports an unreadable plane answer as unavailable', async () => {
    answer = { status: 200, body: undefined }
    const res = await fetch(at('/api/v1/setup'))
    expect(res.status).toBe(502)
  })

  it('serves the account pages without a session', async () => {
    for (const path of [
      '/setup',
      '/forgot-password',
      `/invite/ofi_${'a'.repeat(64)}`,
      `/reset-password/ofr_${'b'.repeat(64)}`,
    ]) {
      const res = await fetch(at(path), { redirect: 'manual' })
      expect(res.status, path).toBe(200)
      expect(await res.text()).toContain('<title>console</title>')
    }
    // A malformed or truncated link still renders its page, which reports
    // the link invalid, instead of bouncing through sign-in.
    for (const path of ['/invite/nope', `/reset-password/ofi_${'a'.repeat(64)}`]) {
      const res = await fetch(at(path), { redirect: 'manual' })
      expect(res.status, path).toBe(200)
      expect(res.headers.get('referrer-policy'), path).toBe('no-referrer')
    }
    for (const path of ['/setup/x', `/invite/ofi_${'a'.repeat(64)}/extra`]) {
      const res = await fetch(at(path), { redirect: 'manual' })
      expect(res.status, path).toBe(302)
      // Never `next=/invite/<token>`: the token is not copied into a second URL.
      expect(res.headers.get('location'), path).toBe(
        path === '/setup/x' ? '/sign-in?next=%2Fsetup%2Fx' : '/sign-in'
      )
    }
  })
})
