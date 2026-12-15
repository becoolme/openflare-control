<script setup lang="ts">
/** First-run setup. The installer prints a one-time setup token (the plane's
 *  OF_SETUP_TOKEN); the operator proves it here, then gives the owner account
 *  (signed in as `admin`) an email and a password, and optionally creates the
 *  first team. Once done the plane closes setup for good and this page sends
 *  the browser to sign-in. */
import { onMounted, reactive, ref } from 'vue'
import AccountCard from '~/components/account/AccountCard.vue'
import { useI18n } from '~/composables/useI18n'
import {
  accountCall,
  accountError,
  checkSetupRequired,
  passwordFieldIssue,
  signInAfter,
  type SetupRequiredCheck,
} from '~/utils/accountLinks'
import { focusFirstInvalidControl } from '~/utils/formValidation'
import { PASSWORD_MIN_LENGTH } from '~/utils/passwordStrength'

definePageMeta({ layout: false })

const { t } = useI18n()
const step = ref<'checking' | 'token' | 'owner' | 'closed' | 'done' | 'error'>('checking')
const pending = ref(false)
const error = ref<string | null>(null)
const checkError = ref<string | null>(null)
const token = ref('')
const email = ref('')
const displayName = ref('')
const password = ref('')
const confirm = ref('')
const withTeam = ref(false)
const teamId = ref('')
const teamName = ref('')
/** Signing in after setup did not work: the page links to sign-in instead. */
const signInFailed = ref(false)
const fieldErrors = reactive({ token: '', email: '', password: '', confirm: '', teamId: '' })

function clearFieldErrors(...fields: (keyof typeof fieldErrors)[]) {
  for (const field of fields) fieldErrors[field] = ''
}

function applyPasswordIssue() {
  const issue = passwordFieldIssue(password.value, confirm.value, t, {
    login: 'admin',
    email: email.value.trim(),
  })
  if (!issue) return false
  error.value = null
  if (issue.fields.includes('password')) fieldErrors.password = issue.message
  if (issue.fields.includes('confirm')) fieldErrors.confirm = issue.message
  return true
}

async function focusInvalid() {
  await focusFirstInvalidControl()
}

function setupCheckError(result: SetupRequiredCheck) {
  if (result.retryAfterSeconds) {
    return t('setup.errorCheckRetryAfter', { seconds: result.retryAfterSeconds })
  }
  if (result.status === 0 || result.status === 502 || result.status === 503) {
    return t('setup.errorPlaneUnreachable')
  }
  return t('setup.errorCheckFailed')
}

async function loadSetupState() {
  step.value = 'checking'
  checkError.value = null
  const result = await checkSetupRequired()
  if (result.state === 'required') step.value = 'token'
  else if (result.state === 'closed') step.value = 'closed'
  else {
    checkError.value = setupCheckError(result)
    step.value = 'error'
  }
}

onMounted(() => void loadSetupState())

async function verify() {
  if (pending.value) return
  pending.value = true
  error.value = null
  clearFieldErrors('token')
  const result = await accountCall('/api/v1/setup/verify', { token: token.value.trim() })
  pending.value = false
  if (result.ok) {
    step.value = 'owner'
    return
  }
  if (result.code === 'OF_SETUP_CLOSED') step.value = 'closed'
  else if (result.code === 'OF_SETUP_TOKEN_INVALID') {
    fieldErrors.token = accountError(result, t)
    await focusInvalid()
  } else error.value = accountError(result, t)
}

async function complete() {
  if (pending.value) return
  error.value = null
  clearFieldErrors('email', 'password', 'confirm', 'teamId')
  if (applyPasswordIssue()) {
    await focusInvalid()
    return
  }
  pending.value = true
  const result = await accountCall('/api/v1/setup/complete', {
    token: token.value.trim(),
    email: email.value.trim(),
    password: password.value,
    ...(displayName.value.trim() ? { displayName: displayName.value.trim() } : {}),
    ...(withTeam.value
      ? { team: { teamId: teamId.value.trim(), name: teamName.value.trim() } }
      : {}),
  })
  if (!result.ok) {
    pending.value = false
    if (result.code === 'OF_SETUP_CLOSED') step.value = 'closed'
    else {
      const message = accountError(result, t)
      if (result.code === 'OF_PASSWORD_WEAK') fieldErrors.password = message
      else if (result.code === 'OF_USER_EMAIL_TAKEN') fieldErrors.email = message
      else if (result.code === 'OF_TEAM_EXISTS') fieldErrors.teamId = message
      else error.value = message
      if (!error.value) await focusInvalid()
    }
    return
  }
  const signedIn = await signInAfter('admin', password.value)
  password.value = ''
  confirm.value = ''
  token.value = ''
  pending.value = false
  // A second factor cannot exist yet; anything else finishes on sign-in.
  if (signedIn.ok && !signedIn.secondFactorRequired) return window.location.assign('/')
  signInFailed.value = !signedIn.ok
  step.value = 'done'
}
</script>

