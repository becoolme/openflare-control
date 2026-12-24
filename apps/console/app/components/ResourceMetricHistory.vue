<script setup lang="ts">
import { useId } from 'vue'
import { useI18n } from '~/composables/useI18n'
import {
  formatBytes,
  formatCount,
  formatDate,
  formatDuration,
  localTimeZoneName,
} from '~/utils/format'

const metrics = {
  d1: ['sizeBytes', 'tableCount', 'indexCount', 'pageCount', 'pageSize'],
  queue: [
    'backlog',
    'backlogBytes',
    'visible',
    'inFlight',
    'delayed',
    'deadLetterDepth',
    'oldestMessageAgeMs',
  ],
  r2: ['objects', 'sizeBytes'],
  do: ['storageBytes', 'instances'],
  workflow: ['instances', 'storageBytes'],
} as const
const metricLabelKeys = {
  sizeBytes: 'resourceHistory.metric.size',
  tableCount: 'resourceHistory.metric.tables',
  indexCount: 'resourceHistory.metric.indexes',
  pageCount: 'resourceHistory.metric.pages',
  pageSize: 'resourceHistory.metric.pageSize',
  backlog: 'resourceHistory.metric.backlog',
  backlogBytes: 'resourceHistory.metric.backlogSize',
  visible: 'resourceHistory.metric.visible',
  inFlight: 'resourceHistory.metric.inFlight',
  delayed: 'resourceHistory.metric.delayed',
  deadLetterDepth: 'resourceHistory.metric.deadLetters',
  oldestMessageAgeMs: 'resourceHistory.metric.oldestMessageAge',
  objects: 'resourceHistory.metric.objects',
  storageBytes: 'resourceHistory.metric.storage',
  instances: 'resourceHistory.metric.instances',
} as const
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
const { t } = useI18n()
const period = ref('24h')
const options = computed(() =>
  metrics[props.kind].map(
    (key) => [key, t(metricLabelKeys[key as keyof typeof metricLabelKeys])] as const
  )
)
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
const kindOf = (key: string) =>
  /bytes$/i.test(key) || key === 'pageSize' ? 'bytes' : /Ms$/.test(key) ? 'duration' : 'count'
const fmt = (v: number) => {
  const k = kindOf(selected.value)
  return k === 'bytes' ? formatBytes(v) : k === 'duration' ? formatDuration(v) : formatCount(v)
}
const when = (ms: number) => formatDate(ms)
const tick = (ms: number) =>
  formatDate(
    ms,
    period.value === '7d'
      ? { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }
      : { hour: '2-digit', minute: '2-digit' }
  )
const label = (p: Point) =>
  p.values === null
    ? t('resourceHistory.noSample')
    : value(p) === null
      ? t('resourceHistory.unavailable')
      : p.partial
        ? t('resourceHistory.partialValue', { value: fmt(value(p)!) })
        : fmt(value(p)!)

