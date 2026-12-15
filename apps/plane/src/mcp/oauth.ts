import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import { lookup } from 'node:dns/promises'
import { request as httpsRequest } from 'node:https'
import { isIP, type LookupFunction } from 'node:net'
import { Hono } from 'hono'
import type { Context } from 'hono'
import type { Pool, PoolClient } from 'pg'
import { z } from 'zod'
import { readBody, readJson, sha256 } from '../admin/context.js'
import { FailureBudget, insertAuditEvent } from '../audit.js'
import { MEMBER_CREDENTIAL_REQUIRES_SESSION, memberCredentialUsable } from '../mfa/store.js'
import { loadStepUpPolicy } from '../stepUp/enforce.js'
import { requiredStepUp } from '../stepUp/policy.js'
import {
  createPinnedLookup,
  globallyRoutableIp,
  resolvesGloballyRoutable,
  unbracketIpLiteral,
  type OutboundDnsLookup,
} from '../outboundUrl.js'
import {
  classifyManagementCredential,
  credentialFingerprint,
  credentialForPrincipal,
  principalIsLive,
  type McpPrincipal,
  type McpPrincipalDeps,
} from './principal.js'
import { secretContexts } from '../secretContexts.js'

/** Refusal on the consent page for a member credential while the step-up
 * policy protects `mcp.consent.approve`. */
export const MEMBER_CONSENT_NEEDS_STEP_UP =
  'Approving an MCP client needs a second-factor confirmation, which a pasted member credential cannot provide. Ask an administrator to approve it with the admin token or an API key, or to allow member credentials in the step-up policy.'

export type McpDnsLookup = OutboundDnsLookup

export interface McpRateLimitConfig {
  windowMs: number
  registerPerWindow: number
  authorizePerWindow: number
  tokenPerWindow: number
  revokePerWindow: number
  mcpPerWindow: number
}

export interface McpOauthConfig {
  enabled: boolean
  publicUrl?: string
  allowedOrigins: string[]
  accessTokenTtlS: number
  refreshTokenTtlS: number
  /** Test transport override. Production uses the pinned HTTPS implementation. */
  fetch?: typeof fetch
  /** Test DNS override used to exercise egress validation without network access. */
  dnsLookup?: McpDnsLookup
  trustProxy?: boolean
  rateLimit?: Partial<McpRateLimitConfig>
  sandboxMaxConcurrent?: number
  sandboxMaxConcurrentPerPrincipal?: number
  /** Process-wide cap per minute on audit rows for refused MCP execute calls
   * (denied operation or unknown route). Default 300. */
  refusalAuditBudget?: number
  /** Per-principal cap per minute on audit rows for access-request tool
   * calls; the tool response is unaffected once the budget is exhausted.
   * Default 60. */
  accessRequestAuditBudget?: number
  /** Database-backed global cap on successful dynamic registrations within
   * one rate-limit window, across every source IP and replica. The per-IP
   * limiter is bypassed by a distributed client, so this budget is what
   * bounds registration churn. Default DEFAULT_REGISTRATION_GLOBAL_PER_WINDOW. */
  registrationGlobalPerWindow?: number
  /** Hard cap on stored dynamically registered client rows. Expired unused
   * registrations are reclaimed before the cap is enforced, and at the cap
   * the oldest never-authorized registration is evicted, so only clients
   * that already obtained a code or token can make registration refuse.
   * Default DEFAULT_MAX_REGISTERED_CLIENTS. */
  maxRegisteredClients?: number
  /** Seconds a dynamically registered client that is never authorized stays
   * usable. Issuing an authorization code for the client clears the expiry.
   * Default DEFAULT_CLIENT_REGISTRATION_TTL_S (30 days). */
  clientRegistrationTtlS?: number
}

/** Default global dynamic-registration budget per rate-limit window. */
export const DEFAULT_REGISTRATION_GLOBAL_PER_WINDOW = 1000
/** Default hard cap on stored dynamically registered clients. */
export const DEFAULT_MAX_REGISTERED_CLIENTS = 10_000
/** Default lifetime of a never-authorized dynamic registration, in seconds (30 days). */
export const DEFAULT_CLIENT_REGISTRATION_TTL_S = 30 * 24 * 3600

export interface OAuthTokenRecord {
  accessTokenHash: string
  refreshTokenHash: string | null
  clientId: string
  resource: string
  scope: string
  principalType: McpPrincipal['type']
  principalId: string
  principalCredential: string | null
  credentialFingerprint: string
  authorizationCodeHash: string | null
  accessTokenExpiresAt: Date
  refreshTokenExpiresAt: Date
  revokedAt: Date | null
  replacedByHash: string | null
}

const MCP_SCOPE = 'mcp'
/** Query surface shared by the pool and a dedicated transaction client. */
type TokenQuery = Pick<Pool, 'query'>
const CLIENT_ID_LENGTH = /^mcp_client_[0-9a-f]{24}$/
const PUBLIC_GRANT_TYPES = ['authorization_code', 'refresh_token']
const PUBLIC_RESPONSE_TYPES = ['code']
const DEFAULT_RATE_LIMIT: McpRateLimitConfig = {
  windowMs: 60_000,
  registerPerWindow: 20,
  authorizePerWindow: 60,
  tokenPerWindow: 120,
  revokePerWindow: 60,
  mcpPerWindow: 240,
}

export class FixedWindowRateLimiter {
  private readonly buckets = new Map<string, { count: number; resetAt: number }>()

  hit(key: string, limit: number, windowMs: number): boolean {
    const now = Date.now()
    const current = this.buckets.get(key)
    if (!current || current.resetAt <= now) {
      this.buckets.set(key, { count: 1, resetAt: now + windowMs })
    } else {
      current.count += 1
      if (current.count > limit) return false
    }
    if (this.buckets.size > 4096) {
      for (const [bucket, entry] of this.buckets) {
        if (entry.resetAt <= now) this.buckets.delete(bucket)
      }
      while (this.buckets.size > 4096) {
        const oldest = this.buckets.keys().next().value
        if (!oldest) break
        this.buckets.delete(oldest)
      }
    }
    return true
  }
}

export function clientIp(c: Context, config: McpOauthConfig): string {
  if (config.trustProxy) {
    const forwarded = c.req.header('x-forwarded-for')?.split(',', 1)[0]?.trim()
    if (forwarded && isIP(unbracketIpLiteral(forwarded))) return unbracketIpLiteral(forwarded)
  }
  const environment = c.env as { incoming?: { socket?: { remoteAddress?: string } } } | undefined
  return environment?.incoming?.socket?.remoteAddress ?? 'local'
}

const escapeHtml = (value: string): string =>
  value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;')

const quoteHeader = (value: string): string => value.replaceAll('\\', '\\\\').replaceAll('"', '\\"')

const base64url = (input: Buffer): string =>
  input.toString('base64').replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/g, '')

const pkceVerifierRegex = /^[A-Za-z0-9._~-]{43,128}$/

function baseEndpoint(config: McpOauthConfig): URL {
  if (!config.publicUrl) return new URL('http://localhost/mcp')
  return new URL(config.publicUrl)
}

export function oauthUrls(
  requestUrl: string,
  config: McpOauthConfig
): {
  issuer: string
  resource: string
  protectedResourceMetadata: string
  authorizationServerMetadata: string
} {
  const request = new URL(requestUrl)
  const endpoint = config.publicUrl ? baseEndpoint(config) : new URL('/mcp', request)
  const issuer = endpoint.origin
  return {
    issuer,
    resource: endpoint.toString(),
    protectedResourceMetadata: `${issuer}/.well-known/oauth-protected-resource/mcp`,
    authorizationServerMetadata: `${issuer}/.well-known/oauth-authorization-server`,
  }
}

export function bearerChallenge(
  requestUrl: string,
  config: McpOauthConfig,
  fields: Record<string, string> = {}
): string {
  const urls = oauthUrls(requestUrl, config)
  const parts = [
    `resource_metadata="${quoteHeader(urls.protectedResourceMetadata)}"`,
    `scope="${MCP_SCOPE}"`,
  ]
  for (const [key, value] of Object.entries(fields)) {
    parts.push(`${key}="${quoteHeader(value)}"`)
  }
  return `Bearer ${parts.join(', ')}`
}

function validRedirectUri(value: string): boolean {
  try {
    const url = new URL(value)
    if (url.hash || url.username || url.password) return false
    if (url.protocol === 'https:') return true
    if (url.protocol === 'http:') {
      return ['localhost', '127.0.0.1', '::1', '[::1]'].includes(url.hostname)
    }
    return false
  } catch {
    return false
  }
}

function normalizeScope(value: string | null | undefined): string | null {
  if (value === null || value === undefined || value === '') return MCP_SCOPE
  const scopes = new Set(value.split(/\s+/).filter(Boolean))
  if (scopes.size !== 1 || !scopes.has(MCP_SCOPE)) return null
  return MCP_SCOPE
}

function validResource(value: string | null, expected: string): boolean {
  if (value === null) return true
  try {
    // WHATWG canonicalizes scheme/host case and default ports. Compare after
    // that normalization while still requiring the exact MCP endpoint path.
    return new URL(value).toString() === expected
  } catch {
    return false
  }
}

