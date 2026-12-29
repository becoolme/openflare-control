<script setup lang="ts">
import { useI18n } from '~/composables/useI18n'
definePageMeta({
  nav: 'SecurityFirewall',
  crumbs: () => [{ label: 'security', to: '/security' }, { label: 'firewall' }],
})
const { t } = useI18n()
</script>
<template>
  <EdgeTeamPage section="firewall" :title="t('nav.SecurityFirewall')" />
</template>
