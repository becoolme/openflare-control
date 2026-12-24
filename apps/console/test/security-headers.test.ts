// @vitest-environment node
import { spawn, type ChildProcess } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer, request as httpRequest, type Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
// @ts-expect-error — plain .mjs module, no types
import {
  STRICT_TRANSPORT_SECURITY,
  collectInlineScriptHashes,
  contentSecurityPolicy,
  inlineScriptHashes,
} from '../server/securityHeaders.mjs'

/**
 * Boots the real console server against a placeholder plane and a tiny static
 * directory, then reads the headers of each response family: the SPA shell,
 * an immutable asset and a proxied plane API response.
 *
 * The placeholder shell mirrors the built SPA's inline scripts (import map,
 * theme bootstrap, language bootstrap, `__NUXT__` config, plus a JSON data
 * block that must not be hashed), so the pinned policy below proves the
 * server hashes the shell it actually serves. A loosening (or a new inline
 * script) is a visible diff in the literal `EXPECTED_CSP`.
 */
const THEME_SCRIPT =
  "try{var t=localStorage.getItem('openflare-theme');if(t!=='light'&&t!=='dark')t=matchMedia('(prefers-color-scheme: light)').matches?'light':'dark';document.documentElement.dataset.theme=t}catch(e){document.documentElement.dataset.theme='dark'}"
const LANG_SCRIPT =
  "try{var l=null;try{l=localStorage.getItem('openflare-locale')}catch(e){}if(l!=='en'&&l!=='zh-CN'&&l!=='zh-TW'){l='en';var ls=navigator.languages&&navigator.languages.length?navigator.languages:[navigator.language];for(var i=0;i<ls.length;i++){var x=String(ls[i]).toLowerCase();if(x.indexOf('zh')!==0)continue;var p=x.split('-');l=x.indexOf('hant')>=0||p.indexOf('tw')>=0||p.indexOf('hk')>=0||p.indexOf('mo')>=0?'zh-TW':'zh-CN';break}}document.documentElement.lang=l}catch(e){document.documentElement.lang='en'}"
const IMPORTMAP_SCRIPT = '{"imports":{"#entry":"/_nuxt/entry.js"}}'
const NUXT_CONFIG_SCRIPT =
  'window.__NUXT__={};window.__NUXT__.config={public:{},app:{baseURL:"/",buildId:"test-build",buildAssetsDir:"/_nuxt/",cdnURL:""}}'
const DATA_SCRIPT = '[{"prerenderedAt":1,"serverRendered":2},123,false]'
const EXPECTED_CSP =
  "default-src 'self'; " +
  "script-src 'self' 'sha256-6Z1TYmzvA5yaX/qxY+fW/2VTsSZzSPh9YKF2//dbfew=' 'sha256-K6k8ToV357BQonye82jBR7hd7TNJGwMpTQQqaEmn+d8=' 'sha256-YwFLm10551Y8yg/xFi7mxyOQBFPn8NO8Zfzs2vMQ52g=' 'sha256-Z0lRQAl9KCSFUJmTDBTkXOOAAsOiTZMUvYcTIGW1Abk='; " +
  "style-src 'self' 'unsafe-inline'; " +
  "font-src 'self'; " +
  "img-src 'self' data: blob:; " +
  "connect-src 'self'; " +
  "worker-src 'self'; " +
  "frame-src 'none'; " +
  "object-src 'none'; " +
  "base-uri 'self'; " +
  "form-action 'self'; " +
  "frame-ancestors 'none'"
const SECURITY_HEADERS = {
  'x-frame-options': 'DENY',
  'content-security-policy': EXPECTED_CSP,
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'same-origin',
}

let consoleProc: ChildProcess
let proxyConsoleProc: ChildProcess
let plane: Server
let publicDir = ''
let consolePort = 0
let proxyConsolePort = 0
const planeRequests: Array<{
  url?: string
  authorization?: string
  cookie?: string
  clientIp?: string
}> = []

async function startConsole(planePort: number, extraEnv: Record<string, string> = {}) {
  const proc = spawn(process.execPath, [join(process.cwd(), 'server/main.mjs')], {
    env: {
      ...process.env,
      PORT: '0',
      PLANE_URL: `http://127.0.0.1:${planePort}`,
      PLANE_ADMIN_TOKEN: 'console-headers-token',
      CONSOLE_AUTH_PASSWORD: 'console-headers-password',
      CONSOLE_PUBLIC_DIR: publicDir,
      CONSOLE_TRUST_PROXY: '',
      ...extraEnv,
    },
    stdio: 'pipe',
  })
  const port = await new Promise<number>((resolve, reject) => {
    let output = ''
    proc.stdout?.on('data', (chunk) => {
      output += String(chunk)
      const match = output.match(/listening on :(\d+)/)
      if (match) resolve(Number(match[1]))
    })
    proc.stderr?.on('data', (chunk) => {
      output += String(chunk)
    })
    proc.once('exit', (code) => reject(new Error(`console exited early: ${code}`)))
    setTimeout(() => reject(new Error(`console did not start: ${output}`)), 8000)
  })
  return { proc, port }
}

