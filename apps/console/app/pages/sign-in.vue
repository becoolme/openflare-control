<script setup lang="ts">
/** Console sign-in. The console server forwards the credentials to the plane
 *  and keeps the returned session token in an HttpOnly cookie; this page never
 *  sees the token. The admin signs in as `admin` with the console password;
 *  team members use their login and member credential. A login with a second
 *  factor then proves it: a passkey first when it has one and this browser can
 *  use it, otherwise (or on request) an authenticator or recovery code; the
 *  console swaps the password-only session for the verified one.
 *
 *  A login with a discoverable passkey can skip all of that: "Sign in with a
 *  passkey" (or picking the passkey from the login field's autofill, where the
 *  browser offers conditional mediation) signs in without a login or
 *  password, straight to a verified session. A passkey added as a second
 *  factor is not always saved for this (`residentKey: 'preferred'`); the
 *  password path stays for those. */
import { computed, onBeforeUnmount, onMounted, ref } from 'vue'
import { useRoute } from 'vue-router'
import LanguageSwitcher from '~/components/shell/LanguageSwitcher.vue'
import ShellLogo from '~/components/shell/Logo.vue'
import { useI18n } from '~/composables/useI18n'
import { safeNext, type ConsolePrincipal } from '~/composables/useConsoleAuth'
import { setupRequired } from '~/utils/accountLinks'
import {
  PasskeyRequestError,
  orderedMethods,
  passkeyErrorMessage,
  passkeyProof,
  passkeySupport,
  passkeySupportText,
  type PasskeySupport,
  type SecondFactorMethod,
} from '~/utils/passkeys'
import {
  PasswordlessError,
  PasswordlessSuperseded,
  cancelPasswordless,
  conditionalMediationAvailable,
  passwordlessAborted,
  passwordlessSignIn,
} from '~/utils/passwordlessSignIn'

definePageMeta({ layout: false })

const route = useRoute()
const { t } = useI18n()
const login = ref('admin')
const password = ref('')
const pending = ref(false)
const error = ref<string | null>(null)
const checking = ref(true)
/** `second`: the password was right, the second factor is still owed. */
const step = ref<'password' | 'second'>('password')
const method = ref<SecondFactorMethod>('totp')
const code = ref('')
const signedInAs = ref<ConsolePrincipal | null>(null)
/** What the principal holds, as the plane reports it. */
const reported = ref<string[] | undefined>(undefined)
/** Why a passkey cannot be used here, when the principal has one. */
const passkeyBlocked = ref<PasskeySupport | null>(null)
const passkeyBlockedText = computed(() =>
  passkeyBlocked.value ? passkeySupportText(passkeyBlocked.value, t) : ''
)
const methods = computed(() => orderedMethods(reported.value, !passkeyBlocked.value))
/** Passwordless sign-in is offered: this browser can use passkeys and the
 *  plane has not said it cannot. */
const passwordlessOffered = ref(false)
/** The login field's autofill offers saved passkeys. */
const conditional = ref(false)

interface SignInData {
  principal?: ConsolePrincipal
  secondFactorRequired?: boolean
  secondFactorMethods?: string[]
}

/** The password step is done: pick the first factor to offer. */
function enterSecondStep(data: SignInData | undefined) {
  signedInAs.value = data?.principal ?? null
  reported.value = Array.isArray(data?.secondFactorMethods) ? data.secondFactorMethods : undefined
  const support = passkeySupport()
  passkeyBlocked.value = reported.value?.includes('passkey') && !support.ok ? support : null
  method.value = methods.value[0] ?? 'recovery'
  code.value = ''
  step.value = 'second'
}

const nextPath = () => (typeof route.query.next === 'string' ? safeNext(route.query.next) : '/')
const landing = (principal: ConsolePrincipal | null | undefined) => {
  const next = nextPath()
  // Members reach the workspace and invitation links (accepting as themselves).
  if (principal?.kind === 'member')
    return next.startsWith('/workspace') || next.startsWith('/invite/') ? next : '/workspace'
  return next
}

