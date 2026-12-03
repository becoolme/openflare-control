<script setup lang="ts">
const metrics = {
  d1: {
    sizeBytes: 'Size (bytes)',
    tableCount: 'Tables',
    indexCount: 'Indexes',
    pageCount: 'Pages',
    pageSize: 'Page size (bytes)',
  },
  queue: {
    backlog: 'Backlog',
    backlogBytes: 'Backlog (bytes)',
    visible: 'Visible',
    inFlight: 'In flight',
    delayed: 'Delayed',
    deadLetterDepth: 'Dead letters',
    oldestMessageAgeMs: 'Oldest message age (ms)',
  },
  r2: { objects: 'Objects', sizeBytes: 'Size (bytes)' },
  do: { instances: 'Instances', storageBytes: 'Storage (bytes)' },
  workflow: { instances: 'Instances', storageBytes: 'Storage (bytes)' },
}
interface Point {
  startMs: number
  sampledAtMs: number | null
  values: Record<string, number | null> | null
  partial: boolean | null
}
const props = defineProps<{
  kind: keyof typeof metrics
  path: string
  refreshKey?: string | null
}>()
const period = ref('24h')
const options = computed(() => Object.entries(metrics[props.kind]))
const selected = ref(options.value[0]![0])
const { data, status, error, refresh } = useLazyAsyncData(
  () => 'resource-history:' + props.path + ':' + period.value,
  () =>
    consoleApi<{ points: Point[] }>(
      props.path + (props.path.includes('?') ? '&' : '?') + 'history=' + period.value
    ),
  { server: false, watch: [() => props.refreshKey] }
)
const points = computed(() => data.value?.points ?? [])
const latest = computed(() =>
  points.value
    .slice()
    .reverse()
    .find((p) => p.sampledAtMs !== null)
)
const value = (p: Point) => p.values?.[selected.value] ?? null
const maximum = computed(() => Math.max(1, ...points.value.map((p) => value(p) ?? 0)))
const utc = (ms: number) => new Date(ms).toISOString().slice(0, 19).replace('T', ' ')
const label = (p: Point) =>
  p.values === null
    ? 'No sample'
    : value(p) === null
      ? 'Unavailable'
      : value(p)!.toLocaleString() + (p.partial ? ' · partial' : '')
</script>

<template>
  <section class="card pnl history" aria-label="Resource history">
    <header class="pnl-h">
      <h3 class="pnl-t">Resource history</h3>
      <div class="pnl-acts">
        <UiSelect v-model="selected" aria-label="History metric">
          <option v-for="[key, title] in options" :key="key" :value="key">{{ title }}</option>
        </UiSelect>
        <UiSelect v-model="period" aria-label="History period">
          <option value="1h">Last hour</option
          ><option value="24h">Last 24 hours</option
          ><option value="7d">Last 7 days</option>
        </UiSelect>
        <UiButton size="sm" :disabled="status === 'pending'" @click="refresh()">Refresh</UiButton>
      </div>
    </header>
    <UiSkeleton
      v-if="!data && (status === 'pending' || status === 'idle')"
      :lines="3"
      label="Loading history…"
    />
    <p v-else-if="error" role="alert">{{ error.message }}</p>
    <p v-else-if="!latest" class="pnl-empty">No samples in this period</p>
    <template v-else>
      <p class="pnl-note">Last sample · {{ utc(latest.sampledAtMs!) }} UTC · {{ label(latest) }}</p>
      <div class="rh-bars" aria-hidden="true">
        <span
          v-for="p in points"
          :key="p.startMs"
          :class="{ 'rh-missing': value(p) === null }"
          :style="{ height: Math.max(3, (100 * (value(p) ?? 0)) / maximum) + '%' }"
          :title="utc(p.startMs) + ' UTC · ' + label(p)"
        />
      </div>
      <details class="rh-samples"
        ><summary>Samples</summary>
        <table class="tbl"
          ><thead
            ><tr
              ><th>Interval start (UTC)</th><th>Observed (UTC)</th
              ><th>{{ options.find(([key]) => key === selected)?.[1] }}</th></tr
            ></thead
          >
          <tbody
            ><tr v-for="p in points.slice().reverse()" :key="p.startMs"
              ><td>{{ utc(p.startMs) }}</td
              ><td>{{ p.sampledAtMs === null ? '—' : utc(p.sampledAtMs) }}</td
              ><td>{{ label(p) }}</td></tr
            ></tbody
          >
        </table>
      </details>
    </template>
  </section>
</template>

<style scoped>
.history {
  min-width: 0;
}
.rh-samples > summary {
  margin-bottom: 10px;
  font-size: 12.5px;
}
.rh-bars {
  display: flex;
  align-items: end;
  gap: 3px;
  height: 54px;
}
.rh-bars span {
  flex: 1;
  border-radius: 2px 2px 0 0;
  background: var(--accent);
  min-height: 2px;
}
.rh-bars .rh-missing {
  background: transparent;
  border-top: 1px dashed var(--t3);
}
</style>