/* ---- chart geometry: plain SVG, stretched horizontally (non-scaling strokes) ---- */
const W = 600
const H = 120
const PAD_T = 6
const PAD_B = 2
/** A rounded ceiling (1, 2, 2.5, 5 × 10^n) so the top gridline has a clean label. */
function niceCeil(v: number): number {
  if (v <= 0) return 1
  const exp = Math.pow(10, Math.floor(Math.log10(v)))
  for (const m of [1, 2, 2.5, 5, 10]) if (m * exp >= v) return m * exp
  return 10 * exp
}
const top = computed(() => niceCeil(Math.max(0, ...points.value.map((p) => value(p) ?? 0)) * 1.15))
const domain = computed(() => {
  const first = points.value[0]?.startMs ?? 0
  const last = points.value.at(-1)?.startMs ?? first
  // A single bucket gets a span of one step either side so it sits mid-chart.
  if (last <= first) return { t0: first - 60_000, span: 120_000 }
  return { t0: first, span: last - first }
})
const t0 = computed(() => domain.value.t0)
const span = computed(() => domain.value.span)
const x = (t: number) => ((t - t0.value) / span.value) * W
const y = (v: number) => PAD_T + (1 - Math.min(v, top.value) / top.value) * (H - PAD_T - PAD_B)
const r1 = (n: number) => Math.round(n * 10) / 10
/** Runs of consecutive sampled points; gaps break the line and are never drawn as zero. */
const runs = computed(() => {
  const out: Point[][] = []
  let run: Point[] = []
  for (const p of points.value) {
    if (value(p) === null) {
      if (run.length) out.push(run)
      run = []
    } else run.push(p)
  }
  if (run.length) out.push(run)
  return out
})
const linePath = computed(() =>
  runs.value
    .filter((r) => r.length > 1)
    .map((r) =>
      r.map((p, i) => `${i ? 'L' : 'M'}${r1(x(p.startMs))} ${r1(y(value(p)!))}`).join(' ')
    )
    .join(' ')
)
const areaPath = computed(() =>
  runs.value
    .filter((r) => r.length > 1)
    .map(
      (r) =>
        r.map((p, i) => `${i ? 'L' : 'M'}${r1(x(p.startMs))} ${r1(y(value(p)!))}`).join(' ') +
        ` L${r1(x(r.at(-1)!.startMs))} ${H} L${r1(x(r[0]!.startMs))} ${H} Z`
    )
    .join(' ')
)
const dots = computed(() => runs.value.filter((r) => r.length === 1).map((r) => r[0]!))

/* hover / keyboard inspection: nearest interval */
const plot = ref<HTMLElement | null>(null)
const hover = ref<number | null>(null)
const keyboardInspect = ref(false)
const readoutId = `rh-values-${useId()}`
const instructionsId = `${readoutId}-instructions`
function onMove(e: PointerEvent) {
  keyboardInspect.value = false
  const el = plot.value
  if (!el || points.value.length === 0) return
  const box = el.getBoundingClientRect()
  if (box.width <= 0) return
  const t = t0.value + ((e.clientX - box.left) / box.width) * span.value
  let best = 0
  for (let i = 1; i < points.value.length; i++)
    if (Math.abs(points.value[i]!.startMs - t) < Math.abs(points.value[best]!.startMs - t)) best = i
  hover.value = best
}
function onLeave() {
  keyboardInspect.value = false
  hover.value = null
}
function onKeydown(event: KeyboardEvent) {
  const count = points.value.length
  if (!count) return
  if (event.key === 'Escape') {
    if (hover.value !== null) {
      event.preventDefault()
      event.stopPropagation()
      keyboardInspect.value = false
      hover.value = null
    }
    return
  }
  const from = hover.value === null ? null : Math.min(hover.value, count - 1)
  let next: number | null = null
  if (event.key === 'ArrowLeft') next = from === null ? count - 1 : Math.max(0, from - 1)
  else if (event.key === 'ArrowRight') next = from === null ? 0 : Math.min(count - 1, from + 1)
  else if (event.key === 'Home') next = 0
  else if (event.key === 'End') next = count - 1
  if (next === null) return
  event.preventDefault()
  keyboardInspect.value = true
  hover.value = next
}
const hovered = computed(() => (hover.value === null ? null : (points.value[hover.value] ?? null)))
const pct = (t: number) => (100 * x(t)) / W + '%'
const readout = computed(() => {
  const current = hover.value === null || !keyboardInspect.value ? null : hovered.value
  if (!current) return ''
  return t('resourceHistory.keyboardReadout', {
    time: when(current.startMs),
    value: label(current),
  })
})
</script>

