<script setup lang="ts">
/** Real logs: plane_logs rows for this worker, polled. Levels and outcomes
 *  come straight from the runtime's invocation records. */
definePageMeta({
  nav: 'Workers',
  crumbs: (r) => [{ label: 'workers', to: '/workers' }, { label: decodeURIComponent(String(r.params.name ?? '')), to: `/workers/${encodeURIComponent(String(r.params.name))}?team=${encodeURIComponent(String(r.query.team ?? ''))}` }, { label: 'logs' }],
})
const route = useRoute()
const router = useRouter()
const name = computed(() => String((route.params as { name?: string }).name))
const { detail, refresh } = useWorkerDetail(name)
const { activeCell } = useCellSelection()

interface LogRow {
  id: string
  workerId: string
  tsMs: number
  level: string
  kind: string
  message: string | null
  outcome: string | null
  status: number | null
}
interface LogPage { logs: LogRow[]; nextCursor: string | null; hasMore: boolean }
const logs = ref<LogRow[]>([])
const loading = ref(false)
const fetchError = ref('')
const nextCursor = ref<string | null>(null)
const live = ref(true)
const historical = ref(false)
const form = reactive({ q: '', level: '', outcome: '', kind: '', since: '', until: '' })
const filterKeys = ['q', 'level', 'outcome', 'kind', 'since', 'until'] as const
const filters = computed(() => {
  const params = new URLSearchParams()
  for (const key of filterKeys) {
    const value = route.query[key]
    if (typeof value === 'string' && value) params.set(key, value)
  }
  return params.toString()
})
const hasEndTime = computed(() => Boolean(route.query.until))
watch(filters, (encoded) => {
  const params = new URLSearchParams(encoded)
  for (const key of ['q', 'level', 'outcome', 'kind'] as const) form[key] = params.get(key) ?? ''
  for (const key of ['since', 'until'] as const) {
    const value = params.get(key)
    const date = new Date(Number(value))
    form[key] = value && Number.isFinite(date.getTime()) ? date.toISOString().slice(0, -1) : ''
  }
}, { immediate: true })
const url = computed(() => {
  const w = detail.value?.worker
  return w && activeCell.value
    ? `/api/v1/cells/${encodeURIComponent(activeCell.value)}/logs?workerId=${encodeURIComponent(w.workerId)}&limit=200&${filters.value}`
    : ''
})
let seq = 0
let newestId: string | null = null
let timer: ReturnType<typeof setTimeout>
function schedule(delay: number) {
  clearTimeout(timer)
  if (live.value && !hasEndTime.value && !historical.value && url.value) timer = setTimeout(() => void load(newestId === null ? 'latest' : 'tail'), delay)
}
async function load(mode: 'latest' | 'older' | 'tail') {
  if (!url.value || (mode === 'older' && !nextCursor.value)) return
  const id = ++seq
  clearTimeout(timer)
  if (mode === 'older') historical.value = true
  if (mode === 'latest') historical.value = false
  const suffix = mode === 'older' ? '&before=' + encodeURIComponent(nextCursor.value!)
    : mode === 'tail' ? '&afterId=' + newestId : ''
  loading.value = true
  let delay = 5000
  try {
    const data = await consoleApi<LogPage>(url.value + suffix)
    if (seq !== id) return
    fetchError.value = ''
    if (mode === 'tail') {
      if (data.logs.length) {
        newestId = data.logs[data.logs.length - 1]!.id
        const merged = new Map([...logs.value, ...data.logs].map((row) => [row.id, row]))
        const ordered = [...merged.values()].sort((a,b) => b.tsMs - a.tsMs || compareId(b.id, a.id))
        logs.value = ordered.slice(0, 200)
        const end = logs.value.at(-1)
        if (end && (nextCursor.value || ordered.length > 200)) nextCursor.value = `${end.tsMs}:${end.id}`
      }
      if (data.hasMore) delay = 250
    } else {
      logs.value = data.logs
      nextCursor.value = data.nextCursor
      newestId = data.logs.reduce((max, row) => compareId(row.id, max) > 0 ? row.id : max, '0')
    }
  } catch (e) {
    if (seq === id) fetchError.value = e instanceof Error ? e.message : String(e)
  } finally {
    if (seq === id) { loading.value = false; schedule(delay) }
  }
}
function compareId(a: string, b: string) { return a.length - b.length || a.localeCompare(b) }
async function applyFilters() {
  const query = { ...route.query }
  for (const key of filterKeys) {
    const value = form[key]
    if (!value) delete query[key]
    else if (key === 'since' || key === 'until') query[key] = String(Date.parse(value + 'Z'))
    else query[key] = value
  }
  if (router.resolve({ path: route.path, query }).fullPath === route.fullPath) await load('latest')
  else await router.push({ path: route.path, query })
}
watch(url, () => {
  ++seq
  clearTimeout(timer)
  logs.value = []
  fetchError.value = ''
  nextCursor.value = null
  newestId = null
  void load('latest')
}, { immediate: true })
watch(live, () => schedule(0))
onMounted(() => void refresh())
onBeforeUnmount(() => { ++seq; clearTimeout(timer) })

