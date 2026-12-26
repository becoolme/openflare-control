<script setup lang="ts">
/** Ask for a password reset link. The plane answers the same way whether or
 *  not the email has an account, so this page never says which. Without
 *  outgoing mail (`emailDelivery` on `GET /api/v1/setup`) no link can be
 *  mailed, so the page says who can create one instead of offering the form.
 *  A plane that does not report it keeps the form. */
import { onMounted, ref } from 'vue'
import AccountCard from '~/components/account/AccountCard.vue'
import { useI18n } from '~/composables/useI18n'
import { accountCall, accountError } from '~/utils/accountLinks'

definePageMeta({ layout: false })

const { t } = useI18n()
const email = ref('')
const pending = ref(false)
const error = ref<string | null>(null)
const sent = ref(false)
/** null until known, or when the plane does not say. */
const emailDelivery = ref<boolean | null>(null)
const checking = ref(true)

onMounted(async () => {
  const result = await accountCall<{ emailDelivery?: unknown }>('/api/v1/setup')
  const reported = result.data?.emailDelivery
  emailDelivery.value = typeof reported === 'boolean' ? reported : null
  checking.value = false
})

async function submit() {
  if (pending.value) return
  pending.value = true
  error.value = null
  const result = await accountCall<{ emailDelivery?: unknown }>('/api/v1/auth/password-reset', {
    email: email.value.trim(),
  })
  pending.value = false
  if (!result.ok) {
    error.value = accountError(result, t)
    return
  }
  if (result.data?.emailDelivery === false) emailDelivery.value = false
  else sent.value = true
}
</script>

<template>
  <AccountCard :title="t('forgot.title')">
    <UiSkeleton v-if="checking" :lines="3" />
    <template v-else-if="emailDelivery === false">
      <p class="muted account-hint" data-test="forgot-no-email">{{ t('forgot.noEmail') }}</p>
      <a class="account-link" href="/sign-in">{{ t('account.backToSignIn') }}</a>
    </template>
    <template v-else-if="sent">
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
