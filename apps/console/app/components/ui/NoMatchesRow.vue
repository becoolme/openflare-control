<script setup lang="ts">
import { useI18n } from '~/composables/useI18n'

withDefaults(defineProps<{ colspan: number; message?: string }>(), { message: '' })
const emit = defineEmits<{ clear: [] }>()
const { t } = useI18n()
</script>

<template>
  <tr>
    <td :colspan="colspan" class="muted" style="padding: 18px">
      <div class="no-matches-row">
        <span>{{ message || t('common.noMatches') }}</span>
        <UiButton variant="secondary" size="sm" @click="emit('clear')">
          {{ t('common.clearFilters') }}
        </UiButton>
      </div>
    </td>
  </tr>
</template>

<style scoped>
.no-matches-row {
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 10px;
  flex-wrap: wrap;
}
</style>
