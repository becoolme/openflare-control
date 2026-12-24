<script setup lang="ts">
import OperatorSetup from '~/components/OperatorSetup.vue'
import type { HostMetricsInfo, MetricSeries } from '../composables/useConsoleApi'
import { useI18n } from '~/composables/useI18n'
import { DEFAULT_METRIC_RANGE, metricWindow, type MetricRange } from '~/utils/metricRanges'
import { OPERATOR_DOCS } from '~/utils/operatorDocs'

definePageMeta({
  nav: 'Hosts',
  crumbs: () => [{ label: 'hosts' }],
})

const { t } = useI18n()
const range = ref<MetricRange['key']>(DEFAULT_METRIC_RANGE)
/** The user's pick; '' follows the first node the plane reports. */
const node = ref('')
const data = ref<HostMetricsInfo | null>(null)
const pending = ref(false)
/** The node whose series `data` holds: another node's charts are not its own. */
const loadedNode = ref('')
const error = ref<string | null>(null)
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
    if (mine === seq) error.value = e instanceof Error ? e.message : String(e)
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
const lines = (metric: string, label: (s: MetricSeries) => string) =>
  of(metric).map((s) => ({ label: label(s), points: s.points }))

const cpu = computed(() => lines('cpu_usage_ratio', () => 'CPU'))
const memory = computed(() => lines('mem_used_ratio', () => t('hosts.memory')))
const disk = computed(() => lines('disk_used_ratio', (s) => s.labels.mount ?? t('hosts.disk')))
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
      </div>
      <div class="pnl-acts">
        <UiSelect v-model="nodeChoice" :aria-label="t('hosts.node')" :disabled="!nodes.length">
          <option v-if="pending && !data" value="" disabled>{{ t('common.loading') }}</option>
          <option v-for="n in nodes" :key="n" :value="n">{{ n }}</option>
        </UiSelect>
        <MetricRangePicker v-model="range" />
      </div>
    </div>

    <section
      v-if="error"
      class="card"
      style="padding: 16px 18px; color: var(--err); display: flex; flex-wrap: wrap; gap: 10px; align-items: center"
      role="alert"
    >
      <span>{{ data ? t('hosts.refreshFailed') : t('hosts.loadFailed') }}</span>
      <span class="dim">{{ error }}</span>
      <UiButton variant="secondary" size="sm" :disabled="pending" @click="load()">{{ t('common.retry') }}</UiButton>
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
      <MetricChart data-chart="cpu" title="CPU" :series="cpu" :max="1" :format="percent" />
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
