<script setup lang="ts">
/** Public invitation redemption. The token arrives only in the route and is
 *  posted back to the exact redemption endpoints; the page keeps it out of
 *  toasts, logs and generated links. The console server answers this route
 *  without a session and with Referrer-Policy: no-referrer. */
import { computed, onMounted, ref } from 'vue'
import { useRoute } from 'vue-router'
import LanguageSwitcher from '~/components/shell/LanguageSwitcher.vue'
import ShellLogo from '~/components/shell/Logo.vue'
import { useI18n } from '~/composables/useI18n'
import {
  AccountLinkError,
  INVITE_TOKEN,
  USERNAME_PATTERN,
  currentConsoleSession,
  passwordProblemText,
  postConsoleJson,
  type InviteInspection,
} from '~/utils/accountLinks'

definePageMeta({ layout: false })

interface AcceptedUser {
  user?: { login?: string }
}

interface SignInResult {
  principal?: { kind: 'admin' | 'member'; login: string }
  secondFactorRequired?: boolean
}

const route = useRoute()
const { t } = useI18n()
const token = typeof route.params.token === 'string' ? route.params.token : ''
const loginPattern = USERNAME_PATTERN.source

const state = ref<'loading' | 'ready' | 'invalid' | 'unavailable' | 'accepted'>('loading')
const inspection = ref<InviteInspection | null>(null)
const session = ref<Awaited<ReturnType<typeof currentConsoleSession>>>(null)
const pageError = ref<string | null>(null)
const formError = ref<string | null>(null)
const pending = ref(false)
const acceptedLogin = ref('')

const login = ref('')
const password = ref('')
const passwordConfirm = ref('')
const displayName = ref('')

const expiresText = computed(() =>
  inspection.value?.expiresAt ? new Date(inspection.value.expiresAt).toLocaleString() : ''
)
const teamText = computed(() => {
  const invite = inspection.value
  if (!invite?.teamId) return null
  const name = invite.teamName ?? invite.teamId
  return invite.teamRole
    ? t('invite.teamWithRole', { team: name, role: t(`invite.teamRole.${invite.teamRole}`) })
    : name
})
const canUseExistingSession = computed(
  () =>
    inspection.value?.existingUser === true &&
    session.value?.principal?.kind === 'member' &&
    session.value.secondFactorRequired !== true
)

function rateLimited(seconds: number | undefined) {
  return seconds
    ? t('accountLinks.error.tooManySeconds', { seconds })
    : t('accountLinks.error.tooMany')
}

function inspectError(error: unknown) {
  if (error instanceof AccountLinkError) {
    if (error.status === 429) return rateLimited(error.retryAfter)
    if (error.code === 'OF_INVITE_INVALID') return null
    if (error.code === 'OF_CONSOLE_INSECURE_ORIGIN') return t('accountLinks.error.insecureOrigin')
    if (error.status === 0) return t('accountLinks.error.consoleUnreachable')
  }
  return t('accountLinks.error.unavailable')
}

async function inspect() {
  state.value = 'loading'
  pageError.value = null
  if (!INVITE_TOKEN.test(token)) {
    state.value = 'invalid'
    return
  }
  try {
    inspection.value = await postConsoleJson<InviteInspection>('/api/v1/invites/inspect', { token })
    session.value = inspection.value.existingUser ? await currentConsoleSession() : null
    state.value = 'ready'
  } catch (error) {
    const message = inspectError(error)
    if (message === null) state.value = 'invalid'
    else {
      pageError.value = message
      state.value = 'unavailable'
    }
  }
}