beforeAll(async () => {
  publicDir = await mkdtemp(join(tmpdir(), 'openflare-console-headers-'))
  await writeFile(
    join(publicDir, 'index.html'),
    '<!doctype html><title>console</title>' +
      `<script type="importmap">${IMPORTMAP_SCRIPT}</script>` +
      `<script>${THEME_SCRIPT}</script>` +
      `<script>${LANG_SCRIPT}</script>` +
      `<script>${NUXT_CONFIG_SCRIPT}</script>` +
      `<script type="application/json" data-nuxt-data="nuxt-app">${DATA_SCRIPT}</script>` +
      '<script type="module" src="/_nuxt/entry.js"></script>'
  )
  // A nested shell with the same inline script: the startup hash scan walks
  // the whole directory but deduplicates.
  await mkdir(join(publicDir, 'nested'))
  await writeFile(join(publicDir, 'nested', 'page.html'), `<script>${THEME_SCRIPT}</script>`)
  // Not HTML: a script that appears only here must not enter the policy.
  await writeFile(join(publicDir, 'notes.txt'), '<script>txtOnly()</script>')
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

  const started = await startConsole(planePort)
  consoleProc = started.proc
  consolePort = started.port
  // Second instance behind a TLS-terminating proxy that the console trusts.
  const proxied = await startConsole(planePort, { CONSOLE_TRUST_PROXY: 'true' })
  proxyConsoleProc = proxied.proc
  proxyConsolePort = proxied.port
})

