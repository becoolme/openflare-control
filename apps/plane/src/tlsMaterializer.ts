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
import { createHash } from 'node:crypto'
import { basename, dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  buildRegistryTlsHostnameFromEnv,
  exportBuildRegistryTls,
  type BuildRegistryTlsExportConfig,
  type BuildRegistryTlsExportResult,
} from './buildRegistryTlsExport.js'
import { readBoundedResponseJson } from './httpResponse.js'
import { logPlaneEvent, reportError, runWithJobContext } from './observability.js'

const MARKER = '# openflare-managed: custom-tls'
const CERTIFICATES_MARKER = '# openflare-managed: imported-certificates'
const CERTIFICATE_FILE_PREFIX = 'openflare-imported-cert-'
const CERTIFICATES_FILE = 'openflare-imported-certificates.yml'

export interface TlsMaterializerConfig {
  planeUrl: string
  token: string
  cellId: string
  dynamicDir: string
  /**
   * Directory the same files are mounted at inside the Traefik container.
   * Certificate references in the rendered dynamic config must use Traefik's
   * view of the bind mount, not the materializer's own path.
   */
  containerDynamicDir?: string
  /**
   * Health marker path. Written when a convergence pass fails to render
   * routes and removed after the next successful pass, so the container
   * healthcheck (`test ! -e <marker>`) turns unhealthy instead of a failed
   * Traefik render looking like success.
   */
  failureMarker?: string
  /**
   * Optional first-party build-registry export. Unlike the dynamic route
   * files, these targets are single-file bind mounts and are updated in
   * place by `buildRegistryTlsExport`.
   */
  buildRegistryTls?: BuildRegistryTlsExportConfig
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
  // The router key is a digest of the full hostname rather than a sanitized
  // spelling: sanitization collapses distinct hostnames onto one key
  // ('foo-bar.example.com' and 'foo.bar.example.com' both became
  // 'custom-tls-foo-bar-example-com'), and Traefik's file provider merges
  // routers by name, so one tenant's exact-host route silently shadowed
  // another's. 16 hex digits of SHA-256 is collision-proof at any plausible
  // per-cell hostname count; the owning hostname stays greppable through
  // the file name, which already carries it in full.
  const name = 'custom-tls-' + createHash('sha256').update(hostname).digest('hex').slice(0, 16)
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

export interface ImportedCertificate {
  fingerprint: string
  hostnames: string[]
  certificatePem: string
  privateKeyPem: string
  notBefore: string
  notAfter: string
}

function isImportedCertificate(value: unknown): value is ImportedCertificate {
  if (typeof value !== 'object' || value === null) return false
  const entry = value as Record<string, unknown>
  return (
    typeof entry.fingerprint === 'string' &&
    /^[0-9a-f]{64}$/.test(entry.fingerprint) &&
    Array.isArray(entry.hostnames) &&
    entry.hostnames.every((hostname) => typeof hostname === 'string') &&
    typeof entry.certificatePem === 'string' &&
    entry.certificatePem.includes('-----BEGIN CERTIFICATE-----') &&
    typeof entry.privateKeyPem === 'string' &&
    entry.privateKeyPem.includes('-----BEGIN') &&
    typeof entry.notBefore === 'string' &&
    typeof entry.notAfter === 'string' &&
    !Number.isNaN(Date.parse(entry.notBefore)) &&
    !Number.isNaN(Date.parse(entry.notAfter))
  )
}

async function fetchImportedCertificates({
  planeUrl,
  token,
  cellId,
}: TlsMaterializerConfig): Promise<ImportedCertificate[]> {
  const baseUrl = planeUrl.replace(/\/+$/, '')
  const url = `${baseUrl}/api/v1/cells/${encodeURIComponent(cellId)}/certificates`
  const response = await fetch(url, {
    headers: { authorization: `Bearer ${token}` },
    signal: AbortSignal.timeout(10_000),
  })
  if (!response.ok) throw new Error(`plane responded ${response.status}`)
  const body = (await readBoundedResponseJson(
    response,
    8 * 1024 * 1024,
    'plane certificate response'
  )) as {
    data?: { certificates?: unknown }
  }
  const certificates = body.data?.certificates
  if (!Array.isArray(certificates) || !certificates.every(isImportedCertificate)) {
    throw new Error('plane certificate response malformed')
  }
  return certificates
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

export function writeFileAtomically(path: string, content: string, mode: number): void {
  const tmp = join(dirname(path), `.${basename(path)}.${process.pid}.tmp`)
  writeFileSync(tmp, content, { mode })
  renameSync(tmp, path)
}

export function writeRouteFileAtomically(path: string, content: string): void {
  writeFileAtomically(path, content, 0o644)
}

function converge(hostnames: string[], dynamicDir: string): { written: number; removed: number } {
  const desired = new Map(hostnames.map((h) => [fileNameFor(h), routerDocument(h)]))
  let written = 0
  let removed = 0
  for (const entry of readdirSync(dynamicDir)) {
    if (!entry.startsWith('custom-tls-') || !entry.endsWith('.yml')) continue
    const path = join(dynamicDir, entry)
    if (desired.has(entry)) continue
    let owned: boolean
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
    let current: string | null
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

function certificateFileName(fingerprint: string, extension: 'crt' | 'key'): string {
  return `${CERTIFICATE_FILE_PREFIX}${fingerprint}.${extension}`
}

function certificateDocument(
  certificates: readonly ImportedCertificate[],
  containerDynamicDir: string
): string {
  const dir = containerDynamicDir.replace(/\/+$/, '')
  const lines = [CERTIFICATES_MARKER]
  const digest = createHash('sha256')
  for (const certificate of certificates) {
    digest.update(certificate.fingerprint)
    digest.update(certificate.certificatePem)
    digest.update(certificate.privateKeyPem)
  }
  lines.push(`# digest: ${digest.digest('hex')}`)
  lines.push('tls:')
  lines.push('  certificates:')
  for (const certificate of certificates) {
    lines.push(`    - certFile: '${dir}/${certificateFileName(certificate.fingerprint, 'crt')}'`)
    lines.push(`      keyFile: '${dir}/${certificateFileName(certificate.fingerprint, 'key')}'`)
  }
  return lines.join('\n') + '\n'
}

function ownedCertificateFile(name: string): boolean {
  return (
    name.startsWith(CERTIFICATE_FILE_PREFIX) && (name.endsWith('.crt') || name.endsWith('.key'))
  )
}

/**
 * Converge the imported-certificate half of the dynamic directory. Returns the
 * number of files (certificate, key and the YAML document) written and removed.
 * A certificate document without our marker is operator-owned: in that case
 * the whole certificate pass is skipped rather than overwriting their file.
 */
function convergeCertificates(
  certificates: readonly ImportedCertificate[],
  dynamicDir: string,
  containerDynamicDir: string,
  now: Date
): { written: number; removed: number } {
  const documentPath = join(dynamicDir, CERTIFICATES_FILE)
  let current: string | null = null
  try {
    current = readFileSync(documentPath, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
  if (current !== null && !current.startsWith(CERTIFICATES_MARKER))
    return { written: 0, removed: 0 }

  const active = certificates
    .filter(
      (certificate) =>
        Date.parse(certificate.notBefore) <= now.getTime() &&
        Date.parse(certificate.notAfter) > now.getTime()
    )
    .sort((left, right) => left.fingerprint.localeCompare(right.fingerprint))

  const desired = new Map<string, { content: string; mode: number }>()
  for (const certificate of active) {
    desired.set(certificateFileName(certificate.fingerprint, 'crt'), {
      content: certificate.certificatePem,
      mode: 0o644,
    })
    desired.set(certificateFileName(certificate.fingerprint, 'key'), {
      content: certificate.privateKeyPem,
      mode: 0o600,
    })
  }
  const document = active.length > 0 ? certificateDocument(active, containerDynamicDir) : null

  let written = 0
  let removed = 0
  const stale = readdirSync(dynamicDir).filter(
    (entry) => ownedCertificateFile(entry) && !desired.has(entry)
  )
  for (const [entry, file] of desired) {
    const path = join(dynamicDir, entry)
    let existing: string | null = null
    try {
      existing = readFileSync(path, 'utf8')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
    if (existing === file.content) continue
    writeFileAtomically(path, file.content, file.mode)
    written++
  }

  // Publish the new manifest before deleting files it no longer references:
  // Traefik reloads on the manifest change, and a missing file during the
  // brief window would make it reject the new configuration.
  if (document === null) {
    if (current !== null) {
      rmSync(documentPath)
      removed++
    }
  } else if (current !== document) {
    writeFileAtomically(documentPath, document, 0o644)
    written++
  }
  for (const entry of stale) {
    rmSync(join(dynamicDir, entry))
    removed++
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
  // The registry export reads Traefik's acme.json directly and must not be
  // gated on plane availability: plane bootstrap and plane outages are
  // exactly when certificate recovery still has to converge. A filesystem
  // export failure is a render failure and marks the service unhealthy.
  let registryTls: BuildRegistryTlsExportResult | null = null
  if (config.buildRegistryTls) {
    try {
      registryTls = exportBuildRegistryTls(config.buildRegistryTls)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      reportError(error, { context: { jobName: 'tls-materializer' } })
      recordConvergenceFailure(config.failureMarker, message)
      return null
    }
    if (registryTls.status === 'written' || registryTls.status === 'external') {
      logPlaneEvent('info', 'build registry TLS export state', {
        details: {
          status: registryTls.status,
          fingerprint: registryTls.fingerprint,
          reason: registryTls.reason,
        },
      })
    }
  }

  let hostnames: string[]
  let certificates: ImportedCertificate[]
  try {
    hostnames = await fetchExternalHostnames(config)
    certificates = await fetchImportedCertificates(config)
  } catch (error) {
    reportError(error, { context: { jobName: 'tls-materializer' } })
    return null
  }

  try {
    const containerDynamicDir = config.containerDynamicDir ?? '/dynamic'
    if (!containerDynamicDir.startsWith('/') || /['\n\r]/.test(containerDynamicDir)) {
      throw new Error('TRAEFIK_DYNAMIC_CONTAINER_DIR must be an absolute path without quotes')
    }
    const routes = converge(hostnames, config.dynamicDir)
    const imported = convergeCertificates(
      certificates,
      config.dynamicDir,
      containerDynamicDir,
      new Date()
    )
    const written = routes.written + imported.written + (registryTls?.status === 'written' ? 1 : 0)
    const removed = routes.removed + imported.removed
    if (written || removed)
      logPlaneEvent('info', 'tls materializer converged', {
        details: {
          hostnames: hostnames.length,
          importedCertificates: certificates.length,
          written,
          removed,
        },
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
  const containerDynamicDir = env('TRAEFIK_DYNAMIC_CONTAINER_DIR', '/dynamic')
  const pollMs = Number(
    process.env.TLA_MATERIALIZER_POLL_MS ?? process.env.POLL_INTERVAL_MS ?? 30_000
  )
  const failureMarker = env('TLS_MATERIALIZER_FAILURE_FILE', DEFAULT_FAILURE_MARKER)
  const buildRegistryHostname = buildRegistryTlsHostnameFromEnv(
    process.env.BUILD_REGISTRY_TLS_HOSTNAME
  )
  const buildRegistryTls = buildRegistryHostname
    ? {
        hostname: buildRegistryHostname,
        acmeJsonPath: env('ACME_JSON_PATH', '/acme/acme.json'),
        certificatePath: env('BUILD_REGISTRY_TLS_CERT_FILE', '/build-registry-tls/cert.pem'),
        privateKeyPath: env('BUILD_REGISTRY_TLS_KEY_FILE', '/build-registry-tls/key.pem'),
      }
    : undefined
  const config = {
    planeUrl,
    token,
    cellId,
    dynamicDir,
    containerDynamicDir,
    failureMarker,
    buildRegistryTls,
  }

  mkdirSync(dynamicDir, { recursive: true })
  logPlaneEvent('info', 'tls materializer polling', {
    details: { planeUrl, cellId, pollMs, dynamicDir },
  })
  let stopping = false
  let running = 0
  const tick = async () => {
    if (stopping) return
    running += 1
    try {
      await runWithJobContext('tls-materializer', () => materializeOnce(config))
    } finally {
      running -= 1
      if (stopping && running === 0) process.exit(0)
    }
  }
  void tick()
  setInterval(() => void tick(), pollMs)
  // Node running as PID 1 has no default SIGTERM action: without a handler
  // `docker stop` (and every upgrade recreate) waits the whole stop grace and
  // then SIGKILLs, stretching the runtime stage by ~10 s. Stop taking new
  // ticks and exit as soon as an in-flight materialization finishes.
  const stop = () => {
    stopping = true
    if (running === 0) process.exit(0)
  }
  process.once('SIGTERM', stop)
  process.once('SIGINT', stop)
}

if (isDirectRun()) start()
