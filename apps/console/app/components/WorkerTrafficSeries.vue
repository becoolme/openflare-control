<script setup lang="ts">
import { formatDate, formatNumber, localTimeZoneName } from '~/utils/format'
const props = defineProps<{ cell: string; team: string; worker: string }>()
const { t } = useI18n()
const windowMs = ref(86_400_000)
const metric = ref<'traffic' | 'latency'>('traffic')
const url = computed(
  () =>
    '/api/v1/cells/' +
    encodeURIComponent(props.cell) +
    '/teams/' +
    encodeURIComponent(props.team) +
    '/workers/' +
    encodeURIComponent(props.worker) +
    '/usage/series?windowMs=' +
    windowMs.value +
    (metric.value === 'latency' ? '&metric=latency' : '')
)
interface Point {
  startMs: number
  requests: number
  errors: number
  responseBytes: number
  cronInvocations: number
  subrequests: Record<string, number>
  cpuMs: number | null
  coldStarts: number | null
}
interface LatencyPoint {
  startMs: number
  sampledAtMs: number | null
  count: number | null
  meanMs: number | null
  p50Ms: number | null
  p99Ms: number | null
  largestBoundMs: number | null
}
type Series =
  | { source: 'meter'; stepMs: number; points: Point[] }
  | { source: 'runtime'; sinceMs: number; untilMs: number; stepMs: number; points: LatencyPoint[] }
const { data, pending, error, refresh } = useLazyAsyncData(
  () => url.value,
  () => consoleApi<Series>(url.value)
)
const max = computed(() =>
  Math.max(1, ...(data.value?.source === 'meter' ? data.value.points.map((p) => p.requests) : []))
)
const hasLatency = computed(
  () => data.value?.source === 'runtime' && data.value.points.some((p) => p.count !== null)
)
const when = (ms: number) => formatDate(ms)
const duration = (ms: number) => formatNumber(ms, { maximumSignificantDigits: 8 }) + ' ms'
const bound = (value: number | null, p: LatencyPoint) =>
  value !== null
    ? '≤ ' + duration(value)
    : p.count && p.largestBoundMs !== null
      ? '> ' + duration(p.largestBoundMs)
      : '—'
