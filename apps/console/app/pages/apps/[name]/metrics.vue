<script setup lang="ts">
import { paramText } from '~/utils/routeParam'
import type { ContainerMetricsInfo, MetricSeries } from '../../../composables/useConsoleApi'
import { DEFAULT_METRIC_RANGE, metricWindow, type MetricRange } from '~/utils/metricRanges'
import { formatBytes } from '~/utils/format'
import { useI18n } from '~/composables/useI18n'

definePageMeta({
  nav: 'Apps',
  crumbs: (r) => [
    { label: 'apps', to: '/apps' },
    { label: paramText(r.params.name), dynamic: true },
    { label: 'metrics' },
  ],
})

const route = useRoute()
const { t, locale } = useI18n()
const { activeCell } = useCellSelection()
const name = computed(() => String((route.params as { name?: string }).name))
// Resolved from the container itself, falling back to `?team=`.
const { teamId } = useStandaloneContainer(name)
const team = computed(() => teamId.value)
/** Why nothing can be loaded, or null when a cell and team are known. */
const missing = computed(() =>
  !activeCell.value
    ? t('appMetrics.selectCell')
    : !team.value
      ? t('appMetrics.teamUnknown')
      : null
)

const range = ref<MetricRange['key']>(DEFAULT_METRIC_RANGE)
/** '' means every instance, summed. */
const instance = ref('')
const data = ref<ContainerMetricsInfo | null>(null)
const pending = ref(false)
const error = ref<string | null>(null)
let seq = 0

async function load() {
  if (!activeCell.value || !team.value) return
  const mine = ++seq
  pending.value = true
  error.value = null
  try {
    const res = await containerMetrics(activeCell.value, team.value, name.value, {
      ...metricWindow(range.value),
      ...(instance.value ? { instance: instance.value } : {}),
    })
    if (mine === seq) data.value = res
  } catch (e) {
    if (mine === seq) error.value = e instanceof Error ? e.message : String(e)
  } finally {
    if (mine === seq) pending.value = false
  }
}
watch([range, instance, activeCell, team, name], () => void load())
onMounted(() => void load())

/** A reload is running while previous charts stay on screen. */
const updating = computed(() => pending.value && !!data.value)
const instances = computed(() => data.value?.instances ?? [])
const pick = (metric: string, label: string, dashed = false) =>
  (data.value?.series ?? [])
    .filter((s: MetricSeries) => s.metric === metric)
    .map((s) => ({ label, points: s.points, dashed }))
const cpu = computed(() => pick('cpu_cores', 'CPU'))
const memory = computed(() => [
  ...pick('memory_bytes', t('appMetrics.used')),
  ...pick('memory_max_bytes', t('appMetrics.limit'), true),
])
const network = computed(() => [
  ...pick('net_rx_bytes', t('appMetrics.received')),
  ...pick('net_tx_bytes', t('appMetrics.sent')),
])
const blockIo = computed(() => [
  ...pick('blk_read_bytes', t('appMetrics.read')),
  ...pick('blk_write_bytes', t('appMetrics.written')),
])
const cores = (v: number) =>
  t('appMetrics.cores', {
    value: v.toLocaleString(locale.value, { minimumFractionDigits: 2, maximumFractionDigits: 2 }),
  })
const perInterval = (v: number) => t('appMetrics.perInterval', { value: formatBytes(v) })
</script>

<template>
  <div class="app-metrics">
    <div style="display: flex; justify-content: flex-end; flex-wrap: wrap" class="pnl-acts">
      <UiSelect v-model="instance" :aria-label="t('appOverview.instance')">
        <option value="">{{ t('appMetrics.allInstances') }}</option>
        <option v-for="i in instances" :key="i" :value="i">{{ i }}</option>
      </UiSelect>
      <MetricRangePicker v-model="range" />
    </div>
    <section v-if="missing" class="card pnl-empty" data-empty>{{ missing }}</section>
    <section
      v-else-if="error"
      class="card"
      style="padding: 16px 18px; color: var(--err)"
      role="alert"
      >{{ error }} <UiButton variant="secondary" size="sm" style="margin-left: 10px" :disabled="pending" @click="load()">{{ t('common.retry') }}</UiButton></section
    >
    <UiSkeletonPage v-else-if="pending && !data" :label="t('appMetrics.loading')" />
    <template v-else-if="data">
      <div
        v-if="updating"
        role="status"
        class="muted"
        style="font-size: 12.5px"
        data-metrics-updating
        >{{ t('appMetrics.updating') }}</div
      >
      <div
        class="mc-grid-wrap"
        :aria-busy="updating || undefined"
        :style="updating ? 'opacity: 0.55' : undefined"
      >
        <MetricChart data-chart="cpu" title="CPU" :series="cpu" :format="cores" />
        <MetricChart data-chart="memory" :title="t('appMetrics.memory')" :series="memory" :format="formatBytes" />
        <MetricChart data-chart="network" :title="t('appMetrics.network')" :series="network" :format="perInterval" />
        <MetricChart data-chart="blockio" :title="t('appMetrics.blockIo')" :series="blockIo" :format="perInterval" />
      </div>
    </template>
  </div>
</template>

<style scoped>
.app-metrics {
  display: flex;
  flex-direction: column;
  gap: 16px;
  container-type: inline-size;
}
.mc-grid-wrap {
  grid-template-columns: 1fr;
}
@container (min-width: 1176px) {
  .mc-grid-wrap {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }
}
.app-metrics :deep(.pnl-h) {
  flex-wrap: nowrap;
}
.app-metrics :deep(.pnl-t) {
  white-space: nowrap;
}
.app-metrics :deep(.mc-legend) {
  min-width: 0;
  justify-content: flex-end;
  text-align: right;
}
</style>
