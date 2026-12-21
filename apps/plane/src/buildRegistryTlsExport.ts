/**
 * Export the build registry's edge-issued ACME certificate from Traefik's
 * acme.json into the two single-file bind mounts read by the registry auth
 * shim. Docker bind-mounts files by inode, so these exports deliberately use
 * in-place writes instead of atomic rename: renaming would replace only the
 * host-side directory entry while the already-started shim kept the old inode.
 *
 * Ownership follows the trailing marker line. Files written by this exporter
 * carry `# openflare-managed: build-registry-acme` after the PEM block (Node's
 * PEM parser accepts trailing data). A non-empty pair without the marker is
 * operator-owned and is never overwritten, even when malformed; fresh
 * installer placeholders are empty and are therefore safe to fill.
 */
import {
  closeSync,
  fstatSync,
  fsyncSync,
  ftruncateSync,
  openSync,
  readFileSync,
  readSync,
  statSync,
  writeSync,
} from 'node:fs'
import { createPrivateKey, X509Certificate } from 'node:crypto'
import {
  AcmeImportError,
  certificateCoversHostname,
  parseAcmeJson,
  planAcmeImport,
  type AcmeCertificateCandidate,
} from './acmeImport.js'
import { normalizeHostname } from './hostnames.js'

export const BUILD_REGISTRY_TLS_MARKER = '# openflare-managed: build-registry-acme'
export const BUILD_REGISTRY_TLS_ACME_MAX_BYTES = 8 * 1024 * 1024

export interface BuildRegistryTlsExportConfig {
  /** Bare normalized registry hostname the exported certificate must cover. */
  hostname: string
  acmeJsonPath: string
  certificatePath: string
  privateKeyPath: string
  now?: Date
}

export interface BuildRegistryTlsExportResult {
  status: 'written' | 'current' | 'external' | 'pending'
  fingerprint?: string
  reason?: string
}

