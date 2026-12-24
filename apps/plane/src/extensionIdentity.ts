import { sign } from 'node:crypto'
import type { SnapshotSigningContext } from 'openflare-control'

export const EXTENSION_IDENTITY_TTL_SECONDS = 60
export const EXTENSION_IDENTITY_ISSUER = 'openflare-plane'

const base64url = (value: string | Buffer): string => Buffer.from(value).toString('base64url')

export interface ExtensionIdentityClaims {
  userId: string
  platformRole: 'owner' | 'admin' | 'member'
  teamRoles: Record<string, 'viewer' | 'deployer' | 'owner'>
  requestId: string
}

/** Ed25519 public keys extensions use to verify `X-OpenFlare-Identity`.
 *  `x` is the raw public key in JWK form; `publicKey` is the same key as the
 *  plane's base64-encoded SPKI for non-JWK verifiers. */
export function extensionIdentityKeys(signing: SnapshotSigningContext) {
  const spki = Buffer.from(signing.publicKey, 'base64')
  if (spki.length < 32) throw new Error('invalid Ed25519 public key in signing context')
  return {
    keys: [
      {
        keyId: signing.keyId,
        alg: 'EdDSA',
        kty: 'OKP',
        crv: 'Ed25519',
        use: 'sig',
        x: spki.subarray(spki.length - 32).toString('base64url'),
        publicKey: signing.publicKey,
      },
    ],
  }
}

/** Mint one short-lived EdDSA JWT. The claims deliberately repeat standard
 *  and explicit names (`sub`/`user_id`, `jti`/`request_id`): `sub`/`jti` keep
 *  generic JWT verifiers useful, while the explicit names are the stable
 *  OpenFlare contract named by the extension API documentation. */
export function signExtensionIdentity(
  signing: SnapshotSigningContext,
  audience: string,
  claims: ExtensionIdentityClaims,
  nowMs = Date.now()
): string {
  const now = Math.floor(nowMs / 1000)
  const header = base64url(JSON.stringify({ alg: 'EdDSA', typ: 'JWT', kid: signing.keyId }))
  const payload = base64url(
    JSON.stringify({
      iss: EXTENSION_IDENTITY_ISSUER,
      sub: claims.userId,
      user_id: claims.userId,
      aud: audience,
      iat: now,
      nbf: now - 1,
      exp: now + EXTENSION_IDENTITY_TTL_SECONDS,
      jti: claims.requestId,
      request_id: claims.requestId,
      platform_role: claims.platformRole,
      team_roles: claims.teamRoles,
    })
  )
  const input = `${header}.${payload}`
  const signature = sign(null, Buffer.from(input), signing.privateKey).toString('base64url')
  return `${input}.${signature}`
}
