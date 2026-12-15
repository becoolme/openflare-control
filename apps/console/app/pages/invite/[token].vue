<script setup lang="ts">
/** An invitation link (`/invite/ofi_…`). A new person picks a login and a
 *  password and is signed in; someone whose email already has an account
 *  signs in first and accepts as that user (joining the invited team).
 *
 *  The token lives only in this page's URL and memory. Signing in first
 *  happens in another tab on plain `/sign-in`: the token is never copied
 *  into a `next` target (the console refuses to for account-link paths) or
 *  into browser storage. Coming back to this tab checks the session again. */
import { computed, onBeforeUnmount, onMounted, reactive, ref } from 'vue'
import { useRoute } from 'vue-router'
import AccountCard from '~/components/account/AccountCard.vue'
import { useI18n } from '~/composables/useI18n'
import { accountCall, accountError, passwordFieldIssue, signInAfter } from '~/utils/accountLinks'
import { focusFirstInvalidControl } from '~/utils/formValidation'
import { PASSWORD_MIN_LENGTH } from '~/utils/passwordStrength'

definePageMeta({ layout: false })

interface InviteInfo {
  email: string
  platformRole: string
  teamId: string | null
  teamName: string | null
  teamRole: string | null
  invitedBy: string
  expiresAt: string | null
  existingUser: boolean
}

const route = useRoute()
const { t } = useI18n()
const token = computed(() => String(route.params.token ?? ''))
const state = ref<'checking' | 'invalid' | 'new' | 'existing' | 'done'>('checking')
const invite = ref<InviteInfo | null>(null)
const invalidText = ref('')
/** Who is signed in on this browser, when someone is. */
const signedInAs = ref<string | null>(null)
const pending = ref(false)
const error = ref<string | null>(null)
const login = ref('')
const displayName = ref('')
const password = ref('')
const confirm = ref('')
const doneHref = ref('/')
const signInFailed = ref(false)
const fieldErrors = reactive({ login: '', password: '', confirm: '' })

function clearFieldErrors() {
  fieldErrors.login = ''
  fieldErrors.password = ''
  fieldErrors.confirm = ''
}

function applyPasswordIssue() {
  const issue = passwordFieldIssue(password.value, confirm.value, t, {
    login: login.value.trim(),
    email: invite.value?.email,
  })
  if (!issue) return false
  error.value = null
  if (issue.fields.includes('password')) fieldErrors.password = issue.message
  if (issue.fields.includes('confirm')) fieldErrors.confirm = issue.message
  return true
}

const teamLine = computed(() =>
  invite.value?.teamId
    ? t('invite.team', {
        team: invite.value.teamName ?? invite.value.teamId,
        role: invite.value.teamRole ?? '',
      })
    : ''
)

async function currentLogin(): Promise<string | null> {
  try {
    const res = await fetch('/api/v1/auth/session', { credentials: 'same-origin' })
    if (!res.ok) return null
    const body = (await res.json().catch(() => null)) as {
      data?: { principal?: { login?: string }; secondFactorRequired?: boolean }
    } | null
    if (body?.data?.secondFactorRequired) return null
    return body?.data?.principal?.login ?? null
  } catch {
    return null
  }
}

/** Re-check the session after the person signed in in another tab. */
async function recheckSignIn() {
  if (state.value !== 'existing' || signedInAs.value) return
  signedInAs.value = await currentLogin()
}
const onVisible = () => {
  if (document.visibilityState === 'visible') void recheckSignIn()
}
onMounted(() => {
  window.addEventListener('focus', recheckSignIn)
  document.addEventListener('visibilitychange', onVisible)
})
onBeforeUnmount(() => {
  window.removeEventListener('focus', recheckSignIn)
  document.removeEventListener('visibilitychange', onVisible)
})

onMounted(async () => {
  const result = await accountCall<InviteInfo>('/api/v1/invites/inspect', { token: token.value })
  if (!result.ok || !result.data) {
    invalidText.value =
      result.status === 404 || result.status === 400
        ? t('account.error.inviteInvalid')
        : accountError(result, t)
    state.value = 'invalid'
    return
  }
  invite.value = result.data
  if (result.data.existingUser) signedInAs.value = await currentLogin()
  state.value = result.data.existingUser ? 'existing' : 'new'
})

async function create() {
  if (pending.value) return
  error.value = null
  clearFieldErrors()
  if (applyPasswordIssue()) {
    await focusFirstInvalidControl()
    return
  }
  pending.value = true
  const chosen = login.value.trim()
  const result = await accountCall('/api/v1/invites/accept', {
    token: token.value,
    login: chosen,
    password: password.value,
    ...(displayName.value.trim() ? { displayName: displayName.value.trim() } : {}),
  })
  if (!result.ok) {
    pending.value = false
    const message = accountError(result, t)
    if (result.code === 'OF_PASSWORD_WEAK') fieldErrors.password = message
    else if (result.code === 'OF_USER_EXISTS') fieldErrors.login = message
    else error.value = message
    if (!error.value) await focusFirstInvalidControl()
    return
  }
  const signedIn = await signInAfter(chosen, password.value)
  password.value = ''
  confirm.value = ''
  pending.value = false
  if (signedIn.ok && !signedIn.secondFactorRequired)
    return window.location.assign(signedIn.kind === 'admin' ? '/' : '/workspace')
  signInFailed.value = true
  doneHref.value = '/sign-in'
  state.value = 'done'
}

