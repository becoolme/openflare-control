<script setup lang="ts">
import type { DnsProgress } from '~/composables/useCloudflareDns'
import { useI18n } from '~/composables/useI18n'
defineProps<{ state?: DnsProgress }>()
const { t } = useI18n()
</script>
<template>
  <template v-if="state?.cloudflareDns === 'configured'">
    <div class="cf-records sm" role="status">
      <strong>✓ {{ t('cf.configured') }}</strong>
      <code>✓ CNAME {{ state.hostname }}</code>
      <code>✓ TXT _openflare.{{ state.hostname }}</code>
      <span class="muted">{{ t('cf.phase.' + state.phase) }}</span>
    </div>
    <details v-if="state.phase !== 'verified' && $slots.default" :key="state.verification?.value">
      <summary class="lnk sm">{{ t('cf.manual') }}</summary>
      <slot />
    </details>
  </template>
  <template v-else>
    <div v-if="state?.cloudflareDns" role="status" class="cf-warn sm">{{
      t('cf.' + state.cloudflareDns)
    }}</div>
    <slot />
  </template>
</template>
<style scoped>
.cf-records {
  display: grid;
  gap: 5px;
  margin: 6px 0;
  overflow-wrap: anywhere;
}
.cf-records strong {
  color: var(--ok);
}
.cf-warn {
  color: var(--warn);
  margin-bottom: 6px;
}
summary {
  cursor: pointer;
  margin: 8px 0;
}
</style>
