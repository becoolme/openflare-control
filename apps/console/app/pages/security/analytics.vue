<script setup lang="ts">
import { useI18n } from '~/composables/useI18n'
definePageMeta({
  nav: 'SecurityAnalytics',
  crumbs: () => [{ label: 'security', to: '/security' }, { label: 'analytics' }],
})
const { t } = useI18n()
</script>
<template>
  <EdgeTeamPage section="analytics" :title="t('nav.SecurityAnalytics')" />
</template>
