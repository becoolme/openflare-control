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
    <UiPageHeader
      :eyebrow="t('nav.group.observability')"
      :title="t('nav.Operations')"
      :subtitle="t('obsPages.operationsSubtitle')"
    />
    <ObservabilityOperationsExplorer />
  </div>
</template>
