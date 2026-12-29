<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { useI18n } from '../../composables/useI18n'
import { formatCount, formatDate, formatNumber, formatUnit } from '../../utils/format'
import {
  logVolumeAxisMax,
  logVolumeIntervalUnit,
  logVolumeSlots,
  type LogVolumeBucket,
  type LogVolumeWindow,
} from '../../utils/logVolume'

/** Log events over time, one bar per interval across the whole window.
 *  `window` is null while no loaded chart matches the current filters. */
const props = defineProps<{
  buckets: LogVolumeBucket[]
  window: LogVolumeWindow | null
  pending: boolean
}>()
defineEmits<{ retry: [] }>()
const { t } = useI18n()

const slots = computed(() => (props.window ? logVolumeSlots(props.buckets, props.window) : []))
const total = computed(() => slots.value.reduce((sum, slot) => sum + slot.total, 0))
const errors = computed(() => slots.value.reduce((sum, slot) => sum + slot.errors, 0))
const axisMax = computed(() => logVolumeAxisMax(Math.max(0, ...slots.value.map((s) => s.total))))
const yTicks = computed(() =>
  axisMax.value > 1 ? [axisMax.value, axisMax.value / 2, 0] : [axisMax.value, 0]
)
const num = (value: number) => formatNumber(value)
const compact = (value: number) => formatCount(value)
const pct = (value: number) => `${(value / axisMax.value) * 100}%`

const intervalText = computed(() => {
  if (!props.window) return ''
  const [value, unit] = logVolumeIntervalUnit(props.window.intervalMs)
  return formatUnit(value, unit, { unitDisplay: 'long' })
})

/* ---- time labels ---- */
const axisStart = computed(() => slots.value[0]?.startMs ?? 0)
const axisEnd = computed(() => slots.value.at(-1)?.endMs ?? 0)
const multiDay = computed(
  () => new Date(axisStart.value).toDateString() !== new Date(axisEnd.value).toDateString()
)
const time = (ms: number, withDate: boolean) =>
  formatDate(ms, {
    ...(withDate ? { month: 'numeric', day: 'numeric' } : {}),
    hour: '2-digit',
    minute: '2-digit',
    ...((props.window?.intervalMs ?? 0) < 60_000 ? { second: '2-digit' } : {}),
    hour12: false,
  })
const X_TICKS = [0, 0.25, 0.5, 0.75, 1]
const xTicks = computed(() =>
  X_TICKS.map((at) => ({
    at,
    label: time(axisStart.value + (axisEnd.value - axisStart.value) * at, multiDay.value),
  }))
)

/* ---- hover and keyboard readout ---- */
const active = ref<number | null>(null)
watch(slots, () => (active.value = null))
const activeSlot = computed(() => (active.value == null ? null : slots.value[active.value]))
const activeCenter = computed(() => (((active.value ?? 0) + 0.5) / slots.value.length) * 100)
const activeRange = computed(() =>
  activeSlot.value
    ? `${time(activeSlot.value.startMs, true)} – ${time(activeSlot.value.endMs, false)}`
    : ''
)
const activeLevels = computed(() =>
  Object.entries(activeSlot.value?.levels ?? {}).filter(([, count]) => count > 0)
)
const activeText = computed(() =>
  activeSlot.value
    ? [
        `${activeRange.value}: ${num(activeSlot.value.total)}`,
        ...activeLevels.value.map(([level, count]) => `${level} ${num(count)}`),
      ].join(', ')
    : ''
)
function onPointer(event: PointerEvent) {
  const box = (event.currentTarget as HTMLElement).getBoundingClientRect()
  if (!box.width) return
  const index = Math.floor(((event.clientX - box.left) / box.width) * slots.value.length)
  active.value = Math.min(slots.value.length - 1, Math.max(0, index))
}
function onKeydown(event: KeyboardEvent) {
  const last = slots.value.length - 1
  if (last < 0) return
  const from = active.value
  const next: Record<string, number> = {
    ArrowLeft: from == null ? last : Math.max(0, from - 1),
    ArrowRight: from == null ? 0 : Math.min(last, from + 1),
    Home: 0,
    End: last,
  }
  if (!(event.key in next)) return
  event.preventDefault()
  active.value = next[event.key]!
}

/* Fixed heights: a placeholder that reads as a bar chart without reshuffling. */
const SKELETON_BARS = Array.from({ length: 48 }, (_, i) => 22 + ((i * 37) % 11) * 5)
</script>

