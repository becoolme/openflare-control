<script setup lang="ts">
import { formatDate } from '~/utils/format'
import type { R2StatsInfo } from '~/composables/useConsoleApi'
import { useI18n } from '~/composables/useI18n'

const props = defineProps<{
  cell: string
  bucket: string
  /** Epoch ms of the last object write/delete made from the page. A sample
   *  taken before it no longer reflects the bucket. */
  changedAt?: number
}>()
const { t } = useI18n()
const path = computed(
  () =>
    '/api/v1/cells/' +
    encodeURIComponent(props.cell) +
    '/r2/buckets/' +
    encodeURIComponent(props.bucket)
)
const stats = ref<R2StatsInfo | null>(null)
const busy = ref(false)
const error = ref('')
async function load(scan: boolean) {
  if (busy.value) return
  error.value = ''
  busy.value = true
  try {
    stats.value = await consoleApi<R2StatsInfo>(
      path.value + '/stats?' + (scan ? 'refresh=1&waitMs=5000' : 'waitMs=0')
    )
  } catch (e) {
    error.value = e instanceof Error ? e.message : String(e)
  } finally {
    busy.value = false
  }
}
onMounted(() => load(false))
/* A write/delete from the page makes the current sample stale until a newer
 * one arrives. Remember which sample was showing at the change and compare
 * server timestamps only with each other, so client clock skew can't hide
 * or fake the note. */
const sampleAtChange = ref<string | null>(null)
watch(
  () => props.changedAt,
  (at) => {
    if (at) sampleAtChange.value = stats.value?.sampledAt ?? null
  }
)
const outdated = computed(
  () => !!sampleAtChange.value && stats.value?.sampledAt === sampleAtChange.value
)
</script>

<template>
  <section class="card pnl" :aria-label="t('r2Stats.aria')">
    <header class="pnl-h"
      ><h3 class="pnl-t">{{ t('r2Stats.title') }}</h3
      ><div class="pnl-acts"
        ><UiButton size="sm" :disabled="busy" @click="load(true)">{{
          busy ? t('common.loading') : t('r2Stats.scan')
        }}</UiButton></div
      ></header
    >
    <p v-if="error || stats?.error" role="alert">{{ error || stats?.error }}</p>
    <template v-if="stats">
      <p v-if="stats.sampledAt" class="r2s-line">
        <I18nText v-if="stats.truncated" keypath="r2Stats.objectsLineAtLeast">
          <template #count><UiNum :value="stats.objects" /></template>
          <template #size><UiNum :value="stats.sizeBytes" kind="bytes" /></template>
        </I18nText>
        <I18nText v-else keypath="r2Stats.objectsLine">
          <template #count><UiNum :value="stats.objects" /></template>
          <template #size><UiNum :value="stats.sizeBytes" kind="bytes" /></template>
        </I18nText>
        ·
        <time :datetime="stats.sampledAt">{{ formatDate(stats.sampledAt) }}</time>
        <UiBadge v-if="stats.stale" tone="warn">{{ t('r2Stats.stale') }}</UiBadge>
      </p>
      <p v-else class="pnl-empty">{{ t('r2Stats.noSample') }}</p>
      <p v-if="outdated && !busy" role="status" class="pnl-note">{{ t('r2Stats.outdated') }}</p>
      <p v-if="stats.pending" role="status" class="pnl-note">{{ t('r2Stats.pending') }}</p>
      <p class="pnl-note"
        >{{ t('r2Stats.managementOps') }} · 24h · {{ t('r2Stats.classA') }}
        <UiNum :value="stats.classAOps" /> · {{ t('r2Stats.classB') }}
        <UiNum :value="stats.classBOps"
      /></p>
    </template>
  </section>
  <ResourceMetricHistory kind="r2" :path="path + '/stats'" :refresh-key="stats?.sampledAt" />
</template>
<style scoped>
.r2s-line {
  margin: 0;
  color: var(--t1);
  font-size: 13px;
}
</style>
