<script setup lang="ts">
/** Per-hostname traffic analytics. Counting happens in the cell runtime; this
 * page reads the plane's rolled-up view for the worker's routed hostnames. */
import { paramText } from '~/utils/routeParam'
import type { TrafficAnalytics } from '~/types/generated/plane-openapi.v1'
import {
  DEFAULT_METRIC_RANGE,
  METRIC_RANGES,
  metricRangeLabel,
  type MetricRange,
} from '~/utils/metricRanges'
import { formatBytes, formatCount, exactBytes, exactCount } from '~/utils/format'
import { useI18n } from '~/composables/useI18n'

definePageMeta({
  nav: 'Workers',
  crumbs: (r) => [
    { label: 'workers', to: '/workers' },
    {
      label: paramText(r.params.name), dynamic: true,
      to: `/workers/${encodeURIComponent(String(r.params.name))}?team=${encodeURIComponent(String(r.query.team ?? ''))}`,
    },
    { label: 'analytics' },
  ],
})

const { t } = useI18n()
const route = useRoute()
const name = computed(() => String((route.params as { name?: string }).name))
const { detail } = useWorkerDetail(name)
const worker = computed(() => detail.value?.worker ?? null)
const hostnames = computed(() =>
  (detail.value?.hostnames ?? [])
    .filter((h) => h.routeEnabled !== false && h.status === 'VERIFIED')
    .map((h) => h.hostname)
)

const hostname = ref('')
const range = ref<MetricRange['key']>(DEFAULT_METRIC_RANGE)
/** The selection `data` was loaded for; shown until the new load lands. */
const loadedHostname = ref('')
const loadedRange = ref<MetricRange['key']>(DEFAULT_METRIC_RANGE)
const data = ref<TrafficAnalytics | null>(null)
const pending = ref(false)
const error = ref<string | null>(null)
let seq = 0

const granularity = computed<'minute' | 'hour' | 'day'>(() =>
  range.value === '1h' ? 'minute' : range.value === '24h' ? 'hour' : 'day'
)

watch(
  hostnames,
  (list) => {
    if (!hostname.value || !list.includes(hostname.value)) hostname.value = list[0] ?? ''
  },
  { immediate: true }
)

async function load() {
  const team = worker.value?.teamId
  if (!team || !hostname.value) return
  const mine = ++seq
  pending.value = true
  error.value = null
  const preset = METRIC_RANGES.find((r) => r.key === range.value) ?? METRIC_RANGES[1]!
  const to = Date.now()
  const params = new URLSearchParams({
    hostname: hostname.value,
    from: String(to - preset.ms),
    to: String(to),
    granularity: granularity.value,
    top: '10',
  })
  const requestedHostname = hostname.value
  const requestedRange = range.value
  try {
    const result = await consoleApi<TrafficAnalytics>(
      `/api/v1/teams/${encodeURIComponent(team)}/analytics?${params.toString()}`
    )
    if (mine === seq) {
      data.value = result
      loadedHostname.value = requestedHostname
      loadedRange.value = requestedRange
    }
  } catch (e) {
    if (mine === seq) error.value = e instanceof Error ? e.message : String(e)
  } finally {
    if (mine === seq) pending.value = false
  }
}

watch([hostname, range, () => worker.value?.teamId], () => void load())
onMounted(() => void load())

const requestSeries = computed(() => [
  {
    label: t('overview.requests'),
    points: (data.value?.points ?? []).map((p) => ({ t: p.t, v: p.requests })),
  },
])
const bytesSeries = computed(() => [
  {
    label: t('worker.analytics.seriesOut'),
    points: (data.value?.points ?? []).map((p) => ({ t: p.t, v: p.bytesOut })),
  },
  {
    label: t('worker.analytics.seriesIn'),
    points: (data.value?.points ?? []).map((p) => ({ t: p.t, v: p.bytesIn })),
    dashed: true,
  },
])
const visitorSeries = computed(() => [
  {
    label: t('worker.analytics.seriesVisitors'),
    points: (data.value?.points ?? []).map((p) => ({ t: p.t, v: p.visitors })),
  },
])
const errorRequests = computed(() => data.value?.totals.requestsByStatus['5xx'] ?? 0)
/** A reload is running while the previous selection's data stays on screen. */
const updating = computed(() => pending.value && !!data.value)
const rangeLabel = computed(
  () => (loadedRange.value ? metricRangeLabel(loadedRange.value) : '')
)
</script>

