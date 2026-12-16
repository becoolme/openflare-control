<script setup lang="ts">
import { computed, reactive, ref } from 'vue'
import { useI18n } from '~/composables/useI18n'

const props = defineProps<{ kind: string }>()
const { t } = useI18n()
const dataset = ref('')
const namespace = ref('')
const limit = ref('100')
const period = ref('60')
const delivery = ref('any')
const recipient = ref('')
const recipients = ref('')
const senders = ref('')
const entrypoint = ref('')
const serviceProps = ref('')

type BindingField =
  'namespace' | 'limit' | 'dataset' | 'serviceProps' | 'recipient' | 'recipients' | 'senders'
const touched = reactive<Record<BindingField, boolean>>({
  namespace: false,
  limit: false,
  dataset: false,
  serviceProps: false,
  recipient: false,
  recipients: false,
  senders: false,
})
const addresses = (value: string) =>
  value
    .split(/[\n,]/)
    .map((v) => v.trim())
    .filter(Boolean)
const emailValid = (value: string) => /^[^\s@,]+@[^\s@,]+\.[^\s@,]+$/.test(value)
const invalidAddresses = (value: string) => addresses(value).filter((v) => !emailValid(v))
const servicePropsError = computed(() => {
  const text = serviceProps.value.trim()
  if (!text) return ''
  try {
    const value: unknown = JSON.parse(text)
    if (!value || typeof value !== 'object' || Array.isArray(value))
      return t('bindingFields.error.servicePropsJson')
  } catch {
    return t('bindingFields.error.servicePropsSyntax')
  }
  return ''
})
const errors = computed<Record<BindingField, string>>(() => {
  const badRecipients = invalidAddresses(recipients.value)
  const badSenders = invalidAddresses(senders.value)
  return {
    namespace: /^[0-9]{1,32}$/.test(namespace.value)
      ? ''
      : t('bindingFields.error.numericNamespace'),
    limit:
      Number.isInteger(+limit.value) && +limit.value >= 1 && +limit.value <= 1_000_000
        ? ''
        : t('bindingFields.error.limitRange'),
    dataset: /^[A-Za-z0-9_]{1,256}$/.test(dataset.value)
      ? ''
      : t('bindingFields.error.datasetName'),
    serviceProps: servicePropsError.value,
    recipient: !recipient.value.trim()
      ? t('bindingFields.error.destinationRequired')
      : emailValid(recipient.value.trim())
        ? ''
        : t('bindingFields.error.destinationInvalid'),
    recipients: !addresses(recipients.value).length
      ? t('bindingFields.error.destinationsRequired')
      : badRecipients.length
        ? t('bindingFields.error.invalidAddress', { address: badRecipients[0]! })
        : '',
    senders: badSenders.length
      ? t('bindingFields.error.invalidAddress', { address: badSenders[0]! })
      : '',
  }
})
function fieldError(field: BindingField): string {
  return touched[field] ? errors.value[field] : ''
}
function throwFirst(fields: BindingField[]) {
  for (const field of fields) {
    touched[field] = true
    if (errors.value[field]) throw new Error(errors.value[field])
  }
}
function binding(name: string): Record<string, unknown> {
  switch (props.kind) {
    case 'SERVICE': {
      throwFirst(['serviceProps'])
      const result: Record<string, unknown> = {}
      if (entrypoint.value.trim()) result.entrypoint = entrypoint.value.trim()
      if (serviceProps.value.trim()) result.props = JSON.stringify(JSON.parse(serviceProps.value))
      return result
    }
    case 'RATELIMIT': {
      throwFirst(['namespace', 'limit'])
      return { resourceId: namespace.value + ':' + Number(limit.value) + ':' + period.value }
    }
    case 'ANALYTICS_ENGINE':
      throwFirst(['dataset'])
      return { resourceId: dataset.value }
    case 'SEND_EMAIL': {
      const to = addresses(recipients.value)
      if (delivery.value === 'fixed') throwFirst(['recipient'])
      if (delivery.value === 'list') throwFirst(['recipients'])
      throwFirst(['senders'])
      const from = addresses(senders.value)
      return {
        resourceId: name,
        ...(delivery.value === 'fixed' ? { destinationAddress: recipient.value.trim() } : {}),
        ...(delivery.value === 'list' ? { allowedDestinationAddresses: to } : {}),
        ...(from.length ? { allowedSenderAddresses: from } : {}),
      }
    }
    case 'BROWSER':
      return { resourceId: 'browser' }
    case 'IMAGES':
      return { resourceId: 'images' }
    case 'WORKER_LOADER':
      return { resourceId: 'loader' }
    case 'UNSAFE_EVAL':
      return { resourceId: 'unsafe-eval' }
    default:
      return {}
  }
}
defineExpose({ binding })
</script>
<template>
  <template v-if="kind === 'RATELIMIT'">
    <label class="control-field"
      >{{ t('bindingFields.namespaceId') }}
      <input
        v-model.trim="namespace"
        maxlength="32"
        inputmode="numeric"
        :aria-invalid="!!fieldError('namespace')"
        :aria-describedby="fieldError('namespace') ? 'rb-namespace-error' : undefined"
        @blur="touched.namespace = true"
      />
      <span v-if="fieldError('namespace')" id="rb-namespace-error" class="rb-error" role="alert">{{
        fieldError('namespace')
      }}</span>
    </label>
    <label class="control-field"
      >{{ t('bindingFields.limit') }}
      <input
        v-model="limit"
        type="number"
        min="1"
        max="1000000"
        :aria-invalid="!!fieldError('limit')"
        :aria-describedby="fieldError('limit') ? 'rb-limit-error' : undefined"
        @blur="touched.limit = true"
      />
      <span v-if="fieldError('limit')" id="rb-limit-error" class="rb-error" role="alert">{{
        fieldError('limit')
      }}</span>
    </label>
    <label class="control-field"
      >{{ t('bindingFields.period') }}
      <UiSelect v-model="period" :aria-label="t('bindingFields.period')"
        ><option value="10">{{ t('bindingFields.periodSeconds', { seconds: 10 }) }}</option
        ><option value="60">{{
          t('bindingFields.periodSeconds', { seconds: 60 })
        }}</option></UiSelect
      ></label
    >
  </template>
  <label v-else-if="kind === 'ANALYTICS_ENGINE'" class="control-field"
    >{{ t('bindingFields.dataset') }}
    <input
      v-model.trim="dataset"
      maxlength="256"
      :aria-invalid="!!fieldError('dataset')"
      :aria-describedby="fieldError('dataset') ? 'rb-dataset-error' : undefined"
      @blur="touched.dataset = true"
    />
    <span v-if="fieldError('dataset')" id="rb-dataset-error" class="rb-error" role="alert">{{
      fieldError('dataset')
    }}</span>
  </label>
  <template v-else-if="kind === 'SERVICE'">
    <label class="control-field"
      >{{ t('bindingFields.entrypoint') }}
      <input
        v-model.trim="entrypoint"
        maxlength="64"
        :placeholder="t('bindingFields.entrypointPlaceholder')"
    /></label>
    <label class="control-field"
      >{{ t('bindingFields.serviceProps') }}
      <textarea
        v-model="serviceProps"
        rows="2"
        placeholder="{}"
        :aria-invalid="!!fieldError('serviceProps')"
        :aria-describedby="fieldError('serviceProps') ? 'rb-service-props-error' : undefined"
        @blur="touched.serviceProps = true"
      />
      <span
        v-if="fieldError('serviceProps')"
        id="rb-service-props-error"
        class="rb-error"
        role="alert"
        >{{ fieldError('serviceProps') }}</span
      >
    </label>
  </template>
  <template v-else-if="kind === 'SEND_EMAIL'">
    <label class="control-field"
      >{{ t('bindingFields.destinations') }}
      <UiSelect v-model="delivery" :aria-label="t('bindingFields.destinations')"
        ><option value="any">{{ t('bindingFields.destinationAny') }}</option
        ><option value="fixed">{{ t('bindingFields.destinationFixed') }}</option
        ><option value="list">{{ t('bindingFields.destinationList') }}</option></UiSelect
      ></label
    >
    <label v-if="delivery === 'fixed'" class="control-field"
      >{{ t('bindingFields.destinationAddress') }}
      <input
        v-model="recipient"
        type="email"
        :aria-invalid="!!fieldError('recipient')"
        :aria-describedby="fieldError('recipient') ? 'rb-recipient-error' : undefined"
        @blur="touched.recipient = true"
      />
      <span v-if="fieldError('recipient')" id="rb-recipient-error" class="rb-error" role="alert">{{
        fieldError('recipient')
      }}</span>
    </label>
    <label v-if="delivery === 'list'" class="control-field"
      >{{ t('bindingFields.allowedDestinations') }}
      <textarea
        v-model="recipients"
        rows="2"
        :aria-invalid="!!fieldError('recipients')"
        :aria-describedby="fieldError('recipients') ? 'rb-recipients-error' : undefined"
        @blur="touched.recipients = true"
      />
      <span
        v-if="fieldError('recipients')"
        id="rb-recipients-error"
        class="rb-error"
        role="alert"
        >{{ fieldError('recipients') }}</span
      >
    </label>
    <label class="control-field"
      >{{ t('bindingFields.allowedSenders') }}
      <textarea
        v-model="senders"
        rows="2"
        :aria-invalid="!!fieldError('senders')"
        :aria-describedby="fieldError('senders') ? 'rb-senders-error' : undefined"
        @blur="touched.senders = true"
      />
      <span v-if="fieldError('senders')" id="rb-senders-error" class="rb-error" role="alert">{{
        fieldError('senders')
      }}</span>
    </label>
  </template>
</template>

<style scoped>
.rb-error {
  color: var(--err);
  font-size: 12px;
}
</style>