<template>
  <section class="card pnl history" :aria-label="t('resourceHistory.aria')">
    <header class="pnl-h">
      <h3 class="pnl-t">{{ t('resourceHistory.title') }}</h3>
      <div class="pnl-acts">
        <UiSelect v-model="selected" :aria-label="t('resourceHistory.metricAria')">
          <option v-for="[key, title] in options" :key="key" :value="key">{{ title }}</option>
        </UiSelect>
        <UiSelect v-model="period" :aria-label="t('resourceHistory.periodAria')">
          <option value="1h">{{ t('resourceHistory.period.1h') }}</option><option value="24h">{{
            t('resourceHistory.period.24h')
          }}</option
          ><option value="7d">{{ t('resourceHistory.period.7d') }}</option>
        </UiSelect>
        <UiButton size="sm" :disabled="status === 'pending'" @click="refresh()">{{
          t('common.refresh')
        }}</UiButton>
      </div>
    </header>
    <UiSkeleton
      v-if="!data && (status === 'pending' || status === 'idle')"
      :lines="3"
      :label="t('resourceHistory.loading')"
    />
    <p v-else-if="error && !latest" role="alert"
      >{{ error.message }}
      <UiButton size="sm" :disabled="status === 'pending'" @click="refresh()">{{
        t('common.retry')
      }}</UiButton></p
    >
    <div v-else-if="!latest" class="pnl-empty rh-empty">
      <span>{{ t('resourceHistory.noSamples') }}</span>
      <template v-if="period !== '7d'">
        <span>{{ t('resourceHistory.tryLongerPeriod') }}</span>
        <UiButton size="sm" variant="secondary" @click="period = '7d'">{{
          t('resourceHistory.show7Days')
        }}</UiButton>
      </template>
    </div>
    <template v-else>
      <p v-if="error" role="alert"
        >{{ t('resourceHistory.refreshError') }}
        {{ error.message }}
        <UiButton size="sm" :disabled="status === 'pending'" @click="refresh()">{{
          t('common.retry')
        }}</UiButton></p
      >
      <div class="rh-head"
        ><span class="rh-val mono">{{ label(latest) }}</span
        ><span class="rh-sub">{{
          t('resourceHistory.lastSample', { time: when(latest.sampledAtMs!) })
        }}</span></div
      >
      <div class="rh-chart">
        <div
          ref="plot"
          class="rh-plot"
          tabindex="0"
          role="group"
          :aria-label="
            t('resourceHistory.interactiveAria', {
              metric: options.find(([k]) => k === selected)?.[1] ?? selected,
            })
          "
          :aria-describedby="`${instructionsId} ${readoutId}`"
          @pointermove="onMove"
          @pointerleave="onLeave"
          @blur="onLeave"
          @keydown="onKeydown"
        >
          <span :id="instructionsId" class="sr-only">{{
            t('resourceHistory.keyboardInstructions')
          }}</span>
          <span :id="readoutId" class="sr-only" aria-live="polite">{{ readout }}</span>
          <svg
            :viewBox="`0 0 ${W} ${H}`"
            preserveAspectRatio="none"
            class="rh-svg"
            role="img"
            :aria-label="
              t('resourceHistory.chartAria', {
                metric: options.find(([k]) => k === selected)?.[1] ?? selected,
              })
            "
          >
            <line
              v-for="g in [0, 0.5, 1]"
              :key="g"
              x1="0"
              :x2="W"
              :y1="y(top * g)"
              :y2="y(top * g)"
              class="rh-grid"
              :class="{ base: g === 0 }"
              vector-effect="non-scaling-stroke"
            />
            <path v-if="areaPath" :d="areaPath" class="rh-area" />
            <path
              v-if="linePath"
              :d="linePath"
              class="rh-line"
              vector-effect="non-scaling-stroke"
            />
            <line
              v-if="hovered"
              :x1="x(hovered.startMs)"
              :x2="x(hovered.startMs)"
              y1="0"
              :y2="H"
              class="rh-cross"
              vector-effect="non-scaling-stroke"
            />
          </svg>
          <i
            v-for="p in dots"
            :key="p.startMs"
            class="rh-dot"
            :style="{ left: pct(p.startMs), top: (100 * y(value(p)!)) / H + '%' }"
          />
          <i
            v-if="hovered && value(hovered) !== null"
            class="rh-dot on"
            :style="{ left: pct(hovered.startMs), top: (100 * y(value(hovered)!)) / H + '%' }"
          />
          <div
            v-if="hovered"
            class="rh-tip"
            :class="{ flip: x(hovered.startMs) > W * 0.7 }"
            :style="{ left: pct(hovered.startMs) }"
          >
            <span class="mono">{{ label(hovered) }}</span>
            <span class="dim">{{ when(hovered.startMs) }}</span>
          </div>
        </div>
        <div class="rh-yax mono"
          ><span>{{ fmt(top) }}</span
          ><span>{{ fmt(top / 2) }}</span
          ><span>0</span></div
        >
        <div class="rh-xax mono"
          ><span>{{ tick(t0) }}</span
          ><span>{{ tick(t0 + span / 2) }}</span
          ><span>{{ tick(t0 + span) }} · {{ localTimeZoneName() }}</span></div
        >
      </div>
      <details class="rh-samples"
        ><summary>{{ t('resourceHistory.samples') }}</summary>
        <table class="tbl"
          ><thead
            ><tr
              ><th>{{ t('resourceHistory.intervalStart', { zone: localTimeZoneName() }) }}</th
              ><th>{{ t('resourceHistory.observed', { zone: localTimeZoneName() }) }}</th
              ><th>{{ options.find(([key]) => key === selected)?.[1] }}</th></tr
            ></thead
          >
          <tbody
            ><tr v-for="p in points.slice().reverse()" :key="p.startMs"
              ><td>{{ when(p.startMs) }}</td
              ><td>{{ p.sampledAtMs === null ? '—' : when(p.sampledAtMs) }}</td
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
.rh-empty {
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 8px;
  flex-wrap: wrap;
}
.rh-samples > summary {
  margin-bottom: 10px;
  font-size: 12.5px;
}
.rh-head {
  display: flex;
  align-items: baseline;
  gap: 10px;
  margin-bottom: 10px;
}
.rh-val {
  font-size: 20px;
  font-weight: 500;
  letter-spacing: -0.02em;
  color: var(--t1);
}
.rh-sub {
  font-size: 12px;
  color: var(--t3);
}
.rh-chart {
  display: grid;
  grid-template-columns: minmax(0, 1fr) auto;
  gap: 6px 10px;
}
.rh-plot {
  position: relative;
  height: 120px;
  cursor: crosshair;
}
.rh-plot:focus-visible {
  outline: 2px solid var(--accent);
  outline-offset: 3px;
}
.rh-svg {
  display: block;
  width: 100%;
  height: 100%;
  overflow: visible;
}
.rh-grid {
  stroke: var(--b1);
  stroke-width: 1;
  stroke-dasharray: 3 3;
}
.rh-grid.base {
  stroke-dasharray: none;
}
.rh-area {
  fill: color-mix(in srgb, var(--link, var(--accent)) 10%, transparent);
}
.rh-line {
  fill: none;
  stroke: var(--link, var(--accent));
  stroke-width: 1.5;
  stroke-linejoin: round;
}
.rh-cross {
  stroke: var(--t3);
  stroke-width: 1;
  stroke-dasharray: 2 2;
}
.rh-dot {
  position: absolute;
  width: 5px;
  height: 5px;
  margin: -2.5px 0 0 -2.5px;
  border-radius: 50%;
  background: var(--link, var(--accent));
  pointer-events: none;
}
.rh-dot.on {
  width: 8px;
  height: 8px;
  margin: -4px 0 0 -4px;
  box-shadow: 0 0 0 2px var(--s1, #fff);
}
.rh-tip {
  position: absolute;
  top: -4px;
  transform: translate(8px, -100%);
  display: flex;
  flex-direction: column;
  gap: 1px;
  padding: 5px 8px;
  border: 1px solid var(--b1);
  border-radius: 6px;
  background: var(--s1, #fff);
  box-shadow: 0 2px 8px rgb(0 0 0 / 0.08);
  font-size: 11.5px;
  white-space: nowrap;
  pointer-events: none;
  z-index: 1;
}
.rh-tip.flip {
  transform: translate(calc(-100% - 8px), -100%);
}
.rh-yax {
  display: flex;
  flex-direction: column;
  justify-content: space-between;
  font-size: 11px;
  color: var(--t3);
  text-align: right;
  margin: -2px 0 -6px;
}
.rh-xax {
  display: flex;
  justify-content: space-between;
  margin-bottom: 12px;
  font-size: 11px;
  color: var(--t3);
}
</style>