const fmtTs = (ms: number) => new Date(ms).toLocaleString()
const levelTone = (l: string) => (l === 'error' ? 'err' : l === 'warn' ? 'neu' : undefined)
</script>

<template>
  <section class="card" style="padding: 0">
    <div style="display: flex; align-items: center; gap: 10px; padding: 12px 16px; border-bottom: 1px solid var(--b1)">
      <span class="sec-t" style="font-size: 14px">Logs</span>
      <span class="mono dim" style="font-size: 12px">{{ logs.length }} rows</span>
      <div style="flex: 1"></div>
      <UiButton variant="secondary" size="sm" @click="load('latest')"><UiIcon name="redo" :size="12" />Refresh</UiButton>
    </div>
    <form class="tbar" @submit.prevent="applyFilters">
      <input v-model="form.q" class="tbar-q" type="search" placeholder="Search messages" aria-label="Search messages" maxlength="256">
      <UiSelect v-model="form.level" aria-label="Level"><option value="">All levels</option><option v-for="level in ['debug','info','warn','error']" :key="level">{{ level }}</option></UiSelect>
      <UiSelect v-model="form.kind" aria-label="Kind"><option value="">All kinds</option><option v-for="k in ['log','exception','outcome','cron']" :key="k">{{ k }}</option></UiSelect>
      <input v-model="form.outcome" class="log-outcome" placeholder="Outcome" aria-label="Outcome" maxlength="64">
      <div class="tbar-range">
        <label class="inp-grp" title="UTC">From<input v-model="form.since" type="datetime-local" step="0.001" aria-label="From (UTC)"></label>
        <label class="inp-grp" title="UTC">To<input v-model="form.until" type="datetime-local" step="0.001" :min="form.since" aria-label="To (UTC)"></label>
      </div>
      <div class="tbar-end">
        <label class="chk-inline"><input type="checkbox" :checked="live && !hasEndTime && !historical" :disabled="hasEndTime || historical" @change="live = ($event.target as HTMLInputElement).checked">Live</label>
        <UiButton type="submit" variant="primary" size="sm">Apply</UiButton>
      </div>
    </form>
    <div v-if="fetchError" role="status" style="padding: 16px; color: var(--err)">{{ fetchError }}</div>
    <div v-if="loading && !logs.length" style="padding: 16px"><UiSkeleton :lines="6" label="Loading logs…" /></div>
    <div v-else-if="!fetchError && !logs.length" class="muted" style="padding: 16px">No matching logs.</div>
    <table v-else-if="logs.length" class="tbl">
      <thead><tr><th style="width: 100px">Time</th><th style="width: 80px">Level</th><th style="width: 110px">Kind</th><th>Message</th><th style="width: 90px">Outcome</th><th style="width: 70px">Status</th></tr></thead>
      <tbody>
        <tr v-for="l in logs" :key="l.id">
          <td class="mono sm">{{ fmtTs(l.tsMs) }}</td>
          <td><UiBadge :tone="levelTone(l.level) ?? 'neu'">{{ l.level }}</UiBadge></td>
          <td class="sm">{{ l.kind }}</td>
          <td class="mono sm" style="word-break: break-all">{{ l.message ?? '—' }}</td>
          <td class="sm">{{ l.outcome ?? '—' }}</td>
          <td class="num">{{ l.status ?? '—' }}</td>
        </tr>
      </tbody>
    </table>
    <div v-if="historical || nextCursor" class="log-pager">
      <UiButton v-if="historical" size="sm" @click="load('latest')">Latest</UiButton>
      <UiButton v-if="nextCursor" size="sm" :disabled="loading" @click="load('older')">Older logs</UiButton>
    </div>
  </section>
</template>

<style scoped>
.log-outcome { width: 130px; }
.log-pager { display: flex; justify-content: center; gap: 8px; padding: 12px 16px; border-top: 1px solid var(--b1); }
</style>