async function acceptAsUser() {
  if (pending.value) return
  pending.value = true
  error.value = null
  const result = await accountCall('/api/v1/auth/invites/accept', { token: token.value })
  pending.value = false
  if (!result.ok) {
    error.value = accountError(result, t)
    return
  }
  doneHref.value = '/workspace'
  state.value = 'done'
}
</script>

<template>
  <AccountCard :title="t('invite.title')" :busy="state === 'checking'">
    <template v-if="state === 'invalid'">
      <p class="muted account-hint" data-test="invite-invalid">{{ invalidText }}</p>
      <a class="account-link" href="/sign-in">{{ t('account.goToSignIn') }}</a>
    </template>
    <template v-else-if="state === 'done'">
      <p class="muted account-hint" data-test="invite-done">{{
        signInFailed ? t('invite.doneSignIn') : t('invite.doneJoined')
      }}</p>
      <a class="account-link" :href="doneHref">{{
        signInFailed ? t('account.goToSignIn') : t('invite.open')
      }}</a>
    </template>
    <template v-else-if="state === 'checking'">
      <p class="muted account-hint" role="status" data-test="invite-checking">
        {{ t('common.checking') }}
      </p>
    </template>
    <template v-else-if="invite">
      <p class="muted account-hint" data-test="invite-summary">
        {{ t('invite.summary', { inviter: invite.invitedBy, email: invite.email }) }}
        <template v-if="teamLine"><br />{{ teamLine }}</template>
      </p>
      <div v-if="state === 'existing'" class="account-form" data-test="invite-existing">
        <template v-if="signedInAs">
          <p class="muted account-hint">{{ t('invite.acceptAsHint', { login: signedInAs }) }}</p>
          <p v-if="error" role="alert" class="account-error">{{ error }}</p>
          <UiButton variant="primary" :disabled="pending" @click="acceptAsUser">{{
            pending ? t('invite.accepting') : t('invite.accept')
          }}</UiButton>
        </template>
        <template v-else>
          <p class="muted account-hint">{{ t('invite.existingHint') }}</p>
          <a class="account-link" href="/sign-in" target="_blank" rel="noopener noreferrer">{{
            t('invite.signInToAccept')
          }}</a>
          <UiButton data-test="invite-recheck" @click="recheckSignIn">{{
            t('invite.checkAgain')
          }}</UiButton>
        </template>
      </div>
      <form v-else class="account-form" data-test="invite-new" @submit.prevent="create">
        <label class="control-field"
          >{{ t('signIn.login')
          }}<input
            id="invite-login"
            v-model="login"
            name="login"
            class="inp"
            autocomplete="username"
            autocapitalize="none"
            spellcheck="false"
            required
            pattern="[a-z][a-z0-9_\-]{0,62}"
            maxlength="63"
            :aria-invalid="fieldErrors.login ? 'true' : undefined"
            :aria-describedby="fieldErrors.login ? 'invite-login-error' : undefined"
            @input="fieldErrors.login = ''"
        /></label>
        <p v-if="fieldErrors.login" id="invite-login-error" role="alert" class="account-error">
          {{ fieldErrors.login }}
        </p>
        <p class="muted account-hint">{{ t('invite.loginHint') }}</p>
        <label class="control-field"
          >{{ t('account.displayNameOptional')
          }}<input
            v-model="displayName"
            name="displayName"
            class="inp"
            autocomplete="name"
            maxlength="100"
        /></label>
        <label class="control-field"
          >{{ t('account.newPassword')
          }}<input
            id="invite-password"
            v-model="password"
            name="password"
            type="password"
            class="inp"
            autocomplete="new-password"
            required
            maxlength="1024"
            :aria-invalid="fieldErrors.password ? 'true' : undefined"
            :aria-describedby="fieldErrors.password ? 'invite-password-error' : undefined"
            @input="fieldErrors.password = ''"
        /></label>
        <p v-if="fieldErrors.password" id="invite-password-error" role="alert" class="account-error">
          {{ fieldErrors.password }}
        </p>
        <p class="hint">{{ t('account.passwordHint', { min: PASSWORD_MIN_LENGTH }) }}</p>
        <label class="control-field"
          >{{ t('account.confirmPassword')
          }}<input
            id="invite-confirm"
            v-model="confirm"
            name="confirm"
            type="password"
            class="inp"
            autocomplete="new-password"
            required
            maxlength="1024"
            :aria-invalid="fieldErrors.confirm ? 'true' : undefined"
            :aria-describedby="fieldErrors.confirm ? 'invite-confirm-error' : undefined"
            @input="fieldErrors.confirm = ''"
        /></label>
        <p v-if="fieldErrors.confirm" id="invite-confirm-error" role="alert" class="account-error">
          {{ fieldErrors.confirm }}
        </p>
        <p v-if="error" role="alert" class="account-error">{{ error }}</p>
        <UiButton variant="primary" type="submit" :disabled="pending">{{
          pending ? t('invite.creating') : t('invite.create')
        }}</UiButton>
      </form>
    </template>
  </AccountCard>
</template>
