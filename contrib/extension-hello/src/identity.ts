/**
 * Verifies `X-OpenFlare-Identity`, the identity the console attaches to every
 * request it proxies to an extension's console pages.
 *
 * The header is a compact JWT signed by the plane with Ed25519 (`alg: EdDSA`).
 * Public keys come from the plane's unauthenticated key document
 * (`GET /api/internal/extension-identity/keys`); no plane credential is
 * needed. A token is accepted only when the signature verifies with the key
 * named by `kid`, `iss` is the plane, `aud` is this extension's id, the token
 * is inside its `nbf`..`exp` window and every claim has the documented shape.
 * Uses `node:crypto` only.
 */
import { createPublicKey, verify, type KeyObject } from 'node:crypto'

export const IDENTITY_HEADER = 'x-openflare-identity'
export const IDENTITY_KEYS_PATH = '/api/internal/extension-identity/keys'
export const IDENTITY_ISSUER = 'openflare-plane'

export type PlatformRole = 'owner' | 'admin' | 'member'
export type TeamRole = 'viewer' | 'deployer' | 'owner'

/** The verified console user behind one proxied request. */
export interface HelloIdentity {
  readonly userId: string
  readonly platformRole: PlatformRole
  readonly teamRoles: Readonly<Record<string, TeamRole>>
  readonly requestId: string
  readonly expiresAt: number
}

export class HelloIdentityError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'HelloIdentityError'
  }
}

export interface IdentityVerifierOptions {
  /** Plane origin, e.g. `http://plane:8787`. */
  planeUrl: string
  /** This extension's id: the only accepted `aud`. */
  audience: string
  fetch?: typeof fetch
  /** Clock in milliseconds (tests). */
  now?: () => number
  /** Allowed clock skew for `exp` and `nbf`, in seconds. Default 5. */
  clockSkewSeconds?: number
  /** Minimum time between key refreshes triggered by an unknown `kid` or a
   * failed signature, so forged tokens cannot hammer the plane. Default 10 s. */
  minRefreshIntervalMs?: number
}

export interface IdentityVerifier {
  verify(token: string | null | undefined): Promise<HelloIdentity>
}

const PLATFORM_ROLES = new Set(['owner', 'admin', 'member'])
const TEAM_ROLES = new Set(['viewer', 'deployer', 'owner'])
const REQUEST_ID = /^[0-9a-f]{24}$/
const BASE64URL = /^[A-Za-z0-9_-]+$/
const MAX_TOKEN_LENGTH = 16 * 1024
/** The plane mints 60 second tokens; refuse anything claiming far longer. */
const MAX_LIFETIME_SECONDS = 300

function decodeJson(segment: string): Record<string, unknown> {
  if (!BASE64URL.test(segment)) throw new HelloIdentityError('malformed token')
  let value: unknown
  try {
    value = JSON.parse(Buffer.from(segment, 'base64url').toString('utf8'))
  } catch {
    throw new HelloIdentityError('malformed token')
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new HelloIdentityError('malformed token')
  }
  return value as Record<string, unknown>
}

function isNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value)
}

function teamRolesOf(value: unknown): Record<string, TeamRole> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new HelloIdentityError('invalid team_roles claim')
  }
  const out: Record<string, TeamRole> = {}
  for (const [team, role] of Object.entries(value)) {
    if (typeof role !== 'string' || !TEAM_ROLES.has(role)) {
      throw new HelloIdentityError('invalid team_roles claim')
    }
    out[team] = role as TeamRole
  }
  return out
}

