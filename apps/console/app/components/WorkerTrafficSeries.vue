<script setup lang="ts">
const props = defineProps<{ cell: string; team: string; worker: string }>()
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
const { data, pending, error, refresh } = await useAsyncData(
  () => url.value,
  () => consoleApi<Series>(url.value)
)
const max = computed(() =>
  Math.max(1, ...(data.value?.source === 'meter' ? data.value.points.map((p) => p.requests) : []))
)
const hasLatency = computed(
  () => data.value?.source === 'runtime' && data.value.points.some((p) => p.count !== null)
)
const utc = (ms: number) => new Date(ms).toISOString().slice(0, 16).replace('T', ' ')
const duration = (ms: number) =>
  ms.toLocaleString(undefined, { maximumSignificantDigits: 8 }) + ' ms'
const bound = (value: number | null, p: LatencyPoint) =>
  value !== null
    ? '≤ ' + duration(value)
    : p.count && p.largestBoundMs !== null
      ? '> ' + duration(p.largestBoundMs)
      : '—'
const logs = (since: number, until: number) => ({
  path: '/workers/' + encodeURIComponent(props.worker) + '/logs',
  query: { team: props.team, since, until },
})
</script>
<template>
  <section class="card traffic-series">
    <header
      ><strong>Worker metrics</strong
      ><select aria-label="Worker metric" v-model="metric"
        ><option value="traffic">Traffic</option
        ><option value="latency">Request latency</option></select
      ><label
        >Window
        <select v-model.number="windowMs"
          ><option :value="3600000">1 hour</option
          ><option :value="86400000">24 hours</option
          ><option :value="604800000">7 days</option></select
        ></label
      ><UiButton size="sm" :disabled="pending" @click="refresh()">Refresh</UiButton></header
    >
    <p v-if="error" role="alert">{{ error.message }}</p><p v-else-if="pending && !data">Loading…</p>
    <template v-else-if="data?.source === 'runtime'">
      <p v-if="!hasLatency">No latency samples in this window</p>
      <div v-else class="time-points"
        ><table class="tbl">
          <caption>Request wall time · {{ data.stepMs / 60000 }} minutes · UTC</caption>
          <thead
            ><tr
              ><th>Start</th><th>Durations</th><th>Mean</th><th>P50</th><th>P99</th
              ><th>Logs</th></tr
            ></thead
          >
          <tbody
            ><tr v-for="p in data.points" :key="p.startMs">
              <td>{{ utc(p.startMs) }}</td><td>{{
                p.count === null ? 'No sample' : formatCount(p.count)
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
                  >View logs</NuxtLink
                ></td
              >
            </tr></tbody
          ></table
        ></div
      >
    </template>
    <p v-else-if="!data?.points.length">No reported meter windows</p>
    <div v-else-if="data?.source === 'meter'" class="time-points"
      ><table class="tbl"
        ><caption>Reported intervals · {{ data.stepMs / 60000 }} minutes · UTC</caption>
        <thead
          ><tr
            ><th>Start</th><th>Requests</th><th>Errors</th><th>Egress</th><th>Cron</th
            ><th>Logs</th></tr
          ></thead
        >
        <tbody
          ><tr v-for="p in data.points" :key="p.startMs"
            ><td>{{ new Date(p.startMs).toISOString().slice(0, 16).replace('T', ' ') }}</td
            ><td
              ><meter :value="p.requests" :max="max" aria-label="Requests"></meter>
              <UiNum :value="p.requests" /></td
            ><td><UiNum :value="p.errors" /></td
            ><td><UiNum :value="p.responseBytes" kind="bytes" /></td
            ><td><UiNum :value="p.cronInvocations" /></td
            ><td
              ><NuxtLink :to="logs(p.startMs, p.startMs + data.stepMs - 1)">View logs</NuxtLink></td
            ></tr
          ></tbody
        >
      </table></div
    >
  </section>
</template>
<style scoped>
.traffic-series {
  padding: 16px;
}
.traffic-series header {
  display: flex;
  align-items: center;
  gap: 8px;
}
.traffic-series strong {
  margin-right: auto;
}
.time-points {
  max-height: 22rem;
  overflow: auto;
}
.time-points caption {
  text-align: left;
  padding: 8px 0;
  color: var(--t2);
}
</style>