<template>
  <section class="card lv" :aria-label="t('logsExplorer.volumeHistogram')">
    <div class="lv-head">
      <span class="sec-t">{{ t('logsExplorer.volume.title') }}</span>
      <template v-if="window">
        <span class="lv-total" :class="{ 'is-stale': pending }"
          ><strong class="mono">{{ num(total) }}</strong>
          {{ t('logsExplorer.volume.events') }}</span
        >
        <span class="lv-legend" :class="{ 'is-stale': pending }">
          <span
            ><i class="lv-key lv-key-err" />{{ t('logsExplorer.volume.errors') }}
            <span class="mono">{{ num(errors) }}</span></span
          >
          <span
            ><i class="lv-key" />{{ t('logsExplorer.volume.other') }}
            <span class="mono">{{ num(total - errors) }}</span></span
          >
          <span class="dim">{{ t('logsExplorer.volume.perBar', { interval: intervalText }) }}</span>
        </span>
      </template>
    </div>

    <div v-if="!window && pending" class="lv-skeleton" role="status" data-testid="volume-skeleton">
      <span class="sr-only">{{ t('common.loading') }}</span>
      <span
        v-for="(height, i) in SKELETON_BARS"
        :key="i"
        class="sk"
        aria-hidden="true"
        :style="{ height: `${height}%` }"
      />
    </div>
    <div v-else-if="!window" class="lv-none muted" role="alert">
      <span>{{ t('logsExplorer.volume.unavailable') }}</span>
      <UiButton variant="secondary" size="sm" @click="$emit('retry')">{{
        t('common.retry')
      }}</UiButton>
    </div>
    <div v-else class="lv-body" :class="{ 'is-stale': pending }" :aria-busy="pending || undefined">
      <div class="lv-y mono" aria-hidden="true">
        <span v-for="tick in yTicks" :key="tick" :style="{ bottom: pct(tick) }">{{
          compact(tick)
        }}</span>
      </div>
      <div
        class="lv-plot"
        tabindex="0"
        role="group"
        :aria-label="t('logsExplorer.volume.summary', { total: num(total), errors: num(errors) })"
        @pointermove="onPointer"
        @pointerdown="onPointer"
        @pointerleave="active = null"
        @blur="active = null"
        @keydown="onKeydown"
      >
        <span
          v-for="tick in yTicks"
          :key="tick"
          class="lv-grid"
          aria-hidden="true"
          :style="{ bottom: pct(tick) }"
        />
        <div
          v-for="(slot, i) in slots"
          :key="slot.startMs"
          class="lv-slot"
          :class="{ 'is-active': i === active }"
          aria-hidden="true"
          :data-hist-bucket="slot.total ? `${slot.startMs}:${slot.total}` : undefined"
        >
          <div v-if="slot.total" class="lv-bar" :style="{ height: pct(slot.total) }">
            <span
              v-if="slot.total > slot.errors"
              class="lv-seg"
              :style="{ flexGrow: slot.total - slot.errors }"
            />
            <span v-if="slot.errors" class="lv-seg lv-err" :style="{ flexGrow: slot.errors }" />
          </div>
          <div v-else class="lv-zero" />
        </div>
        <div v-if="!total" class="lv-empty muted">{{ t('logsExplorer.noEventsWindow') }}</div>
        <div
          v-if="activeSlot"
          class="lv-tip"
          :class="{ flip: activeCenter > 50 }"
          :style="{ '--lv-tip-x': `${activeCenter}%` }"
          aria-hidden="true"
        >
          <div
            ><strong class="mono">{{ num(activeSlot.total) }}</strong>
            {{ t('logsExplorer.volume.events') }}</div
          >
          <div class="lv-tip-t">{{ activeRange }}</div>
          <div v-for="[level, count] in activeLevels" :key="level" class="lv-tip-r"
            ><i class="lv-key" :class="{ 'lv-key-err': level === 'error' }" />{{ level
            }}<span class="mono">{{ num(count) }}</span></div
          >
        </div>
        <span class="sr-only" aria-live="polite">{{ activeText }}</span>
      </div>
      <div class="lv-x mono" aria-hidden="true">
        <span
          v-for="tick in xTicks"
          :key="tick.at"
          :style="{ left: `${tick.at * 100}%`, transform: `translateX(${tick.at * -100}%)` }"
          >{{ tick.label }}</span
        >
      </div>
    </div>
  </section>
</template>