<template>
  <AccountCard :title="t('setup.title')" :busy="step === 'checking'">
    <template v-if="step === 'error'">
      <p class="account-error" role="alert" data-test="setup-check-error">{{ checkError }}</p>
      <UiButton variant="primary" type="button" data-test="setup-check-retry" @click="loadSetupState()">
        {{ t('common.retry') }}
      </UiButton>
    </template>
    <template v-else-if="step === 'checking'" />
    <template v-else-if="step === 'closed'">
      <p class="muted account-hint" data-test="setup-closed">{{ t('setup.closed') }}</p>
      <a class="account-link" href="/sign-in">{{ t('account.goToSignIn') }}</a>
    </template>
    <template v-else-if="step === 'done'">
      <p class="muted account-hint" data-test="setup-done">{{
        signInFailed ? t('setup.doneSignIn') : t('setup.done')
      }}</p>
      <a class="account-link" href="/sign-in">{{ t('account.goToSignIn') }}</a>
    </template>
    <template v-else-if="step === 'checking'">
      <p class="muted account-hint" role="status" data-test="setup-checking">
        {{ t('common.checking') }}
      </p>
    </template>
    <form
      v-else-if="step === 'owner'"
      class="account-form"
      data-test="setup-owner"
      @submit.prevent="complete"
    >
      <p class="muted account-hint">{{ t('setup.ownerHint') }}</p>
      <label class="control-field"
        >{{ t('account.email')
        }}<input
          id="setup-email"
          v-model="email"
          name="email"
          type="email"
          class="inp"
          autocomplete="email"
          required
          maxlength="254"
          :aria-invalid="fieldErrors.email ? 'true' : undefined"
          :aria-describedby="fieldErrors.email ? 'setup-email-error' : undefined"
          @input="fieldErrors.email = ''"
      /></label>
      <p v-if="fieldErrors.email" id="setup-email-error" role="alert" class="account-error">
        {{ fieldErrors.email }}
      </p>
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
          id="setup-password"
          v-model="password"
          name="password"
          type="password"
          class="inp"
          autocomplete="new-password"
          required
          maxlength="1024"
          :aria-invalid="fieldErrors.password ? 'true' : undefined"
          :aria-describedby="fieldErrors.password ? 'setup-password-error' : undefined"
          @input="fieldErrors.password = ''"
      /></label>
      <p v-if="fieldErrors.password" id="setup-password-error" role="alert" class="account-error">
        {{ fieldErrors.password }}
      </p>
      <p class="hint">{{ t('account.passwordHint', { min: PASSWORD_MIN_LENGTH }) }}</p>
      <label class="control-field"
        >{{ t('account.confirmPassword')
        }}<input
          id="setup-confirm"
          v-model="confirm"
          name="confirm"
          type="password"
          class="inp"
          autocomplete="new-password"
          required
          maxlength="1024"
          :aria-invalid="fieldErrors.confirm ? 'true' : undefined"
          :aria-describedby="fieldErrors.confirm ? 'setup-confirm-error' : undefined"
          @input="fieldErrors.confirm = ''"
      /></label>
      <p v-if="fieldErrors.confirm" id="setup-confirm-error" role="alert" class="account-error">
        {{ fieldErrors.confirm }}
      </p>
      <label class="setup-check"
        ><input v-model="withTeam" name="withTeam" type="checkbox" />{{
          t('setup.createTeam')
        }}</label
      >
      <template v-if="withTeam">
        <label class="control-field"
          >{{ t('setup.teamName')
          }}<input v-model="teamName" name="teamName" class="inp" required maxlength="191"
        /></label>
        <label class="control-field"
          >{{ t('setup.teamId')
          }}<input
            id="setup-team-id"
            v-model="teamId"
            name="teamId"
            class="inp mono"
            autocapitalize="none"
            spellcheck="false"
            required
            pattern="[a-z0-9][a-z0-9\-]{0,62}"
            maxlength="63"
            :aria-invalid="fieldErrors.teamId ? 'true' : undefined"
            :aria-describedby="fieldErrors.teamId ? 'setup-team-id-error' : undefined"
            @input="fieldErrors.teamId = ''"
        /></label>
        <p v-if="fieldErrors.teamId" id="setup-team-id-error" role="alert" class="account-error">
          {{ fieldErrors.teamId }}
        </p>
        <p class="muted account-hint">{{ t('setup.teamIdHint') }}</p>
      </template>
      <p v-if="error" role="alert" class="account-error">{{ error }}</p>
      <UiButton variant="primary" type="submit" :disabled="pending">{{
        pending ? t('setup.finishing') : t('setup.finish')
      }}</UiButton>
    </form>
    <form v-else class="account-form" data-test="setup-token" @submit.prevent="verify">
      <p class="muted account-hint">{{ t('setup.tokenHint') }}</p>
      <label class="control-field"
        >{{ t('setup.token')
        }}<input
          id="setup-token-input"
          v-model="token"
          name="token"
          type="password"
          class="inp mono"
          autocomplete="off"
          autocapitalize="none"
          spellcheck="false"
          required
          maxlength="1024"
          :aria-invalid="fieldErrors.token ? 'true' : undefined"
          :aria-describedby="fieldErrors.token ? 'setup-token-error' : undefined"
          @input="fieldErrors.token = ''"
      /></label>
      <p v-if="fieldErrors.token" id="setup-token-error" role="alert" class="account-error">
        {{ fieldErrors.token }}
      </p>
      <p v-if="error" role="alert" class="account-error">{{ error }}</p>
      <UiButton variant="primary" type="submit" :disabled="pending">{{
        pending ? t('signIn.verifying') : t('setup.continue')
      }}</UiButton>
    </form>
  </AccountCard>
</template>

<style scoped>
.setup-check {
  display: flex;
  align-items: center;
  gap: 8px;
  font-size: 13px;
}
</style>
