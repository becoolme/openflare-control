<script setup lang="ts">
import type { DoStatsInfo } from '../../composables/useConsoleApi'
definePageMeta({
  nav: 'DurableObjects',
  crumbs: () => [{ label: 'storage', to: '/storage' }, { label: 'durable objects' }],
})
const { activeCell } = useCellSelection()
const { data, pending, error } = await useAsyncData(
  () => `do:${activeCell.value}`,
  async () => {
    type ClassRow = { className:string; workerId:string; enableSql:boolean }
    if (!activeCell.value) return { classes: [] as ClassRow[] }
    return consoleApi<{ classes:ClassRow[] }>(`/api/v1/cells/${encodeURIComponent(activeCell.value)}/durable-object-classes`)
  },
  { watch: [activeCell] }
)
const classes = computed(() => data.value?.classes ?? [])
const statsByClass = ref<Record<string, DoStatsInfo>>({})
let statsSeq = 0
const formatBytes = (n: number | null | undefined) => {
  if (n === null || n === undefined) return '—'
  if (n < 1024) return `${n} B`
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KiB`
  return `${(n / (1024 * 1024)).toFixed(1)} MiB`
}
function total(field: 'instances'|'storageBytes') {
  if (!data.value || pending.value || error.value) return null
  let count=0
  for(const c of classes.value) {
    const n=statsByClass.value[c.workerId+':'+c.className]?.[field]
    if(n==null) return null
    count+=n
  }
  return count
}
const totalInstances = computed(()=>total('instances'))
const totalStorage = computed(()=>total('storageBytes'))
watch(
  [activeCell, classes],
  async () => {
    const seq = ++statsSeq
    statsByClass.value = {}
    if (!activeCell.value) {
      statsByClass.value = {}
      return
    }
    const rows = classes.value.slice(0, 100)
    const entries = await Promise.all(
      rows.map(async ({ className, workerId }) => {
        const key = workerId + ':' + className
        try {
          const stats = await consoleApi<DoStatsInfo>(
            `/api/v1/cells/${encodeURIComponent(activeCell.value)}/durable-objects/${encodeURIComponent(className)}/stats?workerId=${encodeURIComponent(workerId)}`
          )
          return [key, stats] as const
        } catch {
          return [key, null] as const
        }
      })
    )
    if (seq !== statsSeq) return
    statsByClass.value = Object.fromEntries(entries.filter(([, v]) => v)) as Record<
      string,
      DoStatsInfo
    >
  },
  { immediate: true }
)

/* real search */
const query = ref('')
const filtered = computed(() => {
  const q = query.value.trim().toLowerCase()
  if (!q) return classes.value
  return classes.value.filter(
    (c) => c.className.toLowerCase().includes(q) || c.workerId.toLowerCase().includes(q)
  )
})
</script>

<template><div class="wrap pg-do-list" style="display: flex; flex-direction: column; gap: 20px">

    <div style="display: flex; align-items: flex-end; justify-content: space-between; gap: 16px">
      <div>
        <div class="gl" style="margin-bottom: 6px; display: flex; gap: 8px; align-items: center"><ResourceBindingChip kind="do" />Storage &amp; Databases</div>
        <h1 style="margin: 0; font-size: 26px; font-weight: 600; letter-spacing: -0.03em">Durable Objects</h1>
        <p class="muted" style="margin: 6px 0 0; font-size: 13.5px">Declare and migrate classes in Worker settings.</p>
      </div>
      <NuxtLink to="/workers"><UiButton variant="primary"><UiIcon name="plus" />Deploy via a worker</UiButton></NuxtLink>
    </div>

    <div style="display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 12px">
      <UiMetricCard label="Classes"><template #value>{{ classes.length }}</template><UiMetricFoot>{{ activeCell || 'no cell selected' }}</UiMetricFoot></UiMetricCard>
      <UiMetricCard label="Instances"><template #value>{{ totalInstances ?? '—' }}</template><UiMetricFoot>{{ formatBytes(totalStorage) }} on disk</UiMetricFoot></UiMetricCard>
      <UiMetricCard label="Active now"><template #value>—</template><UiMetricFoot>the runtime has no liveness index</UiMetricFoot></UiMetricCard>
      <UiMetricCard label="Storage"><template #value>{{ formatBytes(totalStorage) }}</template><UiMetricFoot>all declared class dirs</UiMetricFoot></UiMetricCard>
    </div>

    <section class="card" style="padding: 0">
      <div style="display: flex; gap: 10px; align-items: center; padding: 12px 14px; border-bottom: 1px solid var(--b1)">
        <div class="inp" style="width: 280px; display: flex; align-items: center; gap: 8px; padding: 0 10px">
          <UiIcon name="search" />
          <input v-model="query" type="search" placeholder="Filter by class or worker…" aria-label="Filter classes" style="background: none; border: none; outline: none; color: inherit; font: inherit; width: 100%; padding: 7px 0" />
        </div>
        <div style="flex: 1"></div>
        <span class="muted" style="font-size: 12.5px">{{ filtered.length }} of {{ classes.length }}</span>
      </div>
      <table class="tbl">
        <thead><tr><th>Class</th><th>Worker</th><th>Bindings</th><th>Storage backend</th><th style="text-align: right">Instances</th><th style="text-align: right">Active</th><th style="text-align: right">Storage</th><th>Sampled</th><th></th></tr></thead>
        <tbody>
          <tr v-if="pending && !data"><td colspan="9" class="muted" style="padding: 18px">Loading classes…</td></tr>
          <tr v-else-if="error"><td colspan="9" style="padding: 18px; color: var(--err)">{{ error.message }}</td></tr>
          <tr v-else-if="classes.length === 0"><td colspan="9" class="muted" style="padding: 18px">No declared classes.</td></tr>
          <tr v-for="c in filtered" :key="c.workerId + ':' + c.className">
            <td><div class="nm"><NuxtLink :to="`/durable-objects/${encodeURIComponent(c.className)}?workerId=${encodeURIComponent(c.workerId)}`">{{ c.className }}</NuxtLink></div><div class="sm">{{ c.workerId }}</div></td>
            <td><span class="wk">{{ c.workerId }}</span></td>
            <td class="num dim">{{ statsByClass[c.workerId + ':' + c.className]?.bindings ?? '—' }}</td>
            <td><UiBadge tone="neu" dot>{{ c.enableSql ? 'SQLite' : 'KV' }}</UiBadge></td>
            <td class="num" style="text-align: right">{{ statsByClass[c.workerId + ':' + c.className]?.instances ?? '—' }}</td>
            <td class="num dim" style="text-align: right">—</td>
            <td class="num dim" style="text-align: right">{{ formatBytes(statsByClass[c.workerId + ':' + c.className]?.storageBytes) }}</td>
            <td class="num muted">{{ statsByClass[c.workerId + ':' + c.className]?.sampledAt ? new Date(statsByClass[c.workerId + ':' + c.className]!.sampledAt!).toLocaleTimeString() : 'waiting' }}</td>
            <td style="text-align: right"><NuxtLink :to="`/durable-objects/${encodeURIComponent(c.className)}?workerId=${encodeURIComponent(c.workerId)}`"><UiIcon name="chevr" /></NuxtLink></td>
          </tr>
        </tbody>
      </table>
      <div style="display: flex; align-items: center; justify-content: space-between; padding: 10px 14px; border-top: 1px solid var(--b1); font-size: 12.5px" class="muted">
        <span>{{ filtered.length }} class{{ filtered.length === 1 ? '' : 'es' }}</span>
      </div>
    </section>



  </div></template>
