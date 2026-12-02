<script setup lang="ts">
/** Cron Events: recent scheduled() runs of this worker, rebuilt from the
 *  runtime's `kind=cron` log records. Every record of a run carries kind
 *  "cron"; the record with an outcome closes the run, so walking newest →
 *  oldest each outcome opens a group and the lines before it belong to it. */
definePageMeta({
  nav: 'Workers',
  crumbs: (r) => [{ label: 'workers', to: '/workers' }, { label: decodeURIComponent(String(r.params.name ?? '')), to: `/workers/${encodeURIComponent(String(r.params.name))}?team=${encodeURIComponent(String(r.query.team ?? ''))}` }, { label: 'cron events' }],
})
const route = useRoute()
const name = computed(() => String((route.params as { name?: string }).name))
const { detail, refresh } = useWorkerDetail(name)
const { activeCell } = useCellSelection()

interface LogRow {
  id: string
  tsMs: number
  level: string
  message: string | null
  outcome: string | null
}
interface Run {
  key: string
  endMs: number
  cron: string
  scheduled: string
  outcome: string
  level: string
  lines: LogRow[]
}

const rows = ref<LogRow[]>([])
const loading = ref(false)
const error = ref('')
const open = ref<string | null>(null)
let timer: ReturnType<typeof setTimeout>

const url = computed(() => {
  const w = detail.value?.worker
  return w && activeCell.value
    ? `/api/v1/cells/${encodeURIComponent(activeCell.value)}/logs?workerId=${encodeURIComponent(w.workerId)}&kind=cron&limit=1000`
    : ''
})

async function load() {
  if (!url.value) return
  loading.value = true
  try {
    const data = await consoleApi<{ logs: LogRow[] }>(url.value)
    rows.value = data.logs
    error.value = ''
  } catch (e) {
    error.value = e instanceof Error ? e.message : String(e)
  } finally {
    loading.value = false
    clearTimeout(timer)
    timer = setTimeout(() => void load(), 10000)
  }
}

const runs = computed<Run[]>(() => {
  const out: Run[] = []
  let cur: Run | null = null
  for (const r of rows.value) {
    if (r.outcome) {
      const m = /^cron (.*?) scheduled (\S+)/.exec(r.message ?? '')
      cur = { key: r.id, endMs: r.tsMs, cron: m?.[1] ?? '', scheduled: m?.[2] ?? '', outcome: r.outcome, level: r.level, lines: [] }
      out.push(cur)
    } else if (cur) {
      cur.lines.push(r)
    }
  }
  return out.slice(0, 100)
})

watch(url, () => { rows.value = []; void load() }, { immediate: true })
onMounted(() => void refresh())
onBeforeUnmount(() => clearTimeout(timer))

const fmt = (iso: string | number) => (iso ? new Date(iso).toLocaleString() : '—')
const delay = (r: Run) => {
  const s = Date.parse(r.scheduled)
  return Number.isFinite(s) ? Math.max(0, r.endMs - s) : null
}
</script>

<template>
  <section class="card" style="padding: 0">
    <div style="display: flex; align-items: center; gap: 10px; padding: 12px 16px; border-bottom: 1px solid var(--b1)">
      <span class="sec-t" style="font-size: 14px">Cron events</span>
      <span class="mono dim" style="font-size: 12px">{{ runs.length }} runs</span>
      <div style="flex: 1"></div>
      <UiButton variant="secondary" size="sm" @click="load()"><UiIcon name="redo" :size="12" />Refresh</UiButton>
    </div>
    <div v-if="error" role="status" style="padding: 16px; color: var(--err)">{{ error }}</div>
    <div v-if="loading && !runs.length" class="muted" style="padding: 16px">Loading…</div>
    <div v-else-if="!error && !runs.length" class="muted" style="padding: 16px">
      No cron runs yet. Add a cron trigger in Settings; each scheduled() invocation appears here.
    </div>
    <table v-else-if="runs.length" class="tbl">
      <thead>
        <tr>
          <th style="width: 190px">Scheduled</th>
          <th style="width: 140px">Cron</th>
          <th style="width: 110px">Outcome</th>
          <th style="width: 100px">Started late</th>
          <th>Logs</th>
        </tr>
      </thead>
      <tbody>
        <template v-for="r in runs" :key="r.key">
          <tr style="cursor: pointer" @click="open = open === r.key ? null : r.key">
            <td class="mono sm">{{ fmt(r.scheduled) }}</td>
            <td class="mono sm">{{ r.cron || '—' }}</td>
            <td><UiBadge :tone="r.outcome === 'ok' ? 'ok' : 'err'" dot>{{ r.outcome }}</UiBadge></td>
            <td class="num">{{ delay(r) === null ? '—' : delay(r)! + ' ms' }}</td>
            <td class="sm">{{ r.lines.length }} line{{ r.lines.length === 1 ? '' : 's' }}</td>
          </tr>
          <tr v-if="open === r.key">
            <td colspan="5" style="padding: 8px 16px 12px">
              <div v-if="!r.lines.length" class="muted sm">No console output.</div>
              <div v-for="l in [...r.lines].reverse()" :key="l.id" class="mono sm" style="word-break: break-all" :style="l.level === 'error' ? 'color: var(--err)' : ''">
                {{ new Date(l.tsMs).toLocaleTimeString() }} {{ l.message }}
              </div>
            </td>
          </tr>
        </template>
      </tbody>
    </table>
  </section>
</template>
