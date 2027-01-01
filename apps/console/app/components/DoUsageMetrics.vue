<script setup lang="ts">
import { formatCount } from '~/utils/format'
import { useI18n } from '~/composables/useI18n'
import {
  CLOUDFLARE_DO_COST,
  calculateDoUsageCost,
  formatUsd,
  type DoUsageCharge,
} from '~/utils/doUsageCost'
import UiBanner from './ui/Banner.vue'

interface UsagePoint {
  startMs: number
  sampledAtMs: number | null
  values: Record<string, number | null> | null
  partial: boolean | null
}

const props = defineProps<{
  path: string
  refreshKey?: string | null
}>()

const { t } = useI18n()
const period = ref('24h')
const { data, status, error, refresh } = useLazyAsyncData(
  () => 'do-usage-metrics:' + props.path + ':' + period.value,
  () =>
    consoleApi<{ points: UsagePoint[]; intervalMs: number }>(
      props.path + (props.path.includes('?') ? '&' : '?') + 'history=' + period.value
    ),
  { server: false, watch: [() => props.refreshKey] }
)

const points = computed(() => data.value?.points ?? [])
const metric = (p: UsagePoint, key: string) => {
  const value = p.values?.[key]
  return typeof value === 'number' ? value : null
}
const usageKeys = [
  'doRowsRead',
  'doRowsWritten',
  'doKvRowsReadEstimated',
  'doKvRowsWrittenEstimated',
  'doDeleteAllCalls',
  'doRequestsHttp',
  'doRequestsRpc',
  'doRequestsAlarm',
  'doRequestsWsUpgrade',
  'doWsMessagesIn',
  'doActiveSeconds',
  'doUsageIncomplete',
]
const hasUsage = (p: UsagePoint) => usageKeys.some((key) => metric(p, key) !== null)
const usagePoints = computed(() => points.value.filter(hasUsage))

const totals = computed(() => {
  const acc = {
    rowsRead: 0,
    rowsWritten: 0,
    kvRowsReadEstimated: 0,
    kvRowsWrittenEstimated: 0,
    deleteAllCalls: 0,
    http: 0,
    rpc: 0,
    alarm: 0,
    wsUpgrade: 0,
    wsMessagesIn: 0,
    activeSeconds: 0,
    incompleteWindows: 0,
  }
  for (const p of usagePoints.value) {
    acc.rowsRead += metric(p, 'doRowsRead') ?? 0
    acc.rowsWritten += metric(p, 'doRowsWritten') ?? 0
    acc.kvRowsReadEstimated += metric(p, 'doKvRowsReadEstimated') ?? 0
    acc.kvRowsWrittenEstimated += metric(p, 'doKvRowsWrittenEstimated') ?? 0
    acc.deleteAllCalls += metric(p, 'doDeleteAllCalls') ?? 0
    acc.http += metric(p, 'doRequestsHttp') ?? 0
    acc.rpc += metric(p, 'doRequestsRpc') ?? 0
    acc.alarm += metric(p, 'doRequestsAlarm') ?? 0
    acc.wsUpgrade += metric(p, 'doRequestsWsUpgrade') ?? 0
    acc.wsMessagesIn += metric(p, 'doWsMessagesIn') ?? 0
    acc.activeSeconds += metric(p, 'doActiveSeconds') ?? 0
    acc.incompleteWindows += metric(p, 'doUsageIncomplete') ?? 0
  }
  return acc
})
const totalRowsRead = computed(() => totals.value.rowsRead + totals.value.kvRowsReadEstimated)
const totalRowsWritten = computed(
  () => totals.value.rowsWritten + totals.value.kvRowsWrittenEstimated
)
const cost = computed(() =>
  calculateDoUsageCost({
    rowsRead: totals.value.rowsRead,
    rowsWritten: totals.value.rowsWritten,
    kvRowsReadEstimated: totals.value.kvRowsReadEstimated,
    kvRowsWrittenEstimated: totals.value.kvRowsWrittenEstimated,
    requests: {
      http: totals.value.http,
      rpc: totals.value.rpc,
      alarm: totals.value.alarm,
      wsUpgrade: totals.value.wsUpgrade,
      wsMessagesIn: totals.value.wsMessagesIn,
    },
    activeSeconds: totals.value.activeSeconds,
  })
)

