<script setup lang="ts">
/**
 * The shared "Confirm it's you" dialog (2FA step-up, #374). `consoleApi`
 * queues a challenge when the plane answers 403 `OF_STEP_UP_REQUIRED`; this
 * dialog asks for a passkey, an authenticator code or a recovery code (in
 * that order of preference), posts `/api/v1/auth/verify` with
 * `purpose: "step_up"` bound to the action and resource path, and settles
 * the challenge so the request is retried. Cancel rejects the request.
 * Mounted once, by the default layout.
 */
import { computed, ref, watch } from 'vue'
import {
  PasskeyRequestError,
  orderedMethods,
  passkeyErrorMessage,
  passkeyProof,
  passkeySupport,
  type SecondFactorMethod,
} from '~/utils/passkeys'
import { ConsoleApiError, consoleApi } from '~/composables/useConsoleApi'
import { useStepUp } from '~/composables/useStepUp'
import { useI18n } from '~/composables/useI18n'

interface StepUpVerified {
  purpose: 'step_up'
  stepUpToken?: string
}

const { current, waiting, confirm: confirmStepUp, cancel } = useStepUp()
const { t } = useI18n()
const method = ref<SecondFactorMethod>('totp')
const code = ref('')
const busy = ref(false)
const error = ref('')

const methods = computed(() =>
  current.value ? orderedMethods(current.value.methods, passkeySupport().ok) : []
)
const methodLabel = computed<Record<SecondFactorMethod, string>>(() => ({
  passkey: t('twoFactor.method.passkey'),
  totp: t('twoFactor.authenticatorApp'),
  recovery: t('signIn.recoveryCode'),
}))

watch(
  current,
  (challenge) => {
    code.value = ''
    error.value = ''
    busy.value = false
    if (challenge) method.value = methods.value[0] ?? 'recovery'
  },
  { immediate: true }
)

function pick(m: SecondFactorMethod) {
  method.value = m
  code.value = ''
  error.value = ''
}

async function submit() {
  const challenge = current.value
  if (!challenge || busy.value) return
  busy.value = true
  error.value = ''
  try {
    const binding = { action: challenge.action, resource: challenge.resource }
    const proof =
      method.value === 'passkey'
        ? await passkeyProof('step_up', binding, t)
        : { method: method.value, code: code.value.replace(/\s+/g, '') }
    const result = await consoleApi<StepUpVerified>('/api/v1/auth/verify', {
      method: 'POST',
      body: { ...proof, purpose: 'step_up', ...binding },
    })
    // Stale: the challenge was settled while the prompt was open.
    if (current.value !== challenge) return
    confirmStepUp(result.stepUpToken ? { stepUpToken: result.stepUpToken } : {})
  } catch (e) {
    error.value =
      e instanceof ConsoleApiError || e instanceof PasskeyRequestError
        ? e.message
        : passkeyErrorMessage(e, t)
  } finally {
    busy.value = false
  }
}

function dismiss() {
  if (busy.value) return
  cancel()
}
</script>

<template>
  <UiDialog
    :open="current"
    :label="t('stepUpDialog.title')"
    width="min(440px, 100%)"
    alert
    static
    top
    @close="dismiss"
  >
    <template #title>{{ t('stepUpDialog.title') }}</template>
    <form
      v-if="current"
      class="dlg-body"
      data-test="step-up-dialog"
      @submit.prevent="submit"
      @keydown.esc.prevent="dismiss"
    >
      <p style="margin: 0; font-size: 13.5px"
        ><I18nText keypath="stepUpDialog.needsConfirmation"
          ><template #action
            ><strong data-test="step-up-action">{{ current.label }}</strong></template
          ></I18nText
        ></p
      >
      <p class="dlg-hint" style="margin: 0">{{
        current.mode === 'always' ? t('stepUpDialog.always') : t('stepUpDialog.grace')
      }}</p>
      <UiSegmented v-if="methods.length > 1" role="group" :aria-label="t('twoFactor.verifyWith')">
        <UiSegment
          v-for="m in methods"
          :key="m"
          :pressed="method === m"
          :data-test="`step-up-method-${m}`"
          @click="pick(m)"
          >{{ methodLabel[m] }}</UiSegment
        >
      </UiSegmented>
      <p v-if="method === 'passkey'" class="muted" style="margin: 0; font-size: 13px">{{
        t('stepUpDialog.passkeyHint')
      }}</p>
      <label v-else class="dlg-field"
        >{{ method === 'totp' ? t('stepUpDialog.totpCode') : t('signIn.recoveryCode')
        }}<input
          v-model="code"
          name="step-up-code"
          class="inp mono"
          :inputmode="method === 'totp' ? 'numeric' : 'text'"
          autocomplete="one-time-code"
          maxlength="64"
          required
          autofocus
          data-test="step-up-code"
      /></label>
      <p v-if="method === 'recovery'" class="dlg-hint" style="margin: 0">{{
        t('stepUpDialog.recoveryHint')
      }}</p>
      <p
        v-if="error"
        role="alert"
        data-test="step-up-error"
        style="color: var(--err); font-size: 12.5px; margin: 0"
        >{{ error }}</p
      >
      <p v-if="waiting" class="dlg-hint" style="margin: 0">{{
        t(waiting === 1 ? 'stepUpDialog.waiting.one' : 'stepUpDialog.waiting.other', {
          count: waiting,
        })
      }}</p>
      <div class="dlg-acts">
        <UiButton
          variant="secondary"
          type="button"
          data-test="step-up-cancel"
          :disabled="busy"
          @click="dismiss"
          >{{ t('common.cancel') }}</UiButton
        >
        <UiButton variant="primary" type="submit" data-test="step-up-submit" :disabled="busy">{{
          busy
            ? t('common.checking')
            : method === 'passkey'
              ? t('signIn.usePasskey')
              : t('stepUpDialog.confirm')
        }}</UiButton>
      </div>
    </form>
  </UiDialog>
</template>
