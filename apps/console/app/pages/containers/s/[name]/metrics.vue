<script setup lang="ts">
import type { ContainerMetricsInfo, MetricSeries } from '../../../../composables/useConsoleApi'
import { DEFAULT_METRIC_RANGE, METRIC_RANGES, metricWindow, type MetricRange } from '~/utils/metricRanges'
import { formatBytes } from '~/utils/format'

definePageMeta({
  nav: 'Containers',
  crumbs: (r) => [{ label: 'containers', to: '/containers' }, { label: decodeURIComponent(String(r.params.name ?? '')) }],
})

const route = useRoute()
const { activeCell } = useCellSelection()
const name = computed(() => String((route.params as { name?: string }).name))
const team = computed(() => (typeof route.query.team === 'string' ? route.query.team : ''))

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

const instances = computed(() => data.value?.instances ?? [])
const pick = (metric: string, label: string, dashed = false) =>
  (data.value?.series ?? [])
    .filter((s: MetricSeries) => s.metric === metric)
    .map((s) => ({ label, points: s.points, dashed }))
const cpu = computed(() => pick('cpu_cores', 'CPU'))
const memory = computed(() => [...pick('memory_bytes', 'Used'), ...pick('memory_max_bytes', 'Limit', true)])
const network = computed(() => [...pick('net_rx_bytes', 'Received'), ...pick('net_tx_bytes', 'Sent')])
const blockIo = computed(() => [...pick('blk_read_bytes', 'Read'), ...pick('blk_write_bytes', 'Written')])
const cores = (v: number) => `${v.toFixed(2)} cores`
const perInterval = (v: number) => `${formatBytes(v)}/interval`
</script>

<template>
  <div style="display: flex; flex-direction: column; gap: 16px">
    <div style="display: flex; justify-content: flex-end; flex-wrap: wrap" class="pnl-acts">
      <UiSelect v-model="instance" aria-label="Instance">
        <option value="">All</option>
        <option v-for="i in instances" :key="i" :value="i">{{ i }}</option>
      </UiSelect>
      <div role="group" aria-label="Time range" style="display: inline-flex; gap: 4px">
        <button
          v-for="r in METRIC_RANGES"
          :key="r.key"
          type="button"
          class="btn sm"
          :style="r.key === range ? 'background: var(--accent); color: var(--bg)' : undefined"
          :data-range="r.key"
          :aria-pressed="r.key === range"
          @click="range = r.key"
        >
          {{ r.label }}
        </button>
      </div>
    </div>
    <section v-if="error" class="card" style="padding: 16px 18px; color: var(--err)" role="alert">{{ error }}</section>
    <UiSkeletonPage v-else-if="pending && !data" label="Loading container metrics…" />
    <template v-else-if="data">
      <MetricChart data-chart="cpu" title="CPU" :series="cpu" :format="cores" />
      <MetricChart data-chart="memory" title="Memory" :series="memory" :format="formatBytes" />
      <MetricChart data-chart="network" title="Network" :series="network" :format="perInterval" />
      <MetricChart data-chart="blockio" title="Block I/O" :series="blockIo" :format="perInterval" />
    </template>
  </div>
</template>
