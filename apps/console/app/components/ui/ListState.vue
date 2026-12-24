<script setup lang="ts">
import { useI18n } from '~/composables/useI18n'
import UiErrorState from './ErrorState.vue'

withDefaults(
  defineProps<{
    colspan: number
    state: 'empty' | 'nomatch' | 'error'
    message?: string
    /** ConsoleApiError, Error or message; rendered through the shared error state. */
    error?: unknown
  }>(),
  { message: '', error: undefined }
)
const emit = defineEmits<{ clear: []; retry: [] }>()
const { t } = useI18n()
</script>

<template>
  <tr :data-list-state="state">
    <td v-if="state === 'error'" :colspan="colspan" style="padding: 12px 14px">
      <UiErrorState :error="error || message" :retry="() => emit('retry')" />
    </td>
    <td v-else :colspan="colspan" class="muted" style="padding: 18px">
      <div class="list-state-row">
        <span>{{ message || (state === 'nomatch' ? t('common.noMatches') : '') }}</span>
        <UiButton v-if="state === 'nomatch'" variant="secondary" size="sm" @click="emit('clear')">{{
          t('common.clearFilters')
        }}</UiButton>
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
