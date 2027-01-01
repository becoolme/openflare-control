<script setup lang="ts">
import { useI18n } from '~/composables/useI18n'

const props = defineProps<{
  versionId?: string | null
  activeVersionId?: string | null
  hasSavedVersion?: boolean
  saveEffect?: 'optional' | 'always'
}>()
const { t } = useI18n()

const versionText = computed(() => {
  if (props.versionId) {
    return props.versionId === props.activeVersionId
      ? t('worker.versionContext.active', { version: props.versionId })
      : t('worker.versionContext.savedInactive', { version: props.versionId })
  }
  return props.hasSavedVersion
    ? t('worker.versionContext.noActive')
    : t('worker.versionContext.none')
})
const saveText = computed(() => {
  if (props.saveEffect === 'always') return t('worker.versionContext.saveAlways')
  if (props.saveEffect === 'optional') return t('worker.versionContext.saveOptional')
  return ''
})
</script>

<template>
  <span class="worker-version-context" data-test="worker-version-context"
    >{{ versionText }}<template v-if="saveText"> · {{ saveText }}</template></span
  >
</template>

<style scoped>
.worker-version-context {
  color: var(--t3);
  font-size: 12.5px;
  overflow-wrap: anywhere;
}
</style>