function duplicateParameter(input: URLSearchParams, keys: string[]): string | null {
  for (const key of keys) {
    if (input.getAll(key).length > 1) return key
  }
  return null
}

interface RegisteredClient {
  clientId: string
  clientSecretHash: string | null
  clientName: string
  redirectUris: string[]
  tokenEndpointAuthMethod: 'none' | 'client_secret_basic'
  scope: string
  grantTypes: string[]
  responseTypes: string[]
  clientUri?: string | null
  logoUri?: string | null
  tosUri?: string | null
  policyUri?: string | null
  contacts?: string[] | null
  softwareId?: string | null
  softwareVersion?: string | null
  applicationType?: string | null
}

const clientMetadataSchema = z.object({
  client_id: z.string().max(2048).optional(),
  client_name: z.string().min(1).max(160).optional(),
  redirect_uris: z.array(z.string().max(2048)).min(1).max(32),
  token_endpoint_auth_method: z.enum(['none', 'client_secret_basic']).optional(),
  scope: z.string().max(200).optional(),
  grant_types: z.array(z.string()).optional(),
  response_types: z.array(z.string()).optional(),
  client_uri: z.string().url().optional(),
  logo_uri: z.string().url().optional(),
  tos_uri: z.string().url().optional(),
  policy_uri: z.string().url().optional(),
  contacts: z.array(z.string().email()).max(16).optional(),
  software_id: z.string().max(200).optional(),
  software_version: z.string().max(200).optional(),
  application_type: z.enum(['web', 'native']).optional(),
})

function validateClientMetadata(input: z.infer<typeof clientMetadataSchema>): string | null {
  if (input.redirect_uris.some((uri) => !validRedirectUri(uri))) return 'invalid redirect_uri'
  if (normalizeScope(input.scope) === null) return 'invalid scope'
  if (
    (input.grant_types ?? PUBLIC_GRANT_TYPES).some((grant) => !PUBLIC_GRANT_TYPES.includes(grant))
  )
    return 'invalid grant_types'
  if (
    (input.response_types ?? PUBLIC_RESPONSE_TYPES).some(
      (response) => !PUBLIC_RESPONSE_TYPES.includes(response)
    )
  )
    return 'invalid response_types'
  return null
}

async function dynamicClient(
  deps: McpPrincipalDeps,
  clientId: string
): Promise<RegisteredClient | null> {
  if (!CLIENT_ID_LENGTH.test(clientId)) return null
  const {
    rows: [row],
  } = await deps.pool.query(
    `select * from plane_oauth_clients
      where client_id=$1
        and (expires_at is null or expires_at > now()
             or exists (select 1 from plane_oauth_tokens t
                         where t.client_id = plane_oauth_clients.client_id)
             or exists (select 1 from plane_oauth_authorization_codes a
                         where a.client_id = plane_oauth_clients.client_id))`,
    [clientId]
  )
  if (!row) return null
  return {
    clientId: row.client_id,
    clientSecretHash: row.client_secret_hash,
    clientName: row.client_name,
    redirectUris: row.redirect_uris,
    tokenEndpointAuthMethod: row.token_endpoint_auth_method,
    scope: row.scope,
    grantTypes: row.grant_types,
    responseTypes: row.response_types,
    clientUri: row.client_uri,
    logoUri: row.logo_uri,
    tosUri: row.tos_uri,
    policyUri: row.policy_uri,
    contacts: row.contacts,
    softwareId: row.software_id,
    softwareVersion: row.software_version,
    applicationType: row.application_type,
  }
}

function validClientMetadataDocumentUrl(clientId: string): boolean {
  if (clientId.length > 2048) return false
  try {
    const url = new URL(clientId)
    if (
      url.protocol !== 'https:' ||
      url.hash ||
      url.search ||
      url.username ||
      url.password ||
      url.pathname === '/'
    )
      return false
    const literal = unbracketIpLiteral(url.hostname)
    if (isIP(literal) && !globallyRoutableIp(literal)) return false
    // Dot segments are forbidden in the unparsed Client Identifier URL. The
    // WHATWG parser normalizes them away, so inspect the raw path as well.
    const rawPath = /^https:\/\/[^/?#]+(\/[^?#]*)$/i.exec(clientId)?.[1] ?? '/'
    return !rawPath.split('/').some((segment) => {
      const lower = segment.toLowerCase()
      return segment === '.' || segment === '..' || lower.includes('%2e')
    })
  } catch {
    return false
  }
}

/**
 * DNS lookup used by the production CIMD transport. Thin label wrapper around
 * the shared outbound guard (see ../outboundUrl.ts) so CIMD errors keep their
 * historical wording.
 */
export function createCimdPinnedLookup(resolve: McpDnsLookup): LookupFunction {
  return createPinnedLookup(resolve, 'CIMD')
}

async function limitedResponseText(response: Response, maxBytes: number): Promise<string> {
  const declared = Number(response.headers.get('content-length') ?? '0')
  if (Number.isFinite(declared) && declared > maxBytes) throw new Error('response is too large')
  if (!response.body) return ''
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      total += value.byteLength
      if (total > maxBytes) throw new Error('response is too large')
      chunks.push(value)
    }
  } finally {
    reader.releaseLock()
  }
  return new TextDecoder().decode(Buffer.concat(chunks.map((chunk) => Buffer.from(chunk))))
}

function pinnedCimdFetch(
  clientId: string,
  resolve: McpDnsLookup,
  maxBytes: number,
  timeoutMs: number
): Promise<{ status: number; text: string } | null> {
  return new Promise((resolvePromise) => {
    let finished = false
    let outerTimeout: NodeJS.Timeout | undefined
    const finish = (value: { status: number; text: string } | null) => {
      if (finished) return
      finished = true
      if (outerTimeout) clearTimeout(outerTimeout)
      resolvePromise(value)
    }
    let request: ReturnType<typeof httpsRequest>
    try {
      request = httpsRequest(
        clientId,
        {
          method: 'GET',
          agent: false,
          lookup: createCimdPinnedLookup(resolve),
          headers: { accept: 'application/json', 'accept-encoding': 'identity' },
        },
        (response) => {
          const status = response.statusCode ?? 0
          if (status < 200 || status >= 300) {
            response.resume()
            finish(null)
            return
          }
          const declared = Number(response.headers['content-length'] ?? '0')
          if (Number.isFinite(declared) && declared > maxBytes) {
            response.destroy()
            finish(null)
            return
          }
          const chunks: Buffer[] = []
          let total = 0
          response.on('data', (chunk: Buffer) => {
            if (finished) return
            total += chunk.byteLength
            if (total > maxBytes) {
              response.destroy()
              finish(null)
              return
            }
            chunks.push(chunk)
          })
          response.on('end', () => {
            finish({ status, text: Buffer.concat(chunks).toString('utf8') })
          })
          response.on('error', () => finish(null))
        }
      )
    } catch {
      finish(null)
      return
    }
    outerTimeout = setTimeout(() => {
      request.destroy(new Error('CIMD fetch timed out'))
      finish(null)
    }, timeoutMs)
    outerTimeout.unref?.()
    request.setTimeout(timeoutMs, () => {
      request.destroy(new Error('CIMD fetch timed out'))
    })
    request.on('error', () => finish(null))
    request.end()
  })
}

async function cimdClient(
  config: McpOauthConfig,
  clientId: string
): Promise<RegisteredClient | null> {
  if (!validClientMetadataDocumentUrl(clientId)) return null
  const resolver = config.dnsLookup ?? lookup
  let text: string
  const controller = new AbortController()
  const timeout = setTimeout(() => controller.abort(), 5000)
  try {
    if (config.fetch) {
      // The fetch override exists for deterministic tests. It is still behind
      // the same public-IP preflight; production does not use this path.
      if (!(await resolvesGloballyRoutable(new URL(clientId).hostname, resolver))) return null
      const response = await config.fetch(clientId, {
        signal: controller.signal,
        redirect: 'error',
        headers: { accept: 'application/json' },
      })
      if (!response.ok) return null
      text = await limitedResponseText(response, 16 * 1024)
    } else {
      const fetched = await pinnedCimdFetch(clientId, resolver, 16 * 1024, 5000)
      if (!fetched) return null
      text = fetched.text
    }
    const metadata = clientMetadataSchema.safeParse(JSON.parse(text))
    if (!metadata.success || validateClientMetadata(metadata.data)) return null
    if (metadata.data.client_id !== clientId || !metadata.data.client_name) return null
    if ((metadata.data.token_endpoint_auth_method ?? 'none') !== 'none') return null
    return {
      clientId,
      clientSecretHash: null,
      clientName: metadata.data.client_name ?? new URL(clientId).hostname,
      redirectUris: metadata.data.redirect_uris,
      tokenEndpointAuthMethod: 'none',
      scope: MCP_SCOPE,
      grantTypes: metadata.data.grant_types ?? PUBLIC_GRANT_TYPES,
      responseTypes: metadata.data.response_types ?? PUBLIC_RESPONSE_TYPES,
      clientUri: metadata.data.client_uri ?? null,
      logoUri: metadata.data.logo_uri ?? null,
      tosUri: metadata.data.tos_uri ?? null,
      policyUri: metadata.data.policy_uri ?? null,
      contacts: metadata.data.contacts ?? null,
      softwareId: metadata.data.software_id ?? null,
      softwareVersion: metadata.data.software_version ?? null,
      applicationType: metadata.data.application_type ?? null,
    }
  } catch {
    return null
  } finally {
    clearTimeout(timeout)
  }
}

