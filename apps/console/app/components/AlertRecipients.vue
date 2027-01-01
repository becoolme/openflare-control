<script setup lang="ts">
/** Who a rule's notifications reach, with a warning when nobody does. */
import { useI18n } from '~/composables/useI18n'
import type { Recipients } from '~/utils/alertRules'

const props = defineProps<{ recipients: Recipients }>()
const { t } = useI18n()
const SHOWN = 3
const names = computed(() => props.recipients.channels.slice(0, SHOWN).map((c) => c.name))
const hidden = computed(() => Math.max(0, props.recipients.channels.length - SHOWN))
</script>

<template>
  <div v-if="recipients.channels.length" class="rcp" data-test="alert-recipients">
    {{ names.join(', ')
    }}<span v-if="hidden" class="muted"> {{ t('alerts.recipients.more', { count: hidden }) }}</span>
  </div>
  <span v-else-if="recipients.state === 'loading'" class="muted sm" aria-busy="true">{{
    t('common.checking')
  }}</span>
  <div v-else-if="recipients.state === 'known'" class="rcp" data-test="alert-recipients-none">
    <UiBadge tone="warn" dot>{{ t('alerts.recipients.nobody') }}</UiBadge>
    <NuxtLink to="/notifications" class="csf-link sm">{{
      t('alerts.recipients.addChannel')
    }}</NuxtLink>
  </div>
  <span
    v-else
    class="muted sm"
    :title="t('alerts.recipients.unknownHint')"
    data-test="alert-recipients-unknown"
    >{{ t('alerts.recipients.unknown') }}</span
  >
</template>

<style scoped>
.rcp {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
  font-size: 12.5px;
}
</style>
