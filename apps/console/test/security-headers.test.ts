// @vitest-environment node
import { spawn, type ChildProcess } from 'node:child_process'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer, request as httpRequest, type Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

/**
 * Boots the real console server against a placeholder plane and a tiny static
 * directory, then reads the headers of each response family: the SPA shell,
 * an immutable asset and a proxied plane API response.
 */
const SECURITY_HEADERS = {
  'x-frame-options': 'DENY',
  'content-security-policy': "frame-ancestors 'none'",
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'same-origin',
}

let consoleProc: ChildProcess
let plane: Server
let publicDir = ''
let consolePort = 0
const planeRequests: Array<{
  url?: string
  authorization?: string
  cookie?: string
  clientIp?: string
}> = []

beforeAll(async () => {
  publicDir = await mkdtemp(join(tmpdir(), 'openflare-console-headers-'))
  await writeFile(join(publicDir, 'index.html'), '<!doctype html><title>console</title>')
  await mkdir(join(publicDir, '_nuxt'))
  await writeFile(join(publicDir, '_nuxt', 'entry.js'), 'console.log("console")')

  plane = createServer((req, res) => {
    planeRequests.push({
      url: req.url,
      authorization: req.headers.authorization,
      cookie: req.headers.cookie,
      clientIp: req.headers['x-openflare-client-ip'] as string | undefined,
    })
    res.writeHead(200, { 'content-type': 'application/json' }).end('{"ok":true}')
  })
  await new Promise<void>((resolve) => plane.listen(0, '127.0.0.1', resolve))
  const planePort = (plane.address() as { port: number }).port

  consoleProc = spawn(process.execPath, [join(process.cwd(), 'server/main.mjs')], {
    env: {
      ...process.env,
      PORT: '0',
      PLANE_URL: `http://127.0.0.1:${planePort}`,
      PLANE_ADMIN_TOKEN: 'console-headers-token',
      CONSOLE_AUTH_PASSWORD: 'console-headers-password',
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

function assertSecurityHeaders(response: Response) {
  for (const [name, value] of Object.entries(SECURITY_HEADERS)) {
    expect(response.headers.get(name), name).toBe(value)
  }
  // Drain the body so the connection is reusable.
  return response.text()
}

function requestWithHost(method: string, path: string, host: string) {
  return new Promise<{ status: number; body: string }>((resolve, reject) => {
    const req = httpRequest(
      {
        host: '127.0.0.1',
        port: consolePort,
        path,
        method,
        headers: {
          host,
          'content-type': 'application/json',
          'x-openflare-console-request': '1',
        },
      },
      (res) => {
        let body = ''
        res.on('data', (chunk) => (body += String(chunk)))
        res.on('end', () => resolve({ status: res.statusCode ?? 0, body }))
      }
    )
    req.on('error', reject)
    req.end(method === 'GET' ? undefined : JSON.stringify({ token: 'ofi_' + 'a'.repeat(64) }))
  })
}

describe('console browser security headers', () => {
  it('sets them on the HTML shell', async () => {
    const response = await fetch(`http://127.0.0.1:${consolePort}/sign-in`)
    expect(response.status).toBe(200)
    expect(response.headers.get('content-type')).toContain('text/html')
    expect(await assertSecurityHeaders(response)).toContain('<title>console</title>')
  })

  it('uses no-referrer on account-link pages', async () => {
    const invite = 'ofi_' + 'a'.repeat(64)
    const reset = 'ofr_' + 'b'.repeat(64)
    for (const path of [
      `/invite/${invite}`,
      `/reset-password/${reset}`,
      `/%69nvite/${invite}`,
      // A malformed token renders the page's invalid-link state, not a redirect.
      '/invite/not-a-token',
    ]) {
      const response = await fetch(`http://127.0.0.1:${consolePort}${path}`)
      expect(response.status).toBe(200)
      expect(response.headers.get('referrer-policy')).toBe('no-referrer')
      expect(response.headers.get('x-frame-options')).toBe('DENY')
      expect(response.headers.get('content-security-policy')).toBe("frame-ancestors 'none'")
      expect(response.headers.get('x-content-type-options')).toBe('nosniff')
      await response.text()
    }
  })

  it('uses no-referrer when a malformed account-link path redirects to sign-in', async () => {
    const invite = 'ofi_' + 'a'.repeat(64)
    const response = await fetch(`http://127.0.0.1:${consolePort}/invite/${invite}/extra`, {
      redirect: 'manual',
    })
    expect(response.status).toBe(302)
    expect(response.headers.get('location')).toBe('/sign-in')
    expect(response.headers.get('referrer-policy')).toBe('no-referrer')
    await response.text()
  })

  it('refuses account-link calls carrying a password or token over cleartext non-loopback HTTP', async () => {
    for (const path of [
      '/api/v1/setup/verify',
      '/api/v1/setup/complete',
      '/api/v1/invites/inspect',
      '/api/v1/invites/accept',
      '/api/v1/auth/password-reset/complete',
      '/api/v1/auth/password-reset//complete',
    ]) {
      planeRequests.length = 0
      const response = await requestWithHost('POST', path, 'console.example.net')
      expect(response.status, path).toBe(400)
      expect(JSON.parse(response.body).error.code, path).toBe('OF_CONSOLE_INSECURE_ORIGIN')
      expect(planeRequests, path).toHaveLength(0)
    }
    // Neither the setup status nor asking for a reset link carries a secret.
    for (const [method, path] of [
      ['GET', '/api/v1/setup'],
      ['POST', '/api/v1/auth/password-reset'],
    ] as const) {
      planeRequests.length = 0
      const response = await requestWithHost(method, path, 'console.example.net')
      expect(response.status, path).toBe(200)
      expect(planeRequests, path).toHaveLength(1)
    }
    // Loopback over plain HTTP is still allowed, as for sign-in.
    planeRequests.length = 0
    const local = await requestWithHost('POST', '/api/v1/invites/inspect', 'localhost')
    expect(local.status).toBe(200)
    expect(planeRequests).toHaveLength(1)
  })

  it('sets them on static assets', async () => {
    const response = await fetch(`http://127.0.0.1:${consolePort}/_nuxt/entry.js`)
    expect(response.status).toBe(200)
    expect(response.headers.get('content-type')).toContain('text/javascript')
    await assertSecurityHeaders(response)
  })

  it('sets them on proxied API responses', async () => {
    const response = await fetch(`http://127.0.0.1:${consolePort}/healthz`)
    expect(response.status).toBe(200)
    expect(await assertSecurityHeaders(response)).toBe('{"ok":true}')
  })

  it('sets them on console-generated API errors', async () => {
    const response = await fetch(`http://127.0.0.1:${consolePort}/api/update/status`)
    expect(response.status).toBe(401)
    await assertSecurityHeaders(response)
  })
})
