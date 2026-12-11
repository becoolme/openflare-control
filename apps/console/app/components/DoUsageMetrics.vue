<script setup lang="ts">
/**
 * Durable Object usage and a Cloudflare cost estimate for one class.
 *
 * The history endpoint returns per-slot window deltas; this component sums
 * them, draws the three useful series, and hands the totals to the pure
 * pricing helper in `utils/doUsage.ts`. KV row counts and duration are
 * estimates — the runtime says so — and incomplete windows are surfaced
 * instead of silently under-reporting.
 */
import { formatCount } from '~/utils/format'
import {
  billableRequestCount,
  DO_USAGE_PRICING,
  estimateDoUsageCost,
  summarizeDoUsage,
  type DoUsageSlot,
} from '~/utils/doUsage'

const props = defineProps<{
  /** stats URL including an optional `?workerId=` selector */
  path: string
  refreshKey?: string | null
}>()

const { t } = useI18n()
const period = ref('24h')
const url = computed(
  () => props.path + (props.path.includes('?') ? '&' : '?') + 'history=' + period.value
)
const { data, status, error, refresh } = useLazyAsyncData(
  () => 'do-usage-metrics:' + url.value,
  () => consoleApi<{ points: DoUsageSlot[]; intervalMs: number }>(url.value),
  { server: false, watch: [() => props.refreshKey] }
)
const points = computed(() => data.value?.points ?? [])
const sampled = computed(() => points.value.filter((p) => p.sampledAtMs !== null))
const totals = computed(() => summarizeDoUsage(points.value))
const cost = computed(() => estimateDoUsageCost(totals.value))
const estimatedRequests = computed(() => billableRequestCount(totals.value))
const totalRowsRead = computed(() => totals.value.rowsRead + totals.value.kvRowsReadEstimated)
const totalRowsWritten = computed(
  () => totals.value.rowsWritten + totals.value.kvRowsWrittenEstimated
)
const partial = computed(() => totals.value.partial || totals.value.incompleteWindows > 0)

const money = (value: number) =>
  value === 0
    ? '$0.00'
    : value < 0.01
      ? '$' + value.toFixed(6).replace(/0+$/, '').replace(/\.$/, '')
      : `$${value.toFixed(2)}`
const intervalLabel = computed(() => {
  const step = data.value?.intervalMs ?? 0
  return step >= 3_600_000 ? `${Math.round(step / 3_600_000)}h` : `${Math.round(step / 60_000)}m`
})

const seriesOf = (pick: (slot: DoUsageSlot) => number | null, label: string) => ({
  label,
  points: points.value.map((p) => ({ t: p.startMs, v: pick(p) })),
})
const valuesOf = (slot: DoUsageSlot) => slot.values ?? {}
const requests = computed(() => [
  seriesOf((p) => valuesOf(p).doRequestsHttp ?? null, 'HTTP'),
  seriesOf((p) => valuesOf(p).doRequestsRpc ?? null, 'RPC'),
  seriesOf((p) => valuesOf(p).doRequestsAlarm ?? null, 'Alarm'),
  seriesOf((p) => valuesOf(p).doRequestsWsUpgrade ?? null, 'WS upgrade'),
])
const rows = computed(() => [
  seriesOf(
    (p) => (valuesOf(p).doRowsRead ?? 0) + (valuesOf(p).doKvRowsReadEstimated ?? 0),
    'Rows read'
  ),
  seriesOf(
    (p) => (valuesOf(p).doRowsWritten ?? 0) + (valuesOf(p).doKvRowsWrittenEstimated ?? 0),
    'Rows written'
  ),
])
const active = computed(() => [
  seriesOf((p) => {
    const seconds = valuesOf(p).doActiveSeconds
    return typeof seconds === 'number' ? seconds * 0.125 : null
  }, 'Active GB-s'),
])
</script>

