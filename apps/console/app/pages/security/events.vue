<script setup lang="ts">
import { useI18n } from '~/composables/useI18n'
definePageMeta({
  nav: 'SecurityEvents',
  crumbs: () => [{ label: 'security', to: '/security' }, { label: 'security events' }],
})
const { t } = useI18n()
</script>
<template>
  <EdgeTeamPage section="events" :title="t('nav.SecurityEvents')" />
</template>
