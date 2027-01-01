<script setup lang="ts">
import OperatorSetup from '~/components/OperatorSetup.vue'
import type { HostMetricsInfo, MetricSeries } from '../composables/useConsoleApi'
import { useI18n } from '~/composables/useI18n'
import { formatBytesOf } from '~/utils/format'
import { capacityAt } from '~/utils/hostCapacity'
import { DEFAULT_METRIC_RANGE, metricWindow, type MetricRange } from '~/utils/metricRanges'
import { OPERATOR_DOCS } from '~/utils/operatorDocs'

definePageMeta({
  nav: 'Hosts',
  crumbs: () => [{ label: 'host metrics' }],
})

const { t, plural } = useI18n()
const range = ref<MetricRange['key']>(DEFAULT_METRIC_RANGE)
/** The user's pick; '' follows the first node the plane reports. */
const node = ref('')
const data = ref<HostMetricsInfo | null>(null)
const pending = ref(false)
/** The node whose series `data` holds: another node's charts are not its own. */
const loadedNode = ref('')
const error = ref<unknown>(null)
let seq = 0

async function load() {
  const mine = ++seq
  pending.value = true
  try {
    const res = await hostMetrics({
      ...metricWindow(range.value),
      ...(node.value ? { node: node.value } : {}),
    })
    if (mine === seq) {
      data.value = res
      loadedNode.value = node.value || res.nodes[0] || ''
      error.value = null
    }
  } catch (e) {
    if (mine === seq) error.value = e
  } finally {
    if (mine === seq) pending.value = false
  }
}
watch([range, node], () => void load())
onMounted(() => void load())

const nodes = computed(() => data.value?.nodes ?? [])
const activeNode = computed(() => node.value || nodes.value[0] || '')
const nodeLoading = computed(() => pending.value && loadedNode.value !== activeNode.value)
const nodeChoice = computed({
  get: () => activeNode.value,
  set: (v: string) => {
    node.value = v
  },
})
const of = (metric: string): MetricSeries[] =>
  (data.value?.series ?? []).filter(
    (s) =>
      s.metric === metric &&
      (!activeNode.value || !s.labels.node || s.labels.node === activeNode.value)
  )
/** One line per series of `metric`. Each reading also names the machine's
 *  capacity from `totalMetric`, or stands alone where none was sampled. */
const lines = (
  metric: string,
  totalMetric: string,
  label: (s: MetricSeries) => string,
  describe: (ratio: number, total: number) => string
) => {
  const totals = of(totalMetric)
  return of(metric).map((s) => {
    const totalAt = capacityAt(s, totals)
    return {
      label: label(s),
      points: s.points,
      detail: (p: { t: number; v: number }) => {
        const total = totalAt(p.t)
        return total === null ? '' : describe(p.v, total)
      },
    }
  })
}
const cores = (_ratio: number, total: number) => plural('hosts.cores', Math.round(total))
const usedBytes = (ratio: number, total: number) => formatBytesOf(ratio * total, total)

const cpu = computed(() => lines('cpu_usage_ratio', 'cpu_count', () => t('hosts.cpu'), cores))
const memory = computed(() =>
  lines('mem_used_ratio', 'mem_total_bytes', () => t('hosts.memory'), usedBytes)
)
const disk = computed(() =>
  lines(
    'disk_used_ratio',
    'disk_total_bytes',
    (s) => s.labels.mount ?? t('hosts.disk'),
    usedBytes
  )
)
const percent = (v: number) => `${(v * 100).toFixed(1)}%`
</script>

<template>
  <div class="wrap pg-hosts" style="display: flex; flex-direction: column; gap: 20px">
    <div
      style="
        display: flex;
        align-items: flex-end;
        justify-content: space-between;
        gap: 16px;
        flex-wrap: wrap;
      "
    >
      <div>
        <div class="gl" style="margin-bottom: 6px">{{ t('hosts.eyebrow') }}</div>
        <h1 style="margin: 0; font-size: 26px; font-weight: 600; letter-spacing: -0.03em">{{ t('hosts.title') }}</h1>
        <p class="muted" style="margin: 6px 0 0; font-size: 13.5px">{{ t('hosts.description') }}</p>
      </div>
      <div class="pnl-acts">
        <UiSelect v-model="nodeChoice" :aria-label="t('hosts.node')" :disabled="!nodes.length">
          <option v-if="pending && !data" value="" disabled>{{ t('common.loading') }}</option>
          <option v-for="n in nodes" :key="n" :value="n">{{ n }}</option>
        </UiSelect>
        <MetricRangePicker v-model="range" />
      </div>
    </div>

    <section v-if="error" class="card" style="padding: 16px 18px">
      <p class="muted" style="margin: 0 0 8px; font-size: 12.5px">
        {{ data ? t('hosts.refreshFailed') : t('hosts.loadFailed') }}
      </p>
      <UiErrorState :error="error" :retry="pending ? undefined : load" />
    </section>
    <UiSkeletonPage v-if="(pending && !data) || nodeLoading" :label="t('hosts.loading')" />
    <section
      v-else-if="data && !nodes.length"
      class="card pnl-empty"
      style="padding: 16px 18px; display: flex; flex-direction: column; gap: 8px"
      role="status"
      data-hosts-empty
    >
      <p style="margin: 0">{{ t('hosts.empty') }}</p>
      <OperatorSetup :docs="OPERATOR_DOCS.hostMetrics">
        <p style="margin: 0; font-size: 12.5px">
          {{ t('hosts.emptyAdmin', { setting: 'PLANE_HOST_METRICS=on' }) }}
        </p>
      </OperatorSetup>
    </section>
    <template v-else-if="data">
      <p v-if="error" class="muted" style="font-size: 12.5px; margin: 0" data-last-known>
        {{ t('hosts.lastKnown') }}
      </p>
      <div class="mc-grid-wrap">
      <MetricChart data-chart="cpu" :title="t('hosts.cpu')" :series="cpu" :max="1" :format="percent" />
      <MetricChart data-chart="memory" :title="t('hosts.memory')" :series="memory" :max="1" :format="percent" />
      <MetricChart
        data-chart="disk"
        :title="t('hosts.diskPerMount')"
        :series="disk"
        :max="1"
        :format="percent"
      />
      </div>
    </template>
  </div>
</template>
