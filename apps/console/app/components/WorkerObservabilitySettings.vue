<script setup lang="ts">
import OperatorSetup from '~/components/OperatorSetup.vue'
/** Worker `[observability]` settings editor: log collection gates, head
 * sampling, and the opt-in masked request body capture toggle. Enabling
 * body capture requires an explicit confirmation because masked bodies are
 * stored in the logs for the instance retention period. */
import { useI18n } from '~/composables/useI18n'
import { OPERATOR_DOCS } from '~/utils/operatorDocs'
const props = defineProps<{ configured?: Record<string, unknown> | null }>()
const emit = defineEmits<{ change: [Record<string, unknown>]; validity: [boolean] }>()
const { t, plural } = useI18n()

const initial = props.configured ?? {}
const draft = reactive({
  enabled: initial.enabled !== false,
  logsEnabled: initial.logsEnabled !== false,
  invocationLogs: initial.invocationLogs !== false,
  headSamplingRatePpm: String(
    typeof initial.headSamplingRatePpm === 'number' ? initial.headSamplingRatePpm : 1_000_000
  ),
  requestBodyCapture: initial.requestBodyCapture === true,
  requestBodyMaxBytes:
    typeof initial.requestBodyMaxBytes === 'number' ? String(initial.requestBodyMaxBytes) : '',
  requestBodyMaskContact: initial.requestBodyMaskContact !== false,
})

const instanceRequestBody = ref<string | null>(null)
const logRetentionDays = ref<number | null>(null)
onMounted(async () => {
  try {
    const settings = await consoleApi<{ requestBody?: unknown; logRetentionDays?: unknown }>(
      '/api/v1/observability/settings'
    )
    if (settings.requestBody === 'allow' || settings.requestBody === 'off')
      instanceRequestBody.value = settings.requestBody
    if (typeof settings.logRetentionDays === 'number')
      logRetentionDays.value = settings.logRetentionDays
  } catch {
    // The toggle still works without the instance settings; the
    // confirmation falls back to naming the retention period generically.
  }
})
const captureDisabledByInstance = computed(() => instanceRequestBody.value === 'off')
const retentionText = computed(() => {
  if (logRetentionDays.value === null) return t('workerObservability.retentionGeneric')
  if (logRetentionDays.value === 0) return t('workerObservability.retentionIndefinite')
  const days = logRetentionDays.value
  return plural(
    { one: 'workerObservability.retentionDay', other: 'workerObservability.retentionDays' },
    days,
    { days }
  )
})

const pendingEnable = ref(false)

function payload(): Record<string, unknown> {
  const maxBytes = String(draft.requestBodyMaxBytes).trim()
  return {
    enabled: draft.enabled,
    logsEnabled: draft.logsEnabled,
    invocationLogs: draft.invocationLogs,
    headSamplingRatePpm: Number(draft.headSamplingRatePpm),
    requestBodyCapture: draft.requestBodyCapture,
    ...(maxBytes ? { requestBodyMaxBytes: Number(maxBytes) } : {}),
    requestBodyMaskContact: draft.requestBodyMaskContact,
  }
}

const headSamplingError = computed(() => {
  const ppm = Number(draft.headSamplingRatePpm)
  return !String(draft.headSamplingRatePpm).trim() ||
    !Number.isInteger(ppm) ||
    ppm < 0 ||
    ppm > 1_000_000
    ? t('workerObservability.headSamplingError', { max: 1_000_000 })
    : ''
})
const maxBytesError = computed(() => {
  const maxBytes = String(draft.requestBodyMaxBytes).trim()
  if (!maxBytes) return ''
  const n = Number(maxBytes)
  return !Number.isInteger(n) || n < 1 || n > 16_384
    ? t('workerObservability.maxBytesError', { max: 16_384, fallback: 8192 })
    : ''
})

function validity(): boolean {
  return !headSamplingError.value && !maxBytesError.value
}

function commit() {
  emit('validity', validity())
  if (validity()) emit('change', payload())
}

function onRequestBodyToggle(event: Event) {
  const checked = (event.target as HTMLInputElement).checked
  if (checked && !draft.requestBodyCapture) {
    // Hold the change until the operator confirms storage of masked bodies.
    pendingEnable.value = true
    return
  }
  draft.requestBodyCapture = checked
  pendingEnable.value = false
  commit()
}

function confirmEnable() {
  draft.requestBodyCapture = true
  pendingEnable.value = false
  commit()
}
function cancelEnable() {
  pendingEnable.value = false
}
</script>

