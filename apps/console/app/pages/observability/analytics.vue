<script setup lang="ts">
definePageMeta({
  nav: 'Analytics',
  crumbs: () => [{ label: 'observability' }, { label: 'analytics engine' }],
})
const { activeCell } = useCellSelection()
const { activeTeam } = useTeamSelection()
const caps = useCellCapabilities()
const enabled = computed(() => caps.has('analyticsEngine'))
const dataset = ref('openflare_logs')
const sql = ref('SELECT blob1, double1\nFROM openflare_logs\nLIMIT 100')
const rows = ref<Record<string, unknown>[]>([])
const columns = ref<string[]>([])
const running = ref(false)
const error = ref('')
interface Op {
  status: string
  result?: { rows_json?: string; rows?: number; truncated?: boolean } | null
  error?: string | null
}
async function run() {
  if (!activeCell.value || !activeTeam.value) return
  running.value = true
  error.value = ''
  rows.value = []
  columns.value = []
  try {
    const cell = encodeURIComponent(activeCell.value)
    const submission = await consoleApi<{ opId: string }>(`/api/v1/cells/${cell}/analytics/query`, {
      method: 'POST',
      body: JSON.stringify({ teamId: activeTeam.value, dataset: dataset.value, sql: sql.value }),
    })
    for (let attempt = 0; attempt < 120; attempt++) {
      await new Promise((resolve) => setTimeout(resolve, 500))
      const data = await consoleApi<{ op: Op }>(`/api/v1/cells/${cell}/analytics/ops/${submission.opId}`)
      if (data.op.status === 'DONE') {
        const parsed = JSON.parse(data.op.result?.rows_json || '[]') as Record<string, unknown>[]
        rows.value = parsed
        columns.value = [...new Set(parsed.flatMap((row) => Object.keys(row)))]
        return
      }
      if (data.op.status === 'FAILED' || data.op.status === 'EXPIRED') throw new Error(data.op.error || `Query ${data.op.status.toLowerCase()}`)
    }
    throw new Error('Timed out waiting for the analytics query')
  } catch (e) {
    error.value = e instanceof Error ? e.message : String(e)
  } finally {
    running.value = false
  }
}
</script>

<template>
  <div class="wrap" style="display:flex;flex-direction:column;gap:20px">
    <div><div class="gl" style="margin-bottom:6px">Observability</div><h1 style="margin:0;font-size:26px;font-weight:600;letter-spacing:-0.03em">Analytics Engine</h1><p class="muted" style="margin:6px 0 0;font-size:13.5px">Run SQL against cell-reported Analytics Engine datasets.</p></div>
    <section v-if="!enabled" class="card" style="padding:18px"><strong>Analytics Engine is not enabled on the active cell.</strong><p class="muted">The page requires the cell capability <span class="mono">analyticsEngine=true</span>.</p></section>
    <template v-else>
      <section class="card" style="padding:14px;display:flex;flex-direction:column;gap:10px">
        <label style="display:flex;gap:8px;align-items:center">Dataset <input v-model="dataset" class="mono" style="max-width:260px"></label>
        <textarea v-model="sql" class="mono" rows="8" style="width:100%;resize:vertical" spellcheck="false" />
        <div><UiButton :disabled="running || !activeTeam" @click="run">{{ running ? 'Running…' : 'Run query' }}</UiButton><span v-if="!activeTeam" class="muted" style="margin-left:8px;font-size:12px">Select a team first.</span></div>
        <div v-if="error" role="alert" style="color:var(--err)">{{ error }}</div>
      </section>
      <section class="card" style="padding:0;overflow:auto">
        <table v-if="rows.length" class="tbl" style="width:100%"><thead><tr><th v-for="c in columns" :key="c" style="text-align:left">{{ c }}</th></tr></thead><tbody><tr v-for="(row,i) in rows" :key="i"><td v-for="c in columns" :key="c" class="mono">{{ row[c] == null ? 'null' : typeof row[c] === 'object' ? JSON.stringify(row[c]) : String(row[c]) }}</td></tr></tbody></table>
        <div v-else class="muted" style="padding:18px">{{ running ? 'Waiting for the cell to finish the query…' : 'Run a query to see results.' }}</div>
      </section>
    </template>
  </div>
</template>
