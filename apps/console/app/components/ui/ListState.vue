<script setup lang="ts">
import { useI18n } from '~/composables/useI18n'

withDefaults(
  defineProps<{
    colspan: number
    state: 'empty' | 'nomatch' | 'error'
    message?: string
    error?: string
    retrying?: boolean
  }>(),
  { message: '', error: '', retrying: false }
)
const emit = defineEmits<{ clear: []; retry: [] }>()
const { t } = useI18n()
</script>

<template>
  <tr :data-list-state="state">
    <td
      :colspan="colspan"
      :class="{ muted: state !== 'error' }"
      :style="state === 'error' ? 'padding: 18px; color: var(--err)' : 'padding: 18px'"
    >
      <div class="list-state-row">
        <span v-if="state === 'error'" role="alert">{{ error || message }}</span>
        <span v-else>{{ message || (state === 'nomatch' ? t('common.noMatches') : '') }}</span>
        <UiButton v-if="state === 'nomatch'" variant="secondary" size="sm" @click="emit('clear')">{{
          t('common.clearFilters')
        }}</UiButton>
        <UiButton
          v-if="state === 'error'"
          variant="secondary"
          size="sm"
          :disabled="retrying"
          @click="emit('retry')"
          >{{ t('common.retry') }}</UiButton
        >
      </div>
    </td>
  </tr>
</template>

<style scoped>
.list-state-row {
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 10px;
  flex-wrap: wrap;
}
</style>