/** Claim checks after the signature verified. */
function identityFromClaims(
  claims: Record<string, unknown>,
  audience: string,
  nowSeconds: number,
  skew: number
): HelloIdentity {
  if (claims.iss !== IDENTITY_ISSUER) throw new HelloIdentityError('unexpected issuer')
  if (claims.aud !== audience) throw new HelloIdentityError('token is for another audience')
  const { exp, nbf, iat } = claims
  if (!isNumber(exp) || !isNumber(nbf) || !isNumber(iat)) {
    throw new HelloIdentityError('missing time claims')
  }
  if (exp <= nowSeconds - skew) throw new HelloIdentityError('token expired')
  if (nbf > nowSeconds + skew) throw new HelloIdentityError('token not yet valid')
  if (exp - iat > MAX_LIFETIME_SECONDS || exp <= iat) {
    throw new HelloIdentityError('unexpected token lifetime')
  }
  const userId = claims.user_id
  if (typeof userId !== 'string' || userId.length === 0 || claims.sub !== userId) {
    throw new HelloIdentityError('invalid user claim')
  }
  const role = claims.platform_role
  if (typeof role !== 'string' || !PLATFORM_ROLES.has(role)) {
    throw new HelloIdentityError('invalid platform_role claim')
  }
  const requestId = claims.request_id
  if (typeof requestId !== 'string' || !REQUEST_ID.test(requestId)) {
    throw new HelloIdentityError('invalid request_id claim')
  }
  return {
    userId,
    platformRole: role as PlatformRole,
    teamRoles: teamRolesOf(claims.team_roles),
    requestId,
    expiresAt: exp,
  }
}

export function createIdentityVerifier(options: IdentityVerifierOptions): IdentityVerifier {
  const planeUrl = options.planeUrl.replace(/\/+$/, '')
  const doFetch = options.fetch ?? globalThis.fetch
  const now = options.now ?? Date.now
  const skew = options.clockSkewSeconds ?? 5
  const minRefreshMs = options.minRefreshIntervalMs ?? 10_000
  let keys = new Map<string, KeyObject>()
  let fetchedAt: number | null = null
  let inflight: Promise<void> | null = null

  async function loadKeys(): Promise<void> {
    const response = await doFetch(`${planeUrl}${IDENTITY_KEYS_PATH}`, {
      headers: { accept: 'application/json' },
    })
    if (!response.ok) throw new HelloIdentityError(`key document returned ${response.status}`)
    const body = (await response.json()) as {
      data?: { keys?: { keyId?: unknown; alg?: unknown; publicKey?: unknown }[] }
    }
    const next = new Map<string, KeyObject>()
    for (const key of body.data?.keys ?? []) {
      if (typeof key.keyId !== 'string' || key.alg !== 'EdDSA') continue
      if (typeof key.publicKey !== 'string') continue
      const publicKey = createPublicKey({
        key: Buffer.from(key.publicKey, 'base64'),
        format: 'der',
        type: 'spki',
      })
      if (publicKey.asymmetricKeyType === 'ed25519') next.set(key.keyId, publicKey)
    }
    keys = next
    fetchedAt = now()
  }

  /** Refresh once at a time, and not more often than `minRefreshMs` unless
   * nothing was ever loaded. */
  async function refresh(force: boolean): Promise<boolean> {
    if (!force && fetchedAt !== null && now() - fetchedAt < minRefreshMs) return false
    inflight ??= loadKeys().finally(() => {
      inflight = null
    })
    await inflight
    return true
  }

  function signatureValid(kid: string, input: string, signature: Buffer): boolean {
    const key = keys.get(kid)
    return key !== undefined && verify(null, Buffer.from(input), key, signature)
  }

  return {
    async verify(token) {
      if (typeof token !== 'string' || token.length === 0) {
        throw new HelloIdentityError('missing identity')
      }
      if (token.length > MAX_TOKEN_LENGTH) throw new HelloIdentityError('malformed token')
      const parts = token.split('.')
      if (parts.length !== 3) throw new HelloIdentityError('malformed token')
      const [headerPart, payloadPart, signaturePart] = parts as [string, string, string]
      const header = decodeJson(headerPart)
      if (header.alg !== 'EdDSA' || header.typ !== 'JWT' || typeof header.kid !== 'string') {
        throw new HelloIdentityError('unsupported token header')
      }
      if (!BASE64URL.test(signaturePart)) throw new HelloIdentityError('malformed token')
      const signature = Buffer.from(signaturePart, 'base64url')
      const input = `${headerPart}.${payloadPart}`
      if (fetchedAt === null) await refresh(true)
      let valid = signatureValid(header.kid, input, signature)
      // An unknown kid or a failed check may mean the plane rotated its key:
      // reload the key document (rate limited) and try once more.
      if (!valid && (await refresh(false))) valid = signatureValid(header.kid, input, signature)
      if (!valid) throw new HelloIdentityError('signature verification failed')
      return identityFromClaims(decodeJson(payloadPart), options.audience, now() / 1000, skew)
    },
  }
}
