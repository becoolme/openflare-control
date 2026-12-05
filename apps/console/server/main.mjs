/**
 * Console service: serves the generated Nuxt SPA and proxies the plane's APIs
 * on the same origin. The admin token stays server-side; the browser never
 * receives it.
 *
 *   PLANE_URL=http://plane:8787 PLANE_ADMIN_TOKEN=... \
 *   CONSOLE_AUTH_PASSWORD=... node server/main.mjs
 *
 * M9: `<NAME>_FILE` takes precedence over `<NAME>` (Docker Compose secrets),
 * keeping the values out of the container environment.
 */
import { createReadStream, existsSync, readFileSync, statSync } from 'node:fs'
import { timingSafeEqual } from 'node:crypto'
import { createServer } from 'node:http'
import { extname, join, normalize, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createProxy } from './proxy.mjs'
import { proxyTarget } from './proxyPath.mjs'
import { updateTarget } from './updatePath.mjs'
import { readBoundedResponseJson } from './httpResponse.mjs'

// Mirrors the plane's CLI_AUTH_EXCHANGE_PATH (apps/plane/src/admin/cliAuth.ts).
const CLI_AUTH_EXCHANGE_PATH = '/api/v1/cli-auth/exchange'

const here = fileURLToPath(new URL('.', import.meta.url))
const built = resolve(here, '../public')
const generated = resolve(here, '../.output/public')
const publicDir = process.env.CONSOLE_PUBLIC_DIR ?? (existsSync(built) ? built : generated)
const port = Number(process.env.PORT ?? 8788)
const planeUrl = (process.env.PLANE_URL ?? 'http://127.0.0.1:8787').replace(/\/$/, '')
const secret = (name) => {
  const file = process.env[`${name}_FILE`]
  if (file) {
    const value = readFileSync(file, 'utf8').trim()
    if (!value) throw new Error(`${name}_FILE is empty`)
    return value
  }
  return process.env[name] ?? ''
}
const adminToken = secret('PLANE_ADMIN_TOKEN')
if (!adminToken) throw new Error('PLANE_ADMIN_TOKEN is required')
// Optional updater sidecar credential. Unlike the required console secrets,
// an empty/missing updater secret must not stop the console: deployments that
// did not opt into the `update` compose profile simply show in-panel update
// as unavailable.
const optionalSecret = (name) => {
  try {
    return secret(name)
  } catch {
    return ''
  }
}
const updaterUrl = (process.env.OPENFLARE_UPDATER_URL ?? '').replace(/\/$/, '')
const updaterToken = optionalSecret('OPENFLARE_UPDATER_TOKEN')
// The proxy injects the admin credential for ANY caller, so the console is a
// full management gateway — it must never serve an unauthenticated request.
// HTTP Basic is enough for an ops console: the browser holds the prompt and
// every static asset + proxied call is covered. /console-healthz stays open
// for liveness probes.
const authPassword = secret('CONSOLE_AUTH_PASSWORD')
if (!authPassword) throw new Error('CONSOLE_AUTH_PASSWORD is required')
if (authPassword.length < 16) {
  throw new Error('CONSOLE_AUTH_PASSWORD must be at least 16 characters')
}
const expectedAuth = Buffer.from(`Basic ${Buffer.from(`admin:${authPassword}`).toString('base64')}`)
const wantsAuth = (req) => {
  const got = Buffer.from(req.headers.authorization ?? '')
  return got.length !== expectedAuth.length || !timingSafeEqual(got, expectedAuth)
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.map': 'application/json; charset=utf-8',
}

function safePath(urlPath) {
  const decoded = decodeURIComponent(urlPath.split('?')[0] ?? '/')
  const rel = normalize(decoded).replace(/^(\.\.[/\\])+/, '')
  const full = join(publicDir, rel === '/' ? 'index.html' : rel)
  if (full !== publicDir && !full.startsWith(publicDir + sep)) return null
  return full
}

function sendFile(req, res, file, status = 200) {
  if (!existsSync(file) || !statSync(file).isFile()) return false
  const type = MIME[extname(file)] ?? 'application/octet-stream'
  const etag = `W/"${statSync(file).size.toString(16)}-${statSync(file).mtimeMs.toString(16)}"`
  if (req.headers['if-none-match'] === etag) {
    res.writeHead(304).end()
    return true
  }
  res.writeHead(status, {
    'content-type': type,
    etag,
    'cache-control': file.includes('/_nuxt/') ? 'public, max-age=31536000, immutable' : 'no-cache',
  })
  createReadStream(file).pipe(res)
  return true
}

