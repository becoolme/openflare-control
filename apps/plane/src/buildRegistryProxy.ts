/**
 * First-party build-registry auth shim (docs/image-build-pipeline.md §7.1,
 * §7.4, §7.5; decision in §20).
 *
 * Topology: clients (the build-runner pushing, cells and the plane pulling)
 * talk only to this shim. The shim serves the Distribution token flow and a
 * per-team repository ACL (`<teamId>/` only, §7.3 credential contract in
 * buildRegistryCredentials.ts), enforces the per-team storage quota at
 * manifest-PUT time, and reverse-proxies to an internal-only upstream
 * Distribution registry that no client can reach directly. Client
 * Authorization headers are never forwarded upstream.
 *
 * Deployment entrypoint: the plane image runs this module directly
 * (`node dist/buildRegistryProxy.js`), the same sidecar pattern as the TLS
 * materializer — the shim ships with the plane because it shares the
 * credential derivation the plane mints with.
 *
 * TLS terminates here when certificate/key files are configured, so the
 * registry hostname's certificate is the operator's TLS material for the
 * builds profile. Without TLS material the shim refuses to start unless
 * `BUILD_REGISTRY_ALLOW_INSECURE_HTTP=1` opts into plain HTTP (local dev).
 */
import { createServer as createHttpServer, request as httpRequest } from 'node:http'
import { createServer as createHttpsServer, request as httpsRequest } from 'node:https'
import type { IncomingMessage, Server as HttpServer, ServerResponse } from 'node:http'
import type { SecureContextOptions } from 'node:tls'
import { readFileSync, realpathSync } from 'node:fs'
import { createPrivateKey, X509Certificate } from 'node:crypto'
import { Transform } from 'node:stream'
import { fileURLToPath } from 'node:url'
import {
  buildRegistryPurposeAllowsAction,
  parseBuildRegistryUsername,
  verifyBuildRegistryPassword,
  type BuildRegistryPrincipal,
} from './buildRegistryCredentials.js'
import {
  DEFAULT_BUILD_REGISTRY_TEAM_QUOTA_BYTES,
  checkTeamStorageQuota,
  declaredBlobsFromManifest,
  invalidateTeamStorageUsageCache,
  teamUploadAllowance,
} from './buildRegistryQuota.js'
import {
  BUILD_REGISTRY_DEFAULT_SERVICE,
  buildRegistryActionForMethod,
  buildRegistryRepositoryTeam,
  buildRegistryTokenGrants,
  createBuildRegistryTokenSigner,
  grantBuildRegistryScopes,
  parseBuildRegistryScope,
  type BuildRegistryTokenClaims,
  type BuildRegistryTokenSigner,
} from './buildRegistryToken.js'
import {
  createHttpBuildRegistryCurrentRevisionLookup,
  type BuildRegistryCurrentRevisionLookup,
} from './buildRegistryRevisionLookup.js'

/** Largest manifest body the quota pre-check buffers; pushes stream blobs past it. */
export const BUILD_REGISTRY_MAX_MANIFEST_BYTES = 16 * 1024 * 1024
const DEFAULT_TOKEN_TTL_SECONDS = 3600
const UPSTREAM_HEALTH_TIMEOUT_MS = 2_000

export interface BuildRegistryProxyConfig {
  /** Base URL of the internal upstream Distribution registry. */
  upstreamUrl: string
  /** Shared HMAC secret the plane derives team passwords from. Never logged. */
  credentialSecret: string
  /** Distribution `service` name used in challenges and token `aud`. */
  serviceName: string
  /** Required Host hostname (without port), or '' to accept any. */
  hostname: string
  /** Read-only upstream storage root used for the quota scan. */
  storageDir: string
  /** Per-team referenced-bytes quota; 0 disables the registry-side check. */
  teamStorageQuotaBytes: number
  tokenTtlSeconds: number
  /** TLS material contents; null serves plain HTTP. */
  tls: { cert: string; key: string } | null
  /**
   * Paths the TLS material was read from, when file-backed. The shim re-reads
   * them on an interval and hot-swaps the secure context so an in-place
   * certificate renewal (the TLS materializer updates these single-file bind
   * mounts without recreating the container) reaches new handshakes without a
   * restart. A pair that does not parse or whose key does not match the leaf
   * is never applied: the last good context stays active.
   */
  tlsFiles?: { certFile: string; keyFile: string; reloadIntervalMs?: number }
  /**
   * Plane-published per-team current credential revision. The lookup queries
   * the plane on every verification so a rotation retires older revisions
   * immediately; a team with no hidden credential row yet is at revision 1.
   */
  currentRevisionForTeam: BuildRegistryCurrentRevisionLookup
}

export type BuildRegistryLoadedConfig = Omit<BuildRegistryProxyConfig, 'currentRevisionForTeam'> & {
  /** Plane base URL for the narrow current-revision endpoint. */
  planeUrl: string
  listenHost: string
  listenPort: number
  /** Extra ports the same shim serves inside its container network. */
  additionalListenPorts: number[]
}

function readSecretFromEnv(
  env: Record<string, string | undefined>,
  name: string
): string | undefined {
  const file = env[`${name}_FILE`]
  if (file !== undefined && file !== '') {
    let raw: string
    try {
      raw = readFileSync(file, 'utf8')
    } catch {
      throw new Error(`${name}_FILE is unreadable: ${file}`)
    }
    const value = raw.trim()
    if (!value) throw new Error(`${name}_FILE is empty`)
    return value
  }
  const value = env[name]
  return value === undefined || value === '' ? undefined : value
}

