<script setup lang="ts">
const props = defineProps<{ kind: string }>()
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
          throw new Error('Service props must be a JSON object')
        }
        if (!value || typeof value !== 'object' || Array.isArray(value))
          throw new Error('Service props must be a JSON object')
        result.props = JSON.stringify(value)
      }
      return result
    }
    case 'RATELIMIT': {
      if (!/^[0-9]{1,32}$/.test(namespace.value))
        throw new Error('Enter a numeric namespace ID (1–32 digits)')
      if (!Number.isInteger(+limit.value) || +limit.value < 1 || +limit.value > 1_000_000)
        throw new Error('Limit must be between 1 and 1,000,000')
      return { resourceId: namespace.value + ':' + Number(limit.value) + ':' + period.value }
    }
    case 'ANALYTICS_ENGINE':
      if (!/^[A-Za-z0-9_]{1,256}$/.test(dataset.value))
        throw new Error('Enter a dataset name using letters, digits or underscores')
      return { resourceId: dataset.value }
    case 'SEND_EMAIL': {
      const to = addresses(recipients.value)
      if (delivery.value === 'fixed' && !recipient.value.trim())
        throw new Error('Enter a destination address')
      if (delivery.value === 'list' && !to.length)
        throw new Error('Enter at least one allowed destination')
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
      >Namespace ID <input v-model.trim="namespace" maxlength="32" inputmode="numeric"
    /></label>
    <label class="control-field"
      >Limit <input v-model="limit" type="number" min="1" max="1000000"
    /></label>
    <label class="control-field"
      >Period
      <select v-model="period" aria-label="Period"
        ><option value="10">10 seconds</option
        ><option value="60">60 seconds</option></select
      ></label
    >
  </template>
  <label v-else-if="kind === 'ANALYTICS_ENGINE'" class="control-field"
    >Dataset <input v-model.trim="dataset" maxlength="256"
  /></label>
  <template v-else-if="kind === 'SERVICE'">
    <label class="control-field"
      >Entrypoint <input v-model.trim="entrypoint" maxlength="64" placeholder="default"
    /></label>
    <label class="control-field"
      >Service props <textarea v-model="serviceProps" rows="2" placeholder="{}" />
    </label>
  </template>
  <template v-else-if="kind === 'SEND_EMAIL'">
    <label class="control-field"
      >Destinations
      <select v-model="delivery"
        ><option value="any">Any permitted address</option
        ><option value="fixed">One address</option
        ><option value="list">Allowlist</option></select
      ></label
    >
    <label v-if="delivery === 'fixed'" class="control-field"
      >Destination address <input v-model="recipient" type="email"
    /></label>
    <label v-if="delivery === 'list'" class="control-field"
      >Allowed destinations <textarea v-model="recipients" rows="2" />
    </label>
    <label class="control-field">Allowed senders <textarea v-model="senders" rows="2" /></label>
  </template>
</template>
