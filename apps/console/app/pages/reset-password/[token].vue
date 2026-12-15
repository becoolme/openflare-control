<script setup lang="ts">
/** A password reset link (`/reset-password/ofr_…`): choose a new password.
 *  The plane signs the account out everywhere, so the page ends on sign-in. */
import { computed, ref } from 'vue'
import { useRoute } from 'vue-router'
import AccountCard from '~/components/account/AccountCard.vue'
import { useI18n } from '~/composables/useI18n'
import { accountCall, accountError, passwordIssue } from '~/utils/accountLinks'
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

async function submit() {
  if (pending.value) return
  error.value = passwordIssue(password.value, confirm.value, t)
  if (error.value) return
  pending.value = true
  const result = await accountCall<{ login?: string }>('/api/v1/auth/password-reset/complete', {
    token: token.value,
    password: password.value,
  })
  pending.value = false
  if (!result.ok) {
    error.value = accountError(result, t)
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
          v-model="password"
          name="password"
          type="password"
          class="inp"
          autocomplete="new-password"
          required
          maxlength="1024"
      /></label>
      <p class="hint">{{ t('account.passwordHint', { min: PASSWORD_MIN_LENGTH }) }}</p>
      <label class="control-field"
        >{{ t('account.confirmPassword')
        }}<input
          v-model="confirm"
          name="confirm"
          type="password"
          class="inp"
          autocomplete="new-password"
          required
          maxlength="1024"
      /></label>
      <p v-if="error" role="alert" class="account-error">{{ error }}</p>
      <UiButton variant="primary" type="submit" :disabled="pending">{{
        pending ? t('reset.saving') : t('reset.save')
      }}</UiButton>
    </form>
  </AccountCard>
</template>