function readOptionalFile(path: string | undefined): string | null {
  if (!path) return null
  let raw: string
  try {
    raw = readFileSync(path, 'utf8')
  } catch {
    throw new Error(`build registry TLS file is unreadable: ${path}`)
  }
  const value = raw.trim()
  return value === '' ? null : value
}

function integerFromEnv(
  env: Record<string, string | undefined>,
  name: string,
  fallback: number,
  min: number,
  max: number
): number {
  const raw = env[name]
  if (raw === undefined || raw === '') return fallback
  if (!/^[0-9]+$/.test(raw)) throw new Error(`${name} must be a non-negative integer`)
  const value = Number(raw)
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw new Error(`${name} must be between ${min} and ${max}`)
  }
  return value
}

function portListFromEnv(env: Record<string, string | undefined>, name: string): number[] {
  const raw = env[name]
  if (raw === undefined || raw === '') return []
  const ports: number[] = []
  for (const entry of raw.split(',')) {
    const text = entry.trim()
    if (!/^[0-9]+$/.test(text)) {
      throw new Error(`${name} entries must be decimal integers`)
    }
    const port = Number(text)
    if (!Number.isSafeInteger(port) || port < 1 || port > 65_535) {
      throw new Error(`${name} entries must be between 1 and 65535`)
    }
    if (!ports.includes(port)) ports.push(port)
  }
  return ports
}

/**
 * Load and validate shim configuration from the environment. Fails closed:
 * a missing/short credential secret, half-configured TLS, or plain HTTP
 * without the explicit opt-in all refuse to start.
 */
export function loadBuildRegistryConfig(
  env: Record<string, string | undefined> = process.env
): BuildRegistryLoadedConfig {
  const credentialSecret = readSecretFromEnv(env, 'BUILD_REGISTRY_CREDENTIAL_SECRET')
  if (!credentialSecret) {
    throw new Error(
      'BUILD_REGISTRY_CREDENTIAL_SECRET_FILE/BUILD_REGISTRY_CREDENTIAL_SECRET is required'
    )
  }
  if (credentialSecret.length < 32) {
    throw new Error('BUILD_REGISTRY_CREDENTIAL_SECRET must be at least 32 characters')
  }
  const upstreamUrl = env.BUILD_REGISTRY_UPSTREAM_URL ?? 'http://build-registry-upstream:5000'
  let parsedUpstream: URL
  try {
    parsedUpstream = new URL(upstreamUrl)
  } catch {
    throw new Error('BUILD_REGISTRY_UPSTREAM_URL must be a valid http URL')
  }
  if (parsedUpstream.protocol !== 'http:' && parsedUpstream.protocol !== 'https:') {
    throw new Error('BUILD_REGISTRY_UPSTREAM_URL must use http or https')
  }

  const planeUrl = env.BUILD_REGISTRY_PLANE_URL ?? 'http://plane:8787'
  let parsedPlane: URL
  try {
    parsedPlane = new URL(planeUrl)
  } catch {
    throw new Error('BUILD_REGISTRY_PLANE_URL must be a valid URL')
  }
  if (parsedPlane.protocol !== 'http:' && parsedPlane.protocol !== 'https:') {
    throw new Error('BUILD_REGISTRY_PLANE_URL must use http or https')
  }
  if (
    parsedPlane.username !== '' ||
    parsedPlane.password !== '' ||
    parsedPlane.pathname !== '/' ||
    parsedPlane.search !== '' ||
    parsedPlane.hash !== ''
  ) {
    throw new Error(
      'BUILD_REGISTRY_PLANE_URL must be a bare plane origin without credentials or path'
    )
  }

  const certPath = env.BUILD_REGISTRY_TLS_CERT_FILE || undefined
  const keyPath = env.BUILD_REGISTRY_TLS_KEY_FILE || undefined
  const cert = readOptionalFile(certPath)
  const key = readOptionalFile(keyPath)
  if ((cert === null) !== (key === null)) {
    throw new Error(
      'BUILD_REGISTRY_TLS_CERT_FILE and BUILD_REGISTRY_TLS_KEY_FILE must both be set to non-empty files'
    )
  }
  const tls = cert !== null && key !== null ? { cert, key } : null
  if (tls === null && env.BUILD_REGISTRY_ALLOW_INSECURE_HTTP !== '1') {
    throw new Error(
      'build registry TLS material is required: set BUILD_REGISTRY_TLS_CERT_FILE and ' +
        'BUILD_REGISTRY_TLS_KEY_FILE, or BUILD_REGISTRY_ALLOW_INSECURE_HTTP=1 for local development'
    )
  }

  const hostname = (env.BUILD_REGISTRY_HOSTNAME ?? env.PLANE_BUILD_REGISTRY_HOST ?? '')
    .trim()
    .toLowerCase()
  if (hostname !== '' && !/^[a-z0-9][a-z0-9.-]*[a-z0-9](?::[0-9]{1,5})?$/.test(hostname)) {
    throw new Error('BUILD_REGISTRY_HOSTNAME must be a bare hostname, optionally with a port')
  }

  return {
    upstreamUrl: upstreamUrl.replace(/\/+$/, ''),
    credentialSecret,
    planeUrl: parsedPlane.origin,
    serviceName: env.BUILD_REGISTRY_SERVICE_NAME?.trim() || BUILD_REGISTRY_DEFAULT_SERVICE,
    hostname: hostname.includes(':') ? hostname.slice(0, hostname.lastIndexOf(':')) : hostname,
    storageDir: env.BUILD_REGISTRY_STORAGE_DIR ?? '/var/lib/registry',
    teamStorageQuotaBytes: integerFromEnv(
      env,
      'BUILD_REGISTRY_TEAM_STORAGE_QUOTA_BYTES',
      DEFAULT_BUILD_REGISTRY_TEAM_QUOTA_BYTES,
      0,
      Number.MAX_SAFE_INTEGER
    ),
    tokenTtlSeconds: integerFromEnv(
      env,
      'BUILD_REGISTRY_TOKEN_TTL_SECONDS',
      DEFAULT_TOKEN_TTL_SECONDS,
      60,
      86_400
    ),
    tls,
    tlsFiles:
      tls !== null && certPath && keyPath ? { certFile: certPath, keyFile: keyPath } : undefined,
    listenHost: env.BUILD_REGISTRY_LISTEN_HOST ?? '0.0.0.0',
    listenPort: integerFromEnv(env, 'BUILD_REGISTRY_LISTEN_PORT', 5000, 1, 65_535),
    additionalListenPorts: portListFromEnv(env, 'BUILD_REGISTRY_ADDITIONAL_LISTEN_PORTS'),
  }
}