afterAll(async () => {
  for (const proc of [consoleProc, proxyConsoleProc]) {
    if (proc && proc.exitCode === null) {
      const exited = new Promise<void>((resolve) => proc.once('exit', () => resolve()))
      proc.kill('SIGTERM')
      await exited
    }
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

/** A GET against a chosen console port with caller-controlled headers
 *  (Host/Origin/X-Forwarded-Proto), for the HSTS classification. */
function requestRaw(
  port: number,
  path: string,
  headers: Record<string, string>
): Promise<{
  status: number
  headers: Record<string, string | string[] | undefined>
  body: string
}> {
  return new Promise((resolve, reject) => {
    const req = httpRequest({ host: '127.0.0.1', port, path, method: 'GET', headers }, (res) => {
      let body = ''
      res.on('data', (chunk) => (body += String(chunk)))
      res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body }))
    })
    req.on('error', reject)
    req.end()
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
      expect(response.headers.get('content-security-policy')).toBe(EXPECTED_CSP)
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

  it('serves the GitHub relay page under the same policy, with no inline script', async () => {
    const response = await fetch(
      `http://127.0.0.1:${consolePort}/api/v1/git-deploy/github-app/manifest/callback` +
        '?code=abc&state=s1'
    )
    expect(response.status).toBe(200)
    expect(response.headers.get('content-security-policy')).toBe(EXPECTED_CSP)
    const body = await response.text()
    expect(body).not.toContain('<script')
    expect(body).toContain('http-equiv="refresh"')
    expect(body).toContain('of_relay=1')
  })

  it('omits HSTS on plain-HTTP loopback', async () => {
    const response = await fetch(`http://127.0.0.1:${consolePort}/sign-in`)
    expect(response.status).toBe(200)
    expect(response.headers.get('strict-transport-security')).toBeNull()
    await response.text()
  })

  it('emits HSTS in secure-cookie mode (https Origin, TLS terminated upstream)', async () => {
    const response = await requestRaw(consolePort, '/sign-in', {
      host: 'console.example.net',
      origin: 'https://console.example.net',
    })
    expect(response.status).toBe(200)
    expect(response.headers['strict-transport-security']).toBe(STRICT_TRANSPORT_SECURITY)
    expect(response.headers['content-security-policy']).toBe(EXPECTED_CSP)
  })

  it('emits HSTS behind a trusted TLS proxy and ignores a forged proto when untrusted', async () => {
    const trusted = await requestRaw(proxyConsolePort, '/sign-in', {
      host: 'console.example.net',
      'x-forwarded-proto': 'https',
    })
    expect(trusted.status).toBe(200)
    expect(trusted.headers['strict-transport-security']).toBe(STRICT_TRANSPORT_SECURITY)

    const forged = await requestRaw(consolePort, '/sign-in', {
      host: 'console.example.net',
      'x-forwarded-proto': 'https',
    })
    expect(forged.headers['strict-transport-security']).toBeUndefined()

    const plain = await requestRaw(proxyConsolePort, '/sign-in', {
      host: '127.0.0.1',
      'x-forwarded-proto': 'http',
    })
    expect(plain.headers['strict-transport-security']).toBeUndefined()
  })
})

describe('securityHeaders module', () => {
  const hash = (body: string) => createHash('sha256').update(body).digest('base64')

  it('hashes inline executable scripts and skips data blocks and external scripts', () => {
    const html =
      `<script type="importmap">${IMPORTMAP_SCRIPT}</script>` +
      `<script>${THEME_SCRIPT}</script>` +
      `<script type="module">boot()</script>` +
      `<script type="application/json">${DATA_SCRIPT}</script>` +
      '<script src="/_nuxt/entry.js"></script>' +
      `<script>${THEME_SCRIPT}</script>` +
      '<script></script>'
    expect(inlineScriptHashes(html)).toEqual([
      hash(IMPORTMAP_SCRIPT),
      hash(THEME_SCRIPT),
      hash('boot()'),
    ])
  })

  it('parses attributes with quoted `>` and MIME parameters', () => {
    const html =
      '<script data-note="a>b" type="text/javascript; charset=utf-8">quoted()</script>' +
      "<script data-note='x>y'>single()</script>"
    expect(inlineScriptHashes(html)).toEqual([hash('quoted()'), hash('single()')])
  })

  it('builds the pinned policy, sorting hashes and dropping non-hash tokens', () => {
    const policy = contentSecurityPolicy([
      hash(NUXT_CONFIG_SCRIPT),
      hash(THEME_SCRIPT),
      hash(THEME_SCRIPT),
      "x'; script-src *",
      '',
    ])
    expect(policy).toBe(
      "default-src 'self'; " +
        `script-src 'self' 'sha256-${hash(THEME_SCRIPT)}' 'sha256-${hash(NUXT_CONFIG_SCRIPT)}'; ` +
        "style-src 'self' 'unsafe-inline'; " +
        "font-src 'self'; " +
        "img-src 'self' data: blob:; " +
        "connect-src 'self'; " +
        "worker-src 'self'; " +
        "frame-src 'none'; " +
        "object-src 'none'; " +
        "base-uri 'self'; " +
        "form-action 'self'; " +
        "frame-ancestors 'none'"
    )
    // script-src carries no 'unsafe-inline' (only style-src does).
    expect(policy.split('; ').find((d) => d.startsWith('script-src'))).not.toContain(
      'unsafe-inline'
    )
    expect(contentSecurityPolicy()).toContain("script-src 'self';")
  })

  it('collects hashes from every HTML file in the public directory, deduplicated', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'openflare-console-hash-'))
    try {
      await mkdir(join(dir, 'nested'))
      await writeFile(join(dir, 'index.html'), `<script>${THEME_SCRIPT}</script>`)
      await writeFile(join(dir, 'nested', 'page.html'), `<script>${THEME_SCRIPT}</script>`)
      await writeFile(join(dir, 'ignored.txt'), `<script>${IMPORTMAP_SCRIPT}</script>`)
      expect(collectInlineScriptHashes(dir)).toEqual([hash(THEME_SCRIPT)])
      expect(collectInlineScriptHashes(join(dir, 'missing'))).toEqual([])
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  // The built SPA (CI builds it before running this suite) must keep
  // exactly the inline scripts the server hashes: the import map, the
  // theme bootstrap, the language bootstrap and the `__NUXT__` config. A
  // new one is a conscious addition, and a bootstrap-script edit must move
  // its hash with it.
  const builtDir = join(process.cwd(), '.output', 'public')
  it.skipIf(!existsSync(join(builtDir, 'index.html')))(
    'hashes the inline scripts of the real built SPA, bootstraps included',
    () => {
      const config = readFileSync(join(process.cwd(), 'nuxt.config.ts'), 'utf8')
      const parse = (raw: string) => {
        try {
          return JSON.parse(`"${raw}"`) as string
        } catch {
          return raw
        }
      }
      const scripts = [...config.matchAll(/innerHTML:\s*"((?:[^"\\]|\\.)*)"/g)].map((m) =>
        parse(m[1]!)
      )
      const theme = scripts.find((script) => script.includes('openflare-theme'))
      const lang = scripts.find((script) => script.includes('openflare-locale'))
      expect(theme, 'theme bootstrap script in nuxt.config.ts').toBeTruthy()
      expect(lang, 'language bootstrap script in nuxt.config.ts').toBeTruthy()
      const hashes = collectInlineScriptHashes(builtDir)
      expect(hashes).toContain(hash(theme!))
      expect(hashes).toContain(hash(lang!))
      expect(hashes).toHaveLength(4)
    }
  )
})
