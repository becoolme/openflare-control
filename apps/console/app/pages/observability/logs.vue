<script setup lang="ts">
import { useI18n } from '~/composables/useI18n'
definePageMeta({
  nav: 'Logs',
  crumbs: () => [{ label: 'observability' }, { label: 'logs' }],
})
const { t } = useI18n()
</script>

<template>
  <div class="wrap" style="display:flex;flex-direction:column;gap:20px">
    <UiPageHeader :eyebrow="t('nav.group.observability')" :title="t('nav.Logs')" :subtitle="t('obsPages.logsSubtitle')" />
    <ObservabilityLogsExplorer />
  </div>
</template>
