<script setup lang="ts">
/** Public password-reset redemption. The plane has no separate reset-token
 *  inspection route, so the page probes the atomic complete endpoint with a
 *  deliberately weak password: the plane validates the one-time token first,
 *  rejects that password without changing or spending anything, and thereby
 *  tells the page whether the link is live. The real completion remains the
 *  authority because the link can expire or be spent in between. */
import { onMounted, ref } from 'vue'
import { useRoute } from 'vue-router'
import LanguageSwitcher from '~/components/shell/LanguageSwitcher.vue'
import ShellLogo from '~/components/shell/Logo.vue'
import { useI18n } from '~/composables/useI18n'
import {
  AccountLinkError,
  RESET_TOKEN,
  passwordProblemText,
  postConsoleJson,
} from '~/utils/accountLinks'

definePageMeta({ layout: false })

const route = useRoute()
const { t } = useI18n()
const token = typeof route.params.token === 'string' ? route.params.token : ''

const state = ref<'loading' | 'ready' | 'invalid' | 'unavailable'>(
  RESET_TOKEN.test(token) ? 'loading' : 'invalid'
)
const pageError = ref<string | null>(null)
const formError = ref<string | null>(null)
const pending = ref(false)
const password = ref('')
const passwordConfirm = ref('')

function rateLimited(seconds: number | undefined) {
  return seconds
    ? t('accountLinks.error.tooManySeconds', { seconds })
    : t('accountLinks.error.tooMany')
}

// Never a valid new password: the plane refuses it before touching the link.
const INSPECTION_PROBE_PASSWORD = 'x'

function inspectFailure(error: unknown) {
  if (error instanceof AccountLinkError) {
    if (error.status === 429) return rateLimited(error.retryAfter)
    if (error.code === 'OF_CONSOLE_INSECURE_ORIGIN') return t('accountLinks.error.insecureOrigin')
    if (error.status === 0) return t('accountLinks.error.consoleUnreachable')
  }
  return t('accountLinks.error.unavailable')
}

async function inspect() {
  if (!RESET_TOKEN.test(token)) {
    state.value = 'invalid'
    return
  }
  state.value = 'loading'
  pageError.value = null
  try {
    await postConsoleJson('/api/v1/auth/password-reset/complete', {
      token,
      password: INSPECTION_PROBE_PASSWORD,
    })
    // The probe is weak by construction. A success means the plane broke its
    // password policy, not that the form is safe to offer; fail closed.
    pageError.value = t('accountLinks.error.unavailable')
    state.value = 'unavailable'
  } catch (error) {
    if (error instanceof AccountLinkError && error.code === 'OF_PASSWORD_WEAK') {
      state.value = 'ready'
      return
    }
    if (error instanceof AccountLinkError && error.code === 'OF_PASSWORD_RESET_INVALID') {
      state.value = 'invalid'
      return
    }
    pageError.value = inspectFailure(error)
    state.value = 'unavailable'
  }
}

function validForm() {
  if (password.value.length < 12) {
    formError.value = t('accountLinks.error.passwordLength')
    return false
  }
  if (password.value !== passwordConfirm.value) {
    formError.value = t('accountLinks.error.passwordMismatch')
    return false
  }
  return true
}

function completeError(error: unknown) {
  if (!(error instanceof AccountLinkError)) return t('accountLinks.error.consoleUnreachable')
  if (error.status === 429) return rateLimited(error.retryAfter)
  if (error.code === 'OF_CONSOLE_INSECURE_ORIGIN') return t('accountLinks.error.insecureOrigin')
  if (error.code === 'OF_PASSWORD_RESET_INVALID') return t('resetPassword.error.invalid')
  if (error.code === 'OF_PASSWORD_WEAK') return passwordProblemText(error.message, t)
  if (error.status === 0) return t('accountLinks.error.consoleUnreachable')
  if (error.status === 502 || error.status === 503) return t('accountLinks.error.unavailable')
  return t('resetPassword.error.failed')
}