interface Authenticated {
  principal: BuildRegistryPrincipal
  claims: BuildRegistryTokenClaims | null
}

/**
 * Distribution's repository routes, anchored at both ends. The repository
 * name is greedy and every route tail is fixed, so the name parsed here is
 * exactly the one the upstream router resolves — `blobs`, `manifests`,
 * `tags` and `referrers` are legal repository components, and an unanchored
 * match would let `/v2/team/x/tags/manifests/v1` pass the ACL and quota
 * checks as a `tags` request on `team/x` while upstream commits a manifest
 * to `team/x/tags`.
 */
const REPOSITORY_ROUTE =
  /^\/v2\/(.+)\/(manifests\/[^/]+|blobs\/uploads\/[^/]*|blobs\/[^/]+|tags\/list|referrers\/[^/]+)$/

interface RepositoryRoute {
  repository: string
  resource: 'manifests' | 'blobs' | 'tags' | 'referrers'
  upload: boolean
}

function parseRepositoryRoute(pathname: string): RepositoryRoute | null {
  const match = REPOSITORY_ROUTE.exec(pathname)
  if (!match) return null
  const tail = match[2] as string
  return {
    repository: match[1] as string,
    resource: tail.slice(0, tail.indexOf('/')) as RepositoryRoute['resource'],
    upload: tail.startsWith('blobs/uploads/'),
  }
}

/** Query parameters Distribution reads for upload and mount semantics. */
const SINGLE_VALUED_UPLOAD_PARAMS = ['mount', 'from', 'digest'] as const

/**
 * Distribution reads `mount`/`from`/`digest` with Go's `Request.FormValue`,
 * which also parses form-encoded request bodies (and lets body values win
 * over the query). The OCI distribution API never sends form bodies, so the
 * shim refuses them outright rather than trying to mirror Go's parsing.
 */
function isFormContentType(req: IncomingMessage): boolean {
  const raw = req.headers['content-type']
  if (typeof raw !== 'string') return false
  const mediaType = raw.split(';', 1)[0]?.trim().toLowerCase() ?? ''
  return mediaType === 'application/x-www-form-urlencoded' || mediaType === 'multipart/form-data'
}

/**
 * Request headers never forwarded upstream: credentials (the shim already
 * authenticated the caller), hop-by-hop headers, and forwarding headers a
 * client could use to steer how upstream builds `Location`.
 */
const STRIPPED_REQUEST_HEADERS = new Set([
  'host',
  'authorization',
  'content-length',
  'connection',
  'keep-alive',
  'proxy-connection',
  'proxy-authorization',
  'upgrade',
  'te',
  'forwarded',
  'x-forwarded-for',
  'x-forwarded-host',
  'x-forwarded-proto',
  'x-forwarded-port',
  'x-real-ip',
])

class UploadQuotaExceeded extends Error {}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const payload = Buffer.from(JSON.stringify(body), 'utf8')
  res.writeHead(status, {
    'content-type': 'application/json',
    'content-length': String(payload.length),
  })
  res.end(payload)
}

function sendOciError(
  res: ServerResponse,
  status: number,
  code: string,
  message: string,
  extraHeaders: Record<string, string> = {}
): void {
  const payload = Buffer.from(JSON.stringify({ errors: [{ code, message }] }), 'utf8')
  res.writeHead(status, {
    'content-type': 'application/json',
    'content-length': String(payload.length),
    ...extraHeaders,
  })
  res.end(payload)
}

function publicBase(req: IncomingMessage): string {
  const proto = (req.socket as { encrypted?: boolean }).encrypted ? 'https' : 'http'
  const host = req.headers.host ?? 'localhost'
  return `${proto}://${host}`
}

function requestHostname(req: IncomingMessage): string {
  const host = (req.headers.host ?? '').toLowerCase()
  return host.startsWith('[') ? host.slice(0, host.indexOf(']') + 1) : (host.split(':')[0] ?? '')
}