const proxy = createProxy({ planeUrl, adminToken })
const scopedProxy = createProxy({ planeUrl, forwardAuthorization: true })

// Basic-auth browsers resend credentials cross-site. A custom header is not
// something a simple cross-site form can add, so every ambient-privileged
// mutation through the console must explicitly mark itself as console-issued.
const hasConsoleRequestHeader = (req) => req.headers['x-openflare-console-request'] === '1'
const mutationMethod = (req) => !['GET', 'HEAD'].includes((req.method ?? 'GET').toUpperCase())
const sendCsrfRequired = (res) => {
  res.writeHead(403, { 'content-type': 'application/json' }).end(
    JSON.stringify({
      error: { code: 'CSRF_REQUIRED', message: 'missing console request header' },
    })
  )
}

const updateProxy =
  updaterUrl && updaterToken
    ? createProxy({
        planeUrl: updaterUrl,
        adminToken: updaterToken,
        unavailableCode: 'UPDATER_UNAVAILABLE',
        unavailableMessage:
          'updater service is unavailable; enable the update compose profile and recreate the deployment',
      })
    : null

/**
 * Pre-upgrade backup orchestration. The official update path snapshots the
 * control plane before the updater touches anything: enqueue through the
 * plane's backup queue, poll the job row, fail closed if the backup cannot
 * be produced. A failed backup aborts the upgrade with an honest error —
 * upgrading without a restore point is the operator's explicit decision,
 * never a silent default. Operators calling the updater API directly bypass
 * this by construction; the guarantee covers the console path.
 */
const runPreUpgradeBackup = async () => {
  const headers = {
    authorization: `Bearer ${adminToken}`,
    'content-type': 'application/json',
  }
  const enqueue = await fetch(`${planeUrl}/api/v1/backups`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ kind: 'pre-upgrade' }),
  })
  if (!enqueue.ok) {
    const text = await enqueue.text().catch(() => '')
    return {
      ok: false,
      error: `backup enqueue failed: HTTP ${enqueue.status} ${text.slice(0, 200)}`,
    }
  }
  const { data } = await readBoundedResponseJson(enqueue, 1024 * 1024, 'backup enqueue response')
  const deadline = Date.now() + 8 * 60_000
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 2000))
    const list = await fetch(`${planeUrl}/api/v1/backups`, { headers })
    if (!list.ok) continue
    const jobs =
      (await readBoundedResponseJson(list, 1024 * 1024, 'backup list response'))?.data?.backups ??
      []
    const job = jobs.find((j) => j.id === data.id)
    if (!job) continue
    if (job.status === 'done') return { ok: true, job }
    if (job.status === 'failed') {
      return { ok: false, error: `pre-upgrade backup failed: ${job.error ?? 'unknown error'}` }
    }
  }
  return { ok: false, error: 'pre-upgrade backup timed out after 8 minutes' }
}

