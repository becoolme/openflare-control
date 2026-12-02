<script setup lang="ts">
import type { R2StatsInfo } from '~/composables/useConsoleApi'
const props = defineProps<{ cell: string; bucket: string }>()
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
</script>

<template>
  <section class="card bucket-stats" aria-label="Bucket statistics">
    <div class="binding-row">
      <strong>Bucket statistics</strong>
      <UiButton size="sm" :disabled="busy" @click="load(true)">{{
        busy ? 'Loading…' : 'Scan bucket'
      }}</UiButton>
    </div>
    <p v-if="error || stats?.error" role="alert">{{ error || stats?.error }}</p>
    <template v-if="stats">
      <p v-if="stats.sampledAt">
        {{ stats.truncated ? 'At least ' : '' }}{{ stats.objects?.toLocaleString() }} objects ·
        {{ stats.truncated ? 'at least ' : '' }}{{ stats.sizeBytes?.toLocaleString() }} bytes ·
        <time :datetime="stats.sampledAt">{{ new Date(stats.sampledAt).toLocaleString() }}</time>
        <span v-if="stats.stale"> · Stale</span>
      </p>
      <p v-else>No sample yet</p>
      <p v-if="stats.pending" role="status">Scan pending on cell</p>
      <p class="muted"
        >Management operations · 24h · Class A {{ stats.classAOps.toLocaleString() }} · Class B
        {{ stats.classBOps.toLocaleString() }}</p
      >
    </template>
  </section>
  <ResourceMetricHistory kind="r2" :path="path + '/stats'" :refresh-key="stats?.sampledAt" />
</template>
<style scoped>
.bucket-stats {
  padding: 12px 16px;
}
.bucket-stats p {
  margin: 6px 0 0;
  font-size: 13px;
}
.binding-row {
  display: flex;
  justify-content: space-between;
  align-items: center;
}
</style>