const seriesOf = (pick: (p: UsagePoint) => number | null, label: string) => ({
  label,
  points: points.value.map((p) => ({ t: p.startMs, v: pick(p) })),
})
const sumMetrics = (p: UsagePoint, keys: string[]) => {
  const values = keys.map((key) => metric(p, key))
  return values.every((value) => value === null)
    ? null
    : values.reduce<number>((sum, value) => sum + (value ?? 0), 0)
}
const rowsSeries = computed(() => [
  seriesOf(
    (p) => sumMetrics(p, ['doRowsRead', 'doKvRowsReadEstimated']),
    t('doUsage.series.rowsRead')
  ),
  seriesOf(
    (p) => sumMetrics(p, ['doRowsWritten', 'doKvRowsWrittenEstimated']),
    t('doUsage.series.rowsWritten')
  ),
])
const requestSeries = computed(() => [
  seriesOf((p) => metric(p, 'doRequestsHttp'), t('doUsage.series.http')),
  seriesOf((p) => metric(p, 'doRequestsRpc'), t('doUsage.series.rpc')),
  seriesOf((p) => metric(p, 'doRequestsAlarm'), t('doUsage.series.alarm')),
  seriesOf((p) => metric(p, 'doRequestsWsUpgrade'), t('doUsage.series.wsUpgrade')),
  seriesOf((p) => metric(p, 'doWsMessagesIn'), t('doUsage.series.wsMessagesIn')),
])
const activeSeries = computed(() => [
  seriesOf((p) => {
    const seconds = metric(p, 'doActiveSeconds')
    return seconds === null ? null : seconds * CLOUDFLARE_DO_COST.memoryGb
  }, t('doUsage.series.activeGbSeconds')),
])
const formatGbSeconds = (value: number) => `${formatCount(value)} GB-s`
const intervalLabel = computed(() => {
  const step = data.value?.intervalMs ?? 0
  return step >= 3_600_000 ? `${Math.round(step / 3_600_000)}h` : `${Math.round(step / 60_000)}m`
})
const memoryMb = computed(() => CLOUDFLARE_DO_COST.memoryGb * 1024)

const rate = (charge: DoUsageCharge, unit: string) =>
  `${formatUsd(charge.usdPerUnit)} / ${formatCount(charge.unit)} ${unit}`
const costRows = computed(() => [
  {
    key: 'requests',
    label: t('doUsage.cost.requests'),
    estimate: false,
    detail: t('doUsage.cost.requestsDetail', {
      http: formatCount(totals.value.http),
      rpc: formatCount(totals.value.rpc),
      alarm: formatCount(totals.value.alarm),
      wsUpgrade: formatCount(totals.value.wsUpgrade),
      wsMessages: formatCount(totals.value.wsMessagesIn),
      wsRatio: CLOUDFLARE_DO_COST.websocketMessagesPerRequest,
    }),
    charge: cost.value.requests,
    rate: rate(cost.value.requests, t('doUsage.unit.requests')),
    format: formatCount,
  },
  {
    key: 'duration',
    label: t('doUsage.cost.duration'),
    estimate: true,
    detail: t('doUsage.cost.durationDetail', {
      seconds: formatCount(totals.value.activeSeconds),
      memoryMb: memoryMb.value,
      memoryGb: CLOUDFLARE_DO_COST.memoryGb,
    }),
    charge: cost.value.duration,
    rate: rate(cost.value.duration, t('doUsage.unit.gbSeconds')),
    format: formatGbSeconds,
  },
  {
    key: 'rowsRead',
    label: t('doUsage.cost.rowsRead'),
    estimate: totals.value.kvRowsReadEstimated > 0,
    detail: t('doUsage.cost.rowsDetail', {
      sql: formatCount(totals.value.rowsRead),
      kv: formatCount(totals.value.kvRowsReadEstimated),
    }),
    charge: cost.value.rowsRead,
    rate: rate(cost.value.rowsRead, t('doUsage.unit.rows')),
    format: formatCount,
  },
  {
    key: 'rowsWritten',
    label: t('doUsage.cost.rowsWritten'),
    estimate: totals.value.kvRowsWrittenEstimated > 0,
    detail: t('doUsage.cost.rowsDetail', {
      sql: formatCount(totals.value.rowsWritten),
      kv: formatCount(totals.value.kvRowsWrittenEstimated),
    }),
    charge: cost.value.rowsWritten,
    rate: rate(cost.value.rowsWritten, t('doUsage.unit.rows')),
    format: formatCount,
  },
])
</script>

