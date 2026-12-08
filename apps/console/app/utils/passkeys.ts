/**
 * Passkeys (WebAuthn) as a second factor, browser side. The ceremony is
 * @simplewebauthn/browser; the plane issues the options and keeps the
 * challenge. These helpers decide whether this browser can use passkeys at
 * all, run an assertion for a purpose, and turn WebAuthn errors into
 * sentences.
 */
import {
  browserSupportsWebAuthn,
  startAuthentication,
  type AuthenticationResponseJSON,
  type PublicKeyCredentialRequestOptionsJSON,
} from '@simplewebauthn/browser'

export type SecondFactorMethod = 'passkey' | 'totp' | 'recovery'
export type PasskeyPurpose = 'sign_in' | 'step_up'

export interface PasskeyItem {
  id: string
  nickname: string
  createdAt: string | null
  lastUsedAt: string | null
  transports: string[]
  backupEligible: boolean
  backedUp: boolean
}

/** `GET /api/v1/auth/mfa` → `passkeys`. */
export interface PasskeyStatus {
  available: boolean
  rpId?: string
  origin?: string
  unavailableReason?: string
  unavailableMessage?: string
  max: number
  items: PasskeyItem[]
}

export type PasskeySupport = { ok: true } | { ok: false; message: string }

/** Whether this page can use passkeys: WebAuthn needs a secure context
 *  (HTTPS, or localhost) and a browser that implements it; the plane must
 *  have a relying party, and this page must be on its origin. */
export function passkeySupport(
  status?: Pick<PasskeyStatus, 'available' | 'origin' | 'unavailableMessage'> | null,
  env: { isSecureContext: boolean; origin: string; webauthn: boolean } = browserEnv()
): PasskeySupport {
  if (status && !status.available) {
    return {
      ok: false,
      message: status.unavailableMessage ?? 'Passkeys are not configured on this control plane.',
    }
  }
  if (!env.isSecureContext) {
    return {
      ok: false,
      message:
        'Passkeys need a secure page. Open the console over https://, or on localhost for development.',
    }
  }
  if (!env.webauthn) {
    return { ok: false, message: 'This browser does not support passkeys.' }
  }
  if (status?.origin && status.origin !== env.origin) {
    return {
      ok: false,
      message: `Passkeys work on ${status.origin} (CONSOLE_PUBLIC_ORIGIN). Open the console there to use them.`,
    }
  }
  return { ok: true }
}

function browserEnv() {
  if (typeof window === 'undefined') return { isSecureContext: false, origin: '', webauthn: false }
  return {
    isSecureContext: window.isSecureContext === true,
    origin: window.location.origin,
    webauthn: browserSupportsWebAuthn(),
  }
}

/** The order the sign-in screen offers second factors: passkey first when
 *  the principal has one and this browser can use it, then the
 *  authenticator app, then recovery codes. */
export function orderedMethods(
  methods: readonly string[] | undefined,
  passkeyUsable: boolean
): SecondFactorMethod[] {
  const has = new Set(methods ?? [])
  const out: SecondFactorMethod[] = []
  if (has.has('passkey') && passkeyUsable) out.push('passkey')
  // An older plane reports no methods: offer what it always supported.
  if (has.has('totp') || !methods) out.push('totp')
  out.push('recovery')
  return out
}

/** A sentence for an error thrown by the browser's WebAuthn prompt. */
export function passkeyErrorMessage(error: unknown): string {
  const name = (error as { name?: string } | null)?.name ?? ''
  const code = (error as { code?: string } | null)?.code ?? ''
  if (name === 'NotAllowedError' || code === 'ERROR_CEREMONY_ABORTED')
    return 'The passkey prompt was dismissed or timed out.'
  if (name === 'InvalidStateError' || code === 'ERROR_AUTHENTICATOR_PREVIOUSLY_REGISTERED')
    return 'This authenticator already holds a passkey for this account.'
  if (name === 'SecurityError')
    return 'The browser refused this site for passkeys. Check CONSOLE_PUBLIC_ORIGIN matches the address in the address bar.'
  if (name === 'AbortError') return 'The passkey prompt was cancelled.'
  return error instanceof Error && error.message ? error.message : 'The passkey prompt failed.'
}

export class PasskeyRequestError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly code?: string,
    readonly retryAfter?: string | null
  ) {
    super(message)
  }
}

/** Ask the plane for a challenge for `purpose`, then let the browser sign
 *  it. Returns the proof body for `/api/v1/auth/verify` and the
 *  factor-gated routes. A step-up for one action passes `binding`: the
 *  plane binds the challenge to that action and resource path, so the
 *  assertion cannot confirm anything else. A plane refusal is a
 *  {@link PasskeyRequestError}; a prompt failure is whatever the browser
 *  threw. */
export async function passkeyProof(
  purpose: PasskeyPurpose,
  binding?: { action: string; resource: string }
): Promise<{ method: 'passkey'; response: AuthenticationResponseJSON }> {
  const res = await fetch('/api/v1/auth/verify/options', {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'content-type': 'application/json', 'x-openflare-console-request': '1' },
    body: JSON.stringify(
      binding ? { purpose, action: binding.action, resource: binding.resource } : { purpose }
    ),
  })
  const body = (await res.json().catch(() => null)) as {
    data?: { options?: PublicKeyCredentialRequestOptionsJSON }
    error?: { code?: string; message?: string }
  } | null
  if (!res.ok || !body?.data?.options) {
    throw new PasskeyRequestError(
      res.status,
      body?.error?.message ?? 'Could not start the passkey check.',
      body?.error?.code,
      res.headers.get('retry-after')
    )
  }
  const response = await startAuthentication({ optionsJSON: body.data.options })
  return { method: 'passkey', response }
}
