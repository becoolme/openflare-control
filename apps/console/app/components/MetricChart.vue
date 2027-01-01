<script setup lang="ts">
import { useId } from 'vue'
import { useI18n } from '~/composables/useI18n'
import { formatDate, formatNumber, localTimeZoneName } from '~/utils/format'

/**
 * Line chart over plane metric series. Missing points (`null`) break the line:
 * they are never drawn as zero. A sample with no sampled neighbour is a dot.
 * The time axis starts at the first sample, so a host that began reporting an
 * hour ago fills the chart instead of hugging the right edge of a 24h window.
 * Hovering shows a crosshair and every series' value at the nearest bucket.
 * Plain SVG, no chart library.
 */
interface ChartPoint {
  t: number
  v: number | null
}
interface ChartSeries {
  label: string
  points: ChartPoint[]
  dashed?: boolean
  /** Absolute figure behind the value at `t` (e.g. `5.3 / 7.6 GiB` for a
   *  ratio); '' when unknown, which shows the value alone. */
  detail?: (p: { t: number; v: number }) => string
}
const { t } = useI18n()
const props = defineProps<{
  title: string
  series: ChartSeries[]
  /** Fixed top of the y axis (e.g. 1 for ratios); defaults to the data maximum. */
  max?: number
  format?: (v: number) => string
}>()

const W = 600
const H = 120
const PAD = { l: 4, r: 4, t: 6, b: 6 }
const COLORS = [
  'var(--accent)',
  'var(--vio, #8b5cf6)',
  'var(--ok, #2f9e44)',
  'var(--warn, #d9822b)',
  'var(--sky)',
]
const fmt = (v: number) => (props.format ? props.format(v) : formatNumber(v))

/** The formatted value, plus the series' absolute figure when it has one. */
const reading = (s: Pick<ChartSeries, 'detail'>, p: { t: number; v: number }) => {
  const detail = s.detail?.(p)
  return detail ? `${fmt(p.v)} · ${detail}` : fmt(p.v)
}

const sampled = computed(() => props.series.flatMap((s) => s.points.filter((p) => p.v !== null)))
const hasData = computed(() => sampled.value.length > 0)
/** Every bucket timestamp, ascending, deduplicated. */
const times = computed(() =>
  [...new Set(props.series.flatMap((s) => s.points.map((p) => p.t)))].sort((a, b) => a - b)
)
const domain = computed(() => {
  const ts = times.value
  const firstSample = Math.min(...sampled.value.map((p) => p.t))
  const start = ts[0] ?? 0
  const t0 = hasData.value ? Math.max(start, firstSample) : start
  const t1 = ts[ts.length - 1] ?? t0
  const top = props.max ?? Math.max(0, ...sampled.value.map((p) => p.v as number))
  // A single bucket gets a span of one step either side so it sits mid-chart.
  const step = ts.length > 1 ? ts[1]! - ts[0]! : 60_000
  const lo = t1 > t0 ? t0 : t0 - step
  const hi = t1 > t0 ? t1 : t1 + step
  return { t0: lo, t1: hi, span: hi - lo, top: top > 0 ? top : 1, cropped: t0 > start }
})
const x = (t: number) => PAD.l + ((t - domain.value.t0) / domain.value.span) * (W - PAD.l - PAD.r)
const y = (v: number) =>
  PAD.t + (1 - Math.min(v, domain.value.top) / domain.value.top) * (H - PAD.t - PAD.b)
const num = (n: number) => Math.round(n * 10) / 10
const visible = (p: ChartPoint) => p.t >= domain.value.t0

/** Runs of consecutive non-null points. */
function runs(points: ChartPoint[]): ChartPoint[][] {
  const out: ChartPoint[][] = []
  let run: ChartPoint[] = []
  for (const p of points) {
    if (p.v === null) {
      if (run.length) out.push(run)
      run = []
    } else run.push(p)
  }
  if (run.length) out.push(run)
  return out
}
/**
 * Monotone cubic (Fritsch–Carlson) through a run: smooth corners without
 * overshooting the samples, so a flat 20% never dips below or bumps above
 * its real value.
 */