<style scoped>
.lv {
  --lv-base: var(--sky);
  padding: 12px 14px;
}
/* The dark --sky is tuned for text; a filled bar needs a deeper step. */
:root:not([data-theme='light']) .lv {
  --lv-base: #3d9fd0;
}
.lv-head {
  display: flex;
  align-items: baseline;
  flex-wrap: wrap;
  gap: 4px 10px;
  min-height: 20px;
  margin-bottom: 12px;
}
.lv-total {
  font-size: 12.5px;
  color: var(--t2);
}
.lv-total strong {
  color: var(--t1);
}
.lv-legend {
  display: flex;
  flex-wrap: wrap;
  gap: 4px 14px;
  margin-left: auto;
  font-size: 12px;
  color: var(--t2);
}
.lv-key {
  display: inline-block;
  flex: none;
  width: 8px;
  height: 8px;
  margin-right: 6px;
  border-radius: 2px;
  background: var(--lv-base);
}
.lv-key-err {
  background: var(--err);
}
.lv-skeleton {
  display: flex;
  align-items: flex-end;
  gap: 2px;
  height: 138px;
  padding-bottom: 22px;
}
.lv-skeleton .sk {
  flex: 1;
  border-radius: 3px 3px 0 0;
}
.lv-none {
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 10px;
  height: 138px;
  font-size: 12.5px;
}
.lv-body {
  display: grid;
  grid-template-columns: auto minmax(0, 1fr);
  grid-template-rows: 116px 22px;
  column-gap: 8px;
}
.lv-total,
.lv-legend,
.lv-body {
  transition: opacity 0.15s;
}
.is-stale {
  opacity: 0.5;
}
.lv-y {
  position: relative;
  min-width: 30px;
  font-size: 10.5px;
  color: var(--t3);
}
.lv-y span {
  position: absolute;
  right: 0;
  transform: translateY(50%);
}
.lv-plot {
  position: relative;
  display: flex;
  align-items: stretch;
  border-radius: 2px;
}
.lv-plot:focus-visible {
  outline: 2px solid var(--accent);
  outline-offset: 3px;
}
.lv-grid {
  position: absolute;
  left: 0;
  right: 0;
  height: 1px;
  background: var(--b1);
  pointer-events: none;
}
.lv-slot {
  position: relative;
  flex: 1 1 0;
  min-width: 0;
  display: flex;
  align-items: flex-end;
  justify-content: center;
  padding: 0 1px;
}
.lv-slot.is-active {
  background: var(--s3);
}
.lv-bar {
  display: flex;
  flex-direction: column;
  gap: 1px;
  width: 100%;
  max-width: 24px;
  min-height: 3px;
  overflow: hidden;
  border-radius: 3px 3px 0 0;
}
.lv-seg {
  flex: 1 1 0;
  min-height: 2px;
  background: var(--lv-base);
}
.lv-seg.lv-err {
  background: var(--err);
}
/* Quiet intervals keep a mark, so the window reads as one continuous row. */
.lv-zero {
  width: 100%;
  max-width: 24px;
  height: 3px;
  background: var(--b2);
}
.lv-empty {
  position: absolute;
  inset: 0;
  display: grid;
  place-items: center;
  font-size: 12.5px;
  pointer-events: none;
}
.lv-x {
  position: relative;
  grid-column: 2;
  font-size: 10.5px;
  color: var(--t3);
}
.lv-x span {
  position: absolute;
  top: 7px;
  white-space: nowrap;
}
.lv-tip {
  position: absolute;
  top: 0;
  left: var(--lv-tip-x);
  z-index: 2;
  min-width: 140px;
  margin-left: 14px;
  padding: 7px 9px;
  border: 1px solid var(--b1);
  border-radius: 8px;
  background: var(--s1);
  box-shadow: 0 4px 14px rgb(0 0 0 / 0.08);
  font-size: 12px;
  pointer-events: none;
  white-space: nowrap;
}
.lv-tip.flip {
  margin-left: -14px;
  transform: translateX(-100%);
}
.lv-tip-t {
  margin: 1px 0 4px;
  font-size: 11px;
  color: var(--t3);
}
.lv-tip-r {
  display: flex;
  align-items: center;
  color: var(--t2);
}
.lv-tip-r .mono {
  margin-left: auto;
  padding-left: 12px;
  color: var(--t1);
}
@media (max-width: 700px) {
  .lv-slot {
    padding: 0 0.5px;
  }
  .lv-x span:nth-child(even) {
    display: none;
  }
}
@media (max-width: 520px) {
  .lv-tip,
  .lv-tip.flip {
    min-width: 0;
    max-width: 100%;
    margin-left: 0;
    transform: none;
    white-space: normal;
    overflow-wrap: anywhere;
  }
  .lv-tip {
    left: 0;
  }
  .lv-tip.flip {
    left: auto;
    right: 0;
  }
}
@media (prefers-reduced-motion: reduce) {
  .lv-total,
  .lv-legend,
  .lv-body {
    transition: none;
  }
}
</style>
