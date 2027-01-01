<script setup lang="ts">
/** A team-level page under /security: resolves the active team, then shows one section. */
import { onMounted } from 'vue'
import { useI18n } from '~/composables/useI18n'
import type { EdgeSection } from '~/composables/useEdgeSecurity'

defineProps<{ section: EdgeSection; title: string }>()
const { t } = useI18n()
const { activeTeam, teams, error, resolving, refresh } = useTeamSelection()
onMounted(() => {
  if (!teams.value.length) void refresh()
})
</script>
<template>
  <div class="wrap" style="display: flex; flex-direction: column; gap: 20px">
    <UiPageHeader :eyebrow="t('nav.group.security')" :title="title" />
    <EdgeSecurity v-if="activeTeam" :key="activeTeam" :team="activeTeam" :section="section" />
    <UiSkeletonPage v-else-if="resolving" :tiles="0" :cards="2" />
    <template v-else-if="error">
      <UiError :message="error" />
      <UiButton variant="secondary" style="align-self: flex-start" @click="refresh()">{{
        t('common.retry')
      }}</UiButton>
    </template>
    <p v-else class="muted">{{ t('common.noTeam') }}</p>
  </div>
</template>