const subrequests = (p: Point) => {
  const parts = Object.entries(p.subrequests ?? {})
    .filter(([, n]) => n > 0)
    .sort(([a], [b]) => a.localeCompare(b))
  return parts.length ? parts.map(([kind, n]) => kind + ' ' + formatCount(n)).join(' · ') : '—'
}
const logs = (since: number, until: number) => ({
  path: '/workers/' + encodeURIComponent(props.worker) + '/logs',
  query: { team: props.team, since, until },
})
</script>
<template>
  <section class="card pnl traffic-series">
    <header class="pnl-h"
      ><h3 class="pnl-t">{{ t('workerTraffic.title') }}</h3
      ><div class="pnl-acts"
        ><UiSelect v-model="metric" :aria-label="t('workerTraffic.metric')"
          ><option value="traffic">{{ t('workerTraffic.traffic') }}</option
          ><option value="latency">{{ t('workerTraffic.latency') }}</option></UiSelect
        ><label class="ts-win"
          >{{ t('workerTraffic.window') }}
          <UiSelect v-model.number="windowMs"
            ><option :value="3600000">{{ t('workerTraffic.window1h') }}</option
            ><option :value="86400000">{{ t('workerTraffic.window24h') }}</option
            ><option :value="604800000">{{ t('workerTraffic.window7d') }}</option></UiSelect
          ></label
        ><UiButton size="sm" :disabled="pending" @click="refresh()">{{
          t('common.refresh')
        }}</UiButton></div
      ></header
    >
    <p v-if="error" role="alert">{{ error.message }}</p>
    <UiSkeleton v-else-if="pending && !data" :lines="3" height="12px" />
    <template v-else-if="data?.source === 'runtime'">
      <p v-if="!hasLatency" class="pnl-empty">{{ t('workerTraffic.noLatency') }}</p>
      <div v-else class="time-points"
        ><table class="tbl">
          <caption>{{
            t('workerTraffic.latencyCaption', {
              minutes: data.stepMs / 60000,
              zone: localTimeZoneName(),
            })
          }}</caption>
          <thead
            ><tr
              ><th>{{ t('workerTraffic.start') }}</th
              ><th>{{ t('workerTraffic.durations') }}</th
              ><th>{{ t('workerTraffic.mean') }}</th
              ><th>P50</th><th>P99</th><th>{{ t('workerTraffic.logs') }}</th></tr
            ></thead
          >
          <tbody
            ><tr v-for="p in data.points" :key="p.startMs">
              <td>{{ when(p.startMs) }}</td><td>{{
                p.count === null ? t('workerTraffic.noSample') : formatCount(p.count)
              }}</td>
              <td>{{ p.meanMs === null ? '—' : duration(p.meanMs) }}</td><td>{{
                bound(p.p50Ms, p)
              }}</td
              ><td>{{ bound(p.p99Ms, p) }}</td>
              <td
                ><NuxtLink
                  v-if="p.count !== null"
                  :to="
                    logs(
                      Math.max(data.sinceMs, p.startMs),
                      Math.min(data.untilMs, p.startMs + data.stepMs - 1)
                    )
                  "
                  >{{ t('workerTraffic.viewLogs') }}</NuxtLink
                ></td
              >
            </tr></tbody
          ></table
        ></div
      >
    </template>
    <p v-else-if="!data?.points.length" class="pnl-empty">{{ t('workerTraffic.noMeter') }}</p>
    <div v-else-if="data?.source === 'meter'" class="time-points"
      ><table class="tbl"
        ><caption>{{
          t('workerTraffic.meterCaption', {
            minutes: data.stepMs / 60000,
            zone: localTimeZoneName(),
          })
        }}</caption>
        <thead
          ><tr
            ><th>{{ t('workerTraffic.start') }}</th
            ><th>{{ t('workerTraffic.requests') }}</th
            ><th>{{ t('workerTraffic.errors') }}</th
            ><th>{{ t('workerTraffic.egress') }}</th
            ><th>{{ t('workerTraffic.subrequests') }}</th
            ><th>{{ t('workerTraffic.cron') }}</th
            ><th>{{ t('workerTraffic.cpu') }}</th
            ><th>{{ t('workerTraffic.coldStarts') }}</th
            ><th>{{ t('workerTraffic.logs') }}</th></tr
          ></thead
        >
        <tbody
          ><tr v-for="p in data.points" :key="p.startMs"
            ><td>{{ formatDate(p.startMs) }}</td
            ><td
              ><meter
                :value="p.requests"
                :max="max"
                :aria-label="t('workerTraffic.requests')"
              ></meter>
              <UiNum :value="p.requests" /></td
            ><td><UiNum :value="p.errors" /></td
            ><td><UiNum :value="p.responseBytes" kind="bytes" /></td><td>{{ subrequests(p) }}</td
            ><td><UiNum :value="p.cronInvocations" /></td
            ><td>{{ p.cpuMs === null ? '—' : duration(p.cpuMs) }}</td
            ><td>{{ p.coldStarts === null ? '—' : formatCount(p.coldStarts) }}</td
            ><td
              ><NuxtLink :to="logs(p.startMs, p.startMs + data.stepMs - 1)">{{
                t('workerTraffic.viewLogs')
              }}</NuxtLink></td
            ></tr
          ></tbody
        >
      </table></div
    >
  </section>
</template>
<style scoped>
.ts-win {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  color: var(--t2);
  font-size: 12.5px;
}
.time-points {
  max-height: 22rem;
  overflow: auto;
}
.time-points caption {
  text-align: left;
  padding: 0 0 8px;
  color: var(--t2);
  font-size: 12.5px;
}
.tbl meter {
  width: 80px;
  margin-right: 8px;
  vertical-align: middle;
}
</style>