function smooth(run: ChartPoint[]): string {
  const P = run.map((p) => [x(p.t), y(p.v as number)] as const)
  const n = P.length
  const d: number[] = []
  for (let i = 0; i < n - 1; i++) d.push((P[i + 1]![1] - P[i]![1]) / (P[i + 1]![0] - P[i]![0] || 1))
  const m: number[] = [d[0]!]
  for (let i = 1; i < n - 1; i++) m.push(d[i - 1]! * d[i]! <= 0 ? 0 : (d[i - 1]! + d[i]!) / 2)
  m.push(d[n - 2]!)
  for (let i = 0; i < n - 1; i++) {
    if (d[i] === 0) {
      m[i] = 0
      m[i + 1] = 0
      continue
    }
    const a = m[i]! / d[i]!
    const b = m[i + 1]! / d[i]!
    const h = a * a + b * b
    if (h > 9) {
      const k = 3 / Math.sqrt(h)
      m[i] = k * a * d[i]!
      m[i + 1] = k * b * d[i]!
    }
  }
  let out = `M${num(P[0]![0])} ${num(P[0]![1])}`
  for (let i = 0; i < n - 1; i++) {
    const [x0, y0] = P[i]!
    const [x1, y1] = P[i + 1]!
    const dx = (x1 - x0) / 3
    out += ` C${num(x0 + dx)} ${num(y0 + m[i]! * dx)} ${num(x1 - dx)} ${num(y1 - m[i + 1]! * dx)} ${num(x1)} ${num(y1)}`
  }
  return out
}
const shaped = computed(() =>
  props.series.map((s, i) => {
    const r = runs(s.points.filter(visible))
    const last = [...s.points].reverse().find((p) => p.v !== null)
    return {
      label: s.label,
      dashed: s.dashed === true,
      color: COLORS[i % COLORS.length]!,
      points: s.points,
      detail: s.detail,
      d: r
        .filter((run) => run.length > 1)
        .map(smooth)
        .join(' '),
      /** The same runs closed down to the baseline, for a faint area fill. */
      area: r
        .filter((run) => run.length > 1)
        .map(
          (run) =>
            `${smooth(run)} L${num(x(run[run.length - 1]!.t))} ${H - PAD.b} L${num(x(run[0]!.t))} ${H - PAD.b} Z`
        )
        .join(' '),
      dots: r.filter((run) => run.length === 1).map((run) => run[0]!),
      last: last ? reading(s, { t: last.t, v: last.v as number }) : null,
    }
  })
)

/** Date + time once the window spans more than a day, otherwise time only. */
function when(t: number): string {
  const opts: Intl.DateTimeFormatOptions =
    domain.value.span > 86_400_000
      ? { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }
      : { hour: '2-digit', minute: '2-digit' }
  return formatDate(t, opts)
}

// ---- hover / keyboard inspection ----
const plot = ref<HTMLElement | null>(null)
const hoverT = ref<number | null>(null)
const valuesId = `mc-values-${useId()}`
const instructionsId = `${valuesId}-instructions`
const keyboardInspect = ref(false)
function onMove(e: PointerEvent) {
  keyboardInspect.value = false
  const box = plot.value?.getBoundingClientRect()
  if (!box || box.width <= 0) return
  const frac = Math.min(1, Math.max(0, (e.clientX - box.left) / box.width))
  const t = domain.value.t0 + ((frac * W - PAD.l) / (W - PAD.l - PAD.r)) * domain.value.span
  let best: number | null = null
  for (const c of times.value) {
    if (c < domain.value.t0) continue
    if (best === null || Math.abs(c - t) < Math.abs(best - t)) best = c
  }
  hoverT.value = best
}
function onLeave() {
  keyboardInspect.value = false
  hoverT.value = null
}
function visibleBuckets() {
  return times.value.filter((t) => t >= domain.value.t0 && t <= domain.value.t1)
}
function onKeydown(event: KeyboardEvent) {
  const buckets = visibleBuckets()
  if (!buckets.length) return
  if (event.key === 'Escape') {
    if (hoverT.value !== null) {
      event.preventDefault()
      event.stopPropagation()
      keyboardInspect.value = false
      hoverT.value = null
    }
    return
  }
  const current =
    hoverT.value === null
      ? buckets.length - 1
      : buckets.reduce(
          (best, t, index) =>
            Math.abs(t - (hoverT.value as number)) <
            Math.abs(buckets[best]! - (hoverT.value as number))
              ? index
              : best,
          0
        )
  let next: number | null = null
  if (event.key === 'ArrowLeft' || event.key === 'ArrowUp') next = Math.max(0, current - 1)
  else if (event.key === 'ArrowRight' || event.key === 'ArrowDown')
    next = Math.min(buckets.length - 1, current + 1)
  else if (event.key === 'Home') next = 0
  else if (event.key === 'End') next = buckets.length - 1
  if (next === null) return
  event.preventDefault()
  keyboardInspect.value = true
  hoverT.value = buckets[next]!
}
const hover = computed(() => {
  const t = hoverT.value
  if (t === null) return null
  const rows = shaped.value.map((s) => {
    const v = s.points.find((p) => p.t === t)?.v ?? null
    return {
      label: s.label,
      color: s.color,
      dashed: s.dashed,
      v,
      text: v === null ? null : reading(s, { t, v }),
    }
  })
  const pct = (x(t) / W) * 100
  return { t, rows, pct, flip: pct > 60 }
})
const bucketText = computed(() => {
  const current = hover.value
  if (!keyboardInspect.value || !current) return ''
  const values = current.rows
    .map((row) => `${row.label}: ${row.text ?? t('chart.noSample')}`)
    .join('; ')
  return `${when(current.t)} — ${values}`
})
</script>

