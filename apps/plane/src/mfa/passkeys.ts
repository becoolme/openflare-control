import { randomBytes } from 'node:crypto'
import { isIP } from 'node:net'
import type { Pool, PoolClient } from 'pg'
import {
  type AuthenticationResponseJSON,
  type PublicKeyCredentialCreationOptionsJSON,
  type PublicKeyCredentialRequestOptionsJSON,
  type RegistrationResponseJSON,
  type Uint8Array_,
  generateAuthenticationOptions,
  generateRegistrationOptions,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
} from '@simplewebauthn/server'
import { decodeClientDataJSON } from '@simplewebauthn/server/helpers'
import type { MfaPrincipalKind } from './store.js'

/**
 * Passkeys (WebAuthn) as a second factor. The ceremony itself (CBOR, COSE,
 * signature and origin checks) is @simplewebauthn/server; this module pins
 * the policy and keeps the state:
 *
 *  - Relying party: `CONSOLE_PUBLIC_ORIGIN` (the console's own origin, as the
 *    browser shows it) is the only accepted origin and its host is the RP ID.
 *    Unset or invalid: passkeys are unavailable (fail closed).
 *  - Policy: user verification required on registration and on every
 *    assertion, resident key preferred, attestation `none`, algorithms
 *    EdDSA / ES256 / RS256.
 *  - Challenges live in `plane_mfa_challenges`: bound to the session and
 *    purpose that asked, valid for {@link CHALLENGE_TTL_SECONDS}, deleted when
 *    a response presents them (single use, even when the response fails).
 */

export const CHALLENGE_TTL_SECONDS = 300
export const MAX_PASSKEYS_PER_PRINCIPAL = 20
export const PASSKEY_NICKNAME_MAX = 64
/** COSE algorithms offered and accepted: EdDSA, ES256, RS256. */
export const SUPPORTED_ALGORITHM_IDS = [-8, -7, -257]
const RP_NAME = 'OpenFlare'
const USER_HANDLE_HMAC_DOMAIN = 'webauthn-user-handle-v1'

export type ChallengePurpose = 'register' | 'sign_in' | 'step_up'
type Db = Pool | PoolClient

export type RelyingParty =
  | { available: true; origin: string; rpId: string }
  | { available: false; reason: 'not_configured' | 'invalid_origin'; message: string }

/** English text of `reason: 'not_configured'`; the console translates by the reason. */
export const PASSKEYS_NOT_CONFIGURED_MESSAGE =
  "Passkeys need CONSOLE_PUBLIC_ORIGIN on the control plane: the console's https:// origin (or http://localhost for development)."

/** The relying party for `CONSOLE_PUBLIC_ORIGIN`, or why passkeys are
 * unavailable. Accepted: a bare `https://<dns name>[:port]` origin, or
 * `http://localhost[:port]` (and `*.localhost`) for development. IP
 * addresses are not valid RP IDs; paths, queries and credentials are
 * refused rather than silently dropped. */
export function relyingParty(value: string | undefined): RelyingParty {
  const raw = (value ?? '').trim()
  if (!raw)
    return { available: false, reason: 'not_configured', message: PASSKEYS_NOT_CONFIGURED_MESSAGE }
  const invalid = (why: string): RelyingParty => ({
    available: false,
    reason: 'invalid_origin',
    message: `CONSOLE_PUBLIC_ORIGIN is not usable for passkeys: ${why}`,
  })
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    return invalid('not a URL')
  }
  if (url.username || url.password) return invalid('it must not carry credentials')
  if ((url.pathname !== '/' && url.pathname !== '') || url.search || url.hash)
    return invalid('use the bare origin, without a path, query or fragment')
  if (raw.replace(/\/$/, '') !== url.origin)
    return invalid(`write it as the browser shows the origin (${url.origin})`)
  const host = url.hostname
  if (isIP(host) || host.startsWith('[')) return invalid('an IP address cannot be a passkey domain')
  if (!host.includes('.') && host !== 'localhost')
    return invalid('the host must be a full domain name')
  const local = host === 'localhost' || host.endsWith('.localhost')
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && local))
    return invalid('passkeys need https:// (http:// only for localhost)')
  return { available: true, origin: url.origin, rpId: host }
}