onMounted(async () => {
  try {
    const state = await fetch('/console-auth/state', { credentials: 'same-origin' })
    const stateBody = (await state.json().catch(() => null)) as {
      data?: { legacyBasicAuth?: boolean }
    } | null
    if (stateBody?.data?.legacyBasicAuth) return window.location.replace('/')
    // A fresh installation has no password to sign in with yet.
    if (await setupRequired()) return window.location.replace('/setup')
    const res = await fetch('/api/v1/auth/session', { credentials: 'same-origin' })
    if (res.ok) {
      const body = (await res.json().catch(() => null)) as { data?: SignInData } | null
      if (body?.data?.secondFactorRequired) enterSecondStep(body.data)
      else return window.location.replace(landing(body?.data?.principal))
    }
  } catch {
    // Offline or plane unreachable: show the form; submitting reports it.
  }
  checking.value = false
  if (step.value === 'password' && passkeySupport().ok) {
    passwordlessOffered.value = true
    conditional.value = await conditionalMediationAvailable()
    if (conditional.value) startConditional()
  }
})

/** Each passwordless run gets a number; a newer one replaces it. */
let passwordlessRun = 0
let conditionalRestart: ReturnType<typeof setTimeout> | undefined
let unmounted = false
onBeforeUnmount(() => {
  unmounted = true
  stopConditional()
})

function stopConditional() {
  if (conditionalRestart) clearTimeout(conditionalRestart)
  conditionalRestart = undefined
}

/** Offer saved passkeys in the login field's autofill until one is picked,
 *  asking for a fresh challenge shortly before the current one expires. */
function startConditional() {
  if (unmounted || !conditional.value || !passwordlessOffered.value) return
  if (step.value !== 'password') return
  void runPasswordless(true)
}

function restartConditionalAt(expiresAt: string, run: number) {
  stopConditional()
  const wait = Date.parse(expiresAt) - Date.now() - 5000
  if (!Number.isFinite(wait)) return
  conditionalRestart = setTimeout(
    () => {
      if (run !== passwordlessRun) return
      cancelPasswordless()
      startConditional()
    },
    Math.max(wait, 1000)
  )
}

/** The plane or console refused a passwordless sign-in: a sentence, or null
 *  when passkey sign-in is simply not on offer (the button goes away). */
function describePasswordless(e: PasswordlessError): string | null {
  if (e.code === 'OF_PASSKEYS_UNAVAILABLE' || e.status === 404) {
    passwordlessOffered.value = false
    conditional.value = false
    return e.status === 404 ? null : t('signIn.passwordless.unavailable')
  }
  if (e.status === 429) return describe(429, e.code, e.retryAfter ?? null)
  if (e.code === 'OF_PASSKEY_SIGN_IN_EXPIRED') return t('signIn.passwordless.expired')
  if (e.code === 'OF_PASSKEY_SIGN_IN_FAILED') return t('signIn.passwordless.rejected')
  return describe(e.status, e.code, e.retryAfter ?? null)
}

/** One passwordless sign-in: from the button (`conditional` false: the
 *  browser's own prompt) or from the login field's autofill. */
async function runPasswordless(fromAutofill: boolean) {
  const run = ++passwordlessRun
  stopConditional()
  if (!fromAutofill) {
    // The autofill offer holds the browser's one WebAuthn request: end it.
    cancelPasswordless()
    pending.value = true
    error.value = null
  }
  let again = fromAutofill
  let signedIn = false
  try {
    const data = await passwordlessSignIn({
      conditional: fromAutofill,
      current: () => run === passwordlessRun,
      onOptions: (expiresAt) => {
        if (fromAutofill) restartConditionalAt(expiresAt, run)
      },
    })
    again = false
    signedIn = true
    password.value = ''
    if (data.secondFactorRequired) {
      enterSecondStep(data)
      return
    }
    window.location.assign(landing(data.principal))
  } catch (e) {
    if (e instanceof PasswordlessSuperseded || run !== passwordlessRun) {
      again = false
      return
    }
    if (passwordlessAborted(e)) {
      // A newer run or the restart timer ended this one; a dismissed button
      // prompt says so.
      if (!fromAutofill) error.value = t('signIn.passwordless.noPasskey')
      return
    }
    if (e instanceof PasswordlessError) {
      const said = describePasswordless(e)
      // The autofill offer starts on its own: an installation without passkey
      // sign-in just loses the button, with nothing to apologise for.
      error.value = fromAutofill && !passwordlessOffered.value ? null : said
      if (e.status === 429) again = false
    } else if (e instanceof TypeError) {
      error.value = t('signIn.error.consoleUnreachable')
      again = false
    } else {
      const name = (e as { name?: string } | null)?.name
      // NotAllowedError: dismissed, timed out, or no passkey for this site.
      // From autofill it only means the offer lapsed: offer it again.
      if (name !== 'NotAllowedError') {
        error.value = passkeyErrorMessage(e, t)
        again = false
      } else if (!fromAutofill) error.value = t('signIn.passwordless.noPasskey')
    }
  } finally {
    if (!fromAutofill && run === passwordlessRun) pending.value = false
    if (run === passwordlessRun) {
      // A short pause, so a browser that refuses at once cannot spin.
      if (again) conditionalRestart = setTimeout(startConditional, 1000)
      else if (!fromAutofill && !signedIn && step.value === 'password') startConditional()
    }
  }
}

