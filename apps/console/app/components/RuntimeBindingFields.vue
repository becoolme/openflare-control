<script setup lang="ts">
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
const addresses = (value: string) =>
  value
    .split(/[\n,]/)
    .map((v) => v.trim())
    .filter(Boolean)
function binding(name: string): Record<string, unknown> {
  switch (props.kind) {
    case 'SERVICE': {
      const result: Record<string, unknown> = {}
      if (entrypoint.value.trim()) result.entrypoint = entrypoint.value.trim()
      if (serviceProps.value.trim()) {
        let value: unknown
        try {
          value = JSON.parse(serviceProps.value)
        } catch {
          throw new Error(t('bindingFields.error.servicePropsJson'))
        }
        if (!value || typeof value !== 'object' || Array.isArray(value))
          throw new Error(t('bindingFields.error.servicePropsJson'))
        result.props = JSON.stringify(value)
      }
      return result
    }
    case 'RATELIMIT': {
      if (!/^[0-9]{1,32}$/.test(namespace.value))
        throw new Error(t('bindingFields.error.numericNamespace'))
      if (!Number.isInteger(+limit.value) || +limit.value < 1 || +limit.value > 1_000_000)
        throw new Error(t('bindingFields.error.limitRange'))
      return { resourceId: namespace.value + ':' + Number(limit.value) + ':' + period.value }
    }
    case 'ANALYTICS_ENGINE':
      if (!/^[A-Za-z0-9_]{1,256}$/.test(dataset.value))
        throw new Error(t('bindingFields.error.datasetName'))
      return { resourceId: dataset.value }
    case 'SEND_EMAIL': {
      const to = addresses(recipients.value)
      if (delivery.value === 'fixed' && !recipient.value.trim())
        throw new Error(t('bindingFields.error.destinationRequired'))
      if (delivery.value === 'list' && !to.length)
        throw new Error(t('bindingFields.error.destinationsRequired'))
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
      <input v-model.trim="namespace" maxlength="32" inputmode="numeric"
    /></label>
    <label class="control-field"
      >{{ t('bindingFields.limit') }} <input v-model="limit" type="number" min="1" max="1000000"
    /></label>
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
    >{{ t('bindingFields.dataset') }} <input v-model.trim="dataset" maxlength="256"
  /></label>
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
      <textarea v-model="serviceProps" rows="2" placeholder="{}" />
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
      >{{ t('bindingFields.destinationAddress') }} <input v-model="recipient" type="email"
    /></label>
    <label v-if="delivery === 'list'" class="control-field"
      >{{ t('bindingFields.allowedDestinations') }} <textarea v-model="recipients" rows="2" />
    </label>
    <label class="control-field"
      >{{ t('bindingFields.allowedSenders') }} <textarea v-model="senders" rows="2" />
    </label>
  </template>
</template>