/** Opaque WebAuthn user handle: stable per principal, reveals nothing about
 * the login, and differs between installations (keyed by the plane secrets
 * key). */
export function userHandle(
  hmacSha256Hex: (domain: string, message: string) => string,
  kind: MfaPrincipalKind,
  login: string
): Uint8Array_ {
  return new Uint8Array(
    Buffer.from(hmacSha256Hex(USER_HANDLE_HMAC_DOMAIN, `${kind}\0${login}`), 'hex')
  )
}

export function newPasskeyId(): string {
  return randomBytes(8).toString('hex')
}

export interface StoredPasskey {
  id: string
  credentialId: string
  publicKey: Uint8Array_
  signCount: number
  transports: string[]
  nickname: string
}

export function mapStoredPasskey(row: Record<string, unknown>): StoredPasskey {
  const key = row.public_key as Buffer
  return {
    id: String(row.id),
    credentialId: String(row.credential_id),
    publicKey: Uint8Array.from(key),
    signCount: Number(row.sign_count),
    transports: (row.transports as string[] | null) ?? [],
    nickname: String(row.nickname),
  }
}

/** Record a fresh challenge for `(session, purpose)`, replacing any earlier
 * one, so a session holds at most one live challenge per purpose. */
/** The catalog action and resource path a step-up proof is for. */
export interface ChallengeBinding {
  action: string
  resource: string
}

export async function storeChallenge(
  db: Db,
  input: {
    challenge: string
    sessionIdHash: string
    kind: MfaPrincipalKind
    login: string
    purpose: ChallengePurpose
    /** A step-up challenge for one catalog action and resource path. */
    binding?: ChallengeBinding | null
  }
): Promise<Date> {
  await db.query('delete from plane_mfa_challenges where session_id_hash=$1 and purpose=$2', [
    input.sessionIdHash,
    input.purpose,
  ])
  const { rows } = await db.query(
    `insert into plane_mfa_challenges
       (challenge, session_id_hash, principal_kind, login, purpose, expires_at, action, resource)
     values ($1, $2, $3, $4, $5, now() + make_interval(secs => $6::double precision), $7, $8)
     returning expires_at`,
    [
      input.challenge,
      input.sessionIdHash,
      input.kind,
      input.login,
      input.purpose,
      CHALLENGE_TTL_SECONDS,
      input.binding?.action ?? null,
      input.binding?.resource ?? null,
    ]
  )
  return rows[0]!.expires_at as Date
}

/** The challenge a WebAuthn response claims to answer (from its
 * clientDataJSON), or null when that cannot be read. Nothing is trusted
 * here: the library re-checks the challenge against the one we consumed. */
export function claimedChallenge(response: {
  response?: { clientDataJSON?: unknown }
}): string | null {
  const encoded = response?.response?.clientDataJSON
  if (typeof encoded !== 'string' || encoded.length > 8192) return null
  try {
    const challenge = decodeClientDataJSON(encoded).challenge
    return typeof challenge === 'string' && challenge.length > 0 && challenge.length <= 256
      ? challenge
      : null
  } catch {
    return null
  }
}

/** Delete and return the challenge if it was issued to this session for this
 * purpose (and, for a step-up, this action and resource; null for an
 * unbound one) and has not expired. Whatever the response then proves, the
 * challenge is gone: it is never accepted twice. */
export async function consumeChallenge(
  db: Db,
  challenge: string | null,
  sessionIdHash: string,
  purpose: ChallengePurpose,
  binding: ChallengeBinding | null = null
): Promise<boolean> {
  if (!challenge) return false
  const { rows } = await db.query(
    `delete from plane_mfa_challenges
      where challenge=$1 and session_id_hash=$2 and purpose=$3
      returning expires_at > now()
                and action is not distinct from $4
                and resource is not distinct from $5 as live`,
    [challenge, sessionIdHash, purpose, binding?.action ?? null, binding?.resource ?? null]
  )
  return rows[0]?.live === true
}