<template>
  <div style="display: flex; flex-direction: column; gap: 16px" :aria-busy="pending || undefined">
    <div class="pnl-acts" style="display: flex; justify-content: flex-end; flex-wrap: wrap">
      <UiSelect v-model="hostname" :disabled="pending" :aria-label="t('worker.analytics.hostnameAria')">
        <option v-for="host in hostnames" :key="host" :value="host">{{ host }}</option>
      </UiSelect>
      <UiSelect v-model="range" :disabled="pending" :aria-label="t('worker.analytics.rangeAria')">
        <option v-for="r in METRIC_RANGES" :key="r.key" :value="r.key">{{ metricRangeLabel(r.key) }}</option>
      </UiSelect>
    </div>

    <section v-if="hostnames.length === 0" class="card pnl-empty" data-empty>
      {{ t('worker.analytics.emptyNoHostname') }}
    </section>
    <section v-else-if="error" class="card" style="padding: 16px 18px; color: var(--err)" role="alert">
      {{ error }} <UiButton variant="secondary" size="sm" style="margin-left: 10px" :disabled="pending" @click="load()">{{ t('common.retry') }}</UiButton>
    </section>
    <UiSkeletonPage v-else-if="pending && !data" :label="t('worker.analytics.loading')" />

    <template v-else-if="data">
      <div class="ta-meta">
        <span class="muted" style="font-size: 12.5px">{{
          t('worker.analytics.lastRange', { hostname: loadedHostname, range: rangeLabel })
        }}</span>
        <UiBadge v-if="updating" tone="neu">{{ t('worker.analytics.updating') }}</UiBadge>
        <UiBadge v-if="data.approximate" tone="warn">{{ t('worker.analytics.approximate') }}</UiBadge>
      </div>

      <div class="ta-cards">
        <div class="card ta-stat">
          <span class="muted">{{ t('overview.requests') }}</span>
          <strong :title="exactCount(data.totals.requests)">{{ formatCount(data.totals.requests) }}</strong>
        </div>
        <div class="card ta-stat">
          <span class="muted">{{ t('worker.analytics.visitors') }}</span>
          <strong :title="exactCount(data.totals.visitors)">{{ formatCount(data.totals.visitors) }}</strong>
          <small class="muted">{{ t('worker.analytics.perDay') }}</small>
        </div>
        <div class="card ta-stat">
          <span class="muted">{{ t('worker.analytics.bandwidthOut') }}</span>
          <strong :title="exactBytes(data.totals.bytesOut)">{{ formatBytes(data.totals.bytesOut) }}</strong>
        </div>
        <div class="card ta-stat">
          <span class="muted">5xx</span>
          <strong :title="exactCount(errorRequests)">{{ formatCount(errorRequests) }}</strong>
        </div>
      </div>

      <div class="mc-grid-wrap">
        <MetricChart data-chart="requests" :title="t('overview.requests')" :series="requestSeries" :format="formatCount" />
        <MetricChart data-chart="bandwidth" :title="t('worker.analytics.bytes')" :series="bytesSeries" :format="formatBytes" />
        <MetricChart data-chart="visitors" :title="t('worker.analytics.visitors')" :series="visitorSeries" :format="formatCount" />
      </div>

      <div class="ta-grid">
        <section class="card" style="padding: 14px 16px">
          <div class="ta-head">
            <h2>{{ t('worker.analytics.topPaths') }}</h2>
            <TopPathsSwitch
              v-if="worker?.projectName"
              :team="worker.teamId"
              :project="worker.projectName"
              :aria-label="t('topPaths.switchAria', { project: worker.projectName })"
              @changed="load()"
            />
            <UiBadge v-else tone="neu">{{ t('overview.off') }}</UiBadge>
          </div>
          <p v-if="!data.topPathsEnabled" class="muted" style="font-size: 12.5px; margin: 0" data-top-paths-off>
            {{
              worker?.projectName
                ? t('worker.analytics.topPathsOffBody', { project: worker.projectName })
                : t('worker.analytics.topPathsNoProject')
            }}
          </p>
          <table v-else-if="data.topPaths.length" class="tbl">
            <tbody>
              <tr v-for="row in data.topPaths" :key="row.path">
                <td class="mono" style="font-size: 12px">{{ row.path }}</td>
                <td style="text-align: right">{{ formatCount(row.requests) }}</td>
                <td style="text-align: right" class="muted">{{ formatBytes(row.bytesOut) }}</td>
              </tr>
            </tbody>
          </table>
          <p v-else class="muted" style="font-size: 12.5px; margin: 0">{{ t('worker.analytics.noPathData') }}</p>
        </section>

        <section class="card" style="padding: 14px 16px">
          <div class="ta-head"><h2>{{ t('worker.analytics.countries') }}</h2></div>
          <table v-if="data.topCountries.length" class="tbl">
            <tbody>
              <tr v-for="row in data.topCountries" :key="row.country">
                <td class="mono">{{ row.country }}</td>
                <td style="text-align: right">{{ formatCount(row.requests) }}</td>
              </tr>
            </tbody>
          </table>
          <p v-else class="muted" style="font-size: 12.5px; margin: 0">{{ t('worker.analytics.noGeoData') }}</p>
        </section>
      </div>

      <section class="card" style="padding: 14px 16px">
        <div class="ta-head"><h2>{{ t('worker.analytics.statusAndMethods') }}</h2></div>
        <div class="ta-chips">
          <span
            v-for="(count, cls) in data.totals.requestsByStatus"
            :key="cls"
            class="ta-chip mono"
            :class="{ bad: Number(cls.slice(0, 1)) >= 4 && count > 0 }"
          >
            {{ cls }} {{ formatCount(count) }}
          </span>
          <span
            v-for="(count, method) in data.totals.requestsByMethod"
            :key="method"
            class="ta-chip mono"
            :class="{ off: count === 0 }"
          >
            {{ method }} {{ formatCount(count) }}
          </span>
        </div>
      </section>
    </template>
  </div>
</template>

<style scoped>
.ta-meta {
  display: flex;
  align-items: center;
  gap: 8px;
}
.ta-cards {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(150px, 1fr));
  gap: 12px;
}
.ta-stat {
  display: flex;
  flex-direction: column;
  gap: 4px;
  padding: 14px 16px;
}
.ta-stat strong {
  font-size: 22px;
  font-variant-numeric: tabular-nums;
}
.ta-stat small {
  font-size: 11.5px;
}
.ta-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(280px, 1fr));
  align-items: start;
  gap: 12px;
}
.ta-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  margin-bottom: 8px;
}
.ta-head h2 {
  margin: 0;
  font-size: 13px;
  font-weight: 600;
}
.ta-chips {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}
.ta-chip {
  border: 1px solid var(--b1);
  border-radius: 999px;
  padding: 2px 8px;
  font-size: 11.5px;
}
.ta-chip.bad {
  color: var(--err);
  border-color: var(--err);
}
.ta-chip.off {
  opacity: 0.45;
}
</style>
