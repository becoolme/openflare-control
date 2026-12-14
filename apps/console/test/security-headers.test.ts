// @vitest-environment node
import { spawn, type ChildProcess } from 'node:child_process'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer, type Server } from 'node:http'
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

beforeAll(async () => {
  publicDir = await mkdtemp(join(tmpdir(), 'openflare-console-headers-'))
  await writeFile(join(publicDir, 'index.html'), '<!doctype html><title>console</title>')
  await mkdir(join(publicDir, '_nuxt'))
  await writeFile(join(publicDir, '_nuxt', 'entry.js'), 'console.log("console")')

  plane = createServer((_req, res) => {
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

describe('console browser security headers', () => {
  it('sets them on the HTML shell', async () => {
    const response = await fetch(`http://127.0.0.1:${consolePort}/sign-in`)
    expect(response.status).toBe(200)
    expect(response.headers.get('content-type')).toContain('text/html')
    expect(await assertSecurityHeaders(response)).toContain('<title>console</title>')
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