class BuildRegistryRevisionLookupError extends Error {
  constructor(cause: unknown) {
    super('build registry current revision lookup failed', { cause })
    this.name = 'BuildRegistryRevisionLookupError'
  }
}

async function revisionAllowed(
  principal: BuildRegistryPrincipal,
  currentRevisionForTeam: BuildRegistryCurrentRevisionLookup
): Promise<boolean> {
  let currentRevision: number
  try {
    currentRevision = await currentRevisionForTeam(principal.teamId)
  } catch (error) {
    throw new BuildRegistryRevisionLookupError(error)
  }
  if (!Number.isSafeInteger(currentRevision) || currentRevision < 1) {
    throw new BuildRegistryRevisionLookupError(
      new Error('build registry current revision lookup returned an invalid revision')
    )
  }
  return principal.revision === currentRevision
}

async function verifyCredentialRevision(
  principal: BuildRegistryPrincipal | null,
  currentRevisionForTeam: BuildRegistryCurrentRevisionLookup
): Promise<BuildRegistryPrincipal | null> {
  if (!principal) return null
  return (await revisionAllowed(principal, currentRevisionForTeam)) ? principal : null
}

async function parseBasicAuth(
  req: IncomingMessage,
  secret: string,
  currentRevisionForTeam: BuildRegistryCurrentRevisionLookup
): Promise<BuildRegistryPrincipal | null> {
  const header = req.headers.authorization
  if (!header || !header.startsWith('Basic ')) return null
  let decoded: string
  try {
    decoded = Buffer.from(header.slice('Basic '.length), 'base64').toString('utf8')
  } catch {
    // ignore: undecodable Basic credentials are treated as unauthenticated
    return null
  }
  const colon = decoded.indexOf(':')
  if (colon <= 0) return null
  return verifyCredentialRevision(
    verifyBuildRegistryPassword(secret, decoded.slice(0, colon), decoded.slice(colon + 1)),
    currentRevisionForTeam
  )
}

const TLS_RELOAD_DEFAULT_INTERVAL_MS = 5_000

function firstCertificateBlock(pem: string): string | null {
  const match = pem.match(/-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----\s*/)
  return match?.[0] ?? null
}

/**
 * Hot-swap the server's TLS material when the files change underneath it.
 * The materializer exports renewed certificates in place (the compose secret
 * mounts are single-file binds, so a recreate-free update is the only kind
 * there is); without this reload the shim would keep serving the pre-renewal
 * certificate until it expired. Only a complete, leaf/key-matching pair is
 * ever applied — the exporter writes certificate and key in two passes, so a
 * mixed read is a normal transient and the last good context stays active.
 * The timer is unref'd and cleared on server close so neither production
 * shutdown nor tests hang on it.
 */
function installTlsMaterialReloader(
  server: HttpServer,
  initial: { cert: string; key: string },
  files: { certFile: string; keyFile: string; reloadIntervalMs?: number }
): void {
  const intervalMs = files.reloadIntervalMs ?? TLS_RELOAD_DEFAULT_INTERVAL_MS
  if (!Number.isSafeInteger(intervalMs) || intervalMs < 100 || intervalMs > 3_600_000) {
    throw new Error('build registry TLS reload interval must be 100..3600000 ms')
  }
  let activeCert = initial.cert
  let activeKey = initial.key
  // Content of the last rejected candidate pair; distinct bad pairs log once
  // each instead of every interval.
  let rejectedCert: string | null = null
  const timer = setInterval(() => {
    let cert: string
    let key: string
    try {
      cert = readFileSync(files.certFile, 'utf8').trim()
      key = readFileSync(files.keyFile, 'utf8').trim()
    } catch {
      // ignore: a transiently unreadable bind mount during the in-place export is retried on the next interval
      return
    }
    if (cert === '' || key === '') return
    if (cert === activeCert && key === activeKey) return
    try {
      const leafPem = firstCertificateBlock(cert)
      if (!leafPem) throw new Error('certificate file has no PEM certificate block')
      const leaf = new X509Certificate(leafPem)
      if (!leaf.checkPrivateKey(createPrivateKey(key))) {
        throw new Error('certificate leaf does not match the private key')
      }
    } catch (error) {
      if (cert !== rejectedCert) {
        rejectedCert = cert
        console.warn(
          `build registry TLS reload skipped invalid material: ${
            error instanceof Error ? error.message : String(error)
          }`
        )
      }
      return
    }
    try {
      ;(
        server as unknown as { setSecureContext(options: SecureContextOptions): void }
      ).setSecureContext({ cert, key })
    } catch (error) {
      if (cert !== rejectedCert) {
        rejectedCert = cert
        console.warn(
          `build registry TLS reload could not install material: ${
            error instanceof Error ? error.message : String(error)
          }`
        )
      }
      return
    }
    activeCert = cert
    activeKey = key
    rejectedCert = null
    console.log('build registry TLS material reloaded from the certificate files')
  }, intervalMs)
  timer.unref()
  server.on('close', () => clearInterval(timer))
}

