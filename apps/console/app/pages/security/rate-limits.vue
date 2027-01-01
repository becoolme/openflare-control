<script setup lang="ts">
import { useI18n } from '~/composables/useI18n'
definePageMeta({
  nav: 'SecurityRateLimits',
  crumbs: () => [{ label: 'security', to: '/security' }, { label: 'rate limits' }],
})
const { t } = useI18n()
</script>
<template>
  <EdgeTeamPage section="limits" :title="t('nav.SecurityRateLimits')" />
</template>