/** Positive CIMD metadata cache lifetime: long enough to collapse a burst
 * of authorize/token/revoke calls for one client, short enough that a
 * metadata change (new redirect URI, renamed client) lands within a minute. */
export const CIMD_CACHE_TTL_MS = 60_000
/** Failed CIMD resolutions are cached only briefly: a metadata server that
 * is down must not turn every call into a fresh 5s fetch, but a client whose
 * document appears moments later should not stay locked out for long. */
export const CIMD_NEGATIVE_CACHE_TTL_MS = 15_000
/** Process-wide (per OAuth app) cap on concurrent outbound CIMD fetches, so
 * many distinct slow metadata URLs cannot pile up unbounded requests. */
export const CIMD_MAX_CONCURRENT_FETCHES = 8
/** Bound on cached CIMD entries; the oldest are evicted past this. */
export const CIMD_CACHE_MAX_ENTRIES = 512

interface CimdCacheEntry {
  value: RegisteredClient | null
  expiresAt: number
}

/**
 * In-memory CIMD client-metadata cache with singleflight coalescing.
 *
 * Without it, every authorize/token/revoke for a URL client_id performed a
 * fresh outbound fetch (up to the 5s timeout): a slow third-party metadata
 * host stalled all such flows, and callers presenting many distinct URLs
 * each triggered another unbounded fetch. `resolve` now:
 *
 * - serves positive results for `ttlMs` and failures for `negativeTtlMs`,
 * - coalesces concurrent resolutions of the same clientId onto one fetch,
 * - refuses (without caching) new fetches once `maxConcurrent` fetches are
 *   already in flight, bounding outbound concurrency.
 *
 * Exported for tests; production constructs one instance per OAuth app.
 */
export class CimdClientCache {
  private readonly entries = new Map<string, CimdCacheEntry>()
  private readonly inFlight = new Map<string, Promise<RegisteredClient | null>>()
  private activeFetches = 0
  private readonly ttlMs: number
  private readonly negativeTtlMs: number
  private readonly maxConcurrent: number
  private readonly maxEntries: number
  private readonly now: () => number

  constructor(
    opts: {
      ttlMs?: number
      negativeTtlMs?: number
      maxConcurrent?: number
      maxEntries?: number
      now?: () => number
    } = {}
  ) {
    this.ttlMs = opts.ttlMs ?? CIMD_CACHE_TTL_MS
    this.negativeTtlMs = opts.negativeTtlMs ?? CIMD_NEGATIVE_CACHE_TTL_MS
    this.maxConcurrent = opts.maxConcurrent ?? CIMD_MAX_CONCURRENT_FETCHES
    this.maxEntries = opts.maxEntries ?? CIMD_CACHE_MAX_ENTRIES
    this.now = opts.now ?? Date.now
    if (!Number.isSafeInteger(this.ttlMs) || this.ttlMs < 0) {
      throw new Error('CIMD cache TTL must be a non-negative integer')
    }
    if (!Number.isSafeInteger(this.negativeTtlMs) || this.negativeTtlMs < 0) {
      throw new Error('CIMD negative cache TTL must be a non-negative integer')
    }
    if (!Number.isSafeInteger(this.maxConcurrent) || this.maxConcurrent < 1) {
      throw new Error('CIMD max concurrent fetches must be a positive integer')
    }
    if (!Number.isSafeInteger(this.maxEntries) || this.maxEntries < 0) {
      throw new Error('CIMD cache max entries must be a non-negative integer')
    }
  }

  async resolve(
    clientId: string,
    fetchClient: () => Promise<RegisteredClient | null>
  ): Promise<RegisteredClient | null> {
    const cached = this.entries.get(clientId)
    if (cached) {
      if (cached.expiresAt > this.now()) {
        // Refresh recency so eviction drops the least recently used entry.
        this.entries.delete(clientId)
        this.entries.set(clientId, cached)
        return cached.value
      }
      this.entries.delete(clientId)
    }
    const pending = this.inFlight.get(clientId)
    if (pending) return pending
    if (this.activeFetches >= this.maxConcurrent) {
      // Saturated: fail this resolution without caching the refusal, so a
      // later retry (once fetches drain) can still succeed.
      return null
    }
    this.activeFetches += 1
    const promise: Promise<RegisteredClient | null> = (async () => {
      try {
        return await fetchClient()
      } catch {
        // ignore: any fetch failure is a failed CIMD resolution (null), cached briefly
        return null
      }
    })()
      .then((value) => {
        this.store(clientId, value)
        return value
      })
      .finally(() => {
        this.activeFetches -= 1
        if (this.inFlight.get(clientId) === promise) this.inFlight.delete(clientId)
      })
    this.inFlight.set(clientId, promise)
    return promise
  }

  private store(clientId: string, value: RegisteredClient | null): void {
    const ttlMs = value ? this.ttlMs : this.negativeTtlMs
    if (ttlMs <= 0 || this.maxEntries === 0) return
    // Re-insert so a refreshed entry counts as most recently used.
    this.entries.delete(clientId)
    this.entries.set(clientId, { value, expiresAt: this.now() + ttlMs })
    if (this.entries.size <= this.maxEntries) return
    const now = this.now()
    for (const [key, entry] of this.entries) {
      if (this.entries.size <= this.maxEntries) break
      if (entry.expiresAt <= now) this.entries.delete(key)
    }
    while (this.entries.size > this.maxEntries) {
      const oldest = this.entries.keys().next().value as string | undefined
      if (oldest === undefined) break
      this.entries.delete(oldest)
    }
  }
}

async function resolveClient(
  deps: McpPrincipalDeps,
  config: McpOauthConfig,
  clientId: string,
  cimdCache?: CimdClientCache
): Promise<RegisteredClient | null> {
  const dynamic = await dynamicClient(deps, clientId)
  if (dynamic) return dynamic
  // Only well-formed metadata-document URLs ever fetch (or enter the cache);
  // anything else is the cheap local rejection inside cimdClient.
  if (!cimdCache || !validClientMetadataDocumentUrl(clientId)) {
    return cimdClient(config, clientId)
  }
  return cimdCache.resolve(clientId, () => cimdClient(config, clientId))
}

function oauthJsonError(
  c: Context,
  status: 400 | 401 | 429,
  error: string,
  description: string,
  authenticate?: string
): Response {
  if (authenticate) c.header('WWW-Authenticate', authenticate)
  return c.json({ error, error_description: description }, status)
}

function redirectWithError(
  redirectUri: string,
  error: string,
  description: string,
  state: string | null,
  issuer: string
): Response {
  const target = new URL(redirectUri)
  target.searchParams.set('error', error)
  target.searchParams.set('error_description', description)
  target.searchParams.set('iss', issuer)
  if (state !== null) target.searchParams.set('state', state)
  return Response.redirect(target.toString(), 303)
}