function readMissingAsEmpty(path: string): string {
  try {
    return readFileSync(path, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return ''
    throw error
  }
}

function readBoundedFile(path: string, maxBytes: number): string {
  const fd = openSync(path, 'r')
  try {
    const size = fstatSync(fd).size
    if (size > maxBytes) throw new Error(`ACME store exceeds ${maxBytes} bytes`)
    const buffer = Buffer.alloc(size + 1)
    const bytes = readSync(fd, buffer, 0, buffer.length, 0)
    if (bytes > maxBytes) throw new Error(`ACME store exceeds ${maxBytes} bytes`)
    return buffer.subarray(0, bytes).toString('utf8')
  } finally {
    closeSync(fd)
  }
}

function firstCertificateBlock(pem: string): string | null {
  const match = pem.match(/-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----\s*/)
  return match?.[0] ?? null
}

function usableExistingPair(
  certificatePem: string,
  privateKeyPem: string,
  hostname: string,
  now: Date
): boolean {
  const leafPem = firstCertificateBlock(certificatePem)
  if (!leafPem) return false
  try {
    const leaf = new X509Certificate(leafPem)
    const key = createPrivateKey(privateKeyPem)
    if (!leaf.checkPrivateKey(key)) return false
    const validFrom = Date.parse(leaf.validFrom)
    const validTo = Date.parse(leaf.validTo)
    if (!Number.isFinite(validFrom) || !Number.isFinite(validTo)) return false
    if (now.getTime() < validFrom || now.getTime() >= validTo) return false
    const names = (leaf.subjectAltName ?? '')
      .split(',')
      .map((part) => part.trim())
      .filter((part) => part.toLowerCase().startsWith('dns:'))
      .map((part) => part.slice(4).trim().toLowerCase())
    return names.some((name) => certificateCoversHostname(name, hostname))
  } catch {
    // ignore: unparseable existing material is not a usable pair, so the export rewrites it
    return false
  }
}

function outputFilesAreDistinct(certificatePath: string, privateKeyPath: string): boolean {
  if (certificatePath === privateKeyPath) return false
  try {
    const certificate = statSync(certificatePath)
    const privateKey = statSync(privateKeyPath)
    return certificate.dev !== privateKey.dev || certificate.ino !== privateKey.ino
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return true
    throw error
  }
}

function writeInPlace(path: string, content: string): void {
  // Create an absent target with the same restrictive shape the installer
  // gives the placeholder. When the file exists, opening r+ keeps its inode —
  // and therefore the shim container's single-file bind mount — intact.
  try {
    closeSync(openSync(path, 'a', 0o640))
  } catch {
    // ignore: the r+ open below reports the authoritative error
  }
  const data = Buffer.from(content, 'utf8')
  const fd = openSync(path, 'r+')
  try {
    writeSync(fd, data, 0, data.length, 0)
    ftruncateSync(fd, data.length)
    fsyncSync(fd)
  } finally {
    closeSync(fd)
  }
}

function withMarker(pem: string): string {
  return `${pem.trimEnd()}\n\n${BUILD_REGISTRY_TLS_MARKER}\n`
}

function selectCandidate(
  candidates: readonly AcmeCertificateCandidate[],
  hostname: string
): AcmeCertificateCandidate | null {
  const usable = candidates.filter((candidate) => candidate.matchedHostnames.includes(hostname))
  if (usable.length === 0) return null
  // An exact certificate is the certificate the edge route itself requested.
  // Prefer it over a wildcard that merely happens to cover the same name, and
  // use the latest expiry inside either class so renewal moves forward.
  const exact = usable.filter((candidate) => candidate.hostnames.includes(hostname))
  const pool = exact.length > 0 ? exact : usable
  return (
    [...pool].sort((left, right) => right.notAfter.getTime() - left.notAfter.getTime())[0] ?? null
  )
}

/**
 * The registry hostname the export targets, from BUILD_REGISTRY_TLS_HOSTNAME.
 * Compose fills it from PLANE_BUILD_REGISTRY_HOSTNAME, falling back to
 * PLANE_BUILD_REGISTRY_HOST; builds set up by hand before the edge route
 * stored that as host:port (the old docs suggested host:5000). The edge
 * certificate covers the bare name, so a trailing port is dropped here rather
 * than failing every export pass until the installer migrates the value.
 */
export function buildRegistryTlsHostnameFromEnv(value: string | undefined): string {
  const trimmed = (value ?? '').trim()
  const legacy = /^([^:/\s]+):[0-9]{1,5}$/.exec(trimmed)
  return legacy?.[1] ?? trimmed
}

/**
 * One export pass. Missing or not-yet-issued ACME material is a normal
 * bootstrap state (`pending`), not a convergence failure: the installer
 * triggers first issuance only after the edge and materializer are running.
 * Filesystem write failures and malformed configuration do throw so the
 * caller can mark the materializer unhealthy.
 */
export function exportBuildRegistryTls(
  config: BuildRegistryTlsExportConfig
): BuildRegistryTlsExportResult {
  const hostname = normalizeHostname(config.hostname)
  if (hostname.includes(':')) throw new Error('build registry TLS hostname must not contain a port')
  // Outputs backed by the same file are never provisioned for the export:
  // the installer always creates two distinct placeholder files, so one
  // shared inode means a hand-rolled env (or the compose default single
  // empty-secret bind) where the export was never meant to run. Standing
  // down instead of failing keeps the materializer's primary route and
  // imported-certificate convergence healthy in those installations.
  if (!outputFilesAreDistinct(config.certificatePath, config.privateKeyPath)) {
    return {
      status: 'pending',
      reason: 'certificate and key outputs are not distinct provisioned files',
    }
  }
  const now = config.now ?? new Date()

  let raw: string
  try {
    raw = readBoundedFile(config.acmeJsonPath, BUILD_REGISTRY_TLS_ACME_MAX_BYTES)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return { status: 'pending', reason: 'acme store is absent' }
    }
    throw error
  }
  if (raw.trim() === '') return { status: 'pending', reason: 'acme store is empty' }

  let candidate
  try {
    candidate = selectCandidate(
      planAcmeImport(parseAcmeJson(raw), {
        configuredHostnames: [hostname],
        now,
      }).candidates,
      hostname
    )
  } catch (error) {
    if (error instanceof AcmeImportError) {
      return { status: 'pending', reason: `acme store is not readable yet: ${error.code}` }
    }
    throw error
  }
  if (!candidate)
    return { status: 'pending', reason: `no valid ACME certificate covers ${hostname}` }

  const desiredCertificate = withMarker(candidate.certificatePem)
  const desiredPrivateKey = withMarker(candidate.privateKeyPem)
  const currentCertificate = readMissingAsEmpty(config.certificatePath)
  const currentPrivateKey = readMissingAsEmpty(config.privateKeyPath)
  if (currentCertificate === desiredCertificate && currentPrivateKey === desiredPrivateKey) {
    return { status: 'current', fingerprint: candidate.fingerprint }
  }

  const managed =
    currentCertificate.includes(BUILD_REGISTRY_TLS_MARKER) ||
    currentPrivateKey.includes(BUILD_REGISTRY_TLS_MARKER)
  const empty = currentCertificate === '' && currentPrivateKey === ''
  if (!managed && !empty) {
    // Operator-owned material wins even when it is malformed. The shim's own
    // startup error names the bad file; silently replacing operator PKI would
    // be a much worse surprise.
    const usable = usableExistingPair(currentCertificate, currentPrivateKey, hostname, now)
    return {
      status: 'external',
      fingerprint: candidate.fingerprint,
      reason: usable
        ? 'operator-managed TLS material present'
        : 'operator-managed TLS material present but not usable for the registry host',
    }
  }

  writeInPlace(config.certificatePath, desiredCertificate)
  writeInPlace(config.privateKeyPath, desiredPrivateKey)
  return { status: 'written', fingerprint: candidate.fingerprint }
}
