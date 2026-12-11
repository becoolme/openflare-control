<script setup lang="ts">
/** Console sign-in. The console server forwards the credentials to the plane
 *  and keeps the returned session token in an HttpOnly cookie; this page never
 *  sees the token. The admin signs in as `admin` with the console password;
 *  team members use their login and member credential. A login with a second
 *  factor then proves it: a passkey first when it has one and this browser can
 *  use it, otherwise (or on request) an authenticator or recovery code; the
 *  console swaps the password-only session for the verified one. */
import { computed, onMounted, ref } from 'vue'
import { useRoute } from 'vue-router'
import ShellLogo from '~/components/shell/Logo.vue'
import { safeNext, type ConsolePrincipal } from '~/composables/useConsoleAuth'
import {
  PasskeyRequestError,
  orderedMethods,
  passkeyErrorMessage,
  passkeyProof,
  passkeySupport,
  type SecondFactorMethod,
} from '~/utils/passkeys'

definePageMeta({ layout: false })

const route = useRoute()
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
const passkeyBlocked = ref<string | null>(null)
const methods = computed(() => orderedMethods(reported.value, !passkeyBlocked.value))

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
  passkeyBlocked.value = reported.value?.includes('passkey') && !support.ok ? support.message : null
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

function describe(status: number, code: string | undefined, retryAfter: string | null) {
  if (status === 429) {
    const seconds = Number(retryAfter)
    return Number.isFinite(seconds) && seconds > 0
      ? `Too many attempts. Try again in ${seconds} seconds.`
      : 'Too many attempts. Try again later.'
  }
  if (status === 401 && step.value === 'second') {
    if (method.value === 'passkey') return 'That passkey was not accepted.'
    return method.value === 'totp' ? 'That code did not work.' : 'That recovery code did not work.'
  }
  if (status === 401) return 'Invalid login or password.'
  if (code === 'OF_CONSOLE_INSECURE_ORIGIN')
    return 'Sign-in needs HTTPS. Open the console over https://, or on localhost for development.'
  if (status === 502 || status === 503)
    return 'The control plane is unreachable. Try again shortly.'
  return 'Sign-in failed. Try again.'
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
    error.value = 'The console is unreachable. Check your connection and try again.'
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
        proof = await passkeyProof('sign_in')
      } catch (e) {
        if (e instanceof PasskeyRequestError) {
          if (e.code === 'OF_PASSKEYS_UNAVAILABLE') {
            // The plane has no relying party (any more): fall back to codes.
            passkeyBlocked.value = e.message
            method.value = methods.value[0] ?? 'recovery'
          }
          if (['OF_SESSION_REQUIRED', 'OF_SESSION_INVALID'].includes(e.code ?? '')) {
            startOver()
            error.value = 'The sign-in expired. Sign in again.'
            return
          }
          // Unavailable: the notice under the hint already says why.
          error.value =
            e.code === 'OF_PASSKEYS_UNAVAILABLE'
              ? null
              : describe(e.status, e.code, e.retryAfter ?? null)
        } else error.value = passkeyErrorMessage(e)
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
      startOver()
      error.value = 'The sign-in expired. Sign in again.'
      return
    }
    error.value = describe(res.status, body?.error?.code, res.headers.get('retry-after'))
  } catch {
    error.value = 'The console is unreachable. Check your connection and try again.'
  } finally {
    pending.value = false
  }
}

function useMethod(next: SecondFactorMethod) {
  method.value = next
  code.value = ''
  error.value = null
}
const methodLabel: Record<SecondFactorMethod, string> = {
  passkey: 'Use a passkey',
  totp: 'Use the authenticator app',
  recovery: 'Use a recovery code',
}

/** Back to the password step; the half-finished session is dropped. */
function startOver() {
  step.value = 'password'
  method.value = 'totp'
  reported.value = undefined
  passkeyBlocked.value = null
  code.value = ''
  error.value = null
  void fetch('/api/v1/auth/sign-out', {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'x-openflare-console-request': '1' },
  }).catch(() => {})
}
</script>

<template>
  <main class="signin-page">
    <div class="signin-card card" :aria-busy="checking">
      <div class="signin-head">
        <ShellLogo />
      </div>
      <div>
        <div class="gl" style="margin-bottom: 6px">Console</div>
        <h1 style="margin: 0; font-size: 22px; font-weight: 600; letter-spacing: -0.02em">{{
          step === 'second' ? 'Two-factor authentication' : 'Sign in'
        }}</h1>
      </div>
      <form
        v-if="step === 'second'"
        class="signin-form"
        data-test="second-factor"
        @submit.prevent="verify"
      >
        <p v-if="method === 'passkey'" class="muted signin-hint" style="font-size: 13px">
          Use your passkey to finish signing in<template v-if="signedInAs">
            as <code class="mono">{{ signedInAs.login }}</code></template
          >.
        </p>
        <p v-else class="muted signin-hint" style="font-size: 13px">
          <template v-if="method === 'totp'"
            >Enter the 6-digit code from your authenticator app<template v-if="signedInAs">
              for <code class="mono">{{ signedInAs.login }}</code></template
            >.</template
          >
          <template v-else>Enter one of your unused recovery codes.</template>
        </p>
        <p
          v-if="passkeyBlocked && method !== 'passkey'"
          class="muted signin-hint"
          data-test="passkey-unavailable"
          >{{ passkeyBlocked }}</p
        >
        <label v-if="method !== 'passkey'" class="control-field"
          >{{ method === 'totp' ? 'Authentication code' : 'Recovery code'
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
          pending ? 'Waiting for the passkey…' : 'Use passkey'
        }}</UiButton>
        <UiButton v-else variant="primary" type="submit" :disabled="pending">{{
          pending ? 'Verifying…' : 'Verify'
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
          <button type="button" class="signin-link" @click="startOver">Start over</button>
        </div>
      </form>
      <form v-else class="signin-form" @submit.prevent="submit">
        <label class="control-field"
          >Login<input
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
          >Password<input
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
          pending ? 'Signing in…' : 'Sign in'
        }}</UiButton>
      </form>
      <p v-if="step === 'password'" class="muted signin-hint">
        Administrators sign in as <code class="mono">admin</code> with the console password. Team
        members use their member login and credential.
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
</style>
