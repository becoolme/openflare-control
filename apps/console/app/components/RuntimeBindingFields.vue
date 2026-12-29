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
    <UiField :label="t('bindingFields.namespaceId')" :error="fieldError('namespace')">
      <input
        v-model.trim="namespace"
        maxlength="32"
        inputmode="numeric"
        @blur="touched.namespace = true"
      />
    </UiField>
    <UiField :label="t('bindingFields.limit')" :error="fieldError('limit')">
      <input v-model="limit" type="number" min="1" max="1000000" @blur="touched.limit = true" />
    </UiField>
    <UiField :label="t('bindingFields.period')">
      <UiSelect v-model="period"
        ><option value="10">{{ t('bindingFields.periodSeconds', { seconds: 10 }) }}</option
        ><option value="60">{{
          t('bindingFields.periodSeconds', { seconds: 60 })
        }}</option></UiSelect
      >
    </UiField>
  </template>
  <UiField
    v-else-if="kind === 'ANALYTICS_ENGINE'"
    :label="t('bindingFields.dataset')"
    :error="fieldError('dataset')"
  >
    <input v-model.trim="dataset" maxlength="256" @blur="touched.dataset = true" />
  </UiField>
  <template v-else-if="kind === 'SERVICE'">
    <UiField :label="t('bindingFields.entrypoint')">
      <input
        v-model.trim="entrypoint"
        maxlength="64"
        :placeholder="t('bindingFields.entrypointPlaceholder')"
      />
    </UiField>
    <UiField :label="t('bindingFields.serviceProps')" :error="fieldError('serviceProps')">
      <textarea
        v-model="serviceProps"
        rows="2"
        placeholder="{}"
        @blur="touched.serviceProps = true"
      />
    </UiField>
  </template>
  <template v-else-if="kind === 'SEND_EMAIL'">
    <UiField :label="t('bindingFields.destinations')">
      <UiSelect v-model="delivery"
        ><option value="any">{{ t('bindingFields.destinationAny') }}</option
        ><option value="fixed">{{ t('bindingFields.destinationFixed') }}</option
        ><option value="list">{{ t('bindingFields.destinationList') }}</option></UiSelect
      >
    </UiField>
    <UiField
      v-if="delivery === 'fixed'"
      :label="t('bindingFields.destinationAddress')"
      :error="fieldError('recipient')"
    >
      <input v-model="recipient" type="email" @blur="touched.recipient = true" />
    </UiField>
    <UiField
      v-if="delivery === 'list'"
      :label="t('bindingFields.allowedDestinations')"
      :error="fieldError('recipients')"
    >
      <textarea v-model="recipients" rows="2" @blur="touched.recipients = true" />
    </UiField>
    <UiField :label="t('bindingFields.allowedSenders')" :error="fieldError('senders')">
      <textarea v-model="senders" rows="2" @blur="touched.senders = true" />
    </UiField>
  </template>
</template>
