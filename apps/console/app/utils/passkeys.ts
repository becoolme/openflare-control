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
import { translate } from '~/composables/useI18n'

const englishPasskey: TranslateFn = (key, params) => translate('en', key, params)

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

export type PasskeyBlockedCode = 'unavailable' | 'insecure' | 'unsupported' | 'wrongOrigin'

export type PasskeySupport =
  | { ok: true }
  | { ok: false; code: PasskeyBlockedCode; origin?: string; reason?: string; message?: string }

/** Whether this page can use passkeys: WebAuthn needs a secure context
 *  (HTTPS, or localhost) and a browser that implements it; the plane must
 *  have a relying party, and this page must be on its origin. The blocked
 *  branch carries a reason code (plus the expected origin, or the plane's
 *  reason and own message) so callers can render it in their locale via `t()` —
 *  see `passkeySupportText`. */
export function passkeySupport(
  status?: Pick<
    PasskeyStatus,
    'available' | 'origin' | 'unavailableReason' | 'unavailableMessage'
  > | null,
  env: { isSecureContext: boolean; origin: string; webauthn: boolean } = browserEnv()
): PasskeySupport {
  if (status && !status.available) {
    return {
      ok: false,
      code: 'unavailable',
      ...(status.unavailableReason ? { reason: status.unavailableReason } : {}),
      ...(status.unavailableMessage ? { message: status.unavailableMessage } : {}),
    }
  }
  if (!env.isSecureContext) {
    return { ok: false, code: 'insecure' }
  }
  if (!env.webauthn) {
    return { ok: false, code: 'unsupported' }
  }
  if (status?.origin && status.origin !== env.origin) {
    return { ok: false, code: 'wrongOrigin', origin: status.origin }
  }
  return { ok: true }
}

/** The plane setting that would turn passkeys on for the address this page is
 *  open at, or null when nothing is missing or the address cannot hold
 *  passkeys (see `relyingParty` on the plane). Only a suggestion to copy: the
 *  plane never takes its origin from a browser, because passkeys and emailed
 *  links are bound to it. */
export function passkeySetupLine(
  status?: Pick<PasskeyStatus, 'available' | 'unavailableReason'> | null,
  pageOrigin: string = browserEnv().origin
): string | null {
  if (!status || status.available || status.unavailableReason !== 'not_configured') return null
  let url: URL
  try {
    url = new URL(pageOrigin)
  } catch {
    return null
  }
  const host = url.hostname
  const local = host === 'localhost' || host.endsWith('.localhost')
  if (!local && url.protocol !== 'https:') return null
  if (!local && (!host.includes('.') || /^[\d.]+$/.test(host))) return null
  return `CONSOLE_PUBLIC_ORIGIN=${url.origin}`
}

type TranslateFn = (key: string, params?: Record<string, string | number>) => string

/** Render a blocked {@link PasskeySupport} verdict as a localized sentence.
 *  A plane reason the catalog knows (`not_configured`) goes through a locale
 *  key; any other plane message (an `invalid_origin` detail, or a reason from
 *  a newer plane) is passed through verbatim; every browser-side reason goes
 *  through its locale key. */
export function passkeySupportText(support: PasskeySupport, t: TranslateFn): string {
  if (support.ok) return ''
  switch (support.code) {
    case 'unavailable':
      // The plane's not_configured text names an env var for the operator;
      // the page says it in the user's locale (passkeySetupLine carries the
      // exact line to set).
      if (support.reason === 'not_configured') return t('signIn.passkey.unavailable')
      return support.message ?? t('signIn.passkey.unavailable')
    case 'insecure':
      return t('signIn.passkey.insecure')
    case 'unsupported':
      return t('signIn.passkey.unsupported')
    case 'wrongOrigin':
      return t('signIn.passkey.wrongOrigin', { origin: support.origin ?? '' })
  }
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

/** A sentence for an error thrown by the browser's WebAuthn prompt.
 *  Named browser errors go through `signIn.passkey.error*` keys (English by
 *  default); any other error keeps its own message. */
export function passkeyErrorMessage(error: unknown, t: TranslateFn = englishPasskey): string {
  const name = (error as { name?: string } | null)?.name ?? ''
  const code = (error as { code?: string } | null)?.code ?? ''
  if (name === 'NotAllowedError' || code === 'ERROR_CEREMONY_ABORTED')
    return t('signIn.passkey.errorDismissed')
  if (name === 'InvalidStateError' || code === 'ERROR_AUTHENTICATOR_PREVIOUSLY_REGISTERED')
    return t('signIn.passkey.errorAlreadyHeld')
  if (name === 'SecurityError') return t('signIn.passkey.errorSecurity')
  if (name === 'AbortError') return t('signIn.passkey.errorCancelled')
  return error instanceof Error && error.message ? error.message : t('signIn.passkey.errorFailed')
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
  binding?: { action: string; resource: string },
  t: TranslateFn = englishPasskey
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
      body?.error?.message ?? t('signIn.passkey.errorStart'),
      body?.error?.code,
      res.headers.get('retry-after')
    )
  }
  const response = await startAuthentication({ optionsJSON: body.data.options })
  return { method: 'passkey', response }
}
