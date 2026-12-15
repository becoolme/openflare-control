<script setup lang="ts">
interface TailRow {
  id: string
  workerId: string
  tsMs: number
  level: string
  message: string
  status: number | null
  country: string | null
  clientIp: string | null
}
definePageMeta({
  nav: 'Tail',
  crumbs: () => [{ label: 'observability' }, { label: 'live tail' }],
})
const route = useRoute()
const router = useRouter()
const { activeTeam } = useTeamSelection()
const form = reactive({ workers: '', level: '', q: '' })
watch(() => route.query, () => {
  for (const key of ['workers', 'level', 'q'] as const) form[key] = typeof route.query[key] === 'string' ? String(route.query[key]) : ''
}, { immediate: true, deep: true })
const rows = ref<TailRow[]>([])
const dropped = ref(0)
const pausedSkipped = ref(0)
const connected = ref(false)
const error = ref('')
const paused = ref(false)
function togglePause() {
  paused.value = !paused.value
  if (paused.value) pausedSkipped.value = 0
}
function clearRows() {
  rows.value = []
  dropped.value = 0
  pausedSkipped.value = 0
}
let source: EventSource | null = null
const params = computed(() => {
  const p = new URLSearchParams()
  if (activeTeam.value) p.set('team', activeTeam.value)
  for (const key of ['workers', 'level', 'q'] as const) {
    const value = route.query[key]
    if (typeof value === 'string' && value) p.set(key, value)
  }
  return p.toString()
})
function stop() {
  source?.close()
  source = null
  connected.value = false
}
function start() {
  stop()
  error.value = ''
  pausedSkipped.value = 0
  const es = new EventSource(`/api/v1/observability/tail?${params.value}`)
  source = es
  es.addEventListener('log', (event) => {
    if (paused.value) {
      pausedSkipped.value++
      return
    }
    const row = JSON.parse((event as MessageEvent).data) as TailRow
    rows.value = [row, ...rows.value].slice(0, 300)
  })
  es.addEventListener('dropped', (event) => {
    dropped.value += Number(JSON.parse((event as MessageEvent).data).count ?? 0)
  })
  es.onopen = () => { connected.value = true; error.value = '' }
  es.onerror = () => {
    connected.value = false
    if (!error.value) error.value = 'Connection interrupted; the browser will retry automatically.'
  }
}
async function apply() {
  const query = { ...route.query }
  for (const key of ['workers', 'level', 'q'] as const) {
    if (form[key]) query[key] = form[key]
    else delete query[key]
  }
  await router.push({ path: route.path, query })
}
watch(params, () => { if (source) start() })
onMounted(start)
onBeforeUnmount(stop)
const fmt = (ms:number)=>new Date(ms).toLocaleTimeString()
</script>

<template>
  <div class="wrap" style="display:flex;flex-direction:column;gap:20px">
    <div style="display:flex;align-items:end;justify-content:space-between;gap:12px;flex-wrap:wrap">
      <div><div class="gl" style="margin-bottom:6px">Observability</div><h1 style="margin:0;font-size:26px;font-weight:600;letter-spacing:-0.03em">Live tail</h1><p class="muted" style="margin:6px 0 0;font-size:13.5px">Server-filtered stream, limited to 200 records per second.</p></div>
      <div style="display:flex;gap:8px"><UiButton variant="secondary" size="sm" @click="clearRows">Clear</UiButton><UiButton variant="secondary" size="sm" @click="togglePause">{{ paused ? 'Resume display' : 'Pause display' }}</UiButton></div>
    </div>
    <form class="card" style="padding:12px;display:flex;gap:8px;flex-wrap:wrap" @submit.prevent="apply">
      <input v-model="form.workers" aria-label="Worker ids" placeholder="Worker ids, comma separated" style="min-width:280px;flex:1">
      <UiSelect v-model="form.level" aria-label="Level"><option value="">All levels</option><option>debug</option><option>info</option><option>warn</option><option>error</option></UiSelect>
      <input v-model="form.q" aria-label="Message contains" placeholder="Message contains">
      <UiButton type="submit" size="sm">Apply</UiButton>
    </form>
    <section class="card" style="padding:0">
      <div style="padding:10px 14px;border-bottom:1px solid var(--b1);display:flex;gap:10px;align-items:center">
        <UiBadge :tone="connected ? 'ok' : 'err'">{{ connected ? 'connected' : 'disconnected' }}</UiBadge>
        <span v-if="dropped" class="muted" style="font-size:12px">{{ dropped }} records dropped by the server rate limiter</span>
        <span v-if="pausedSkipped" class="muted" style="font-size:12px" data-testid="tail-paused-skipped">{{ pausedSkipped }} record{{ pausedSkipped === 1 ? '' : 's' }} skipped while paused</span>
        <span v-if="error" style="color:var(--err);font-size:12px">{{ error }}</span>
      </div>
      <div style="max-height:680px;overflow:auto"><table class="tbl" style="width:100%"><tbody>
        <tr v-for="row in rows" :key="row.id"><td class="mono" style="white-space:nowrap">{{ fmt(row.tsMs) }}</td><td><UiBadge :tone="row.level === 'error' ? 'err' : 'neu'">{{ row.level }}</UiBadge></td><td class="mono" style="font-size:12px">{{ row.workerId }}</td><td>{{ row.message }}</td></tr>
        <tr v-if="!rows.length"><td colspan="4" class="muted" style="padding:18px">Waiting for matching log records…</td></tr>
      </tbody></table></div>
    </section>
  </div>
</template>