function signInWithPasskey() {
  if (pending.value || checking.value) return
  void runPasswordless(false)
}

function describe(status: number, code: string | undefined, retryAfter: string | null) {
  if (status === 429) {
    const seconds = Number(retryAfter)
    return Number.isFinite(seconds) && seconds > 0
      ? t('signIn.error.tooManySeconds', { seconds })
      : t('signIn.error.tooMany')
  }
  if (status === 401 && step.value === 'second') {
    if (method.value === 'passkey') return t('signIn.error.passkeyRejected')
    return method.value === 'totp'
      ? t('signIn.error.codeRejected')
      : t('signIn.error.recoveryRejected')
  }
  if (status === 401) return t('signIn.error.invalidCredentials')
  if (code === 'OF_CONSOLE_INSECURE_ORIGIN') return t('signIn.error.insecureOrigin')
  if (code === 'OF_SIGN_IN_FAILED') return t('signIn.error.generic')
  if (status === 502 || status === 503) return t('signIn.error.unreachablePlane')
  return t('signIn.error.generic')
}

async function submit() {
  if (pending.value) return
  pending.value = true
  // The password path replaces any autofill offer still open.
  passwordlessRun++
  stopConditional()
  if (conditional.value) cancelPasswordless()
  error.value = null
  try {
    const res = await fetch('/api/v1/auth/sign-in', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'content-type': 'application/json', 'x-openflare-console-request': '1' },
      body: JSON.stringify({ login: login.value.trim(), password: password.value }),
    })
    const body = (await res.json().catch(() => null)) as {
      data?: SignInData
      error?: { code?: string }
    } | null
    if (res.status === 201) {
      password.value = ''
      if (body?.data?.secondFactorRequired) {
        enterSecondStep(body.data)
        return
      }
      window.location.assign(landing(body?.data?.principal))
      return
    }
    error.value = describe(res.status, body?.error?.code, res.headers.get('retry-after'))
  } catch {
    error.value = t('signIn.error.consoleUnreachable')
  } finally {
    pending.value = false
    if (step.value === 'password') startConditional()
  }
}

async function verify() {
  if (pending.value) return
  pending.value = true
  error.value = null
  try {
    let proof: unknown
    if (method.value === 'passkey') {
      try {
        proof = await passkeyProof('sign_in', undefined, t)
      } catch (e) {
        if (e instanceof PasskeyRequestError) {
          if (e.code === 'OF_PASSKEYS_UNAVAILABLE') {
            // The plane has no relying party (any more): fall back to codes.
            passkeyBlocked.value = { ok: false, code: 'unavailable', message: e.message }
            method.value = methods.value[0] ?? 'recovery'
          }
          if (['OF_SESSION_REQUIRED', 'OF_SESSION_INVALID'].includes(e.code ?? '')) {
            if (await signOutAndReset()) error.value = t('signIn.error.expired')
            return
          }
          // Unavailable: the notice under the hint already says why.
          error.value =
            e.code === 'OF_PASSKEYS_UNAVAILABLE'
              ? null
              : describe(e.status, e.code, e.retryAfter ?? null)
        } else error.value = passkeyErrorMessage(e, t)
        return
      }
    } else proof = { method: method.value, code: code.value.replace(/\s+/g, '') }
    const res = await fetch('/api/v1/auth/verify', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'content-type': 'application/json', 'x-openflare-console-request': '1' },
      body: JSON.stringify(proof),
    })
    const body = (await res.json().catch(() => null)) as {
      data?: { principal?: ConsolePrincipal }
      error?: { code?: string }
    } | null
    if (res.ok || body?.error?.code === 'OF_SECOND_FACTOR_NOT_PENDING') {
      code.value = ''
      window.location.assign(landing(body?.data?.principal ?? signedInAs.value))
      return
    }
    const ended = ['OF_SESSION_REQUIRED', 'OF_SESSION_INVALID'].includes(body?.error?.code ?? '')
    if (ended) {
      if (await signOutAndReset()) error.value = t('signIn.error.expired')
      return
    }
    error.value = describe(res.status, body?.error?.code, res.headers.get('retry-after'))
  } catch {
    error.value = t('signIn.error.consoleUnreachable')
  } finally {
    pending.value = false
  }
}