<template>
  <div class="do-usage" aria-label="Durable Object usage">
    <section class="card pnl">
      <header class="pnl-h">
        <h3 class="pnl-t">{{ t('doUsage.title') }}</h3>
        <div class="pnl-acts">
          <UiSelect v-model="period" :aria-label="t('doUsage.period')">
            <option value="1h">{{ t('doUsage.period1h') }}</option>
            <option value="24h">{{ t('doUsage.period24h') }}</option>
            <option value="7d">{{ t('doUsage.period7d') }}</option>
          </UiSelect>
          <UiButton size="sm" :disabled="status === 'pending'" @click="refresh()">{{
            t('common.refresh')
          }}</UiButton>
        </div>
      </header>
      <UiSkeleton
        v-if="!data && (status === 'pending' || status === 'idle')"
        :lines="3"
        :label="t('doUsage.loading')"
      />
      <p v-else-if="error" role="alert">{{ error.message }}</p>
      <p v-else-if="sampled.length === 0" class="pnl-empty">
        {{ t('doUsage.empty') }}
      </p>
      <template v-else>
        <div class="du-sum">
          <span
            ><b class="mono">{{ formatCount(estimatedRequests) }}</b>
            {{ t('doUsage.billableRequests') }}</span
          >
          <span
            ><b class="mono">{{ formatCount(totalRowsRead) }}</b> {{ t('doUsage.rowsRead') }}</span
          >
          <span
            ><b class="mono">{{ formatCount(totalRowsWritten) }}</b>
            {{ t('doUsage.rowsWritten') }}</span
          >
          <span
            ><b class="mono">{{ cost.durationGbSeconds.toFixed(3) }}</b>
            {{ t('doUsage.activeGbSeconds') }}</span
          >
        </div>
        <p class="du-note">
          {{ t('doUsage.windowNote', { interval: intervalLabel }) }}
          <template v-if="totals.kvRowsReadEstimated + totals.kvRowsWrittenEstimated > 0">
            {{
              t('doUsage.kvEstimate', {
                read: formatCount(totals.kvRowsReadEstimated),
                written: formatCount(totals.kvRowsWrittenEstimated),
              })
            }}
          </template>
        </p>
        <UiBanner v-if="partial" tone="warn" icon="warn">
          <div>{{ t('doUsage.incomplete') }}</div>
        </UiBanner>
      </template>
    </section>

    <template v-if="sampled.length">
      <section class="card pnl do-cost" aria-label="Estimated Durable Object cost">
        <header class="pnl-h">
          <h3 class="pnl-t">{{ t('doUsage.estimate') }}</h3>
          <span class="mono do-total">{{ money(cost.total) }}</span>
        </header>
        <div class="do-cost-rows">
          <div>
            <span>{{ t('doUsage.requestCost') }}</span>
            <b class="mono">{{ money(cost.requestCost) }}</b>
          </div>
          <div>
            <span>{{ t('doUsage.durationCost') }}</span>
            <b class="mono">{{ money(cost.durationCost) }}</b>
          </div>
          <div>
            <span>{{ t('doUsage.rowsReadCost') }}</span>
            <b class="mono">{{ money(cost.rowsReadCost) }}</b>
          </div>
          <div>
            <span>{{ t('doUsage.rowsWrittenCost') }}</span>
            <b class="mono">{{ money(cost.rowsWrittenCost) }}</b>
          </div>
        </div>
        <p class="du-note">
          {{
            t('doUsage.priceNote', {
              requests: formatCount(DO_USAGE_PRICING.freeRequests),
              duration: formatCount(DO_USAGE_PRICING.freeDurationGbSeconds),
              read: formatCount(DO_USAGE_PRICING.freeRowsRead),
              written: formatCount(DO_USAGE_PRICING.freeRowsWritten),
            })
          }}
        </p>
      </section>
      <MetricChart
        data-chart="do-requests"
        :title="t('doUsage.requestsChart')"
        :series="requests"
        :format="formatCount"
      />
      <MetricChart
        data-chart="do-rows"
        :title="t('doUsage.rowsChart')"
        :series="rows"
        :format="formatCount"
      />
      <MetricChart
        data-chart="do-active"
        :title="t('doUsage.activeChart')"
        :series="active"
        :format="formatCount"
      />
    </template>
  </div>
</template>

<style scoped>
.do-usage {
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
.do-total {
  font-size: 18px;
  font-weight: 600;
}
.do-cost-rows {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(180px, 1fr));
  gap: 6px 18px;
  margin: 8px 0 10px;
  font-size: 12.5px;
  color: var(--t2);
}
.do-cost-rows div {
  display: flex;
  justify-content: space-between;
  gap: 8px;
}
.do-cost-rows b {
  color: var(--t1);
  font-weight: 600;
}
</style>