async function complete() {
  if (pending.value) return
  formError.value = null
  if (!validForm()) return
  pending.value = true
  try {
    await postConsoleJson('/api/v1/auth/password-reset/complete', {
      token,
      password: password.value,
    })
    password.value = ''
    passwordConfirm.value = ''
    window.location.assign('/sign-in?passwordReset=1')
  } catch (error) {
    formError.value = completeError(error)
    if (error instanceof AccountLinkError && error.code === 'OF_PASSWORD_RESET_INVALID') {
      password.value = ''
      passwordConfirm.value = ''
      state.value = 'invalid'
    }
  } finally {
    pending.value = false
  }
}

onMounted(inspect)
</script>

<template>
  <main class="account-page">
    <div class="account-card card" :aria-busy="state === 'loading'">
      <div class="account-head">
        <ShellLogo />
        <LanguageSwitcher />
      </div>

      <template v-if="state === 'loading'">
        <div>
          <div class="gl account-kicker">{{ t('resetPassword.kicker') }}</div>
          <h1 class="account-title">{{ t('resetPassword.title') }}</h1>
        </div>
        <p class="muted account-copy">{{ t('accountLinks.loading') }}</p>
      </template>

      <template v-else-if="state === 'invalid'">
        <div>
          <div class="gl account-kicker">{{ t('resetPassword.kicker') }}</div>
          <h1 class="account-title">{{ t('resetPassword.invalidTitle') }}</h1>
        </div>
        <p class="muted account-copy" role="alert">{{ t('resetPassword.invalidBody') }}</p>
        <a class="account-link" href="/sign-in">{{ t('accountLinks.goSignIn') }}</a>
      </template>

      <template v-else-if="state === 'unavailable'">
        <div>
          <div class="gl account-kicker">{{ t('resetPassword.kicker') }}</div>
          <h1 class="account-title">{{ t('accountLinks.unavailableTitle') }}</h1>
        </div>
        <p class="account-error" role="alert">{{ pageError }}</p>
        <div>
          <UiButton variant="primary" @click="inspect">{{ t('common.retry') }}</UiButton>
        </div>
      </template>

      <template v-else>
        <div>
          <div class="gl account-kicker">{{ t('resetPassword.kicker') }}</div>
          <h1 class="account-title">{{ t('resetPassword.title') }}</h1>
        </div>
        <p class="muted account-copy">{{ t('resetPassword.body') }}</p>
        <form class="account-form" @submit.prevent="complete">
          <label class="control-field"
            >{{ t('accountLinks.newPassword') }}<input
              v-model="password"
              name="new-password"
              type="password"
              class="inp"
              autocomplete="new-password"
              required
              minlength="12"
              maxlength="1024"
          /></label>
          <label class="control-field"
            >{{ t('accountLinks.confirmPassword') }}<input
              v-model="passwordConfirm"
              name="confirm-password"
              type="password"
              class="inp"
              autocomplete="new-password"
              required
              minlength="12"
              maxlength="1024"
          /></label>
          <p v-if="formError" class="account-error" role="alert">{{ formError }}</p>
          <UiButton variant="primary" type="submit" :disabled="pending">{{
            pending ? t('resetPassword.setting') : t('resetPassword.setPassword')
          }}</UiButton>
        </form>
      </template>
    </div>
  </main>
</template>

<style scoped>
.account-page {
  min-height: 100vh;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 24px 16px;
  box-sizing: border-box;
}
.account-card {
  width: 100%;
  max-width: 420px;
  padding: 24px 24px 20px;
  display: flex;
  flex-direction: column;
  gap: 18px;
}
.account-head {
  display: flex;
  justify-content: space-between;
  align-items: center;
}
.account-kicker {
  margin-bottom: 6px;
}
.account-title {
  margin: 0;
  font-size: 22px;
  font-weight: 600;
  letter-spacing: -0.02em;
}
.account-copy {
  margin: 0;
  font-size: 13px;
  line-height: 1.5;
}
.account-form {
  display: flex;
  flex-direction: column;
  gap: 14px;
}
.account-error {
  margin: 0;
  color: var(--err);
  font-size: 13px;
}
.account-link {
  color: var(--accent);
  font-size: 13px;
}
</style>