export function createBuildRegistryServer(
  config: BuildRegistryProxyConfig,
  signer: BuildRegistryTokenSigner = createBuildRegistryTokenSigner({
    service: config.serviceName,
  })
): HttpServer {
  const upstream = new URL(config.upstreamUrl)
  const upstreamBasePath = upstream.pathname.replace(/\/+$/, '')

  const challenge = (req: IncomingMessage, scope?: string): Record<string, string> => {
    const realm = `${publicBase(req)}/token`
    let value = `Bearer realm="${realm}",service="${config.serviceName}"`
    if (scope) value += `,scope="${scope}"`
    return { 'www-authenticate': value }
  }

  const authenticate = async (req: IncomingMessage): Promise<Authenticated | null> => {
    const header = req.headers.authorization
    if (header?.startsWith('Bearer ')) {
      const claims = signer.verify(header.slice('Bearer '.length).trim())
      if (!claims) return null
      // A verified signature names the principal in `sub`; re-parse it so a
      // token minted for a malformed username can never authenticate. The
      // current revision is checked on every use as well as at issuance, so a
      // token minted before a rotation cannot outlive the credential it
      // represents.
      const principal = await verifyCredentialRevision(
        parseBuildRegistryUsername(claims.sub),
        config.currentRevisionForTeam
      )
      if (!principal) return null
      return { principal, claims }
    }
    const principal = await parseBasicAuth(
      req,
      config.credentialSecret,
      config.currentRevisionForTeam
    )
    return principal ? { principal, claims: null } : null
  }

  const hostnameAllowed = (req: IncomingMessage): boolean =>
    config.hostname === '' || requestHostname(req) === config.hostname

  /**
   * The OCI token endpoint accepts GET (query parameters) and POST
   * (form-encoded body) — Distribution serves both, and real clients
   * differ: containerd/BuildKit fetch tokens with a POST form. The form
   * carries the same service/scope fields, and credentials arrive either
   * as Basic auth or as the password-grant `username`/`password` fields;
   * both paths verify through the same credential check. Refresh-token
   * grants are refused: each token request re-authenticates from the
   * push/pull credential instead.
   */
  const handleToken = async (
    req: IncomingMessage,
    res: ServerResponse,
    url: URL
  ): Promise<void> => {
    let service: string | null = url.searchParams.get('service')
    let scopeParams = url.searchParams.getAll('scope')
    let principal = await parseBasicAuth(
      req,
      config.credentialSecret,
      config.currentRevisionForTeam
    )
    if (req.method === 'POST') {
      const rawContentType = req.headers['content-type']
      const mediaType =
        typeof rawContentType === 'string'
          ? (rawContentType.split(';', 1)[0]?.trim().toLowerCase() ?? '')
          : ''
      if (mediaType !== 'application/x-www-form-urlencoded') {
        sendOciError(res, 400, 'UNSUPPORTED', 'token endpoint POST requires a form-encoded body')
        return
      }
      const body = await readBody(req, 64 * 1024)
      if (body === null) {
        sendOciError(res, 413, 'UNSUPPORTED', 'token request body too large')
        return
      }
      const form = new URLSearchParams(body.toString('utf8'))
      const grantType = form.get('grant_type')
      if (grantType !== null && grantType !== '' && grantType !== 'password') {
        sendOciError(res, 400, 'UNSUPPORTED', `unsupported token grant_type: ${grantType}`)
        return
      }
      service = form.get('service') ?? service
      const formScopes = form.getAll('scope')
      if (formScopes.length > 0) scopeParams = formScopes
      if (!principal) {
        const username = form.get('username')
        const password = form.get('password')
        if (username && password && username.length <= 512 && password.length <= 4096) {
          principal = await verifyCredentialRevision(
            verifyBuildRegistryPassword(config.credentialSecret, username, password),
            config.currentRevisionForTeam
          )
        }
      }
    } else if (req.method !== 'GET') {
      sendOciError(res, 400, 'UNSUPPORTED', 'token endpoint supports GET and POST requests only')
      return
    }
    if (!principal) {
      sendOciError(res, 401, 'DENIED', 'invalid registry credential', {
        'www-authenticate': 'Basic realm="openflare-build-registry"',
      })
      return
    }
    if (service !== null && service !== '' && service !== config.serviceName) {
      sendOciError(res, 400, 'UNSUPPORTED', `unknown registry service: ${service}`)
      return
    }
    const scopes = []
    for (const raw of scopeParams) {
      const parsed = parseBuildRegistryScope(raw)
      if (!parsed) {
        sendOciError(res, 400, 'UNSUPPORTED', `malformed token scope: ${raw}`)
        return
      }
      scopes.push(parsed)
    }
    const access = grantBuildRegistryScopes(principal, scopes)
    if (access === null) {
      sendOciError(
        res,
        403,
        'DENIED',
        'credential may not access one or more requested repositories'
      )
      return
    }
    const token = signer.issue({
      principal,
      access,
      ttlSeconds: config.tokenTtlSeconds,
    })
    sendJson(res, 200, {
      token,
      access_token: token,
      expires_in: config.tokenTtlSeconds,
      issued_at: new Date().toISOString(),
    })
  }

  const upstreamTarget = (url: URL): URL => {
    const target = new URL(upstream.origin)
    target.pathname = `${upstreamBasePath}${url.pathname}`
    target.search = url.search
    return target
  }

  const rewriteLocation = (req: IncomingMessage, value: string): string => {
    if (value.startsWith('/')) return value
    try {
      const location = new URL(value)
      // Only same-origin locations name upstream routes the client must
      // re-address to the shim. External redirects (for example a presigned
      // object-store URL from a non-filesystem upstream) pass through.
      if (location.origin !== upstream.origin) return value
      const base = publicBase(req)
      return `${base}${location.pathname}${location.search}`
    } catch {
      // ignore: an unparseable Location is passed through unchanged
      return value
    }
  }

  const proxy = (
    req: IncomingMessage,
    res: ServerResponse,
    url: URL,
    bufferedBody: Buffer | null,
    options: { uploadLimitBytes?: number; onUpstreamAnswer?: () => void } = {}
  ): void => {
    // The client can leave while the asynchronous checks run. Its request
    // stream would then never end, so the upstream request would stay open.
    if (res.destroyed) return
    const target = upstreamTarget(url)
    const uploadLimitBytes = options.uploadLimitBytes ?? Number.POSITIVE_INFINITY
    let quotaAborted = false
    let upstreamAnswered = false
    const noteUpstreamAnswer = (): void => {
      if (upstreamAnswered) return
      upstreamAnswered = true
      options.onUpstreamAnswer?.()
    }
    const headers: Record<string, string | string[] | undefined> = {}
    for (const [name, value] of Object.entries(req.headers)) {
      if (STRIPPED_REQUEST_HEADERS.has(name.toLowerCase())) continue
      headers[name] = value
    }
    headers.host = target.host
    if (bufferedBody !== null) headers['content-length'] = String(bufferedBody.length)
    else if (req.headers['content-length'])
      headers['content-length'] = req.headers['content-length']

    const requester = target.protocol === 'https:' ? httpsRequest : httpRequest
    const upstreamReq = requester(
      {
        protocol: target.protocol,
        hostname: target.hostname,
        port: target.port || (target.protocol === 'https:' ? 443 : 80),
        path: `${target.pathname}${target.search}`,
        method: req.method ?? 'GET',
        headers,
      },
      (upstreamRes) => {
        noteUpstreamAnswer()
        const responseHeaders: Record<string, string | string[] | undefined> = {
          ...upstreamRes.headers,
        }
        const location = responseHeaders.location
        if (typeof location === 'string') {
          responseHeaders.location = rewriteLocation(req, location)
        }
        res.writeHead(upstreamRes.statusCode ?? 502, responseHeaders)
        upstreamRes.pipe(res)
        upstreamRes.on('error', () => res.destroy())
      }
    )
    upstreamReq.on('error', () => {
      noteUpstreamAnswer()
      if (quotaAborted) return
      if (!res.headersSent) {
        sendOciError(res, 502, 'UNSUPPORTED', 'build registry upstream is unreachable')
      } else {
        res.destroy()
      }
    })
    req.on('error', () => upstreamReq.destroy())
    if (bufferedBody !== null) {
      upstreamReq.end(bufferedBody)
    } else if (Number.isFinite(uploadLimitBytes)) {
      // Count streamed upload bytes and cut the request off at the team's
      // remaining quota instead of letting it fill the shared volume.
      let streamed = 0
      const limiter = new Transform({
        transform(chunk: Buffer, _encoding, callback) {
          streamed += chunk.length
          if (streamed > uploadLimitBytes) {
            callback(new UploadQuotaExceeded())
            return
          }
          callback(null, chunk)
        },
      })
      limiter.on('error', () => {
        quotaAborted = true
        req.unpipe(limiter)
        upstreamReq.destroy()
        if (!res.headersSent) {
          res.on('finish', () => req.destroy())
          sendOciError(
            res,
            507,
            'DENIED',
            'upload exceeds the remaining storage quota for this team',
            { connection: 'close' }
          )
        } else {
          res.destroy()
        }
      })
      req.pipe(limiter).pipe(upstreamReq)
    } else {
      req.pipe(upstreamReq)
    }
  }

  const readBody = async (req: IncomingMessage, limit: number): Promise<Buffer | null> => {
    const chunks: Buffer[] = []
    let total = 0
    for await (const chunk of req) {
      const buffer = chunk as Buffer
      total += buffer.length
      if (total > limit) return null
      chunks.push(buffer)
    }
    return Buffer.concat(chunks)
  }

  const handleHealthz = async (res: ServerResponse): Promise<void> => {
    const target = new URL(upstream.origin)
    target.pathname = `${upstreamBasePath}/v2/`
    const reachable = await new Promise<boolean>((resolve) => {
      const requester = target.protocol === 'https:' ? httpsRequest : httpRequest
      const healthReq = requester(
        {
          protocol: target.protocol,
          hostname: target.hostname,
          port: target.port || (target.protocol === 'https:' ? 443 : 80),
          path: target.pathname,
          method: 'GET',
        },
        (healthRes) => {
          healthRes.resume()
          resolve((healthRes.statusCode ?? 0) < 500)
        }
      )
      healthReq.setTimeout(UPSTREAM_HEALTH_TIMEOUT_MS, () => healthReq.destroy())
      healthReq.on('error', () => resolve(false))
      healthReq.end()
    })
    if (reachable) sendJson(res, 200, { ok: true })
    else sendOciError(res, 503, 'UNSUPPORTED', 'build registry upstream is unreachable')
  }

  const handler = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    let url: URL
    try {
      url = new URL(req.url ?? '/', 'http://build-registry.invalid')
    } catch {
      // ignore: malformed request targets get an OCI 400 response
      sendOciError(res, 400, 'UNSUPPORTED', 'malformed request target')
      return
    }

    if (url.pathname === '/healthz') {
      if (req.method !== 'GET') {
        sendOciError(res, 405, 'UNSUPPORTED', 'method not allowed')
        return
      }
      await handleHealthz(res)
      return
    }

    if (url.pathname === '/token') {
      if (!hostnameAllowed(req)) {
        sendOciError(res, 421, 'DENIED', 'unknown build registry host')
        return
      }
      await handleToken(req, res, url)
      return
    }

    if (url.pathname !== '/v2' && url.pathname !== '/v2/' && !url.pathname.startsWith('/v2/')) {
      sendOciError(res, 404, 'UNSUPPORTED', 'unknown path')
      return
    }
    if (!hostnameAllowed(req)) {
      sendOciError(res, 421, 'DENIED', 'unknown build registry host')
      return
    }

    // Catalog listing would enumerate every team's repositories; no
    // credential purpose grants it.
    const isCatalog = url.pathname === '/v2/_catalog' || url.pathname.startsWith('/v2/_catalog/')
    const route = parseRepositoryRoute(url.pathname)
    const repository = route?.repository ?? null
    const resource = route?.resource ?? null

    const auth = await authenticate(req)
    if (!auth) {
      const scope =
        repository && resource
          ? `repository:${repository}:${buildRegistryActionForMethod(req.method ?? '') ?? 'pull'}`
          : undefined
      sendOciError(res, 401, 'UNAUTHORIZED', 'authentication required', challenge(req, scope))
      return
    }
    if (isCatalog) {
      sendOciError(res, 403, 'DENIED', 'registry catalog is not available')
      return
    }

    const invalidateUsageCache =
      (resource === 'manifests' || resource === 'blobs') &&
      ['POST', 'PATCH', 'PUT', 'DELETE'].includes(req.method ?? '')
        ? () => invalidateTeamStorageUsageCache(config.storageDir, auth.principal.teamId)
        : undefined

    const isPing = url.pathname === '/v2' || url.pathname === '/v2/'
    if (!isPing) {
      if (!repository || !resource) {
        sendOciError(res, 404, 'UNSUPPORTED', 'unknown registry path')
        return
      }
      const action = buildRegistryActionForMethod(req.method ?? '')
      if (!action) {
        sendOciError(res, 405, 'UNSUPPORTED', 'method not allowed')
        return
      }
      const team = buildRegistryRepositoryTeam(repository)
      if (team === null || team !== auth.principal.teamId) {
        sendOciError(res, 403, 'DENIED', 'credential may not access this repository')
        return
      }
      const granted = auth.claims
        ? buildRegistryTokenGrants(auth.claims, repository, action)
        : buildRegistryPurposeAllowsAction(auth.principal.purpose, action)
      if (!granted) {
        sendOciError(
          res,
          403,
          'DENIED',
          'credential may not perform this action on this repository'
        )
        return
      }

      if (isFormContentType(req)) {
        sendOciError(res, 415, 'UNSUPPORTED', 'form-encoded registry requests are not supported')
        return
      }
      if (SINGLE_VALUED_UPLOAD_PARAMS.some((name) => url.searchParams.getAll(name).length > 1)) {
        sendOciError(res, 400, 'UNSUPPORTED', 'repeated upload query parameter')
        return
      }

      // Cross-repository blob mounts (`?mount=&from=`) copy blob references
      // without an upload; the source repository must belong to the same
      // team as the credential, never another team's.
      const mountFrom =
        resource === 'blobs' && req.method === 'POST' ? url.searchParams.get('from') : null
      if (mountFrom !== null && buildRegistryRepositoryTeam(mountFrom) !== auth.principal.teamId) {
        sendOciError(res, 403, 'DENIED', 'credential may not mount blobs from this repository')
        return
      }

      // Manifest PUT is the commit point for new layers: charge the quota
      // for digests this team does not already reference (§13.3).
      if (req.method === 'PUT' && resource === 'manifests') {
        const body = await readBody(req, BUILD_REGISTRY_MAX_MANIFEST_BYTES)
        if (body === null) {
          sendOciError(res, 413, 'UNSUPPORTED', 'manifest exceeds the size limit')
          return
        }
        const decision = await checkTeamStorageQuota({
          storageDir: config.storageDir,
          teamId: auth.principal.teamId,
          quotaBytes: config.teamStorageQuotaBytes,
          declared: declaredBlobsFromManifest(body),
        })
        if (!decision.allowed) {
          sendOciError(
            res,
            507,
            'DENIED',
            `storage quota exceeded for team ${auth.principal.teamId}: ` +
              `${decision.usageBytes + decision.newBytes} bytes would exceed ` +
              `${decision.quotaBytes} bytes`
          )
          return
        }
        proxy(req, res, url, body, { onUpstreamAnswer: invalidateUsageCache })
        return
      }

      // Blob upload bytes land in storage (and get linked to the repository)
      // before any manifest names them; bound them by the team's remaining
      // quota up front and while they stream.
      if (
        route?.upload &&
        (req.method === 'POST' || req.method === 'PATCH' || req.method === 'PUT')
      ) {
        const allowance = await teamUploadAllowance({
          storageDir: config.storageDir,
          teamId: auth.principal.teamId,
          quotaBytes: config.teamStorageQuotaBytes,
        })
        const declaredLength = Number(req.headers['content-length'] ?? 0)
        if (
          !allowance.allowed ||
          (Number.isFinite(declaredLength) && declaredLength > allowance.remainingBytes)
        ) {
          sendOciError(
            res,
            507,
            'DENIED',
            `storage quota exceeded for team ${auth.principal.teamId}: ` +
              `${allowance.usageBytes} bytes used of ${allowance.quotaBytes} bytes`,
            { connection: 'close' }
          )
          return
        }
        proxy(req, res, url, null, {
          uploadLimitBytes: allowance.remainingBytes,
          onUpstreamAnswer: invalidateUsageCache,
        })
        return
      }
    }

    proxy(req, res, url, null, { onUpstreamAnswer: invalidateUsageCache })
  }

  const onRequest = (req: IncomingMessage, res: ServerResponse): void => {
    handler(req, res).catch((error) => {
      if (!res.headersSent) {
        if (error instanceof BuildRegistryRevisionLookupError) {
          sendOciError(res, 503, 'UNSUPPORTED', 'build registry revision lookup unavailable', {
            'retry-after': '1',
          })
        } else {
          sendOciError(res, 500, 'UNSUPPORTED', 'build registry shim error')
        }
      } else {
        res.destroy()
      }
    })
  }

  const server: HttpServer =
    config.tls !== null
      ? (createHttpsServer(
          { cert: config.tls.cert, key: config.tls.key } as SecureContextOptions,
          onRequest
        ) as unknown as HttpServer)
      : createHttpServer(onRequest)
  // Blob pushes stream for minutes on slow links; the default request
  // timeout would kill them mid-upload. Header timeouts still bound the
  // unauthenticated prelude.
  server.headersTimeout = 60_000
  server.requestTimeout = 0
  if (config.tls !== null && config.tlsFiles) {
    installTlsMaterialReloader(server, config.tls, config.tlsFiles)
  }
  return server
}

