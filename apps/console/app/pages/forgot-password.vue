<script setup lang="ts">
/** Ask for a password reset link. The plane answers the same way whether or
 *  not the email has an account, so this page never says which. */
import { ref } from 'vue'
import AccountCard from '~/components/account/AccountCard.vue'
import { useI18n } from '~/composables/useI18n'
import { accountCall, accountError } from '~/utils/accountLinks'

definePageMeta({ layout: false })

const { t } = useI18n()
const email = ref('')
const pending = ref(false)
const error = ref<string | null>(null)
const sent = ref(false)

async function submit() {
  if (pending.value) return
  pending.value = true
  error.value = null
  const result = await accountCall('/api/v1/auth/password-reset', { email: email.value.trim() })
  pending.value = false
  if (result.ok) sent.value = true
  else error.value = accountError(result, t)
}
</script>

<template>
  <AccountCard :title="t('forgot.title')">
    <template v-if="sent">
      <p class="muted account-hint" data-test="forgot-sent">{{ t('forgot.sent') }}</p>
      <a class="account-link" href="/sign-in">{{ t('account.goToSignIn') }}</a>
    </template>
    <form v-else class="account-form" data-test="forgot-form" @submit.prevent="submit">
      <p class="muted account-hint">{{ t('forgot.hint') }}</p>
      <label class="control-field"
        >{{ t('account.email')
        }}<input
          v-model="email"
          name="email"
          type="email"
          class="inp"
          autocomplete="email"
          required
          maxlength="254"
      /></label>
      <p v-if="error" role="alert" class="account-error">{{ error }}</p>
      <UiButton variant="primary" type="submit" :disabled="pending">{{
        pending ? t('forgot.sending') : t('forgot.send')
      }}</UiButton>
      <a class="account-link" href="/sign-in">{{ t('account.backToSignIn') }}</a>
    </form>
  </AccountCard>
</template>
