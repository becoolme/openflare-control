/**
 * Passwordless sign-in with a discoverable passkey, browser side. The
 * console server asks the plane for usernameless options and keeps the
 * pending sign-in id in an HttpOnly cookie; this page only sees the WebAuthn
 * options and sends back the browser's assertion. Run either from a button
 * (a modal prompt) or as conditional mediation: the browser offers saved
 * passkeys in the login field's autofill (`autocomplete="username webauthn"`).
 */
import {
  WebAuthnAbortService,
  browserSupportsWebAuthnAutofill,
  startAuthentication,
  type PublicKeyCredentialRequestOptionsJSON,
} from '@simplewebauthn/browser'
import type { ConsolePrincipal } from '~/composables/useConsoleAuth'

export const PASSWORDLESS_OPTIONS_PATH = '/api/v1/auth/passkey/options'
export const PASSWORDLESS_SIGN_IN_PATH = '/api/v1/auth/passkey/sign-in'

/** A refusal from the console or plane (not from the browser prompt). The
 *  page words it from `status` and `code`; the message is only the code. */
export class PasswordlessError extends Error {
  constructor(
    readonly status: number,
    readonly code?: string,
    readonly retryAfter?: string | null
  ) {
    super(code ?? `HTTP ${status}`)
  }
}

export interface PasswordlessSignInData {
  principal?: ConsolePrincipal
  secondFactorRequired?: boolean
}

export interface PasswordlessRun {
  /** Offer saved passkeys in the login field's autofill instead of a prompt. */
  conditional: boolean
  /** Called with the challenge's expiry once the options arrive. */
  onOptions?: (expiresAt: string) => void
  /** Checked before the prompt opens: false drops a run a newer one
   *  replaced, so it cannot abort that newer prompt. */
  current?: () => boolean
}

/** Thrown when `current()` says the run was replaced before its prompt. */
export class PasswordlessSuperseded extends Error {}

const headers = { 'content-type': 'application/json', 'x-openflare-console-request': '1' }

async function refusal(res: Response): Promise<PasswordlessError> {
  const body = (await res.json().catch(() => null)) as { error?: { code?: string } } | null
  return new PasswordlessError(res.status, body?.error?.code, res.headers.get('retry-after'))
}

/** Whether this browser can offer passkeys in autofill. */
export async function conditionalMediationAvailable(): Promise<boolean> {
  if (typeof window === 'undefined' || window.isSecureContext !== true) return false
  try {
    return await browserSupportsWebAuthnAutofill()
  } catch {
    return false
  }
}

/** End a pending prompt or autofill offer (it rejects with an AbortError). */
export function cancelPasswordless() {
  WebAuthnAbortService.cancelCeremony()
}

/** True for the AbortError a cancelled ceremony rejects with. */
export function passwordlessAborted(error: unknown): boolean {
  const e = error as { name?: string; code?: string } | null
  return e?.name === 'AbortError' || e?.code === 'ERROR_CEREMONY_ABORTED'
}

/** One passwordless sign-in: options, the browser's assertion, the sign-in.
 *  Resolves with the new session's data (the cookie is already set). */
export async function passwordlessSignIn(run: PasswordlessRun): Promise<PasswordlessSignInData> {
  const optionsRes = await fetch(PASSWORDLESS_OPTIONS_PATH, {
    method: 'POST',
    credentials: 'same-origin',
    headers,
    body: '{}',
  })
  if (!optionsRes.ok) throw await refusal(optionsRes)
  const body = (await optionsRes.json().catch(() => null)) as {
    data?: { options?: PublicKeyCredentialRequestOptionsJSON; expiresAt?: string }
  } | null
  const optionsJSON = body?.data?.options
  if (!optionsJSON) throw new PasswordlessError(502, 'OF_PASSKEY_SIGN_IN_FAILED')
  if (run.current && !run.current()) throw new PasswordlessSuperseded()
  if (body?.data?.expiresAt) run.onOptions?.(body.data.expiresAt)
  const response = await startAuthentication({
    optionsJSON,
    useBrowserAutofill: run.conditional,
  })
  const res = await fetch(PASSWORDLESS_SIGN_IN_PATH, {
    method: 'POST',
    credentials: 'same-origin',
    headers,
    body: JSON.stringify({ response }),
  })
  if (res.status !== 201) throw await refusal(res)
  const signedIn = (await res.json().catch(() => null)) as { data?: PasswordlessSignInData } | null
  return signedIn?.data ?? {}
}