const closeServer = (server: HttpServer): Promise<void> =>
  new Promise<void>((resolve) => server.close(() => resolve()))

/**
 * Bind every shim listener with one shared token signer. The reference
 * composition keeps its legacy registry port and additionally serves the
 * bare-host HTTPS port inside the container network; a token must therefore
 * mean the same thing on every listener. Startup is all-or-nothing: when a
 * later bind fails, already-bound listeners close again instead of leaving a
 * shim that only partially implements the configured endpoint contract.
 */
export async function listenBuildRegistryServers(
  config: BuildRegistryProxyConfig,
  listenHost: string,
  listenPorts: readonly number[]
): Promise<HttpServer[]> {
  const ports = [...new Set(listenPorts)]
  if (ports.length === 0) throw new Error('at least one build registry listen port is required')
  for (const port of ports) {
    if (!Number.isSafeInteger(port) || port < 1 || port > 65_535) {
      throw new Error(`build registry listen port is invalid: ${port}`)
    }
  }
  const signer = createBuildRegistryTokenSigner({ service: config.serviceName })
  const servers: HttpServer[] = []
  try {
    for (const port of ports) {
      const server = createBuildRegistryServer(config, signer)
      try {
        await new Promise<void>((resolve, reject) => {
          const onError = (error: Error) => reject(error)
          server.once('error', onError)
          server.listen(port, listenHost, () => {
            server.removeListener('error', onError)
            resolve()
          })
        })
      } catch (error) {
        await closeServer(server)
        throw error
      }
      servers.push(server)
    }
    return servers
  } catch (error) {
    await Promise.all(servers.map((server) => closeServer(server)))
    throw error
  }
}