const server = createServer(async (req, res) => {
  try {
    const url = req.url ?? '/'
    if (url === '/console-healthz') {
      res.writeHead(200, { 'content-type': 'application/json' }).end('{"ok":true}')
      return
    }
    // `of login --browser --url <console>` reaches the plane through this
    // origin: the CLI preflights `/healthz` and then redeems its one-time code.
    // Both are unauthenticated on the plane itself (the PKCE verifier is the
    // proof for the exchange), so they pass without the console credential —
    // and without one: any caller-supplied authorization is dropped so the
    // console never lends ambient privilege to them.
    const path0 = url.split('?')[0]
    const publicTarget =
      (path0 === '/healthz' && (req.method ?? 'GET') === 'GET') ||
      (path0 === CLI_AUTH_EXCHANGE_PATH && req.method === 'POST')
    if (publicTarget) {
      delete req.headers.authorization
      await scopedProxy(req, res, path0)
      return
    }
    // Forward personal, Worker and CLI-login (`ofk_`) credentials to the plane
    // for scoped authorization.
    const authorization = req.headers.authorization ?? ''
    const bearerTarget =
      /^Bearer (of[wm]_[0-9a-f]{64}|ofk_[0-9a-f]{48})$/.test(authorization) &&
      authorization !== 'Bearer ' + adminToken
        ? proxyTarget(url)
        : null
    if (bearerTarget) {
      await scopedProxy(req, res, bearerTarget)
      return
    }
    if (wantsAuth(req)) {
      const memberBasic =
        authorization.startsWith('Basic ') &&
        /^[a-z][a-z0-9_-]{0,62}:ofm_[0-9a-f]{64}$/.test(
          Buffer.from(authorization.slice(6), 'base64').toString('utf8')
        )
      if (memberBasic) {
        const target = proxyTarget(url)
        if (target) {
          if (mutationMethod(req) && !hasConsoleRequestHeader(req)) return sendCsrfRequired(res)
          return await scopedProxy(req, res, target)
        }
        const path = new URL(url, 'http://console.local').pathname
        if (mutationMethod(req) || path.startsWith('/api/')) {
          res.writeHead(403).end('forbidden')
          return
        }
        const identity = await fetch(planeUrl + '/api/v1/identity', {
          headers: { authorization },
          redirect: 'manual',
        })
        await identity.body?.cancel()
        if (identity.ok) {
          if (
            path === '/workspace' ||
            path === '/workspace/' ||
            path.startsWith('/_nuxt/') ||
            path === '/favicon.ico'
          ) {
            const file = safePath(url)
            if (file && sendFile(req, res, file)) return
            if (path === '/workspace' || path === '/workspace/') {
              if (
                sendFile(req, res, join(publicDir, '200.html')) ||
                sendFile(req, res, join(publicDir, 'index.html'))
              )
                return
            }
            res.writeHead(404).end()
          } else res.writeHead(302, { location: '/workspace', 'cache-control': 'no-store' }).end()
          return
        }
        if (identity.status !== 401) {
          res.writeHead(503).end('identity service unavailable')
          return
        }
      }
      res
        .writeHead(401, { 'www-authenticate': 'Basic realm="openflare-console"' })
        .end('unauthorized')
      return
    }
    const update = updateTarget(url, req.method ?? 'GET')
    if (update) {
      // The update target itself still requires exact release confirmation
      // server-side; the custom header keeps the proxied mutation non-ambient.
      if (update.mutation && !hasConsoleRequestHeader(req)) {
        sendCsrfRequired(res)
        return
      }
      if (!updateProxy) {
        res.writeHead(503, { 'content-type': 'application/json' }).end(
          JSON.stringify({
            error: {
              code: 'UPDATE_UNAVAILABLE',
              message:
                'in-panel update is not configured; enable the update compose profile and OPENFLARE_UPDATER_TOKEN',
            },
          })
        )
        return
      }
      if (update.upstream === '/v1/update') {
        const backup = await runPreUpgradeBackup()
        if (!backup.ok) {
          res.writeHead(409, { 'content-type': 'application/json' }).end(
            JSON.stringify({
              error: {
                code: 'PRE_UPGRADE_BACKUP_FAILED',
                message: `${backup.error} — the update was NOT started. Resolve the backup failure first, or update through the updater API directly accepting the risk.`,
              },
            })
          )
          return
        }
      }
      await updateProxy(req, res, update.upstream)
      return
    }
    const target = proxyTarget(url)
    if (target) {
      if (mutationMethod(req) && !hasConsoleRequestHeader(req)) {
        sendCsrfRequired(res)
        return
      }
      await proxy(req, res, target)
      return
    }
    const file = safePath(url)
    if (file && sendFile(req, res, file)) return
    // SPA fallback (Nuxt generate emits 200.html for client routes).
    if (sendFile(req, res, join(publicDir, '200.html'), 200)) return
    if (sendFile(req, res, join(publicDir, 'index.html'), 200)) return
    res.writeHead(404, { 'content-type': 'text/plain' }).end('not found')
  } catch (error) {
    console.error('[openflare-console]', error)
    if (!res.headersSent) res.writeHead(500, { 'content-type': 'text/plain' }).end('internal error')
    else res.end()
  }
})

server.listen(port, () => {
  const bound = server.address()?.port ?? port
  console.log(`openflare-console listening on :${bound} (plane ${planeUrl})`)
})
