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
function edit(l: Limit, e: Event) {
  draft[l.key] = (e.target as HTMLInputElement).value
  const valid = data.value!.limits.every((dim) => {
    const text = config(dim)
    const n = Number(text)
    return text.trim() !== '' && Number.isInteger(n) && n >= dim.min && n <= dim.max
  })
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
  <section class="card limits" :style="data ? undefined : 'min-height: 132px'">
    <header
      ><strong>Execution limits</strong
      ><UiButton size="sm" v-if="!editing || error" :disabled="pending" @click="refresh()"
        >Refresh</UiButton
      ></header
    >
    <p v-if="error" role="alert">{{ error.message }}</p>
    <p v-else-if="!data">Loading…</p>
    <template v-else-if="editing">
      <label v-for="l in data.limits" :key="l.key"
        >{{ labels[l.key] }}
        <input
          type="number"
          required
          step="1"
          :min="l.min"
          :max="l.max"
          :value="config(l)"
          @input="edit(l, $event)"
        />
      </label>
      <UiButton size="sm" @click="reset">Use platform defaults</UiButton>
    </template>
    <p v-else-if="!data.activeVersionId">No active version</p>
    <template v-else>
      <p
        ><code>{{ data.activeVersionId }}</code> · {{ data.workerStatus }}</p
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
      <p v-if="data.publication"
        >Version publication #{{ data.publication.revision }} · {{ data.publication.ackStatus }}</p
      >
    </template>
  </section>
</template>
<style scoped>
.limits {
  padding: 16px;
  display: grid;
  gap: 8px;
  overflow-x: auto;
}
.limits header,
.limits label {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}
.limits p {
  margin: 0;
}
.limits button {
  justify-self: start;
}
</style>
