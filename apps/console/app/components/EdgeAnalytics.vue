<script lang="ts">
export type AnalyticsRow = {
  kind: 'rule' | 'hour' | 'host' | 'asn' | 'country'
  key: string
  hits: number
  blocked: number
  limited: number
  simulated: number
  skipped: number
  logged: number
}
</script>
<script setup lang="ts">
import { formatDate, formatNumber } from '~/utils/format'
import { useI18n } from '~/composables/useI18n'
const { t } = useI18n()
const tr = (key: string) => t('edge.' + key)
const props = defineProps<{
  rows: AnalyticsRow[]
  rules: { id: string; name: string }[]
  hours: number
}>()
const metrics = ['blocked', 'limited', 'simulated', 'skipped', 'logged'] as const
const hourly = computed(() => props.rows.filter((r) => r.kind === 'hour'))
const peak = computed(() => Math.max(1, ...hourly.value.map((r) => r.hits)))
const timeline = computed(() => {
  const step = 3600000
  const end = Math.floor(Date.now() / step) * step
  const points = new Map(hourly.value.map((r) => [Number(r.key), r]))
  return Array.from({ length: props.hours }, (_, i) => {
    const time = end - (props.hours - i - 1) * step
    const row = points.get(time)
    const label = formatDate(time) + ' · ' + tr('hits') + ' ' + (row?.hits ?? 0)
    return { time, row, label }
  })
})
const groups = computed(() =>
  (['rule', 'host', 'country', 'asn'] as const).map((kind) => ({
    kind,
    items: props.rows.filter((r) => r.kind === kind),
  }))
)
function display(r: AnalyticsRow) {
  if (!r.key) return '—'
  if (r.kind === 'rule') return props.rules.find((x) => x.id === r.key)?.name ?? r.key
  return r.kind === 'asn' ? 'AS' + r.key : r.key
}
</script>
<template>
  <p v-if="!hourly.length" class="muted">{{ tr('empty') }}</p>
  <template v-else>
    <div class="totals">
      <div v-for="metric in metrics" :key="metric"
        ><span><i :class="metric" />{{ tr(metric) }}</span
        ><strong>{{ formatNumber(hourly.reduce((n, r) => n + r[metric], 0)) }}</strong></div
      >
    </div>
    <section
      ><strong>{{ tr('hourly') }}</strong>
      <div class="chart" role="img" :aria-label="tr('hourly')">
        <div v-for="point in timeline" :key="point.time" :title="point.label">
          <template v-if="point.row"
            ><i
              v-for="metric in metrics"
              :key="metric"
              :class="metric"
              :style="{ height: (point.row[metric] / peak) * 100 + '%' }"
          /></template>
        </div>
      </div>
      <div class="ends muted"
        ><span v-for="point in timeline.slice(0, 1).concat(timeline.slice(-1))" :key="point.time">{{
          formatDate(point.time, {
            month: 'short',
            day: 'numeric',
            hour: 'numeric',
          })
        }}</span></div
      >
    </section>
    <div class="rankings">
      <section v-for="group in groups" :key="group.kind">
        <strong>{{ tr('top' + group.kind) }}</strong>
        <div v-for="row in group.items" :key="row.key" class="ranking">
          <span>{{ display(row) }}</span><b>{{ formatNumber(row.hits) }}</b>
          <i :style="{ width: (100 * row.hits) / (group.items[0]?.hits || 1) + '%' }" />
        </div>
      </section>
    </div>
  </template>
</template>
<style scoped>
.totals,
.rankings {
  display: grid;
  gap: 16px;
  grid-template-columns: repeat(auto-fit, minmax(min(100%, 110px), 1fr));
  font-variant-numeric: tabular-nums;
}
.totals strong {
  display: block;
  margin-top: 6px;
  font-size: 22px;
}
.totals i {
  display: inline-block;
  width: 9px;
  height: 9px;
  border-radius: 2px;
  margin-right: 6px;
}
.blocked {
  background: var(--err);
}
.limited {
  background: var(--warn);
}
.simulated {
  background: var(--info);
}
.skipped {
  background: var(--ok);
}
.logged {
  background: currentColor;
}
.chart,
.ends {
  display: flex;
  justify-content: space-between;
}
.chart {
  height: 112px;
  margin: 12px 0 6px;
  border-bottom: 1px solid var(--b1);
  gap: 1px;
}
.chart div {
  flex: 1;
  display: flex;
  flex-direction: column-reverse;
}
.rankings {
  grid-template-columns: repeat(auto-fit, minmax(min(100%, 220px), 1fr));
}
.rankings section {
  border: 1px solid var(--b1);
  border-radius: 8px;
  padding: 14px;
}
.ranking {
  display: grid;
  grid-template-columns: 1fr auto;
  gap: 6px;
  margin-top: 12px;
  overflow-wrap: anywhere;
}
.ranking i {
  grid-column: 1/-1;
  background: currentColor;
  opacity: 0.3;
  height: 3px;
  border-radius: 2px;
}
</style>