function useMethod(next: SecondFactorMethod) {
  if (pending.value) return
  method.value = next
  code.value = ''
  error.value = null
}
const methodLabel = computed<Record<SecondFactorMethod, string>>(() => ({
  passkey: t('signIn.method.passkey'),
  totp: t('signIn.method.totp'),
  recovery: t('signIn.method.recovery'),
}))

/** The Start-over button: inert while a sign-in or verification is already
 *  pending, so a double-click cannot issue a second sign-out POST or clear
 *  the code/error mid-flight. */
async function startOver(): Promise<boolean> {
  if (pending.value) return false
  return signOutAndReset()
}

/** Back to the password step, once the half-finished session is confirmed
 *  ended. On failure the second-factor step stays up with an error: the
 *  cookie still presents that session, so claiming a fresh start would be
 *  wrong. Returns whether the password step was restored. This is the
 *  unguarded worker: verify() calls it while its own pending flag is set,
 *  on the session-ended paths. */
async function signOutAndReset(): Promise<boolean> {
  pending.value = true
  try {
    const res = await fetch('/api/v1/auth/sign-out', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'x-openflare-console-request': '1' },
    })
    const body = (await res.json().catch(() => null)) as {
      data?: { signedOut?: boolean }
    } | null
    if (!res.ok || body?.data?.signedOut !== true) throw new Error('sign-out not confirmed')
  } catch {
    error.value = t('signIn.error.unreachablePlane')
    return false
  } finally {
    pending.value = false
  }
  step.value = 'password'
  method.value = 'totp'
  reported.value = undefined
  passkeyBlocked.value = null
  code.value = ''
  error.value = null
  return true
}
</script>

