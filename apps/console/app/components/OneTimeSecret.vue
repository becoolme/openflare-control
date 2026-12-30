<script setup lang="ts">
/** Values the plane returns exactly once. The caller drops them on `done`. */
import UiButton from '~/components/ui/Button.vue'
import { useCopy } from '~/composables/useCopy'
import { useI18n } from '~/composables/useI18n'

defineProps<{ title: string; values: { label: string; value: string }[] }>()
const emit = defineEmits<{ done: [] }>()
const { t } = useI18n()
const { copy } = useCopy()
</script>

<template>
  <div class="pnl-secret" data-one-time-secret>
    <h3 class="pnl-t">{{ title }}</h3>
    <div v-for="item in values" :key="item.label" class="secret-row">
      <span class="secret-label">{{ item.label }}</span>
      <code class="mono">{{ item.value }}</code>
      <UiButton
        variant="secondary"
        size="sm"
        :aria-label="t('oneTimeSecret.copyAria', { label: item.label })"
        @click="copy(item.value)"
        ><UiIcon name="copy" :size="12" />{{ t('common.copy') }}</UiButton
      >
    </div>
    <slot />
    <div class="secret-done">
      <UiButton variant="secondary" size="sm" data-secret-done @click="emit('done')">{{
        t('adminApiKeys.done')
      }}</UiButton>
    </div>
  </div>
</template>

<style scoped>
.secret-row {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 4px 10px;
}
.secret-label {
  flex: 0 0 130px;
  color: var(--t2);
  font-size: 12.5px;
}
.secret-row code {
  flex: 1 1 260px;
  font-size: 13px;
  word-break: break-all;
}
.secret-done {
  display: flex;
  justify-content: flex-end;
}
</style>