function authorizationPage(
  params: URLSearchParams,
  clientName: string,
  resource: string,
  redirectUri: string | null,
  error?: string
): string {
  const hidden = [...params.entries()]
    .filter(([key]) => key !== 'credential')
    .map(
      ([key, value]) =>
        `<input type="hidden" name="${escapeHtml(key)}" value="${escapeHtml(value)}">`
    )
    .join('\n')
  let redirectHost = 'unknown'
  try {
    if (redirectUri) redirectHost = new URL(redirectUri).hostname
  } catch {
    redirectHost = 'unknown'
  }
  const loopbackWarning = ['localhost', '127.0.0.1', '::1', '[::1]'].includes(redirectHost)
    ? '<p class="muted">This client uses a loopback redirect. Only continue if you started this authorization flow on this machine.</p>'
    : ''
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Authorize OpenFlare MCP</title>
<style>body{font-family:system-ui,-apple-system,sans-serif;background:#f6f7f9;color:#17202a;display:grid;place-items:center;min-height:100vh;margin:0}.card{background:white;border:1px solid #d8dee6;border-radius:12px;box-shadow:0 8px 30px #0001;max-width:520px;width:calc(100% - 32px);padding:28px}h1{font-size:22px;margin:0 0 10px}p{line-height:1.5}.target{font-weight:600}label{display:block;font-weight:600;margin:18px 0 6px}input[type=password]{box-sizing:border-box;width:100%;padding:10px;border:1px solid #aeb8c4;border-radius:8px;font:inherit}button{margin-top:18px;padding:10px 16px;border:0;border-radius:8px;background:#111827;color:white;font-weight:700;cursor:pointer}.error{background:#fff1f2;border:1px solid #fecdd3;color:#9f1239;padding:10px;border-radius:8px}.muted{color:#596578;font-size:13px}</style>
</head><body><main class="card">
<h1>Authorize OpenFlare MCP</h1>
${error ? `<p class="error">${escapeHtml(error)}</p>` : ''}
<p><span class="target">${escapeHtml(clientName)}</span> is requesting access to the OpenFlare management API at <code>${escapeHtml(resource)}</code>.</p>
<p>After authorization, the browser will be redirected to <code>${escapeHtml(redirectHost)}</code>.</p>
${loopbackWarning}
<p>Paste an existing management credential. The MCP server receives exactly that credential's existing permissions; the token is never shown to model-generated code.</p>
<form method="post">
${hidden}
<label for="credential">Management credential</label>
<input id="credential" name="credential" type="password" autocomplete="off" required>
<button type="submit">Authorize</button>
</form>
<p class="muted">Accepted credentials: a master admin token, operator API key (<code>ofk_…</code>), member credential (<code>ofm_…</code>, only for members without two-factor authentication), or worker token (<code>ofw_…</code>).</p>
</main></body></html>`
}

function formParams(input: URLSearchParams): URLSearchParams {
  const params = new URLSearchParams()
  for (const key of [
    'response_type',
    'client_id',
    'redirect_uri',
    'scope',
    'state',
    'resource',
    'code_challenge',
    'code_challenge_method',
  ]) {
    const value = input.get(key)
    if (value !== null) params.set(key, value)
  }
  return params
}

async function readForm(c: Context): Promise<URLSearchParams> {
  const contentType = c.req.header('content-type') ?? ''
  if (!contentType.toLowerCase().startsWith('application/x-www-form-urlencoded')) {
    throw new Error('expected application/x-www-form-urlencoded')
  }
  const bytes = await readBody(c, 32 * 1024)
  return new URLSearchParams(bytes.toString('utf8'))
}

function parseClientAuthentication(
  c: Context,
  form: URLSearchParams
): {
  clientId: string | null
  clientSecret: string | null
  duplicateSecret: boolean
  usedAuthorization: boolean
} {
  let clientId: string | null = null
  let clientSecret: string | null = null
  let usedAuthorization = false
  const authorization = c.req.header('authorization')
  if (authorization?.toLowerCase().startsWith('basic ')) {
    // Even a malformed Basic header is an authentication attempt. Counting it
    // here prevents a request with both a broken/mixed header and body client
    // credentials from being interpreted as a clean body-authenticated request.
    usedAuthorization = true
    try {
      const decoded = Buffer.from(authorization.slice(6), 'base64').toString('utf8')
      const separator = decoded.indexOf(':')
      if (separator >= 0) {
        clientId = decodeURIComponent(decoded.slice(0, separator))
        clientSecret = decodeURIComponent(decoded.slice(separator + 1))
      }
    } catch {
      // Authentication is malformed and will be rejected below.
    }
  }
  const bodyClientId = form.get('client_id')
  const bodyClientSecret = form.get('client_secret')
  if (!usedAuthorization && bodyClientId) clientId = bodyClientId
  if (!usedAuthorization && bodyClientSecret) clientSecret = bodyClientSecret
  return {
    clientId,
    clientSecret,
    duplicateSecret: usedAuthorization && bodyClientSecret !== null,
    usedAuthorization,
  }
}

function constantTimeSecretEqual(got: string, expectedHash: string): boolean {
  const gotHash = sha256(got)
  const left = Buffer.from(gotHash, 'utf8')
  const right = Buffer.from(expectedHash, 'utf8')
  return left.length === right.length && timingSafeEqual(left, right)
}

const dateValue = (value: unknown): Date =>
  value instanceof Date ? value : new Date(String(value))

function mapTokenRow(row: Record<string, unknown>): OAuthTokenRecord {
  return {
    accessTokenHash: String(row.access_token_hash),
    refreshTokenHash: row.refresh_token_hash ? String(row.refresh_token_hash) : null,
    clientId: String(row.client_id),
    resource: String(row.resource),
    scope: String(row.scope),
    principalType: row.principal_type as OAuthTokenRecord['principalType'],
    principalId: String(row.principal_id),
    principalCredential: row.principal_credential ? String(row.principal_credential) : null,
    credentialFingerprint: String(row.credential_fingerprint),
    authorizationCodeHash: row.authorization_code_hash ? String(row.authorization_code_hash) : null,
    accessTokenExpiresAt: dateValue(row.access_token_expires_at),
    refreshTokenExpiresAt: dateValue(row.refresh_token_expires_at),
    revokedAt: row.revoked_at ? dateValue(row.revoked_at) : null,
    replacedByHash: row.replaced_by_hash ? String(row.replaced_by_hash) : null,
  }
}

/**
 * Run `work` on a pooled connection, rolling back on failure. The client is
 * released back to the pool only when the rollback succeeds: if the
 * rollback itself fails (the connection was dropped mid-transaction), the
 * client is released with the rollback error so pg destroys it instead of
 * handing the next borrower an aborted or still-open transaction.
 * Exported for tests.
 */
export async function runWithRollback<T>(
  connection: PoolClient,
  work: () => Promise<T>
): Promise<T> {
  let releaseError: Error | undefined
  try {
    return await work()
  } catch (error) {
    try {
      await connection.query('rollback')
    } catch (rollbackError) {
      // ignore: the rollback error is not thrown; it destroys the client via
      // release(error) in the finally below, and the original error wins
      releaseError =
        rollbackError instanceof Error ? rollbackError : new Error(String(rollbackError))
    }
    throw error
  } finally {
    connection.release(releaseError)
  }
}

async function rotateToken(
  deps: McpPrincipalDeps,
  config: McpOauthConfig,
  oldToken: OAuthTokenRecord
): Promise<{ accessToken: string; refreshToken: string; expiresIn: number } | null> {
  const accessToken = `mcp_at_${base64url(randomBytes(32))}`
  const refreshToken = `mcp_rt_${base64url(randomBytes(32))}`
  const accessExpiresAt = new Date(Date.now() + config.accessTokenTtlS * 1000)
  const accessTokenHash = sha256(accessToken)
  const principalCredential = oldToken.principalCredential
    ? deps.secrets.encrypt(
        deps.secrets.decrypt(
          oldToken.principalCredential,
          secretContexts.oauthTokenPrincipalCredential(oldToken.accessTokenHash)
        ),
        secretContexts.oauthTokenPrincipalCredential(accessTokenHash)
      )
    : null
  const connection = await deps.pool.connect()
  return runWithRollback(connection, async () => {
    await connection.query('begin')
    const rotation = await connection.query(
      'update plane_oauth_tokens set revoked_at=now(),principal_credential=null where access_token_hash=$1 and revoked_at is null',
      [oldToken.accessTokenHash]
    )
    if ((rotation.rowCount ?? 0) === 0) {
      await connection.query('rollback')
      return null
    }
    await connection.query(
      `insert into plane_oauth_tokens
       (access_token_hash,refresh_token_hash,client_id,resource,scope,principal_type,principal_id,principal_credential,credential_fingerprint,authorization_code_hash,access_token_expires_at,refresh_token_expires_at)
       values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
      [
        accessTokenHash,
        sha256(refreshToken),
        oldToken.clientId,
        oldToken.resource,
        oldToken.scope,
        oldToken.principalType,
        oldToken.principalId,
        principalCredential,
        oldToken.credentialFingerprint,
        oldToken.authorizationCodeHash,
        accessExpiresAt,
        oldToken.refreshTokenExpiresAt,
      ]
    )
    await connection.query(
      'update plane_oauth_tokens set replaced_by_hash=$2 where access_token_hash=$1',
      [oldToken.accessTokenHash, accessTokenHash]
    )
    await connection.query('commit')
    return {
      accessToken,
      refreshToken,
      expiresIn: Math.max(1, Math.floor((accessExpiresAt.getTime() - Date.now()) / 1000)),
    }
  })
}

/**
 * Consume an already validated authorization code and mint its first token in
 * one transaction. Returning null means another concurrently valid exchange
 * won the single-use transition; the caller must treat this request as a
 * replay and revoke the grant that the winner minted.
 */
