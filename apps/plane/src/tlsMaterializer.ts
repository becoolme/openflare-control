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
import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const MARKER = '# openflare-managed: custom-tls'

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

const planeUrl = env('PLANE_URL', 'http://plane:8787').replace(/\/$/, '')
const token = secretEnv('PLANE_ADMIN_TOKEN')
const cellId = env('VRT_CELL_ID', 'local')
const dynamicDir = env('TRAEFIK_DYNAMIC_DIR')
const pollMs = Number(
  process.env.TLA_MATERIALIZER_POLL_MS ?? process.env.POLL_INTERVAL_MS ?? 30_000
)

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

async function fetchExternalHostnames(): Promise<string[]> {
  const response = await fetch(
    `${planeUrl}/api/v1/cells/${encodeURIComponent(cellId)}/hostnames/external`,
    { headers: { authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(10_000) }
  )
  if (!response.ok) throw new Error(`plane responded ${response.status}`)
  const body = (await response.json()) as { data?: { hostnames?: unknown } }
  const hostnames = body.data?.hostnames
  if (!Array.isArray(hostnames) || hostnames.some((h) => typeof h !== 'string'))
    throw new Error('plane response malformed')
  return hostnames as string[]
}

function converge(hostnames: string[]): { written: number; removed: number } {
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
    } catch {
      current = null
    }
    if (current === content) continue
    const tmp = join(dynamicDir, `.${entry}.${process.pid}.tmp`)
    writeFileSync(tmp, content, { mode: 0o644 })
    renameSync(tmp, path)
    written++
  }
  return { written, removed }
}

async function tick(): Promise<void> {
  try {
    const hostnames = await fetchExternalHostnames()
    const { written, removed } = converge(hostnames)
    if (written || removed)
      console.log(
        `tls-materializer: converged ${hostnames.length} hostnames (+${written} -${removed})`
      )
  } catch (error) {
    console.error(
      'tls-materializer: poll failed — keeping previous routes:',
      error instanceof Error ? error.message : error
    )
  }
}

mkdirSync(dynamicDir, { recursive: true })
console.log(
  `tls-materializer: polling ${planeUrl} cell=${cellId} every ${pollMs}ms -> ${dynamicDir}`
)
void tick()
setInterval(() => void tick(), pollMs)
