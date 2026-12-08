/**
 * TLS materializer — convergent writer of per-host Traefik routes for custom
 * hostnames. Runs as a cell-side companion service: it polls the plane's
 * external-hostname inventory and materializes one exact-host router file per
 * hostname into the shared Traefik dynamic directory. Exact-host routers win
 * over the priority-1 wildcard tenant router, and each carries the HTTP-01
 * resolver so the certificate is issued on first handshake.
 *
 * Convergence contract:
 * - Only files bearing the ownership marker are ever written or removed; the
 *   installer-rendered edge-routes.yml is never touched.
 * - Writes are atomic (same-directory temp file + rename) because the file
 *   provider watches the directory live.
 * - A poll failure changes nothing: stale-but-working routes are strictly
 *   better than flapping the edge on control-plane unavailability.
 * - Removal is the desired-state diff: a hostname detached or unverified at
 *   the plane loses its router on the next successful poll, which is what
 *   stops ACME renewal traffic for abandoned domains.
 */
import {
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { readBoundedResponseJson } from './httpResponse.js'
import { logPlaneEvent, reportError, runWithJobContext } from './observability.js'

const MARKER = '# openflare-managed: custom-tls'

export interface TlsMaterializerConfig {
  planeUrl: string
  token: string
  cellId: string
  dynamicDir: string
  /**
   * Health marker path. Written when a convergence pass fails to render
   * routes and removed after the next successful pass, so the container
   * healthcheck (`test ! -e <marker>`) turns unhealthy instead of a failed
   * Traefik render looking like success.
   */
  failureMarker?: string
}

export const DEFAULT_FAILURE_MARKER = '/tmp/openflare-tls-materializer.failed'

function recordConvergenceFailure(marker: string | undefined, message: string): void {
  if (!marker) return
  try {
    writeFileSync(marker, `${new Date().toISOString()} convergence failed: ${message}\n`)
  } catch (error) {
    reportError(error, { context: { jobName: 'tls-materializer' } })
  }
}

function clearConvergenceFailure(marker: string | undefined): void {
  if (marker) rmSync(marker, { force: true })
}

function env(name: string, fallback?: string): string {
  const value = process.env[name] ?? fallback
  if (value === undefined || value === '') throw new Error(`${name} is required`)
  return value
}

function secretEnv(name: string): string {
  const file = process.env[name + '_FILE']
  if (file) return readFileSync(file, 'utf8').trim()
  return env(name)
}

function routerDocument(hostname: string): string {
  // Hostnames are control-plane-normalized ASCII lowercase, so they are safe
  // inside a YAML single-quoted scalar without escaping.
  const name = 'custom-tls-' + hostname.replace(/[^a-z0-9]+/g, '-')
  return `${MARKER}
http:
  routers:
    ${name}:
      rule: 'Host(\`${hostname}\`)'
      entryPoints:
        - websecure
      service: tenant-ingress
      tls:
        certResolver: le-http
`
}

function fileNameFor(hostname: string): string {
  return `custom-tls-${hostname}.yml`
}

async function fetchExternalHostnames({
  planeUrl,
  token,
  cellId,
}: TlsMaterializerConfig): Promise<string[]> {
  const baseUrl = planeUrl.replace(/\/+$/, '')
  const hostnames: string[] = []
  let cursor: string | null = null
  for (;;) {
    const url = new URL(`${baseUrl}/api/v1/cells/${encodeURIComponent(cellId)}/hostnames/external`)
    url.searchParams.set('limit', '500')
    if (cursor) url.searchParams.set('cursor', cursor)
    const response = await fetch(url.toString(), {
      headers: { authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(10_000),
    })
    if (!response.ok) throw new Error(`plane responded ${response.status}`)
    const body = (await readBoundedResponseJson(
      response,
      256 * 1024,
      'plane hostname response'
    )) as {
      data?: { hostnames?: unknown; nextCursor?: unknown }
    }
    const page = body.data?.hostnames
    if (!Array.isArray(page) || page.some((h) => typeof h !== 'string'))
      throw new Error('plane response malformed')
    hostnames.push(...(page as string[]))
    const next = body.data?.nextCursor
    if (next === null || next === undefined) return hostnames
    if (typeof next !== 'string' || (cursor !== null && next <= cursor))
      throw new Error('plane pagination cursor malformed')
    cursor = next
  }
}

export function writeRouteFileAtomically(path: string, content: string): void {
  const tmp = join(dirname(path), `.${basename(path)}.${process.pid}.tmp`)
  writeFileSync(tmp, content, { mode: 0o644 })
  renameSync(tmp, path)
}

function converge(hostnames: string[], dynamicDir: string): { written: number; removed: number } {
  const desired = new Map(hostnames.map((h) => [fileNameFor(h), routerDocument(h)]))
  let written = 0
  let removed = 0
  for (const entry of readdirSync(dynamicDir)) {
    if (!entry.startsWith('custom-tls-') || !entry.endsWith('.yml')) continue
    const path = join(dynamicDir, entry)
    if (desired.has(entry)) continue
    let owned = false
    try {
      owned = readFileSync(path, 'utf8').startsWith(MARKER)
    } catch {
      continue
    }
    if (!owned) continue
    rmSync(path)
    removed++
  }
  for (const [entry, content] of desired) {
    const path = join(dynamicDir, entry)
    let current: string | null = null
    try {
      current = readFileSync(path, 'utf8')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      current = null
    }
    if (current === content) continue
    // A pre-existing file without the ownership marker is operator-owned even
    // when its name collides with a desired route. Never overwrite it.
    if (current !== null && !current.startsWith(MARKER)) continue
    writeRouteFileAtomically(path, content)
    written++
  }
  return { written, removed }
}

/**
 * One poll+convergence pass. Returns null when the pass fails. An inventory
 * poll failure happens before any filesystem write, so the previous routes
 * deliberately stay untouched and the health state is left as it was. A
 * convergence (render) failure is recorded in `failureMarker` so it surfaces
 * as an unhealthy container rather than a silent success. Exported for focused unit tests — production
 * execution remains the direct-entrypoint poller below.
 */
export async function materializeOnce(
  config: TlsMaterializerConfig
): Promise<{ written: number; removed: number } | null> {
  let hostnames: string[]
  try {
    hostnames = await fetchExternalHostnames(config)
  } catch (error) {
    reportError(error, { context: { jobName: 'tls-materializer' } })
    return null
  }

  try {
    const { written, removed } = converge(hostnames, config.dynamicDir)
    if (written || removed)
      logPlaneEvent('info', 'tls materializer converged', {
        details: { hostnames: hostnames.length, written, removed },
      })
    clearConvergenceFailure(config.failureMarker)
    return { written, removed }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    reportError(error, { context: { jobName: 'tls-materializer' } })
    recordConvergenceFailure(config.failureMarker, message)
    return null
  }
}

function isDirectRun(): boolean {
  const entrypoint = process.argv[1]
  if (!entrypoint) return false
  try {
    return realpathSync(entrypoint) === realpathSync(fileURLToPath(import.meta.url))
  } catch {
    return false
  }
}

function start(): void {
  const planeUrl = env('PLANE_URL', 'http://plane:8787').replace(/\/$/, '')
  const token = secretEnv('PLANE_ADMIN_TOKEN')
  const cellId = env('OF_CELL_ID', 'local')
  const dynamicDir = env('TRAEFIK_DYNAMIC_DIR')
  const pollMs = Number(
    process.env.TLA_MATERIALIZER_POLL_MS ?? process.env.POLL_INTERVAL_MS ?? 30_000
  )
  const failureMarker = env('TLS_MATERIALIZER_FAILURE_FILE', DEFAULT_FAILURE_MARKER)
  const config = { planeUrl, token, cellId, dynamicDir, failureMarker }

  mkdirSync(dynamicDir, { recursive: true })
  logPlaneEvent('info', 'tls materializer polling', {
    details: { planeUrl, cellId, pollMs, dynamicDir },
  })
  const tick = () => runWithJobContext('tls-materializer', () => materializeOnce(config))
  void tick()
  setInterval(() => void tick(), pollMs)
}

if (isDirectRun()) start()