async function consumeAuthorizationCode(
  deps: McpPrincipalDeps,
  config: McpOauthConfig,
  input: {
    codeHash: string
    clientId: string
    resource: string
    row: Record<string, unknown>
  }
): Promise<{ accessToken: string; refreshToken: string; expiresIn: number } | null> {
  const accessToken = `mcp_at_${base64url(randomBytes(32))}`
  const refreshToken = `mcp_rt_${base64url(randomBytes(32))}`
  const accessExpiresAt = new Date(Date.now() + config.accessTokenTtlS * 1000)
  const refreshExpiresAt = new Date(Date.now() + config.refreshTokenTtlS * 1000)
  const accessTokenHash = sha256(accessToken)
  const principalCredential =
    typeof input.row.principal_credential === 'string'
      ? deps.secrets.encrypt(
          deps.secrets.decrypt(
            String(input.row.principal_credential),
            secretContexts.oauthAuthorizationCodePrincipalCredential(input.codeHash)
          ),
          secretContexts.oauthTokenPrincipalCredential(accessTokenHash)
        )
      : null
  const connection = await deps.pool.connect()
  return runWithRollback(connection, async () => {
    await connection.query('begin')
    const consumed = await connection.query(
      `update plane_oauth_authorization_codes
       set used_at=now(),principal_credential=null
       where code_hash=$1 and used_at is null`,
      [input.codeHash]
    )
    if ((consumed.rowCount ?? 0) === 0) {
      await connection.query('rollback')
      return null
    }
    await connection.query(
      `insert into plane_oauth_tokens
       (access_token_hash,refresh_token_hash,client_id,resource,scope,principal_type,principal_id,principal_credential,credential_fingerprint,authorization_code_hash,access_token_expires_at,refresh_token_expires_at)
       values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
      [
        accessTokenHash,
        sha256(refreshToken),
        input.clientId,
        input.resource,
        input.row.scope,
        input.row.principal_type,
        input.row.principal_id,
        principalCredential,
        input.row.credential_fingerprint,
        input.codeHash,
        accessExpiresAt,
        refreshExpiresAt,
      ]
    )
    await connection.query('commit')
    return {
      accessToken,
      refreshToken,
      expiresIn: Math.max(1, Math.floor((accessExpiresAt.getTime() - Date.now()) / 1000)),
    }
  })
}

/**
 * OAuth 2.1 authorization-code replay defense: a second otherwise-valid token
 * request for a consumed code proves the code was used by two parties (or the
 * client cannot distinguish a lost response). Revoke every token in the grant
 * and clear its delegated management credential material.
 */
async function revokeAuthorizationCodeGrant(db: TokenQuery, codeHash: string): Promise<void> {
  await db.query(
    `update plane_oauth_tokens
     set revoked_at=coalesce(revoked_at,now()),principal_credential=null
     where authorization_code_hash=$1`,
    [codeHash]
  )
}

export async function lookupAccessToken(
  deps: McpPrincipalDeps,
  accessToken: string
): Promise<OAuthTokenRecord | null> {
  if (!/^mcp_at_[A-Za-z0-9_-]{20,128}$/.test(accessToken)) return null
  const {
    rows: [row],
  } = await deps.pool.query('select * from plane_oauth_tokens where access_token_hash=$1', [
    sha256(accessToken),
  ])
  if (!row) return null
  const record = mapTokenRow(row)
  if (record.revokedAt || record.accessTokenExpiresAt.getTime() <= Date.now()) return null
  if (
    !(await principalIsLive(deps, {
      type: record.principalType,
      credentialFingerprint: record.credentialFingerprint,
    }))
  )
    return null
  return record
}

export function delegatedCredential(deps: McpPrincipalDeps, token: OAuthTokenRecord): string {
  return credentialForPrincipal(
    deps,
    {
      type: token.principalType,
      encryptedCredential: token.principalCredential ?? undefined,
    },
    secretContexts.oauthTokenPrincipalCredential(token.accessTokenHash)
  )
}

async function revokeTokenChain(db: TokenQuery, accessTokenHash: string): Promise<void> {
  // Refresh-token reuse is a strong signal that one token in a rotated family
  // was copied. Revoke the complete replacement chain in one recursive query:
  // long-lived grants can legitimately rotate hundreds of times, so a small
  // iterative depth cap would leave the current descendant token usable. The
  // CYCLE guard prevents a manually corrupted database row from looping the
  // traversal; the application itself only ever appends fresh hashes.
  await db.query(
    `with recursive chain(access_token_hash) as (
       select $1::text
       union all
       select old.replaced_by_hash
       from plane_oauth_tokens old
       join chain on old.access_token_hash=chain.access_token_hash
       where old.replaced_by_hash is not null
     ) cycle access_token_hash set is_cycle using path
     update plane_oauth_tokens target
     set revoked_at=coalesce(revoked_at,now()),principal_credential=null
     from chain
     where target.access_token_hash=chain.access_token_hash`,
    [accessTokenHash]
  )
}

/**
 * RFC 7009 revocation applies to the grant, not just the presented row.
 * Rotation stores the ancestor revoked and links the live descendant through
 * `replaced_by_hash`, so revoking only the row the caller named would leave a
 * stolen token usable for its full lifetime after the attacker refreshed it.
 * Revoke the row itself, every row minted from the same authorization code
 * (which covers rotated descendants and the first token), and the replacement
 * chain for legacy rows that have no code hash.
 *
 * The transaction locks the current family before updating it, so a concurrent
 * rotation either commits first (and is covered by the update) or waits and
 * then fails because the row it rotates is already revoked.
 */
async function revokeTokenGrant(
  deps: McpPrincipalDeps,
  token: Pick<OAuthTokenRecord, 'accessTokenHash' | 'authorizationCodeHash'>
): Promise<void> {
  const connection = await deps.pool.connect()
  await runWithRollback(connection, async () => {
    await connection.query('begin')
    await connection.query(
      `select access_token_hash from plane_oauth_tokens
       where access_token_hash=$1 or authorization_code_hash=$2
       for update`,
      [token.accessTokenHash, token.authorizationCodeHash]
    )
    await connection.query(
      `update plane_oauth_tokens
       set revoked_at=coalesce(revoked_at,now()),principal_credential=null
       where access_token_hash=$1`,
      [token.accessTokenHash]
    )
    if (token.authorizationCodeHash) {
      await revokeAuthorizationCodeGrant(connection, token.authorizationCodeHash)
    }
    await revokeTokenChain(connection, token.accessTokenHash)
    await connection.query('commit')
  })
}

export function createOAuthApp(deps: McpPrincipalDeps, config: McpOauthConfig): Hono {
  const app = new Hono()
  const rateLimits = { ...DEFAULT_RATE_LIMIT, ...config.rateLimit }
  // Global registration bounds are hard safety limits, not per-IP courtesy
  // limits: an invalid value falls back to the default instead of silently
  // disabling the bound (for example 0 or NaN from a hand-built config).
  const boundedRegistrationValue = (
    value: number | undefined,
    fallback: number,
    maximum: number
  ): number =>
    value !== undefined && Number.isSafeInteger(value) && value >= 1 && value <= maximum
      ? value
      : fallback
  const registrationGlobalPerWindow = boundedRegistrationValue(
    config.registrationGlobalPerWindow,
    DEFAULT_REGISTRATION_GLOBAL_PER_WINDOW,
    10_000_000
  )
  const maxRegisteredClients = boundedRegistrationValue(
    config.maxRegisteredClients,
    DEFAULT_MAX_REGISTERED_CLIENTS,
    10_000_000
  )
  const clientRegistrationTtlS = boundedRegistrationValue(
    config.clientRegistrationTtlS,
    DEFAULT_CLIENT_REGISTRATION_TTL_S,
    365 * 24 * 3600
  )
  const rateLimiter = new FixedWindowRateLimiter()
  /** One CIMD metadata cache per OAuth app: authorize/token/revoke share
   * positive/negative results and singleflight fetches instead of each
   * performing a fresh outbound fetch. */
  const cimdCache = new CimdClientCache()
  /** Caps refusal events like the management API's credential failures. */
  const refusalBudget = new FailureBudget(300, 60_000)
  const rateLimitExceeded = (c: Context, bucket: string, limit: number): Response | null => {
    if (rateLimiter.hit(`${bucket}:${clientIp(c, config)}`, limit, rateLimits.windowMs)) {
      return null
    }
    c.header('retry-after', String(Math.ceil(rateLimits.windowMs / 1000)))
    return oauthJsonError(c, 429, 'temporarily_unavailable', 'too many OAuth requests')
  }

  app.use('*', async (c, next) => {
    c.header('cache-control', 'no-store')
    c.header('x-content-type-options', 'nosniff')
    c.header('referrer-policy', 'no-referrer')
    c.header(
      'content-security-policy',
      "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'"
    )
    await next()
  })

  app.get('/.well-known/oauth-protected-resource/mcp', (c) => {
    const urls = oauthUrls(c.req.url, config)
    c.header('cache-control', 'no-store')
    return c.json({
      resource: urls.resource,
      authorization_servers: [urls.issuer],
      bearer_methods_supported: ['header'],
      scopes_supported: [MCP_SCOPE],
      resource_name: 'OpenFlare management API',
    })
  })

  // Also serve the origin-level metadata location for clients that do not yet
  // implement RFC 9728 path insertion.
  app.get('/.well-known/oauth-protected-resource', (c) => {
    const urls = oauthUrls(c.req.url, config)
    c.header('cache-control', 'no-store')
    return c.json({
      resource: urls.resource,
      authorization_servers: [urls.issuer],
      bearer_methods_supported: ['header'],
      scopes_supported: [MCP_SCOPE],
      resource_name: 'OpenFlare management API',
    })
  })

  const authorizationServerMetadata = (c: Context) => {
    const urls = oauthUrls(c.req.url, config)
    c.header('cache-control', 'no-store')
    return c.json({
      issuer: urls.issuer,
      authorization_endpoint: `${urls.issuer}/oauth/authorize`,
      token_endpoint: `${urls.issuer}/oauth/token`,
      registration_endpoint: `${urls.issuer}/oauth/register`,
      revocation_endpoint: `${urls.issuer}/oauth/revoke`,
      response_types_supported: ['code'],
      grant_types_supported: PUBLIC_GRANT_TYPES,
      code_challenge_methods_supported: ['S256'],
      token_endpoint_auth_methods_supported: ['none', 'client_secret_basic'],
      scopes_supported: [MCP_SCOPE],
      resource_parameter_supported: true,
      authorization_response_iss_parameter_supported: true,
      client_id_metadata_document_supported: true,
    })
  }
  app.get('/.well-known/oauth-authorization-server', authorizationServerMetadata)
  app.get('/.well-known/openid-configuration', authorizationServerMetadata)

  app.post('/oauth/register', async (c) => {
    const limited = rateLimitExceeded(c, 'register', rateLimits.registerPerWindow)
    if (limited) return limited
    let body: unknown
    try {
      body = await readJson(c, 16 * 1024)
    } catch {
      return oauthJsonError(
        c,
        400,
        'invalid_client_metadata',
        'request body must be a JSON object no larger than 16 KiB'
      )
    }
    const parsed = clientMetadataSchema.safeParse(body)
    if (!parsed.success)
      return oauthJsonError(c, 400, 'invalid_client_metadata', 'client metadata is invalid')
    const validationError =
      parsed.data.client_id === undefined
        ? validateClientMetadata(parsed.data)
        : 'client_id is server-assigned'
    if (validationError) return oauthJsonError(c, 400, 'invalid_client_metadata', validationError)

    const authMethod = parsed.data.token_endpoint_auth_method ?? 'none'
    const clientId = `mcp_client_${randomBytes(12).toString('hex')}`
    const clientSecret =
      authMethod === 'client_secret_basic' ? `mcp_secret_${base64url(randomBytes(32))}` : null
    let issuedAt = Math.floor(Date.now() / 1000)
    // The per-IP limiter above is per process and per source, so a
    // distributed unauthenticated client bypasses it. Enforce the global
    // budget and the total-row cap in the database, serialized across IPs
    // and replicas by a transaction-scoped advisory lock; the count-then-
    // insert race without the lock would let concurrent registrations all
    // observe the same headroom. Expired never-authorized registrations are
    // reclaimed first (bounded per request) so they never consume the cap
    // when the retention sweep is disabled or has not run yet.
    const connection = await deps.pool.connect()
    try {
      await connection.query('begin')
      await connection.query(`select pg_advisory_xact_lock(hashtextextended($1, 0))`, [
        'plane-oauth-register',
      ])
      // The expiry/used predicates are repeated as direct quals on the
      // target row (not only inside the id subquery) so that a row locked
      // by a concurrent approval -- which clears expires_at under the lock
      // -- is rechecked against its new version and skipped after the wait
      // instead of being deleted from the stale subquery snapshot.
      await connection.query(
        `delete from plane_oauth_clients c
          where c.client_id in (
           select c2.client_id from plane_oauth_clients c2
            where c2.expires_at is not null and c2.expires_at <= now()
              and not exists (select 1 from plane_oauth_tokens t where t.client_id = c2.client_id)
              and not exists (select 1 from plane_oauth_authorization_codes a where a.client_id = c2.client_id)
            order by c2.expires_at limit 1000)
            and c.expires_at is not null and c.expires_at <= now()
            and not exists (select 1 from plane_oauth_tokens t where t.client_id = c.client_id)
            and not exists (select 1 from plane_oauth_authorization_codes a where a.client_id = c.client_id)`
      )
      const windowCount = await connection.query(
        `select count(*)::int as n from plane_oauth_clients
          where created_at >= now() - ($1::int * interval '1 millisecond')`,
        [rateLimits.windowMs]
      )
      // Refusals commit rather than roll back: the only write so far is the
      // expired-registration reclaim above, and rolling it back would let a
      // full cap of expired rows be re-pruned and restored on every attempt
      // without ever freeing a slot.
      if ((windowCount.rows[0]?.n ?? 0) >= registrationGlobalPerWindow) {
        await connection.query('commit')
        c.header('retry-after', String(Math.ceil(rateLimits.windowMs / 1000)))
        return oauthJsonError(c, 429, 'temporarily_unavailable', 'too many client registrations')
      }
      const totalCount = await connection.query(
        `select count(*)::int as n from plane_oauth_clients`
      )
      // At the cap, evict the oldest never-authorized registration instead of
      // refusing: unauthorized rows are cheap to mint (bounded only by the
      // global per-window budget) and live until their TTL, so refusing here
      // would let a single source fill the cap and lock out every legitimate
      // client. Only clients that already obtained a code or token are
      // protected. The used/expiry predicates are repeated on the target row
      // for the same concurrent-approval reason as the reclaim above. The
      // cap is refused only when every stored row has been authorized.
      const overCap = Math.max(0, (totalCount.rows[0]?.n ?? 0) - maxRegisteredClients + 1)
      const evicted =
        overCap === 0
          ? 0
          : ((
              await connection.query(
                `delete from plane_oauth_clients c
                  where c.client_id in (
                   select c2.client_id from plane_oauth_clients c2
                    where c2.expires_at is not null
                      and not exists (select 1 from plane_oauth_tokens t where t.client_id = c2.client_id)
                      and not exists (select 1 from plane_oauth_authorization_codes a where a.client_id = c2.client_id)
                    order by c2.created_at, c2.client_id limit $1)
                    and c.expires_at is not null
                    and not exists (select 1 from plane_oauth_tokens t where t.client_id = c.client_id)
                    and not exists (select 1 from plane_oauth_authorization_codes a where a.client_id = c.client_id)`,
                [Math.min(overCap, 1000)]
              )
            ).rowCount ?? 0)
      if (evicted < overCap) {
        await connection.query('commit')
        c.header('retry-after', '3600')
        return oauthJsonError(c, 429, 'temporarily_unavailable', 'too many client registrations')
      }
      issuedAt = Math.floor(Date.now() / 1000)
      await connection.query(
        `insert into plane_oauth_clients
         (client_id,client_secret_hash,client_name,redirect_uris,token_endpoint_auth_method,scope,grant_types,response_types,client_uri,logo_uri,tos_uri,policy_uri,contacts,software_id,software_version,application_type,expires_at)
         values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,now() + ($17::int * interval '1 second'))`,
        [
          clientId,
          clientSecret ? sha256(clientSecret) : null,
          parsed.data.client_name ?? 'MCP client',
          JSON.stringify(parsed.data.redirect_uris),
          authMethod,
          MCP_SCOPE,
          JSON.stringify(parsed.data.grant_types ?? PUBLIC_GRANT_TYPES),
          JSON.stringify(parsed.data.response_types ?? PUBLIC_RESPONSE_TYPES),
          parsed.data.client_uri ?? null,
          parsed.data.logo_uri ?? null,
          parsed.data.tos_uri ?? null,
          parsed.data.policy_uri ?? null,
          parsed.data.contacts ? JSON.stringify(parsed.data.contacts) : null,
          parsed.data.software_id ?? null,
          parsed.data.software_version ?? null,
          parsed.data.application_type ?? null,
          clientRegistrationTtlS,
        ]
      )
      await connection.query('commit')
    } catch (error) {
      await connection.query('rollback').catch(() => {})
      throw error
    } finally {
      connection.release()
    }
    c.header('cache-control', 'no-store')
    return c.json(
      {
        client_id: clientId,
        ...(clientSecret ? { client_secret: clientSecret, client_secret_expires_at: 0 } : {}),
        client_id_issued_at: issuedAt,
        client_id_expires_at: issuedAt + clientRegistrationTtlS,
        client_name: parsed.data.client_name ?? 'MCP client',
        redirect_uris: parsed.data.redirect_uris,
        token_endpoint_auth_method: authMethod,
        scope: MCP_SCOPE,
        grant_types: parsed.data.grant_types ?? PUBLIC_GRANT_TYPES,
        response_types: parsed.data.response_types ?? PUBLIC_RESPONSE_TYPES,
        ...(parsed.data.client_uri ? { client_uri: parsed.data.client_uri } : {}),
        ...(parsed.data.logo_uri ? { logo_uri: parsed.data.logo_uri } : {}),
        ...(parsed.data.tos_uri ? { tos_uri: parsed.data.tos_uri } : {}),
        ...(parsed.data.policy_uri ? { policy_uri: parsed.data.policy_uri } : {}),
        ...(parsed.data.contacts ? { contacts: parsed.data.contacts } : {}),
        ...(parsed.data.software_id ? { software_id: parsed.data.software_id } : {}),
        ...(parsed.data.software_version ? { software_version: parsed.data.software_version } : {}),
        ...(parsed.data.application_type ? { application_type: parsed.data.application_type } : {}),
      },
      201
    )
  })

  const authorize = async (c: Context) => {
    const limited = rateLimitExceeded(c, 'authorize', rateLimits.authorizePerWindow)
    if (limited) return limited
    const urls = oauthUrls(c.req.url, config)
    let input: URLSearchParams
    if (c.req.method === 'GET') input = new URL(c.req.url).searchParams
    else {
      try {
        input = await readForm(c)
      } catch {
        return c.text('invalid authorization form', 400)
      }
    }
    const authParams = formParams(input)
    const invalidRequest = (description: string) => {
      if (c.req.method === 'POST')
        return c.html(
          authorizationPage(
            authParams,
            'MCP client',
            urls.resource,
            input.get('redirect_uri'),
            description
          ),
          400
        )
      return c.text(description, 400)
    }

    const duplicated = duplicateParameter(input, [
      'response_type',
      'client_id',
      'redirect_uri',
      'scope',
      'state',
      'resource',
      'code_challenge',
      'code_challenge_method',
      'credential',
    ])
    if (duplicated) return invalidRequest(`duplicate ${duplicated} parameter`)
    if (input.get('response_type') !== 'code') return invalidRequest('response_type must be code')
    const clientId = input.get('client_id')
    const redirectUri = input.get('redirect_uri')
    const state = input.get('state')
    if (state !== null && state.length > 1024) return invalidRequest('state is too long')
    const resource = input.get('resource')
    if (!validResource(resource, urls.resource))
      return invalidRequest('resource does not match this MCP server')
    if (!clientId || !redirectUri) return invalidRequest('client_id and redirect_uri are required')
    const client = await resolveClient(deps, config, clientId, cimdCache)
    if (!client || !client.redirectUris.includes(redirectUri))
      return invalidRequest('unknown client or redirect_uri')
    const scope = normalizeScope(input.get('scope'))
    if (scope === null) {
      return redirectWithError(
        redirectUri,
        'invalid_scope',
        'only the mcp scope is supported',
        state,
        urls.issuer
      )
    }
    const codeChallenge = input.get('code_challenge')
    if (
      !codeChallenge ||
      !pkceVerifierRegex.test(codeChallenge) ||
      input.get('code_challenge_method') !== 'S256'
    ) {
      return redirectWithError(
        redirectUri,
        'invalid_request',
        'PKCE S256 is required',
        state,
        urls.issuer
      )
    }

    if (c.req.method === 'GET') {
      c.header('cache-control', 'no-store')
      return c.html(authorizationPage(authParams, client.clientName, urls.resource, redirectUri))
    }

    const credential = input.get('credential') ?? ''
    const principal = await classifyManagementCredential(deps, credential)
    if (!principal) {
      c.header('cache-control', 'no-store')
      return c.html(
        authorizationPage(
          authParams,
          client.clientName,
          urls.resource,
          redirectUri,
          'Credential was not recognized or is no longer active.'
        ),
        401
      )
    }
    // A member with a second factor cannot delegate its bare credential.
    if (principal.type === 'member' && !(await memberCredentialUsable(deps.pool, principal.id))) {
      if (refusalBudget.take())
        await insertAuditEvent(deps.pool, {
          actorKind: 'member',
          actorId: principal.id,
          action: 'auth.member_credential.refused',
          resourceKind: 'auth',
          resourceId: principal.id,
          outcome: 'denied',
          sourceIp: clientIp(c, config),
          details: { reason: 'second_factor_enrolled', route: '/oauth/authorize', clientId },
        }).catch((error: unknown) =>
          console.error(
            '[openflare-plane] audit write failed:',
            error instanceof Error ? error.message : error
          )
        )
      c.header('cache-control', 'no-store')
      return c.html(
        authorizationPage(
          authParams,
          client.clientName,
          urls.resource,
          redirectUri,
          MEMBER_CREDENTIAL_REQUIRES_SESSION.message
        ),
        403
      )
    }
    // Approving an MCP client is the step-up action `mcp.consent.approve`.
    // This page takes a pasted credential, not a console session, so there is
    // no second factor to confirm with: a member credential is refused while
    // the policy protects the action, unless member credentials are allowed
    // to skip step-up. The admin token and API keys are not step-up
    // principals (issuing them is itself protected).
    if (principal.type === 'member') {
      const policy = await loadStepUpPolicy(deps.pool)
      const required = requiredStepUp('mcp.consent.approve', policy)
      if (required && !policy.memberBearerAllowed) {
        if (refusalBudget.take())
          await insertAuditEvent(deps.pool, {
            actorKind: 'member',
            actorId: principal.id,
            action: 'auth.step_up.denied',
            resourceKind: 'auth',
            resourceId: principal.id,
            outcome: 'denied',
            sourceIp: clientIp(c, config),
            details: {
              stepUpAction: 'mcp.consent.approve',
              mode: required.mode,
              reason: 'member_credential',
              route: '/oauth/authorize',
              clientId,
            },
          }).catch((error: unknown) =>
            console.error(
              '[openflare-plane] audit write failed:',
              error instanceof Error ? error.message : error
            )
          )
        c.header('cache-control', 'no-store')
        return c.html(
          authorizationPage(
            authParams,
            client.clientName,
            urls.resource,
            redirectUri,
            MEMBER_CONSENT_NEEDS_STEP_UP
          ),
          403
        )
      }
    }

    const code = `mcp_code_${base64url(randomBytes(32))}`
    const codeHash = sha256(code)
    const principalCredential = principal.encryptedCredential
      ? deps.secrets.encrypt(
          deps.secrets.decrypt(
            principal.encryptedCredential,
            secretContexts.mcpDelegatedCredentialTransient(principal.credentialFingerprint)
          ),
          secretContexts.oauthAuthorizationCodePrincipalCredential(codeHash)
        )
      : null
    // Issuing a code is the moment a registration becomes used: clear its
    // unused-registration expiry in the same transaction so the row can
    // never be pruned (or rejected as expired) between approval and the
    // token exchange that follows. For a metadata-document client there is
    // no stored row and the update matches nothing.
    const codeConnection = await deps.pool.connect()
    let registeredClientVanished = false
    try {
      await codeConnection.query('begin')
      if (CLIENT_ID_LENGTH.test(client.clientId)) {
        // Re-validate the stored registration under a row lock: the client
        // resolved above could have expired and been pruned while the
        // credential checks ran. Locking the row also serializes against a
        // concurrent prune until the code exists and the expiry is cleared.
        // A metadata-document client has no stored row and skips this.
        const locked = await codeConnection.query(
          `select client_id from plane_oauth_clients
            where client_id=$1
              and (expires_at is null or expires_at > now()
                   or exists (select 1 from plane_oauth_tokens t
                               where t.client_id = plane_oauth_clients.client_id)
                   or exists (select 1 from plane_oauth_authorization_codes a
                               where a.client_id = plane_oauth_clients.client_id))
            for update`,
          [client.clientId]
        )
        registeredClientVanished = locked.rows[0] === undefined
      }
      if (registeredClientVanished) {
        await codeConnection.query('rollback')
      } else {
        await codeConnection.query(
          `insert into plane_oauth_authorization_codes
         (code_hash,client_id,redirect_uri,scope,resource,code_challenge,principal_type,principal_id,principal_credential,credential_fingerprint,expires_at)
         values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,now()+interval '5 minutes')`,
          [
            codeHash,
            client.clientId,
            redirectUri,
            scope,
            urls.resource,
            codeChallenge,
            principal.type,
            principal.id,
            principalCredential,
            principal.credentialFingerprint,
          ]
        )
        await codeConnection.query(
          `update plane_oauth_clients set expires_at=null where client_id=$1`,
          [client.clientId]
        )
        await codeConnection.query('commit')
      }
    } catch (error) {
      await codeConnection.query('rollback').catch(() => {})
      throw error
    } finally {
      codeConnection.release()
    }
    if (registeredClientVanished) return invalidRequest('unknown client or redirect_uri')
    const target = new URL(redirectUri)
    target.searchParams.set('code', code)
    target.searchParams.set('iss', urls.issuer)
    if (state !== null) target.searchParams.set('state', state)
    return c.redirect(target.toString(), 303)
  }
  app.get('/oauth/authorize', authorize)
  app.post('/oauth/authorize', authorize)

  app.post('/oauth/token', async (c) => {
    const limited = rateLimitExceeded(c, 'token', rateLimits.tokenPerWindow)
    if (limited) return limited
    let form: URLSearchParams
    try {
      form = await readForm(c)
    } catch {
      return oauthJsonError(
        c,
        400,
        'invalid_request',
        'token request must be a small urlencoded form'
      )
    }
    const urls = oauthUrls(c.req.url, config)
    const clientCredentials = parseClientAuthentication(c, form)
    const duplicated = duplicateParameter(form, [
      'grant_type',
      'code',
      'redirect_uri',
      'code_verifier',
      'refresh_token',
      'resource',
      'scope',
      'client_id',
      'client_secret',
    ])
    if (
      duplicated ||
      !clientCredentials.clientId ||
      clientCredentials.duplicateSecret ||
      (clientCredentials.usedAuthorization && form.get('client_id') !== null)
    ) {
      return oauthJsonError(
        c,
        400,
        'invalid_request',
        duplicated
          ? `duplicate ${duplicated} parameter`
          : 'exactly one client authentication method is required'
      )
    }
    const client = await resolveClient(deps, config, clientCredentials.clientId, cimdCache)
    if (!client) return oauthJsonError(c, 401, 'invalid_client', 'unknown client')
    if (client.tokenEndpointAuthMethod === 'client_secret_basic') {
      if (
        !clientCredentials.usedAuthorization ||
        !clientCredentials.clientSecret ||
        !client.clientSecretHash ||
        !constantTimeSecretEqual(clientCredentials.clientSecret, client.clientSecretHash)
      ) {
        return oauthJsonError(
          c,
          401,
          'invalid_client',
          'client authentication failed',
          'Basic realm="OpenFlare MCP OAuth", error="invalid_client"'
        )
      }
    } else if (clientCredentials.clientSecret) {
      return oauthJsonError(
        c,
        400,
        'invalid_request',
        'public clients must not send a client secret'
      )
    }

    const grantType = form.get('grant_type')
    if (grantType === 'authorization_code') {
      const code = form.get('code')
      const verifier = form.get('code_verifier')
      const redirectUri = form.get('redirect_uri')
      if (!code || !verifier || !redirectUri || !pkceVerifierRegex.test(verifier)) {
        return oauthJsonError(
          c,
          400,
          'invalid_request',
          'code, redirect_uri and a valid code_verifier are required'
        )
      }
      const resourceParameter = form.get('resource')
      if (!validResource(resourceParameter, urls.resource))
        return oauthJsonError(c, 400, 'invalid_target', 'resource does not match this MCP server')
      const codeHash = sha256(code)
      const {
        rows: [row],
      } = await deps.pool.query(
        'select * from plane_oauth_authorization_codes where code_hash=$1',
        [codeHash]
      )
      if (!row) {
        return oauthJsonError(c, 400, 'invalid_grant', 'authorization code is invalid or expired')
      }
      // Validate before consuming. PKCE exists precisely so that someone who
      // only knows the code cannot mint tokens or cause a denial of service;
      // consuming or revoking on an invalid verifier would defeat that design.
      if (row.client_id !== client.clientId || row.redirect_uri !== redirectUri) {
        return oauthJsonError(
          c,
          400,
          'invalid_grant',
          'authorization code was not issued to this client and redirect_uri'
        )
      }
      if (row.resource !== urls.resource)
        return oauthJsonError(
          c,
          400,
          'invalid_target',
          'authorization code was issued for another resource'
        )
      const challenge = base64url(createHash('sha256').update(verifier).digest())
      if (challenge !== row.code_challenge)
        return oauthJsonError(c, 400, 'invalid_grant', 'PKCE verification failed')
      const recordPrincipal = {
        type: row.principal_type as McpPrincipal['type'],
        credentialFingerprint: String(row.credential_fingerprint),
      }
      if (!(await principalIsLive(deps, recordPrincipal))) {
        return oauthJsonError(
          c,
          400,
          'invalid_grant',
          'the delegated management credential is no longer active'
        )
      }
      if (row.used_at) {
        await revokeAuthorizationCodeGrant(deps.pool, codeHash)
        return oauthJsonError(
          c,
          400,
          'invalid_grant',
          'authorization code was already used; the issued grant was revoked'
        )
      }
      if (new Date(row.expires_at).getTime() <= Date.now()) {
        return oauthJsonError(c, 400, 'invalid_grant', 'authorization code is invalid or expired')
      }
      const token = await consumeAuthorizationCode(deps, config, {
        codeHash,
        clientId: client.clientId,
        resource: urls.resource,
        row,
      })
      if (!token) {
        // Both requests were otherwise valid, so the loser of a concurrent
        // exchange race is itself the replay signal required by OAuth 2.1.
        await revokeAuthorizationCodeGrant(deps.pool, codeHash)
        return oauthJsonError(
          c,
          400,
          'invalid_grant',
          'authorization code was already used; the issued grant was revoked'
        )
      }
      c.header('cache-control', 'no-store')
      c.header('pragma', 'no-cache')
      return c.json({
        access_token: token.accessToken,
        refresh_token: token.refreshToken,
        token_type: 'Bearer',
        expires_in: token.expiresIn,
        scope: row.scope,
      })
    }

    if (grantType === 'refresh_token') {
      const refreshToken = form.get('refresh_token')
      if (!refreshToken)
        return oauthJsonError(c, 400, 'invalid_request', 'refresh_token is required')
      const resourceParameter = form.get('resource')
      if (!validResource(resourceParameter, urls.resource))
        return oauthJsonError(c, 400, 'invalid_target', 'resource does not match this MCP server')
      if (normalizeScope(form.get('scope')) === null)
        return oauthJsonError(c, 400, 'invalid_scope', 'only the mcp scope is supported')
      const {
        rows: [row],
      } = await deps.pool.query('select * from plane_oauth_tokens where refresh_token_hash=$1', [
        sha256(refreshToken),
      ])
      if (!row) return oauthJsonError(c, 400, 'invalid_grant', 'refresh token is invalid')
      const oldToken = mapTokenRow(row)
      if (oldToken.revokedAt) {
        if (oldToken.replacedByHash) await revokeTokenChain(deps.pool, oldToken.accessTokenHash)
        return oauthJsonError(
          c,
          400,
          'invalid_grant',
          'refresh token is invalid, expired or revoked'
        )
      }
      if (
        oldToken.clientId !== client.clientId ||
        oldToken.refreshTokenExpiresAt.getTime() <= Date.now() ||
        !(await principalIsLive(deps, {
          type: oldToken.principalType,
          credentialFingerprint: oldToken.credentialFingerprint,
        }))
      ) {
        return oauthJsonError(
          c,
          400,
          'invalid_grant',
          'refresh token is invalid, expired or revoked'
        )
      }
      if (oldToken.resource !== urls.resource)
        return oauthJsonError(
          c,
          400,
          'invalid_target',
          'refresh token was issued for another resource'
        )

      const token = await rotateToken(deps, config, oldToken)
      if (!token) {
        // The pre-transition read was still valid, so losing the conditional
        // update means another request consumed this same refresh token. That
        // is itself the replay signal: revoke the winning descendant family,
        // because the server cannot tell attacker and legitimate client apart.
        const {
          rows: [current],
        } = await deps.pool.query(
          'select replaced_by_hash from plane_oauth_tokens where access_token_hash=$1',
          [oldToken.accessTokenHash]
        )
        if (current?.replaced_by_hash) await revokeTokenChain(deps.pool, oldToken.accessTokenHash)
        return oauthJsonError(
          c,
          400,
          'invalid_grant',
          'refresh token is invalid, expired or revoked'
        )
      }
      c.header('cache-control', 'no-store')
      c.header('pragma', 'no-cache')
      return c.json({
        access_token: token.accessToken,
        refresh_token: token.refreshToken,
        token_type: 'Bearer',
        expires_in: token.expiresIn,
        scope: oldToken.scope,
      })
    }

    return oauthJsonError(
      c,
      400,
      'unsupported_grant_type',
      'only authorization_code and refresh_token are supported'
    )
  })

  app.post('/oauth/revoke', async (c) => {
    const limited = rateLimitExceeded(c, 'revoke', rateLimits.revokePerWindow)
    if (limited) return limited
    let form: URLSearchParams
    try {
      form = await readForm(c)
    } catch {
      return oauthJsonError(
        c,
        400,
        'invalid_request',
        'revocation request must be a small urlencoded form'
      )
    }
    const clientCredentials = parseClientAuthentication(c, form)
    const duplicated = duplicateParameter(form, ['token', 'client_id', 'client_secret'])
    if (
      duplicated ||
      !clientCredentials.clientId ||
      clientCredentials.duplicateSecret ||
      (clientCredentials.usedAuthorization && form.get('client_id') !== null)
    ) {
      return oauthJsonError(
        c,
        400,
        'invalid_request',
        duplicated
          ? `duplicate ${duplicated} parameter`
          : 'exactly one client authentication method is required'
      )
    }
    const client = await resolveClient(deps, config, clientCredentials.clientId, cimdCache)
    if (!client) return oauthJsonError(c, 401, 'invalid_client', 'unknown client')
    if (client.tokenEndpointAuthMethod === 'client_secret_basic') {
      if (
        !clientCredentials.usedAuthorization ||
        !clientCredentials.clientSecret ||
        !client.clientSecretHash ||
        !constantTimeSecretEqual(clientCredentials.clientSecret, client.clientSecretHash)
      ) {
        return oauthJsonError(c, 401, 'invalid_client', 'client authentication failed')
      }
    } else if (clientCredentials.clientSecret) {
      return oauthJsonError(
        c,
        400,
        'invalid_request',
        'public clients must not send a client secret'
      )
    }
    const token = form.get('token')
    if (token) {
      const tokenHash = sha256(token)
      const {
        rows: [tokenRow],
      } = await deps.pool.query(
        'select client_id, access_token_hash, authorization_code_hash from plane_oauth_tokens where access_token_hash=$1 or refresh_token_hash=$1',
        [tokenHash]
      )
      // RFC 7009 requires revocation requests to be bound to the client that
      // received the token. Unknown tokens still return 200 below, as the RFC
      // requires, but an existing token owned by another client is not revoked.
      if (tokenRow && tokenRow.client_id !== client.clientId) {
        return oauthJsonError(c, 400, 'invalid_grant', 'token was not issued to this client')
      }
      if (tokenRow) {
        await revokeTokenGrant(deps, {
          accessTokenHash: String(tokenRow.access_token_hash),
          authorizationCodeHash: tokenRow.authorization_code_hash
            ? String(tokenRow.authorization_code_hash)
            : null,
        })
      }
    }
    c.header('cache-control', 'no-store')
    return c.body(null, 200)
  })

  return app
}

export { credentialFingerprint }