<template>
  <section class="card pnl mc" :aria-label="title">
    <UiPanelHeader level="h3" :title="title">
      <template #actions>
        <ul class="mc-legend">
          <li v-for="s in shaped" :key="s.label">
            <i :style="{ background: s.color }" :class="{ dashed: s.dashed }" />{{ s.label }}
            <span v-if="s.last !== null" class="mono mc-last">{{ s.last }}</span>
          </li>
        </ul>
      </template>
    </UiPanelHeader>
    <p v-if="!hasData" class="pnl-empty">{{ t('chart.noSamples') }}</p>
    <div
      v-else
      ref="plot"
      class="mc-plot"
      data-plot
      tabindex="0"
      :aria-label="t('chart.plotAria', { title })"
      :aria-describedby="`${instructionsId} ${valuesId}`"
      @pointermove="onMove"
      @pointerdown="onMove"
      @pointerleave="onLeave"
      @blur="onLeave"
      @keydown="onKeydown"
    >
      <span :id="instructionsId" class="sr-only">{{ t('chart.keyboardInstructions') }}</span>
      <span :id="valuesId" class="sr-only" aria-live="polite">{{ bucketText }}</span>
      <!-- A fixed ceiling (100% for ratios) is implied by the unit; only an
           auto-scaled axis needs its top labelled. -->
      <span v-if="max === undefined" class="mc-top mono">{{ fmt(domain.top) }}</span>
      <svg
        :viewBox="`0 0 ${W} ${H}`"
        preserveAspectRatio="none"
        class="mc-svg"
        role="img"
        :aria-label="title"
      >
        <line :x1="0" :x2="W" :y1="PAD.t" :y2="PAD.t" class="mc-grid" />
        <line :x1="0" :x2="W" :y1="H / 2" :y2="H / 2" class="mc-grid" />
        <line :x1="0" :x2="W" :y1="H - PAD.b" :y2="H - PAD.b" class="mc-axis" />
        <template v-for="s in shaped" :key="s.label">
          <path v-if="s.area && !s.dashed" :d="s.area" class="mc-area" :style="{ fill: s.color }" />
          <path
            v-if="s.d"
            data-series
            :d="s.d"
            fill="none"
            :style="{ stroke: s.color }"
            stroke-width="1.5"
            stroke-linejoin="round"
            stroke-linecap="round"
            vector-effect="non-scaling-stroke"
            :stroke-dasharray="s.dashed ? '5 4' : undefined"
          />
        </template>
        <line
          v-if="hover"
          data-crosshair
          :x1="x(hover.t)"
          :x2="x(hover.t)"
          :y1="PAD.t"
          :y2="H - PAD.b"
          class="mc-cross"
          vector-effect="non-scaling-stroke"
        />
      </svg>
      <template v-for="s in shaped" :key="`dots-${s.label}`">
        <i
          v-for="p in s.dots"
          :key="p.t"
          data-dot
          class="mc-dot"
          :style="{
            left: `${(x(p.t) / W) * 100}%`,
            top: `${(y(p.v as number) / H) * 100}%`,
            background: s.color,
          }"
        />
      </template>
      <template v-if="hover">
        <i
          v-for="r in hover.rows.filter((r) => r.v !== null)"
          :key="r.label"
          class="mc-pt"
          :style="{
            left: `${hover.pct}%`,
            top: `${(y(r.v as number) / H) * 100}%`,
            background: r.color,
          }"
        />
        <div
          class="mc-tip"
          role="tooltip"
          data-tooltip
          :class="{ flip: hover.flip }"
          :style="{ '--mc-tip-x': `${hover.pct}%` }"
        >
          <div class="mc-tip-t mono">{{ when(hover.t) }}</div>
          <div v-for="r in hover.rows" :key="r.label" class="mc-tip-r">
            <i :style="{ background: r.color }" :class="{ dashed: r.dashed }" />
            <span class="mc-tip-l">{{ r.label }}</span>
            <span class="mono">{{ r.text ?? '—' }}</span>
          </div>
        </div>
      </template>
    </div>
    <footer v-if="hasData" class="mc-foot mono">
      <span data-since>{{
        domain.cropped ? t('chart.since', { time: when(domain.t0) }) : when(domain.t0)
      }}</span>
      <span data-timezone>{{ localTimeZoneName() }}</span>
      <span>{{ when(domain.t1) }}</span>
    </footer>
  </section>
