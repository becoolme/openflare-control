<script setup lang="ts">
import { useI18n } from '~/composables/useI18n'
definePageMeta({
  nav: 'Operations',
  crumbs: () => [{ label: 'observability' }, { label: 'resource operations' }],
})
const { t } = useI18n()
</script>

<template>
  <div class="wrap" style="display: flex; flex-direction: column; gap: 20px">
    <div>
      <div class="gl" style="margin-bottom: 6px">{{ t('nav.group.observability') }}</div>
      <h1 style="margin: 0; font-size: 26px; font-weight: 600; letter-spacing: -0.03em">
        {{ t('nav.Operations') }}
      </h1>
      <p class="muted" style="margin: 6px 0 0; font-size: 13.5px">
        {{ t('obsPages.operationsSubtitle') }}
      </p>
    </div>
    <ObservabilityOperationsExplorer />
  </div>
</template>
