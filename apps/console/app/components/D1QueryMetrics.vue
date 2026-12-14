<script setup lang="ts">
/**
 * D1 query metrics: per-interval read/write counts, rows read/written and
 * latency percentiles from the runtime's per-statement counters (see the
 * plane's `?queryHistory=` series). Counts are window deltas summed per
 * slot — never cumulative, never negative across a runtime restart.
 * Latency is the bucket's upper bound: the exact value inside a bucket is
 * unknown, and a quantile beyond the last finite bucket renders as
 * unavailable rather than an understated guess.
 */
import { formatCount, formatDuration } from '~/utils/format'

interface QuerySlot {
  startMs: number
  sampledAtMs: number | null
  reads: number | null
  writes: number | null
  rowsRead: number | null
  rowsWritten: number | null
  errors: Record<'constraint' | 'syntax' | 'timeout' | 'busy' | 'other', number> | null
  latencyCount: number | null
  meanMs: number | null
  p50Ms: number | null
  p99Ms: number | null
  largestBoundMs: number | null
}

const props = defineProps<{
  /** stats path of the database (`…/d1/databases/:id/stats`) */
  path: string
  refreshKey?: string | null
}>()

const period = ref('24h')
const { data, status, error, refresh } = useLazyAsyncData(
  () => 'd1-query-metrics:' + props.path + ':' + period.value,
  () =>
    consoleApi<{ points: QuerySlot[]; stepMs: number }>(
      props.path + (props.path.includes('?') ? '&' : '?') + 'queryHistory=' + period.value
    ),
  { server: false, watch: [() => props.refreshKey] }
)
const points = computed(() => data.value?.points ?? [])
const sampled = computed(() => points.value.filter((p) => p.sampledAtMs !== null))

/** Window totals over the visible slots; slots partition the window, so the
 * sums are exact for the period (boundary slots may pull in minutes just
 * outside it — the chart x axis is honest about which). */
const totals = computed(() => {
  const acc = { reads: 0, writes: 0, rowsRead: 0, rowsWritten: 0, errors: 0 }
  for (const p of sampled.value) {
    acc.reads += p.reads ?? 0
    acc.writes += p.writes ?? 0
    acc.rowsRead += p.rowsRead ?? 0
    acc.rowsWritten += p.rowsWritten ?? 0
    if (p.errors) acc.errors += Object.values(p.errors).reduce((a, b) => a + b, 0)
  }
  return acc
})
/** Error-class breakdown over the window, non-zero classes only. */
const errorBreakdown = computed(() => {
  const acc: Record<string, number> = {}
  for (const p of sampled.value) {
    if (!p.errors) continue
    for (const [cls, n] of Object.entries(p.errors)) acc[cls] = (acc[cls] ?? 0) + n
  }
  return Object.entries(acc).filter(([, n]) => n > 0)
})

const seriesOf = (pick: (p: QuerySlot) => number | null, label: string) => ({
  label,
  points: points.value.map((p) => ({ t: p.startMs, v: pick(p) })),
})
const queries = computed(() => [
  seriesOf((p) => p.reads, 'reads'),
  seriesOf((p) => p.writes, 'writes'),
])
const rows = computed(() => [
  seriesOf((p) => p.rowsRead, 'rows read'),
  seriesOf((p) => p.rowsWritten, 'rows written'),
])
const latency = computed(() => [seriesOf((p) => p.p50Ms, 'p50'), seriesOf((p) => p.p99Ms, 'p99')])
const intervalLabel = computed(() => {
  const step = data.value?.stepMs ?? 0
  return step >= 3_600_000 ? `${Math.round(step / 3_600_000)}h` : `${Math.round(step / 60_000)}m`
})
</script>

<template>
  <div class="dq" aria-label="Query metrics">
    <section class="card pnl">
      <header class="pnl-h">
        <h3 class="pnl-t">Queries</h3>
        <div class="pnl-acts">
          <UiSelect v-model="period" aria-label="Query metrics period">
            <option value="1h">Last hour</option><option value="24h">Last 24 hours</option
            ><option value="7d">Last 7 days</option>
          </UiSelect>
          <UiButton size="sm" :disabled="status === 'pending'" @click="refresh()">Refresh</UiButton>
        </div>
      </header>
      <UiSkeleton
        v-if="!data && (status === 'pending' || status === 'idle')"
        :lines="3"
        label="Loading query metrics…"
      />
      <p v-else-if="error" role="alert">{{ error.message }}</p>
      <p v-else-if="sampled.length === 0" class="pnl-empty">
        No query counters in this period — the runtime reports them every collection interval once
        it is new enough to count queries.
      </p>
      <template v-else>
        <div class="dq-sum">
          <span
            ><b class="mono">{{ formatCount(totals.reads) }}</b> reads</span
          >
          <span
            ><b class="mono">{{ formatCount(totals.writes) }}</b> writes</span
          >
          <span
            ><b class="mono">{{ formatCount(totals.rowsRead) }}</b> rows read</span
          >
          <span
            ><b class="mono">{{ formatCount(totals.rowsWritten) }}</b> rows written</span
          >
          <span :style="totals.errors ? 'color: var(--err)' : ''"
            ><b class="mono">{{ formatCount(totals.errors) }}</b> errors<template
              v-if="errorBreakdown.length"
            >
              ({{
                errorBreakdown.map(([cls, n]) => `${formatCount(n)} ${cls}`).join(', ')
              }})</template
            ></span
          >
        </div>
        <p class="dq-note">
          counts are statements executed per {{ intervalLabel }} interval; latency is the bucket
          upper bound of completed statements
        </p>
      </template>
    </section>
    <template v-if="sampled.length">
      <MetricChart
        data-chart="queries"
        title="Queries per interval"
        :series="queries"
        :format="formatCount"
      />
      <MetricChart
        data-chart="rows"
        title="Rows per interval"
        :series="rows"
        :format="formatCount"
      />
      <MetricChart
        data-chart="latency"
        title="Query latency"
        :series="latency"
        :format="formatDuration"
      />
    </template>
  </div>
</template>

<style scoped>
.dq {
  display: grid;
  gap: 12px;
  min-width: 0;
}
.dq-sum {
  display: flex;
  flex-wrap: wrap;
  gap: 6px 18px;
  font-size: 12.5px;
  color: var(--t2);
  margin-bottom: 4px;
}
.dq-sum b {
  font-weight: 600;
  color: var(--t1);
}
.dq-note {
  font-size: 11.5px;
  color: var(--t3);
  margin: 0;
}
</style>
