<script setup lang="ts">
/** A password reset link (`/reset-password/ofr_…`): choose a new password.
 *  The plane signs the account out everywhere, so the page ends on sign-in. */
import { computed, reactive, ref } from 'vue'
import { useRoute } from 'vue-router'
import AccountCard from '~/components/account/AccountCard.vue'
import { useI18n } from '~/composables/useI18n'
import { accountCall, accountError, passwordFieldIssue } from '~/utils/accountLinks'
import { focusFirstInvalidControl } from '~/utils/formValidation'
import { PASSWORD_MIN_LENGTH } from '~/utils/passwordStrength'

definePageMeta({ layout: false })

const route = useRoute()
const { t } = useI18n()
const token = computed(() => String(route.params.token ?? ''))
const password = ref('')
const confirm = ref('')
const pending = ref(false)
const error = ref<string | null>(null)
const doneLogin = ref<string | null>(null)
const fieldErrors = reactive({ password: '', confirm: '' })

function clearFieldErrors() {
  fieldErrors.password = ''
  fieldErrors.confirm = ''
}

async function submit() {
  if (pending.value) return
  error.value = null
  clearFieldErrors()
  const issue = passwordFieldIssue(password.value, confirm.value, t)
  if (issue) {
    if (issue.fields.includes('password')) fieldErrors.password = issue.message
    if (issue.fields.includes('confirm')) fieldErrors.confirm = issue.message
    await focusFirstInvalidControl()
    return
  }
  pending.value = true
  const result = await accountCall<{ login?: string }>('/api/v1/auth/password-reset/complete', {
    token: token.value,
    password: password.value,
  })
  pending.value = false
  if (!result.ok) {
    const message = accountError(result, t)
    if (result.code === 'OF_PASSWORD_WEAK') {
      fieldErrors.password = message
      await focusFirstInvalidControl()
    } else error.value = message
    return
  }
  password.value = ''
  confirm.value = ''
  doneLogin.value = result.data?.login ?? ''
}
</script>

<template>
  <AccountCard :title="t('reset.title')">
    <template v-if="doneLogin !== null">
      <p class="muted account-hint" data-test="reset-done">{{
        doneLogin ? t('reset.doneFor', { login: doneLogin }) : t('reset.done')
      }}</p>
      <a class="account-link" href="/sign-in">{{ t('account.goToSignIn') }}</a>
    </template>
    <form v-else class="account-form" data-test="reset-form" @submit.prevent="submit">
      <p class="muted account-hint">{{ t('reset.hint') }}</p>
      <label class="control-field"
        >{{ t('account.newPassword')
        }}<input
          id="reset-password-input"
          v-model="password"
          name="password"
          type="password"
          class="inp"
          autocomplete="new-password"
          required
          maxlength="1024"
          :aria-invalid="fieldErrors.password ? 'true' : undefined"
          :aria-describedby="fieldErrors.password ? 'reset-password-error' : undefined"
          @input="fieldErrors.password = ''"
      /></label>
      <p v-if="fieldErrors.password" id="reset-password-error" role="alert" class="account-error">
        {{ fieldErrors.password }}
      </p>
      <p class="hint">{{ t('account.passwordHint', { min: PASSWORD_MIN_LENGTH }) }}</p>
      <label class="control-field"
        >{{ t('account.confirmPassword')
        }}<input
          id="reset-confirm-input"
          v-model="confirm"
          name="confirm"
          type="password"
          class="inp"
          autocomplete="new-password"
          required
          maxlength="1024"
          :aria-invalid="fieldErrors.confirm ? 'true' : undefined"
          :aria-describedby="fieldErrors.confirm ? 'reset-confirm-error' : undefined"
          @input="fieldErrors.confirm = ''"
      /></label>
      <p v-if="fieldErrors.confirm" id="reset-confirm-error" role="alert" class="account-error">
        {{ fieldErrors.confirm }}
      </p>
      <p v-if="error" role="alert" class="account-error">{{ error }}</p>
      <UiButton variant="primary" type="submit" :disabled="pending">{{
        pending ? t('reset.saving') : t('reset.save')
      }}</UiButton>
    </form>
  </AccountCard>
</template>
