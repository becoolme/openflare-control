<script setup lang="ts">
/**
 * Line chart over plane metric series. Missing points (`null`) break the line:
 * they are never drawn as zero. A sample with no sampled neighbour is a dot.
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
}
const props = defineProps<{
  title: string
  series: ChartSeries[]
  /** Fixed top of the y axis (e.g. 1 for ratios); defaults to the data maximum. */
  max?: number
  format?: (v: number) => string
}>()

const W = 600
const H = 150
const PAD = { l: 8, r: 8, t: 8, b: 8 }
const COLORS = [
  'var(--accent)',
  'var(--vio, #8b5cf6)',
  'var(--ok, #2f9e44)',
  'var(--warn, #d9822b)',
]
const fmt = (v: number) => (props.format ? props.format(v) : v.toLocaleString())

const sampled = computed(() => props.series.flatMap((s) => s.points.filter((p) => p.v !== null)))
const hasData = computed(() => sampled.value.length > 0)
const domain = computed(() => {
  const ts = props.series.flatMap((s) => s.points.map((p) => p.t))
  const t0 = Math.min(...ts)
  const t1 = Math.max(...ts)
  const top = props.max ?? Math.max(0, ...sampled.value.map((p) => p.v as number))
  return { t0, span: Math.max(1, t1 - t0), top: top > 0 ? top : 1 }
})
const x = (t: number) => PAD.l + ((t - domain.value.t0) / domain.value.span) * (W - PAD.l - PAD.r)
const y = (v: number) =>
  PAD.t + (1 - Math.min(v, domain.value.top) / domain.value.top) * (H - PAD.t - PAD.b)
const num = (n: number) => Math.round(n * 10) / 10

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
const shaped = computed(() =>
  props.series.map((s, i) => {
    const r = runs(s.points)
    return {
      label: s.label,
      dashed: s.dashed === true,
      color: COLORS[i % COLORS.length]!,
      d: r
        .filter((run) => run.length > 1)
        .map((run) =>
          run.map((p, j) => `${j ? 'L' : 'M'}${num(x(p.t))} ${num(y(p.v as number))}`).join(' ')
        )
        .join(' '),
      dots: r.filter((run) => run.length === 1).map((run) => run[0]!),
      last: [...s.points].reverse().find((p) => p.v !== null)?.v ?? null,
    }
  })
)
</script>

<template>
  <section class="card pnl mc" :aria-label="title">
    <header class="pnl-h">
      <h3 class="pnl-t">{{ title }}</h3>
      <ul class="mc-legend">
        <li v-for="s in shaped" :key="s.label">
          <i :style="{ background: s.color }" :class="{ dashed: s.dashed }" />{{ s.label }}
          <span v-if="s.last !== null" class="mono mc-last">{{ fmt(s.last) }}</span>
        </li>
      </ul>
    </header>
    <p v-if="!hasData" class="pnl-empty">No samples in this period</p>
    <svg
      v-else
      :viewBox="`0 0 ${W} ${H}`"
      preserveAspectRatio="none"
      class="mc-svg"
      role="img"
      :aria-label="title"
    >
      <line :x1="PAD.l" :x2="W - PAD.r" :y1="H - PAD.b" :y2="H - PAD.b" class="mc-axis" />
      <template v-for="s in shaped" :key="s.label">
        <path
          v-if="s.d"
          data-series
          :d="s.d"
          fill="none"
          :stroke="s.color"
          stroke-width="1.6"
          vector-effect="non-scaling-stroke"
          :stroke-dasharray="s.dashed ? '5 4' : undefined"
        />
        <circle
          v-for="p in s.dots"
          :key="p.t"
          data-dot
          :cx="x(p.t)"
          :cy="y(p.v as number)"
          r="2"
          :fill="s.color"
        />
      </template>
    </svg>
    <p v-if="hasData" class="pnl-note mc-scale">0 – {{ fmt(domain.top) }}</p>
  </section>
</template>

<style scoped>
.mc {
  min-width: 0;
}
.mc-svg {
  width: 100%;
  height: 150px;
  display: block;
}
.mc-axis {
  stroke: var(--b1);
  stroke-width: 1;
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
  display: inline-block;
  width: 14px;
  height: 3px;
  margin-right: 6px;
  vertical-align: middle;
  border-radius: 2px;
}
.mc-legend i.dashed {
  background: transparent !important;
  border-top: 2px dashed var(--t3);
  height: 0;
}
.mc-last {
  margin-left: 4px;
  color: var(--t1);
}
.mc-scale {
  margin: 0;
}
</style>
