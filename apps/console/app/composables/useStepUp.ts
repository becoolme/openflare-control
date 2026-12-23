import { computed, ref } from 'vue'
import type { SecondFactorMethod } from '~/utils/passkeys'

/**
 * Step-up confirmations (2FA step-up, #374). When the plane answers a
 * request with 403 `OF_STEP_UP_REQUIRED`, `consoleApi` hands the challenge
 * to {@link requestStepUp}; the one shared "Confirm it's you" dialog
 * (StepUpDialog.vue, mounted by the default layout and the layout-less
 * member workspace) asks for a passkey, an
 * authenticator code or a recovery code, posts `/api/v1/auth/verify` with
 * `purpose: "step_up"` and settles the request:
 *
 *  - confirmed: `{ stepUpToken? }` — `consoleApi` retries the request once,
 *    with the single-use token in `x-openflare-step-up` for an `always`
 *    action;
 *  - cancelled: `null` — `consoleApi` rejects with `OF_STEP_UP_CANCELLED`.
 *
 * Challenges are confirmed one at a time. A confirmation renews the
 * session's step-up time, so challenges for `grace` actions waiting behind
 * it are settled by the same confirmation and simply retried; `always`
 * actions each need their own (the token is bound to one action and path).
 */

export const STEP_UP_REQUIRED_CODE = 'OF_STEP_UP_REQUIRED'
export const STEP_UP_CANCELLED_CODE = 'OF_STEP_UP_CANCELLED'
export const STEP_UP_HEADER = 'x-openflare-step-up'
/** A session without a second factor while the policy requires one. */
export const ENROLLMENT_REQUIRED_CODE = 'OF_ENROLLMENT_REQUIRED'

export interface StepUpChallenge {
  /** Catalog action id, e.g. `workers.delete`. */
  action: string
  /** Human label, e.g. "Delete a worker". */
  label: string
  methods: SecondFactorMethod[]
  mode: 'grace' | 'always'
  /** The request path the confirmation is bound to. */
  resource: string
  message: string
}

export interface StepUpConfirmation {
  stepUpToken?: string
}

interface Waiter {
  challenge: StepUpChallenge
  resolve: (result: StepUpConfirmation | null) => void
}

const queue = ref<Waiter[]>([])

/** Read a challenge from the plane's error envelope, or null when the error
 *  is not one this console can answer. */
export function parseStepUpChallenge(error: unknown): StepUpChallenge | null {
  const e = error as Record<string, unknown> | null | undefined
  if (!e || e.code !== STEP_UP_REQUIRED_CODE) return null
  if (typeof e.action !== 'string' || typeof e.resource !== 'string') return null
  const methods = Array.isArray(e.methods)
    ? (e.methods.filter(
        (m) => m === 'passkey' || m === 'totp' || m === 'recovery'
      ) as SecondFactorMethod[])
    : []
  return {
    action: e.action,
    label: typeof e.label === 'string' ? e.label : e.action,
    methods,
    mode: e.mode === 'always' ? 'always' : 'grace',
    resource: e.resource,
    message: typeof e.message === 'string' ? e.message : 'Confirm it’s you to continue.',
  }
}

/** Ask the operator to confirm `challenge`. Resolves with the confirmation,
 *  or `null` when they cancel. */
export function requestStepUp(challenge: StepUpChallenge): Promise<StepUpConfirmation | null> {
  return new Promise((resolve) => {
    queue.value = [...queue.value, { challenge, resolve }]
  })
}

function settleCurrent(result: StepUpConfirmation | null) {
  const [current, ...rest] = queue.value
  if (!current) return
  current.resolve(result)
  if (result) {
    // The confirmation renewed the session's step-up time: waiting `grace`
    // challenges pass on retry without a dialog of their own.
    const grace = rest.filter((w) => w.challenge.mode === 'grace')
    queue.value = rest.filter((w) => w.challenge.mode !== 'grace')
    for (const w of grace) w.resolve({})
  } else {
    queue.value = rest
  }
}

/** The dialog side: the challenge on screen and how to settle it. */
export function useStepUp() {
  return {
    current: computed(() => queue.value[0]?.challenge ?? null),
    waiting: computed(() => Math.max(0, queue.value.length - 1)),
    confirm: (result: StepUpConfirmation) => settleCurrent(result),
    cancel: () => settleCurrent(null),
  }
}