export async function registrationOptions(input: {
  rp: { rpId: string }
  userId: Uint8Array_
  userName: string
  userDisplayName: string
  exclude: Array<{ credentialId: string; transports: string[] }>
}): Promise<PublicKeyCredentialCreationOptionsJSON> {
  return generateRegistrationOptions({
    rpName: RP_NAME,
    rpID: input.rp.rpId,
    userID: input.userId,
    userName: input.userName,
    userDisplayName: input.userDisplayName,
    timeout: CHALLENGE_TTL_SECONDS * 1000,
    attestationType: 'none',
    excludeCredentials: input.exclude.map((item) => ({
      id: item.credentialId,
      transports: item.transports,
    })),
    authenticatorSelection: { residentKey: 'preferred', userVerification: 'required' },
    supportedAlgorithmIDs: SUPPORTED_ALGORITHM_IDS,
  })
}

export async function authenticationOptions(input: {
  rp: { rpId: string }
  allow: Array<{ credentialId: string; transports: string[] }>
}): Promise<PublicKeyCredentialRequestOptionsJSON> {
  return generateAuthenticationOptions({
    rpID: input.rp.rpId,
    allowCredentials: input.allow.map((item) => ({
      id: item.credentialId,
      transports: item.transports,
    })),
    userVerification: 'required',
    timeout: CHALLENGE_TTL_SECONDS * 1000,
  })
}

/** The library expects `clientExtensionResults`; browsers may omit it. */
function withExtensionResults(response: object): object {
  const results = (response as { clientExtensionResults?: unknown }).clientExtensionResults
  return { ...response, clientExtensionResults: results ?? {} }
}

export interface VerifiedRegistration {
  credentialId: string
  publicKey: Uint8Array
  signCount: number
  transports: string[]
  aaguid: string
  backupEligible: boolean
  backedUp: boolean
}

/** Verify a registration response against the consumed challenge; null
 * when it does not hold. User verification is required. */
export async function verifyRegistration(input: {
  rp: { origin: string; rpId: string }
  /** Shape-checked by the route's input schema. */
  response: object
  challenge: string
}): Promise<VerifiedRegistration | null> {
  try {
    const result = await verifyRegistrationResponse({
      response: withExtensionResults(input.response) as RegistrationResponseJSON,
      expectedChallenge: input.challenge,
      expectedOrigin: input.rp.origin,
      expectedRPID: input.rp.rpId,
      requireUserPresence: true,
      requireUserVerification: true,
      supportedAlgorithmIDs: SUPPORTED_ALGORITHM_IDS,
    })
    if (!result.verified) return null
    const info = result.registrationInfo
    return {
      credentialId: info.credential.id,
      publicKey: info.credential.publicKey,
      signCount: info.credential.counter,
      transports: (info.credential.transports ?? []).slice(0, 8).map(String),
      aaguid: info.aaguid,
      backupEligible: info.credentialDeviceType === 'multiDevice',
      backedUp: info.credentialBackedUp,
    }
  } catch {
    return null
  }
}

export type AssertionResult =
  | { ok: true; newCounter: number; backedUp: boolean }
  | { ok: false; reason: 'verification_failed' | 'sign_count_regression' }

/** Verify an assertion for one stored passkey against the consumed
 * challenge. User verification is required. The signature counter must
 * rise, unless the authenticator reports zero both times (synced passkeys
 * typically do): a lower or equal non-zero counter suggests a cloned
 * authenticator and is refused (WebAuthn L3 §6.1.1). */
export async function verifyAssertion(input: {
  rp: { origin: string; rpId: string }
  /** Shape-checked by the route's input schema. */
  response: object
  challenge: string
  passkey: StoredPasskey
}): Promise<AssertionResult> {
  try {
    const result = await verifyAuthenticationResponse({
      response: withExtensionResults(input.response) as AuthenticationResponseJSON,
      expectedChallenge: input.challenge,
      expectedOrigin: input.rp.origin,
      expectedRPID: input.rp.rpId,
      credential: {
        id: input.passkey.credentialId,
        publicKey: input.passkey.publicKey,
        counter: input.passkey.signCount,
        transports: input.passkey.transports as never,
      },
      requireUserVerification: true,
    })
    if (!result.verified) return { ok: false, reason: 'verification_failed' }
    const info = result.authenticationInfo
    return { ok: true, newCounter: info.newCounter, backedUp: info.credentialBackedUp }
  } catch (error) {
    const message = error instanceof Error ? error.message : ''
    return {
      ok: false,
      reason: /counter/i.test(message) ? 'sign_count_regression' : 'verification_failed',
    }
  }
}
