<script setup lang="ts">
import { useI18n } from '~/composables/useI18n'
definePageMeta({
  nav: 'SecurityIpLists',
  crumbs: () => [{ label: 'security', to: '/security' }, { label: 'ip lists' }],
})
const { t } = useI18n()
</script>
<template>
  <EdgeTeamPage section="lists" :title="t('nav.SecurityIpLists')" />
</template>