<template>
  <div class="obs-settings">
    <div class="obs-row">
      <label
        ><input v-model="draft.enabled" type="checkbox" @change="commit" />
        {{ t('workerObservability.enabled') }}</label
      >
      <label
        ><input v-model="draft.logsEnabled" type="checkbox" @change="commit" />
        {{ t('workerObservability.logCollection') }}</label
      >
      <label
        ><input v-model="draft.invocationLogs" type="checkbox" @change="commit" />
        {{ t('workerObservability.invocationLogs') }}</label
      >
    </div>
    <label class="control-field obs-field">
      {{ t('workerObservability.headSamplingLabel', { max: 1_000_000 }) }}
      <input
        v-model="draft.headSamplingRatePpm"
        type="number"
        min="0"
        max="1000000"
        step="1000"
        :aria-label="t('workerObservability.headSamplingAria')"
        :aria-invalid="!!headSamplingError"
        :aria-describedby="headSamplingError ? 'obs-head-sampling-error' : undefined"
        @input="commit"
      />
      <span v-if="headSamplingError" id="obs-head-sampling-error" class="obs-error" role="alert">{{
        headSamplingError
      }}</span>
    </label>

    <div class="obs-body">
      <label class="obs-body-toggle">
        <input
          type="checkbox"
          :checked="draft.requestBodyCapture"
          :disabled="captureDisabledByInstance"
          :aria-label="t('workerObservability.captureAria')"
          @change="onRequestBodyToggle"
        />
        {{ t('workerObservability.captureLabel') }}
      </label>
      <p class="muted obs-note">
        {{ t('workerObservability.captureNote', { redacted: '[REDACTED]' }) }}
      </p>
      <div v-if="captureDisabledByInstance" class="obs-instance-off" role="note">
        <OperatorSetup
          :docs="OPERATOR_DOCS.requestBodyCapture"
          message-key="workerObservability.instanceOff"
        >
          <p class="muted" style="margin: 0; font-size: 12px">
            {{
              t('workerObservability.instanceOffAdmin', {
                setting: 'PLANE_LOGS_REQUEST_BODY=off',
              })
            }}
          </p>
        </OperatorSetup>
      </div>
      <div
        v-if="pendingEnable"
        class="obs-confirm"
        role="alertdialog"
        :aria-label="t('workerObservability.confirmAria')"
      >
        <p>
          {{
            t('workerObservability.confirmBody', {
              retention: retentionText,
              redacted: '[REDACTED]',
            })
          }}
        </p>
        <div class="obs-confirm-actions">
          <UiButton size="sm" variant="primary" @click="confirmEnable">{{
            t('workerObservability.enableCapture')
          }}</UiButton>
          <UiButton size="sm" variant="secondary" @click="cancelEnable">{{
            t('common.cancel')
          }}</UiButton>
        </div>
      </div>
      <div class="obs-row">
        <label class="control-field obs-field">
          {{ t('workerObservability.maxBytesLabel', { fallback: 8192, max: 16_384 }) }}
          <input
            v-model="draft.requestBodyMaxBytes"
            type="number"
            min="1"
            max="16384"
            placeholder="8192"
            :aria-label="t('workerObservability.maxBytesAria')"
            :disabled="!draft.requestBodyCapture"
            :aria-invalid="!!maxBytesError"
            :aria-describedby="maxBytesError ? 'obs-body-max-error' : undefined"
            @input="commit"
          />
          <span v-if="maxBytesError" id="obs-body-max-error" class="obs-error" role="alert">{{
            maxBytesError
          }}</span>
        </label>
        <label class="obs-body-toggle">
          <input
            v-model="draft.requestBodyMaskContact"
            type="checkbox"
            :disabled="!draft.requestBodyCapture"
            @change="commit"
          />
          {{ t('workerObservability.maskContact') }}
        </label>
      </div>
    </div>
  </div>
</template>

<style scoped>
.obs-settings {
  display: grid;
  gap: 10px;
}
.obs-row {
  display: flex;
  flex-wrap: wrap;
  gap: 8px 18px;
  align-items: end;
}
.obs-field input {
  width: 180px;
}
.obs-error {
  color: var(--err);
  font-size: 12.5px;
}
.obs-body {
  border: 1px solid var(--b1);
  border-radius: 8px;
  padding: 10px 12px;
  display: grid;
  gap: 8px;
}
.obs-body-toggle {
  display: flex;
  gap: 8px;
  align-items: center;
  font-weight: 600;
}
.obs-note {
  font-size: 12px;
  margin: 0;
}
.obs-instance-off {
  font-size: 12px;
  margin: 0;
  color: var(--err);
}
.obs-confirm {
  border: 1px solid var(--b1);
  border-radius: 8px;
  background: var(--s2);
  padding: 10px 12px;
  display: grid;
  gap: 8px;
}
.obs-confirm p {
  margin: 0;
  font-size: 13px;
}
.obs-confirm-actions {
  display: flex;
  gap: 8px;
}
</style>
