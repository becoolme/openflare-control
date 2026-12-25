<script setup lang="ts">
import { useI18n } from '~/composables/useI18n'
definePageMeta({ nav: 'EdgeRules', crumbs: () => [{ label: 'edge rules' }] })
const { t } = useI18n()
const { activeTeam, teams, error, resolving, refresh } = useTeamSelection()
onMounted(() => {
  if (!teams.value.length) void refresh()
})
</script>
<template>
  <div class="wrap">
    <h1>{{ t('nav.EdgeRules') }}</h1>
    <EdgeSecurity v-if="activeTeam" :key="activeTeam" :team="activeTeam" />
    <UiSkeletonPage v-else-if="resolving" :tiles="0" :cards="2" />
    <template v-else-if="error">
      <UiError :message="error" />
      <UiButton variant="secondary" size="sm" style="margin-top: 10px" @click="refresh()">{{
        t('common.retry')
      }}</UiButton>
    </template>
    <p v-else class="muted">{{ t('common.noTeam') }}</p>
  </div>
</template>