<template>
  <div class="du" :aria-label="t('doUsage.aria.metrics')">
    <section class="card pnl">
      <UiPanelHeader level="h3" :title="t('doUsage.title')">
        <template #actions>
          <UiSelect v-model="period" :aria-label="t('doUsage.period')">
            <option value="1h">{{ t('doUsage.period.1h') }}</option>
            <option value="24h">{{ t('doUsage.period.24h') }}</option>
            <option value="7d">{{ t('doUsage.period.7d') }}</option>
          </UiSelect>
          <UiButton size="sm" :disabled="status === 'pending'" @click="refresh()">
            {{ t('common.refresh') }}
          </UiButton>
        </template>
      </UiPanelHeader>
      <UiSkeleton
        v-if="!data && (status === 'pending' || status === 'idle')"
        :lines="3"
        :label="t('doUsage.loading')"
      />
      <p v-else-if="error" role="alert">{{ error.message }}</p>
      <p v-else-if="usagePoints.length === 0" class="pnl-empty">
        {{ t('doUsage.empty') }}
      </p>
      <template v-else>
        <UiBanner v-if="totals.incompleteWindows > 0" tone="warn" icon="warn">
          <div>{{ t('doUsage.incompleteWarning') }}</div>
        </UiBanner>
        <div class="du-sum">
          <span>
            <b class="mono">{{ formatCount(totalRowsRead) }}</b> {{ t('doUsage.rowsRead') }}
          </span>
          <span>
            <b class="mono">{{ formatCount(totalRowsWritten) }}</b> {{ t('doUsage.rowsWritten') }}
          </span>
          <span>
            <b class="mono">{{ formatCount(cost.billableRequests) }}</b>
            {{ t('doUsage.billableRequests') }}
          </span>
          <span>
            <b class="mono">{{ formatGbSeconds(cost.durationGbSeconds) }}</b>
            {{ t('doUsage.activeDuration') }}
          </span>
          <span v-if="totals.deleteAllCalls">
            <b class="mono">{{ formatCount(totals.deleteAllCalls) }}</b>
            {{ t('doUsage.deleteAllCalls') }}
          </span>
        </div>
        <p class="du-note">{{ t('doUsage.note', { memoryMb }) }}</p>
        <p class="du-note">{{ t('doUsage.intervalNote', { interval: intervalLabel }) }}</p>
      </template>
    </section>

    <template v-if="usagePoints.length">
      <section class="card pnl du-cost" :aria-label="t('doUsage.aria.cost')">
        <UiPanelHeader level="h3" :title="t('doUsage.cost.title')">
          <template #actions
            ><div class="du-total">
              <span>{{ t('doUsage.cost.total') }}</span>
              <strong class="mono">{{ formatUsd(cost.totalCostUsd) }}</strong>
            </div></template
          >
        </UiPanelHeader>
        <div class="du-table-wrap">
          <table class="tbl du-table">
            <thead>
              <tr>
                <th>{{ t('doUsage.cost.dimension') }}</th>
                <th class="num">{{ t('doUsage.cost.usage') }}</th>
                <th class="num">{{ t('doUsage.cost.freeTier') }}</th>
                <th class="num">{{ t('doUsage.cost.billable') }}</th>
                <th>{{ t('doUsage.cost.rate') }}</th>
                <th class="num">{{ t('doUsage.cost.cost') }}</th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="row in costRows" :key="row.key">
                <td>
                  <span class="du-dim">
                    {{ row.label }}
                    <UiBadge v-if="row.estimate" tone="warn">{{ t('doUsage.estimated') }}</UiBadge>
                  </span>
                  <div class="du-detail">{{ row.detail }}</div>
                </td>
                <td class="num mono">{{ row.format(row.charge.usage) }}</td>
                <td class="num mono">{{ row.format(row.charge.freeTier) }}</td>
                <td class="num mono">{{ row.format(row.charge.billable) }}</td>
                <td class="mono du-rate">{{ row.rate }}</td>
                <td class="num mono">{{ formatUsd(row.charge.costUsd) }}</td>
              </tr>
            </tbody>
          </table>
        </div>
        <p v-if="totals.deleteAllCalls" class="du-note">
          {{ t('doUsage.deleteAllUnknown', { count: formatCount(totals.deleteAllCalls) }) }}
        </p>
        <p class="du-note">{{ t('doUsage.cost.note') }}</p>
      </section>

      <MetricChart
        data-chart="rows"
        :title="t('doUsage.chart.rows')"
        :series="rowsSeries"
        :format="formatCount"
      />
      <MetricChart
        data-chart="requests"
        :title="t('doUsage.chart.requests')"
        :series="requestSeries"
        :format="formatCount"
      />
      <MetricChart
        data-chart="active-gbs"
        :title="t('doUsage.chart.activeGbSeconds')"
        :series="activeSeries"
        :format="formatGbSeconds"
      />
    </template>
  </div>
</template>

<style scoped>
.du {
  display: grid;
  gap: 12px;
  min-width: 0;
}
.du-sum {
  display: flex;
  flex-wrap: wrap;
  gap: 6px 18px;
  font-size: 12.5px;
  color: var(--t2);
  margin-bottom: 4px;
}
.du-sum b {
  font-weight: 600;
  color: var(--t1);
}
.du-note {
  font-size: 11.5px;
  color: var(--t3);
  margin: 0;
}
/* The total reads with the title, not at the far edge. */
.du-cost :deep(.pnl-acts) {
  margin-left: 0;
}
.du-total {
  display: flex;
  align-items: baseline;
  gap: 8px;
  color: var(--t3);
  font-size: 12px;
}
.du-total strong {
  color: var(--t1);
  font-size: 20px;
  font-weight: 600;
  letter-spacing: -0.02em;
}
.du-table-wrap {
  overflow-x: auto;
  margin: 0 -18px;
  padding: 0 18px;
}
.du-table {
  min-width: 720px;
}
.du-dim {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  color: var(--t1);
}
.du-detail {
  max-width: 360px;
  margin-top: 3px;
  color: var(--t3);
  font-size: 11.5px;
  white-space: normal;
}
.du-rate {
  color: var(--t2);
  font-size: 11.5px;
  white-space: nowrap;
}
.du-cost .pnl-h {
  margin-bottom: 12px;
}
</style>