<template>
  <main class="signin-page">
    <div class="signin-card card" :aria-busy="checking">
      <div
        class="signin-head"
        style="display: flex; justify-content: space-between; align-items: center"
      >
        <ShellLogo />
        <LanguageSwitcher />
      </div>
      <div>
        <div class="gl" style="margin-bottom: 6px">{{ t('signIn.console') }}</div>
        <!-- ux-lint-ignore: hand-built-layout sign-in card title, not a console page header -->
        <h1 style="margin: 0; font-size: 22px; font-weight: 600; letter-spacing: -0.02em">{{
          step === 'second' ? t('signIn.twoFactor') : t('signIn.title')
        }}</h1>
      </div>
      <p v-if="checking" class="muted signin-hint" role="status" data-test="signin-checking">
        {{ t('common.checking') }}
      </p>
      <form
        v-if="step === 'second'"
        class="signin-form"
        data-test="second-factor"
        @submit.prevent="verify"
      >
        <p v-if="method === 'passkey'" class="muted signin-hint" style="font-size: 13px">
          <template v-if="signedInAs">{{
            t('signIn.passkeyHint', { login: signedInAs.login })
          }}</template>
          <template v-else>{{ t('signIn.passkeyHintNoLogin') }}</template>
        </p>
        <p v-else class="muted signin-hint" style="font-size: 13px">
          <template v-if="method === 'totp'">
            <template v-if="signedInAs">{{
              t('signIn.totpHint', { login: signedInAs.login })
            }}</template>
            <template v-else>{{ t('signIn.totpHintNoLogin') }}</template>
          </template>
          <template v-else>{{ t('signIn.recoveryHint') }}</template>
        </p>
        <p
          v-if="passkeyBlocked && method !== 'passkey'"
          class="muted signin-hint"
          data-test="passkey-unavailable"
          >{{ passkeyBlockedText }}</p
        >
        <UiField
          v-if="method !== 'passkey'"
          :label="method === 'totp' ? t('signIn.authCode') : t('signIn.recoveryCode')"
        >
          <input
            v-model="code"
            name="code"
            class="inp mono"
            :inputmode="method === 'totp' ? 'numeric' : 'text'"
            autocomplete="one-time-code"
            autocapitalize="none"
            spellcheck="false"
            required
            maxlength="64"
          />
        </UiField>
        <p v-if="error" role="alert" class="signin-error">{{ error }}</p>
        <UiButton v-if="method === 'passkey'" variant="primary" type="submit" :disabled="pending">{{
          pending ? t('signIn.waitingPasskey') : t('signIn.usePasskey')
        }}</UiButton>
        <UiButton v-else variant="primary" type="submit" :disabled="pending">{{
          pending ? t('signIn.verifying') : t('signIn.verify')
        }}</UiButton>
        <div class="signin-alt">
          <span class="signin-alt-methods">
            <button
              v-for="m in methods.filter((m) => m !== method)"
              :key="m"
              type="button"
              class="signin-link"
              :disabled="pending"
              :data-test="`switch-method-${m}`"
              @click="useMethod(m)"
              >{{ methodLabel[m] }}</button
            >
          </span>
          <button type="button" class="signin-link" :disabled="pending" @click="startOver">{{
            t('signIn.startOver')
          }}</button>
        </div>
      </form>
      <form v-else class="signin-form" @submit.prevent="submit">
        <UiField :label="t('signIn.login')">
          <input
            v-model="login"
            name="login"
            class="inp"
            :autocomplete="conditional ? 'username webauthn' : 'username'"
            autocapitalize="none"
            spellcheck="false"
            required
            maxlength="128"
          />
        </UiField>
        <UiField :label="t('signIn.password')">
          <input
            v-model="password"
            name="password"
            type="password"
            class="inp"
            autocomplete="current-password"
            required
            maxlength="1024"
          />
        </UiField>
        <p v-if="error" role="alert" class="signin-error">{{ error }}</p>
        <UiButton variant="primary" type="submit" :disabled="pending || checking">{{
          pending ? t('signIn.signingIn') : t('signIn.signIn')
        }}</UiButton>
        <template v-if="passwordlessOffered">
          <div class="signin-or" aria-hidden="true">{{ t('signIn.passwordless.or') }}</div>
          <UiButton
            type="button"
            data-test="passkey-sign-in"
            :disabled="pending || checking"
            @click="signInWithPasskey"
            >{{ t('signIn.passwordless.button') }}</UiButton
          >
        </template>
      </form>
      <p v-if="step === 'password'" class="muted signin-hint">
        {{ t('signIn.adminHint') }}
      </p>
      <a v-if="step === 'password'" class="signin-link" href="/forgot-password">{{
        t('signIn.forgotPassword')
      }}</a>
    </div>
  </main>
</template>

<style scoped>
.signin-page {
  min-height: 100vh;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 24px 16px;
  box-sizing: border-box;
}
.signin-card {
  width: 100%;
  max-width: 380px;
  padding: 24px 24px 20px;
  display: flex;
  flex-direction: column;
  gap: 18px;
}
.signin-form {
  display: flex;
  flex-direction: column;
  gap: 14px;
}
.signin-error {
  margin: 0;
  color: var(--err);
  font-size: 13px;
}
.signin-alt {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 12px;
}
.signin-alt-methods {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: 6px;
}
.signin-link {
  padding: 0;
  border: 0;
  background: none;
  color: var(--accent);
  font: inherit;
  font-size: 12.5px;
  cursor: pointer;
}
.signin-link:disabled {
  opacity: 0.5;
  cursor: default;
}
.signin-or {
  display: flex;
  align-items: center;
  gap: 10px;
  color: var(--t3);
  font-size: 12px;
}
.signin-or::before,
.signin-or::after {
  content: '';
  flex: 1;
  border-top: 1px solid var(--b1);
}
.signin-hint {
  margin: 0;
  font-size: 12.5px;
  line-height: 1.5;
}
</style>