function isDirectRun(): boolean {
  const entrypoint = process.argv[1]
  if (!entrypoint) return false
  try {
    return realpathSync(entrypoint) === realpathSync(fileURLToPath(import.meta.url))
  } catch {
    // ignore: an unresolvable entrypoint means this module was imported, not run
    return false
  }
}

function start(): void {
  const loaded = loadBuildRegistryConfig()
  const { planeUrl, listenHost, listenPort, additionalListenPorts, ...proxySettings } = loaded
  const config: BuildRegistryProxyConfig = {
    ...proxySettings,
    currentRevisionForTeam: createHttpBuildRegistryCurrentRevisionLookup({
      planeUrl,
      credentialSecret: loaded.credentialSecret,
    }),
  }
  const listenPorts = [...new Set([listenPort, ...additionalListenPorts])]
  void listenBuildRegistryServers(config, listenHost, listenPorts).then(
    (servers) => {
      console.log(
        `build-registry auth shim listening on ${listenPorts
          .map((port) => `${listenHost}:${port}`)
          .join(', ')} ` +
          `(upstream ${config.upstreamUrl}, storage ${config.storageDir}, ` +
          `team quota ${config.teamStorageQuotaBytes} bytes, tls ${config.tls ? 'on' : 'off'})`
      )
      let closing = false
      const shutdown = (): void => {
        if (closing) return
        closing = true
        void Promise.all(servers.map((server) => closeServer(server))).then(() => process.exit(0))
        setTimeout(() => process.exit(1), 10_000).unref()
      }
      process.on('SIGTERM', shutdown)
      process.on('SIGINT', shutdown)
    },
    (error) => {
      console.error(
        `build-registry auth shim failed to start: ${
          error instanceof Error ? error.message : String(error)
        }`
      )
      process.exitCode = 1
    }
  )
}

if (isDirectRun()) start()