</template>

<style scoped>
.mc {
  min-width: 0;
  gap: 10px;
}
.mc-plot {
  position: relative;
  touch-action: pan-y;
  cursor: crosshair;
}
.mc-svg {
  width: 100%;
  height: 120px;
  display: block;
  overflow: visible;
}
.mc-axis {
  stroke: var(--b1);
  stroke-width: 1;
}
.mc-grid {
  stroke: var(--b1);
  stroke-width: 1;
  stroke-dasharray: 2 4;
  opacity: 0.7;
}
.mc-area {
  fill-opacity: 0.06;
  stroke: none;
}
.mc-cross {
  stroke: var(--t3);
  stroke-width: 1;
}
.mc-top {
  position: absolute;
  top: -4px;
  left: 0;
  padding-right: 4px;
  background: var(--s1, #fff);
  color: var(--t3);
  font-size: 11px;
  line-height: 1;
  pointer-events: none;
}
.mc-pt {
  position: absolute;
  width: 7px;
  height: 7px;
  margin: -3.5px 0 0 -3.5px;
  border: 1.5px solid var(--s1, #fff);
  border-radius: 50%;
  pointer-events: none;
}
.mc-dot {
  position: absolute;
  width: 5px;
  height: 5px;
  margin: -2.5px 0 0 -2.5px;
  border-radius: 50%;
  pointer-events: none;
}
.mc-tip {
  position: absolute;
  top: 0;
  left: var(--mc-tip-x);
  z-index: 2;
  min-width: 140px;
  margin-left: 10px;
  padding: 7px 9px;
  border: 1px solid var(--b1);
  border-radius: 8px;
  background: var(--s1, #fff);
  box-shadow: 0 4px 14px rgb(0 0 0 / 0.08);
  font-size: 12px;
  pointer-events: none;
  white-space: nowrap;
}
.mc-tip.flip {
  margin-left: 0;
  transform: translateX(calc(-100% - 10px));
}
@media (max-width: 520px) {
  .mc-tip,
  .mc-tip.flip {
    min-width: 0;
    max-width: 100%;
    margin-left: 0;
    transform: none;
    white-space: normal;
    overflow-wrap: anywhere;
  }
  .mc-tip {
    left: 0;
  }
  .mc-tip.flip {
    left: auto;
    right: 0;
  }
  .mc-tip-r {
    flex-wrap: wrap;
  }
}
.mc-tip-t {
  margin-bottom: 4px;
  color: var(--t3);
  font-size: 11px;
}
.mc-tip-r {
  display: flex;
  align-items: center;
  gap: 6px;
  color: var(--t2);
}
.mc-tip-r .mono {
  margin-left: auto;
  padding-left: 12px;
  color: var(--t1);
}
.mc-tip-r i,
.mc-legend i {
  display: inline-block;
  flex: none;
  width: 12px;
  height: 3px;
  border-radius: 2px;
}
.mc-tip-r i.dashed,
.mc-legend i.dashed {
  background: transparent !important;
  border-top: 2px dashed var(--t3);
  height: 0;
}
.mc-legend {
  display: flex;
  flex-wrap: wrap;
  gap: 4px 14px;
  margin: 0 0 0 auto;
  padding: 0;
  list-style: none;
  font-size: 12.5px;
  color: var(--t2);
}
.mc-legend i {
  margin-right: 6px;
  vertical-align: middle;
}
.mc-last {
  margin-left: 4px;
  color: var(--t1);
}
.mc-foot {
  display: flex;
  justify-content: space-between;
  color: var(--t3);
  font-size: 11px;
}
</style>
