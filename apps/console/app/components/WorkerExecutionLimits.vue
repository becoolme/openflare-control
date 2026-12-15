<script setup lang="ts">
const props = defineProps<{
  cell: string
  team: string
  worker: string
  editing?: boolean
  configured?: Record<string, number> | null
}>()
const emit = defineEmits<{ change: [Record<string, number>]; validity: [boolean] }>()
const labels = {
  cpuMs: 'CPU (ms)',
  memoryMb: 'Memory (MB)',
  subrequests: 'Subrequests',
  outboundConnections: 'Outbound connections',
} as const
interface Limit {
  key: keyof typeof labels
  value: number | null
  defaultValue: number
  min: number
  max: number
  source: 'default' | 'override' | 'no_budget' | 'unrecorded'
  support: 'supported' | 'unsupported' | 'unreported' | 'not_required'
}
interface Limits {
  activeVersionId: string | null
  workerStatus: string
  publication: { revision: string; ackStatus: string } | null
  limits: Limit[]
}
const url = computed(
  () =>
    '/api/v1/cells/' +
    encodeURIComponent(props.cell) +
    '/teams/' +
    encodeURIComponent(props.team) +
    '/workers/' +
    encodeURIComponent(props.worker) +
    '/limits'
)
const { data, error, pending, refresh } = useAsyncData(
  () => url.value,
  () => consoleApi<Limits>(url.value)
)
const draft = reactive<Record<string, string>>({})
const config = (l: Limit) => draft[l.key] ?? String(props.configured?.[l.key] ?? l.defaultValue)
function limitError(l: Limit): string {
  const text = config(l)
  const n = Number(text)
  return text.trim() === '' || !Number.isInteger(n) || n < l.min || n > l.max
    ? `${labels[l.key]} must be a whole number from ${l.min} to ${l.max}.`
    : ''
}
function edit(l: Limit, e: Event) {
  draft[l.key] = (e.target as HTMLInputElement).value
  const valid = data.value!.limits.every((dim) => !limitError(dim))
  emit('validity', valid)
  if (valid)
    emit(
      'change',
      Object.fromEntries(data.value!.limits.map((dim) => [dim.key, Number(config(dim))]))
    )
}
function reset() {
  for (const key of Object.keys(draft)) delete draft[key]
  emit('change', Object.fromEntries(data.value!.limits.map((l) => [l.key, l.defaultValue])))
  emit('validity', true)
}
const sources = {
  default: 'Platform default',
  override: 'Version override',
  no_budget: 'No declared budget',
  unrecorded: 'Unrecorded',
}
const support = {
  supported: 'Supported',
  unsupported: 'Unsupported',
  unreported: 'Unreported',
  not_required: '—',
}
</script>
<template>
  <section class="limits" :class="[editing ? 'lim-embed' : 'card pnl', { 'lim-wait': !data }]">
    <header class="pnl-h"
      ><h3 class="pnl-t">Execution limits</h3
      ><div v-if="!editing || error" class="pnl-acts"
        ><UiButton size="sm" :disabled="pending" @click="refresh()">Refresh</UiButton></div
      ></header
    >
    <p v-if="error" role="alert">{{ error.message }}</p>
    <UiSkeleton v-else-if="!data" :lines="3" />
    <template v-else-if="editing">
      <div class="control-row lim-fields">
        <label v-for="l in data.limits" :key="l.key" class="control-field"
          >{{ labels[l.key] }}
          <input
            type="number"
            required
            step="1"
            :min="l.min"
            :max="l.max"
            :value="config(l)"
            :aria-invalid="!!limitError(l)"
            :aria-describedby="limitError(l) ? `limit-${l.key}-error` : undefined"
            @input="edit(l, $event)"
          />
          <span v-if="limitError(l)" :id="`limit-${l.key}-error`" class="lim-error" role="alert">{{
            limitError(l)
          }}</span>
        </label>
      </div>
      <div class="lim-foot"
        ><UiButton size="sm" @click="reset">Use platform defaults</UiButton></div
      >
    </template>
    <p v-else-if="!data.activeVersionId" class="pnl-empty">No active version</p>
    <template v-else>
      <p class="pnl-note"
        ><code>{{ data.activeVersionId }}</code> ·
        <UiBadge tone="neu">{{ data.workerStatus }}</UiBadge></p
      >
      <table class="tbl"
        ><thead
          ><tr><th>Limit</th><th>Configured</th><th>Source</th><th>Cell capability</th></tr></thead
        >
        <tbody
          ><tr v-for="l in data.limits" :key="l.key"
            ><th>{{ labels[l.key] }}</th
            ><td>{{ l.value ?? '—' }}</td
            ><td>{{ sources[l.source] }}</td
            ><td>{{ support[l.support] }}</td></tr
          ></tbody
        ></table
      >
      <p v-if="data.publication" class="pnl-note"
        >Version publication #{{ data.publication.revision }} ·
        <UiBadge tone="neu">{{ data.publication.ackStatus }}</UiBadge></p
      >
    </template>
  </section>
</template>
<style scoped>
.limits {
  min-width: 0;
}
.limits.lim-wait:not(.lim-embed) {
  min-height: 132px;
}
.lim-embed {
  display: flex;
  flex-direction: column;
  gap: 10px;
}
.lim-fields {
  align-items: flex-end;
}
.lim-fields input {
  width: 140px;
}
.lim-error {
  max-width: 220px;
  color: var(--err);
  font-size: 12px;
}
.lim-foot {
  display: flex;
}
</style>
