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

interface StepUpVerified {
  purpose: 'step_up'
  stepUpToken?: string
}

const { current, waiting, confirm: confirmStepUp, cancel } = useStepUp()
const method = ref<SecondFactorMethod>('totp')
const code = ref('')
const busy = ref(false)
const error = ref('')

const methods = computed(() =>
  current.value ? orderedMethods(current.value.methods, passkeySupport().ok) : []
)
const methodLabel: Record<SecondFactorMethod, string> = {
  passkey: 'Passkey',
  totp: 'Authenticator app',
  recovery: 'Recovery code',
}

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
        ? await passkeyProof('step_up', binding)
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
        : passkeyErrorMessage(e)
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
    label="Confirm it's you"
    width="min(440px, 100%)"
    alert
    static
    top
    @close="dismiss"
  >
    <template #title>Confirm it's you</template>
    <form
      v-if="current"
      class="dlg-body"
      data-test="step-up-dialog"
      @submit.prevent="submit"
      @keydown.esc.prevent="dismiss"
    >
      <p style="margin: 0; font-size: 13.5px"
        ><strong data-test="step-up-action">{{ current.label }}</strong> needs a second-factor
        confirmation.</p
      >
      <p class="dlg-hint" style="margin: 0">{{
        current.mode === 'always'
          ? 'This action asks every time; the confirmation covers this one request.'
          : 'Other protected actions will not ask again for a few minutes.'
      }}</p>
      <UiSegmented v-if="methods.length > 1" role="group" aria-label="Verify with">
        <UiSegment
          v-for="m in methods"
          :key="m"
          :pressed="method === m"
          :data-test="`step-up-method-${m}`"
          @click="pick(m)"
          >{{ methodLabel[m] }}</UiSegment
        >
      </UiSegmented>
      <p v-if="method === 'passkey'" class="muted" style="margin: 0; font-size: 13px"
        >Use a passkey registered for this account. Your browser will ask for it.</p
      >
      <label v-else class="dlg-field"
        >{{ method === 'totp' ? 'Code from your authenticator app' : 'Recovery code'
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
      <p v-if="method === 'recovery'" class="dlg-hint" style="margin: 0"
        >A recovery code works once; it is used up by this confirmation.</p
      >
      <p
        v-if="error"
        role="alert"
        data-test="step-up-error"
        style="color: var(--err); font-size: 12.5px; margin: 0"
        >{{ error }}</p
      >
      <p v-if="waiting" class="dlg-hint" style="margin: 0"
        >{{ waiting }} more {{ waiting === 1 ? 'request is' : 'requests are' }} waiting for a
        confirmation.</p
      >
      <div class="dlg-acts">
        <UiButton
          variant="secondary"
          type="button"
          data-test="step-up-cancel"
          :disabled="busy"
          @click="dismiss"
          >Cancel</UiButton
        >
        <UiButton variant="primary" type="submit" data-test="step-up-submit" :disabled="busy">{{
          busy ? 'Checking…' : method === 'passkey' ? 'Use passkey' : 'Confirm'
        }}</UiButton>
      </div>
    </form>
  </UiDialog>
</template>
