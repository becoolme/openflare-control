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
      <UiField
        :label="t('account.newPassword')"
        :hint="t('account.passwordHint', { min: PASSWORD_MIN_LENGTH })"
        :error="fieldErrors.password"
      >
        <input
          id="reset-password-input"
          v-model="password"
          name="password"
          type="password"
          class="inp"
          autocomplete="new-password"
          required
          maxlength="1024"
          @input="fieldErrors.password = ''"
        />
      </UiField>
      <UiField :label="t('account.confirmPassword')" :error="fieldErrors.confirm">
        <input
          id="reset-confirm-input"
          v-model="confirm"
          name="confirm"
          type="password"
          class="inp"
          autocomplete="new-password"
          required
          maxlength="1024"
          @input="fieldErrors.confirm = ''"
        />
      </UiField>
      <p v-if="error" role="alert" class="account-error">{{ error }}</p>
      <UiButton variant="primary" type="submit" :disabled="pending">{{
        pending ? t('reset.saving') : t('reset.save')
      }}</UiButton>
    </form>
  </AccountCard>
</template>