function classifyAcceptError(error: unknown): string {
  if (!(error instanceof AccountLinkError)) return t('accountLinks.error.consoleUnreachable')
  if (error.status === 429) return rateLimited(error.retryAfter)
  if (error.code === 'OF_CONSOLE_INSECURE_ORIGIN') return t('accountLinks.error.insecureOrigin')
  if (error.code === 'OF_INVITE_INVALID') return t('invite.error.invalid')
  if (error.code === 'OF_USER_EXISTS') return t('invite.error.loginTaken')
  if (error.code === 'OF_INVITE_EMAIL_MISMATCH') return t('invite.error.emailMismatch')
  if (error.code === 'OF_INVITE_NOTHING_TO_ADD') return t('invite.error.nothingToAdd')
  if (error.code === 'OF_PASSWORD_WEAK') return passwordProblemText(error.message, t)
  if (
    error.status === 401 ||
    error.code === 'OF_SESSION_REQUIRED' ||
    error.code === 'OF_SESSION_INVALID'
  )
    return t('invite.error.sessionExpired')
  if (error.status === 0) return t('accountLinks.error.consoleUnreachable')
  if (error.status === 502 || error.status === 503) return t('accountLinks.error.unavailable')
  return t('invite.error.acceptFailed')
}

function validForm() {
  if (!USERNAME_PATTERN.test(login.value)) {
    formError.value = t('invite.error.loginFormat')
    return false
  }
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

async function signInAfterAccept(chosenLogin: string, chosenPassword: string) {
  const result = await postConsoleJson<SignInResult>('/api/v1/auth/sign-in', {
    login: chosenLogin,
    password: chosenPassword,
  })
  if (result.secondFactorRequired) {
    window.location.assign('/sign-in')
    return
  }
  window.location.assign(result.principal?.kind === 'member' ? '/workspace' : '/')
}

async function acceptNewUser() {
  if (pending.value) return
  formError.value = null
  if (!validForm()) return
  pending.value = true
  const chosenLogin = login.value
  const chosenPassword = password.value
  try {
    await postConsoleJson<AcceptedUser>('/api/v1/invites/accept', {
      token,
      login: chosenLogin,
      password: chosenPassword,
      ...(displayName.value.trim() ? { displayName: displayName.value.trim() } : {}),
    })
    try {
      await signInAfterAccept(chosenLogin, chosenPassword)
    } catch {
      // The invitation is already spent and the user exists; send them to
      // the normal sign-in rather than implying acceptance can be retried.
      acceptedLogin.value = chosenLogin
      state.value = 'accepted'
    }
  } catch (error) {
    if (error instanceof AccountLinkError && error.code === 'OF_USER_EMAIL_TAKEN') {
      // Someone registered the invited address between inspection and
      // acceptance. Re-inspect instead of leaving the visitor on a form that
      // can never succeed: the same link now belongs to the existing-user
      // team-grant flow (or is honestly invalid/unavailable).
      formError.value = null
      await inspect()
      if (state.value === 'ready' && inspection.value?.existingUser !== true)
        formError.value = t('invite.error.acceptFailed')
    } else {
      formError.value = classifyAcceptError(error)
      if (error instanceof AccountLinkError && error.code === 'OF_INVITE_INVALID') {
        state.value = 'invalid'
      }
    }
  } finally {
    password.value = ''
    passwordConfirm.value = ''
    pending.value = false
  }
}

async function acceptAsExistingUser() {
  if (pending.value) return
  pending.value = true
  formError.value = null
  try {
    await postConsoleJson('/api/v1/auth/invites/accept', { token })
    window.location.assign('/workspace')
  } catch (error) {
    formError.value = classifyAcceptError(error)
    if (error instanceof AccountLinkError && error.code === 'OF_INVITE_INVALID') {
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
          <div class="gl account-kicker">{{ t('invite.kicker') }}</div>
          <h1 class="account-title">{{ t('invite.loadingTitle') }}</h1>
        </div>
        <p class="muted account-copy">{{ t('accountLinks.loading') }}</p>
      </template>

      <template v-else-if="state === 'invalid'">
        <div>
          <div class="gl account-kicker">{{ t('invite.kicker') }}</div>
          <h1 class="account-title">{{ t('invite.invalidTitle') }}</h1>
        </div>
        <p class="muted account-copy" role="alert">{{ t('invite.invalidBody') }}</p>
        <a class="account-link" href="/sign-in">{{ t('accountLinks.goSignIn') }}</a>
      </template>

      <template v-else-if="state === 'unavailable'">
        <div>
          <div class="gl account-kicker">{{ t('invite.kicker') }}</div>
          <h1 class="account-title">{{ t('accountLinks.unavailableTitle') }}</h1>
        </div>
        <p class="account-error" role="alert">{{ pageError }}</p>
        <div>
          <UiButton variant="primary" @click="inspect">{{ t('common.retry') }}</UiButton>
        </div>
      </template>

      <template v-else-if="state === 'accepted'">
        <div>
          <div class="gl account-kicker">{{ t('invite.kicker') }}</div>
          <h1 class="account-title">{{ t('invite.acceptedTitle') }}</h1>
        </div>
        <p class="muted account-copy">{{ t('invite.acceptedBody', { login: acceptedLogin }) }}</p>
        <a class="account-link" href="/sign-in">{{ t('accountLinks.goSignIn') }}</a>
      </template>

      <template v-else-if="inspection">
        <div>
          <div class="gl account-kicker">{{ t('invite.kicker') }}</div>
          <h1 class="account-title">{{ t('invite.title') }}</h1>
        </div>
        <dl class="account-facts">
          <div>
            <dt>{{ t('invite.email') }}</dt>
            <dd>{{ inspection.email }}</dd>
          </div>
          <div>
            <dt>{{ t('invite.role') }}</dt>
            <dd>{{ t(`invite.platformRole.${inspection.platformRole}`) }}</dd>
          </div>
          <div v-if="teamText">
            <dt>{{ t('invite.team') }}</dt>
            <dd>{{ teamText }}</dd>
          </div>
          <div>
            <dt>{{ t('invite.invitedBy') }}</dt>
            <dd>{{ inspection.invitedBy }}</dd>
          </div>
          <div v-if="expiresText">
            <dt>{{ t('accountLinks.expires') }}</dt>
            <dd>{{ expiresText }}</dd>
          </div>
        </dl>

        <section v-if="inspection.existingUser" class="account-section">
          <p class="muted account-copy">{{ t('invite.existingUserBody') }}</p>
          <p v-if="formError" class="account-error" role="alert">{{ formError }}</p>
          <UiButton
            v-if="canUseExistingSession"
            variant="primary"
            :disabled="pending"
            @click="acceptAsExistingUser"
            >{{
              pending
                ? t('invite.accepting')
                : t('invite.acceptAs', { login: session?.principal?.login ?? '' })
            }}</UiButton
          >
          <a v-else class="account-link" href="/sign-in">{{ t('invite.signInToAccept') }}</a>
        </section>

        <form v-else class="account-form" @submit.prevent="acceptNewUser">
          <label class="control-field"
            >{{ t('invite.login') }}<input
              v-model.trim="login"
              name="login"
              class="inp"
              autocomplete="username"
              autocapitalize="none"
              spellcheck="false"
              required
              minlength="1"
              maxlength="63"
              :pattern="loginPattern"
          /></label>
          <label class="control-field"
            >{{ t('invite.displayName') }}<input
              v-model="displayName"
              name="display-name"
              class="inp"
              autocomplete="name"
              maxlength="100"
          /></label>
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
            pending ? t('invite.accepting') : t('invite.accept')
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
.account-form,
.account-section {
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
.account-facts {
  margin: 0;
  display: grid;
  gap: 8px;
  padding: 12px;
  border: 1px solid var(--b1);
  border-radius: 10px;
  background: var(--s2);
}
.account-facts div {
  display: flex;
  justify-content: space-between;
  gap: 16px;
}
.account-facts dt {
  color: var(--t3);
  font-size: 12.5px;
}
.account-facts dd {
  margin: 0;
  text-align: right;
  font-size: 12.5px;
  overflow-wrap: anywhere;
}
</style>
