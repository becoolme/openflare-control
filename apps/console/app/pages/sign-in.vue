<script setup lang="ts">
/** Console sign-in. The console server forwards the credentials to the plane
 *  and keeps the returned session token in an HttpOnly cookie; this page never
 *  sees the token. Users normally sign in with the password they chose; until
 *  a user has one, the legacy admin console password or member credential still
 *  works. A login with a second
 *  factor then proves it: a passkey first when it has one and this browser can
 *  use it, otherwise (or on request) an authenticator or recovery code; the
 *  console swaps the password-only session for the verified one. */
import { computed, onMounted, ref } from 'vue'
import { useRoute } from 'vue-router'
import LanguageSwitcher from '~/components/shell/LanguageSwitcher.vue'
import ShellLogo from '~/components/shell/Logo.vue'
import { useI18n } from '~/composables/useI18n'
import { safeNext, type ConsolePrincipal } from '~/composables/useConsoleAuth'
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
import { AccountLinkError, postConsoleJson } from '~/utils/accountLinks'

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
const passwordResetNotice = computed(() => route.query.passwordReset === '1')
const resetOpen = ref(false)
const resetEmail = ref('')
const resetPending = ref(false)
const resetDone = ref<'email' | 'manual' | null>(null)
const resetError = ref<string | null>(null)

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
  if (principal?.kind === 'member') return next.startsWith('/workspace') ? next : '/workspace'
  return next
}

onMounted(async () => {
  try {
    const state = await fetch('/console-auth/state', { credentials: 'same-origin' })
    const stateBody = (await state.json().catch(() => null)) as {
      data?: { legacyBasicAuth?: boolean }
    } | null
    if (stateBody?.data?.legacyBasicAuth) return window.location.replace('/')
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
})

function toggleReset() {
  resetOpen.value = !resetOpen.value
  resetError.value = null
  if (!resetOpen.value) return
  resetDone.value = null
}

function resetFailure(error: unknown) {
  if (error instanceof AccountLinkError && error.status === 429) {
    return error.retryAfter
      ? t('signIn.error.tooManySeconds', { seconds: error.retryAfter })
      : t('signIn.error.tooMany')
  }
  if (error instanceof AccountLinkError && error.code === 'OF_CONSOLE_INSECURE_ORIGIN')
    return t('accountLinks.error.insecureOrigin')
  if (error instanceof AccountLinkError && error.status === 0)
    return t('signIn.error.consoleUnreachable')
  return t('signIn.reset.error')
}

async function requestReset() {
  if (resetPending.value) return
  resetPending.value = true
  resetError.value = null
  resetDone.value = null
  try {
    const result = await postConsoleJson<{ accepted?: boolean; emailDelivery?: boolean }>(
      '/api/v1/auth/password-reset',
      { email: resetEmail.value.trim() }
    )
    if (result.accepted) resetDone.value = result.emailDelivery ? 'email' : 'manual'
    else resetError.value = t('signIn.reset.error')
  } catch (error) {
    resetError.value = resetFailure(error)
  } finally {
    resetPending.value = false
  }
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
            if (await startOver()) error.value = t('signIn.error.expired')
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
      if (await startOver()) error.value = t('signIn.error.expired')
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
  method.value = next
  code.value = ''
  error.value = null
}
const methodLabel = computed<Record<SecondFactorMethod, string>>(() => ({
  passkey: t('signIn.method.passkey'),
  totp: t('signIn.method.totp'),
  recovery: t('signIn.method.recovery'),
}))

/** Back to the password step, once the half-finished session is confirmed
 *  ended. On failure the second-factor step stays up with an error: the
 *  cookie still presents that session, so claiming a fresh start would be
 *  wrong. Returns whether the password step was restored. */
async function startOver(): Promise<boolean> {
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
      <div class="signin-head" style="display: flex; justify-content: space-between; align-items: center">
        <ShellLogo />
        <LanguageSwitcher />
      </div>
      <div>
        <div class="gl" style="margin-bottom: 6px">{{ t('signIn.console') }}</div>
        <h1 style="margin: 0; font-size: 22px; font-weight: 600; letter-spacing: -0.02em">{{
          step === 'second' ? t('signIn.twoFactor') : t('signIn.title')
        }}</h1>
      </div>
      <p v-if="passwordResetNotice" class="signin-reset-note" role="status">
        {{ t('signIn.reset.completed') }}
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
        <label v-if="method !== 'passkey'" class="control-field"
          >{{ method === 'totp' ? t('signIn.authCode') : t('signIn.recoveryCode')
          }}<input
            v-model="code"
            name="code"
            class="inp mono"
            :inputmode="method === 'totp' ? 'numeric' : 'text'"
            autocomplete="one-time-code"
            autocapitalize="none"
            spellcheck="false"
            required
            maxlength="64"
        /></label>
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
              :data-test="`switch-method-${m}`"
              @click="useMethod(m)"
              >{{ methodLabel[m] }}</button
            >
          </span>
          <button type="button" class="signin-link" @click="startOver">{{
            t('signIn.startOver')
          }}</button>
        </div>
      </form>
      <form v-else class="signin-form" @submit.prevent="submit">
        <label class="control-field"
          >{{ t('signIn.login') }}<input
            v-model="login"
            name="login"
            class="inp"
            autocomplete="username"
            autocapitalize="none"
            spellcheck="false"
            required
            maxlength="128"
        /></label>
        <label class="control-field"
          >{{ t('signIn.password') }}<input
            v-model="password"
            name="password"
            type="password"
            class="inp"
            autocomplete="current-password"
            required
            maxlength="1024"
        /></label>
        <p v-if="error" role="alert" class="signin-error">{{ error }}</p>
        <UiButton variant="primary" type="submit" :disabled="pending || checking">{{
          pending ? t('signIn.signingIn') : t('signIn.signIn')
        }}</UiButton>
      </form>
      <div v-if="step === 'password'" class="signin-reset">
        <button type="button" class="signin-link" data-test="forgot-password" @click="toggleReset">
          {{ t('signIn.reset.forgot') }}
        </button>
        <form v-if="resetOpen" class="signin-reset-form" @submit.prevent="requestReset">
          <label class="control-field"
            >{{ t('signIn.reset.email') }}<input
              v-model.trim="resetEmail"
              name="reset-email"
              type="email"
              class="inp"
              autocomplete="email"
              required
              maxlength="254"
          /></label>
          <p v-if="resetDone" class="signin-reset-note" role="status">
            {{ resetDone === 'email' ? t('signIn.reset.doneEmail') : t('signIn.reset.doneManual') }}
          </p>
          <p v-if="resetError" role="alert" class="signin-error">{{ resetError }}</p>
          <UiButton variant="primary" type="submit" :disabled="resetPending">{{
            resetPending ? t('signIn.reset.sending') : t('signIn.reset.send')
          }}</UiButton>
        </form>
      </div>
      <p v-if="step === 'password'" class="muted signin-hint">
        {{ t('signIn.adminHint') }}
      </p>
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
.signin-hint {
  margin: 0;
  font-size: 12.5px;
  line-height: 1.5;
}
.signin-reset {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: 10px;
}
.signin-reset-form {
  width: 100%;
  display: flex;
  flex-direction: column;
  gap: 12px;
  padding-top: 2px;
}
.signin-reset-note {
  margin: 0;
  color: var(--ok);
  font-size: 12.5px;
  line-height: 1.5;
}
</style>
