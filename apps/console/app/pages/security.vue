<script setup lang="ts">
import { useI18n } from '~/composables/useI18n'
definePageMeta({ nav: 'Security', crumbs: () => [{ label: 'security' }] })
const { t } = useI18n()
const { activeTeam, teams, refresh } = useTeamSelection()
onMounted(() => {
  if (!teams.value.length) void refresh()
})
</script>
<template>
  <div class="wrap">
    <h1>{{ t('nav.Security') }}</h1>
    <EdgeSecurity v-if="activeTeam" :key="activeTeam" :team="activeTeam" />
  </div>
</template>
