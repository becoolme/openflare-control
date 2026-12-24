<script setup lang="ts">
import { useI18n } from '~/composables/useI18n'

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
const { t } = useI18n()
const route = useRoute()
const router = useRouter()
const { activeTeam } = useTeamSelection()
const form = reactive({ workers: '', level: '', q: '' })
watch(() => route.query, () => {
  for (const key of ['workers', 'level', 'q'] as const) form[key] = typeof route.query[key] === 'string' ? String(route.query[key]) : ''
}, { immediate: true, deep: true })
const rows = ref<TailRow[]>([])
const dropped = ref(0)
const LOG_LEVELS = ['debug', 'info', 'warn', 'error'] as const
const MAX_ROWS = 300
const paused = ref(false)
const pausedBuffer = ref<TailRow[]>([])
type ConnectionState = 'connecting' | 'connected' | 'retrying' | 'stopped'
const connection = ref<ConnectionState>('connecting')
const connectionLabel = computed(() => t(`tail.connection.${connection.value}`))
const connectionTone = computed(() =>
  connection.value === 'connected' ? 'ok' : connection.value === 'stopped' ? 'err' : 'warn'
)
const connectionAnnouncement = computed(() => {
  if (connection.value === 'connected') return t('tail.announce.connected')
  if (connection.value === 'connecting') return t('tail.announce.connecting')
  if (connection.value === 'retrying') return t('tail.announce.retrying')
  return t('tail.stoppedReconnect')
})
const emptyMessage = computed(() => {
  if (connection.value === 'stopped') return t('tail.emptyStopped')
  if (connection.value === 'retrying') return t('tail.emptyRetrying')
  return t('tail.waiting')
})
const error = ref('')
function resumeFromBuffer() {
  if (pausedBuffer.value.length)
    rows.value = [...pausedBuffer.value, ...rows.value].slice(0, MAX_ROWS)
  pausedBuffer.value = []
}
function togglePause() {
  paused.value = !paused.value
  if (paused.value) pausedBuffer.value = []
  else resumeFromBuffer()
}
function clearRows() {
  rows.value = []
  dropped.value = 0
  pausedBuffer.value = []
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
}
function start() {
  stop()
  // A (re)start begins a new stream: rows from the previous connection or
  // filter must not remain interleaved with post-change records.
  rows.value = []
  dropped.value = 0
  error.value = ''
  pausedBuffer.value = []
  connection.value = 'connecting'
  const es = new EventSource(`/api/v1/observability/tail?${params.value}`)
  source = es
  es.addEventListener('log', (event) => {
    if (source !== es) return
    let row: TailRow
    try {
      row = JSON.parse((event as MessageEvent).data) as TailRow
    } catch {
      return
    }
    if (paused.value) {
      pausedBuffer.value = [row, ...pausedBuffer.value].slice(0, MAX_ROWS)
      return
    }
    rows.value = [row, ...rows.value].slice(0, MAX_ROWS)
  })
  es.addEventListener('dropped', (event) => {
    if (source !== es) return
    try {
      const count = Number(JSON.parse((event as MessageEvent).data).count ?? 0)
      if (Number.isFinite(count)) dropped.value += count
    } catch {
      return
    }
  })
  es.onopen = () => {
    if (source !== es) return
    connection.value = 'connected'
    error.value = ''
  }
  es.onerror = () => {
    if (source !== es) return
    if (es.readyState === EventSource.CLOSED) {
      connection.value = 'stopped'
      error.value = t('tail.stoppedReconnect')
    } else {
      connection.value = 'retrying'
      error.value = t('tail.connectionInterrupted')
    }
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
      <div><div class="gl" style="margin-bottom:6px">{{ t('nav.group.observability') }}</div><h1 style="margin:0;font-size:26px;font-weight:600;letter-spacing:-0.03em">{{ t('nav.Tail') }}</h1><p class="muted" style="margin:6px 0 0;font-size:13.5px">{{ t('tail.subtitle') }}</p></div>
      <div style="display:flex;gap:8px"><UiButton variant="secondary" size="sm" @click="start">{{ t('tail.reconnect') }}</UiButton><UiButton variant="secondary" size="sm" @click="clearRows">{{ t('common.clear') }}</UiButton><UiButton variant="secondary" size="sm" @click="togglePause">{{ paused ? t('tail.resumeDisplay') : t('tail.pauseDisplay') }}</UiButton></div>
    </div>
    <form class="card" style="padding:12px;display:flex;gap:8px;flex-wrap:wrap" @submit.prevent="apply">
      <input v-model="form.workers" :aria-label="t('tail.workerIdsAria')" :placeholder="t('tail.workerIdsPlaceholder')" style="min-width:280px;flex:1">
      <UiSelect v-model="form.level" :aria-label="t('common.level')"><option value="">{{ t('tail.allLevels') }}</option><option v-for="level in LOG_LEVELS" :key="level" :value="level">{{ t('common.logLevel.' + level) }}</option></UiSelect>
      <input v-model="form.q" :aria-label="t('tail.messageContainsAria')" :placeholder="t('tail.messageContainsAria')">
      <UiButton type="submit">{{ t('common.apply') }}</UiButton>
    </form>
    <section class="card" style="padding:0">
      <div style="padding:10px 14px;border-bottom:1px solid var(--b1);display:flex;gap:10px;align-items:center">
        <UiBadge :tone="connectionTone" data-testid="tail-connection-badge">{{ connectionLabel }}</UiBadge>
        <span class="sr-only" role="status" data-testid="tail-connection-status">{{ connectionAnnouncement }}</span>
        <span v-if="dropped" class="muted" style="font-size:12px">{{ t('tail.recordsDropped', { count: dropped }) }}</span>
        <span v-if="pausedBuffer.length" class="muted" style="font-size:12px" data-testid="tail-paused-buffered">{{ t(pausedBuffer.length === 1 ? 'tail.recordsBufferedOne' : 'tail.recordsBufferedMany', { count: pausedBuffer.length }) }}</span>
        <span v-if="error" data-testid="tail-error" style="color:var(--err);font-size:12px">{{ error }}</span>
      </div>
      <div style="max-height:680px;overflow:auto"><table class="tbl" style="width:100%"><tbody>
        <tr v-for="row in rows" :key="row.id"><td class="mono" style="white-space:nowrap">{{ fmt(row.tsMs) }}</td><td><UiBadge :tone="row.level === 'error' ? 'err' : 'neu'">{{ row.level }}</UiBadge></td><td class="mono" style="font-size:12px">{{ row.workerId }}</td><td :title="row.message">{{ row.message }}</td></tr>
        <tr v-if="!rows.length"><td colspan="4" class="muted" data-testid="tail-empty" style="padding:18px">{{ emptyMessage }}</td></tr>
      </tbody></table></div>
    </section>
  </div>
</template>
