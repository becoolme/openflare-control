<script setup lang="ts">
definePageMeta({
  nav: 'Analytics',
  crumbs: () => [{ label: 'observability' }, { label: 'analytics engine' }],
})
const { activeCell } = useCellSelection()
const { activeTeam } = useTeamSelection()
const caps = useCellCapabilities()
const enabled = computed(() => caps.has('analyticsEngine'))
// Datasets are created on first write by a Worker binding (Cloudflare
// semantics); the platform itself writes none, so the default is an
// obvious placeholder rather than a name that looks built-in.
const EXAMPLE_DATASET = 'my_dataset'
const dataset = ref(EXAMPLE_DATASET)
const sql = ref(`SELECT blob1, double1\nFROM ${EXAMPLE_DATASET}\nLIMIT 100`)
const rows = ref<Record<string, unknown>[]>([])
const columns = ref<string[]>([])
const running = ref(false)
const error = ref('')
// Set once a query reaches DONE, so an empty result reads as "0 rows"
// instead of the never-run placeholder.
const completed = ref<{ dataset: string; truncated: boolean } | null>(null)
const writeExample = `# wrangler.toml
[[analytics_engine_datasets]]
binding = "AE"
dataset = "${EXAMPLE_DATASET}"

// worker
env.AE.writeDataPoint({ indexes: ['key'], blobs: ['path'], doubles: [1] })`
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
  completed.value = null
  const queried = dataset.value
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
        completed.value = { dataset: queried, truncated: Boolean(data.op.result?.truncated) }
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
        <div v-else-if="running" class="muted" style="padding:18px">Waiting for the cell to finish the query…</div>
        <div v-else-if="completed" data-testid="ae-empty-result" style="padding:18px;display:flex;flex-direction:column;gap:6px">
          <strong>Query completed — 0 rows.</strong>
          <span class="muted" style="font-size:13px">Dataset <span class="mono">{{ completed.dataset }}</span> has no matching data points. A dataset only holds data after a Worker bound to it calls <span class="mono">writeDataPoint()</span>; the platform does not write logs here.</span>
        </div>
        <div v-else class="muted" style="padding:18px">Run a query to see results.</div>
        <div v-if="completed?.truncated && rows.length" class="muted" style="padding:8px 18px;font-size:12px">Result truncated by the cell's row/size limit.</div>
      </section>
      <section class="card" style="padding:14px;display:flex;flex-direction:column;gap:8px">
        <strong style="font-size:13.5px">Writing data</strong>
        <p class="muted" style="margin:0;font-size:13px">Datasets are created on first write — there is no built-in dataset. Bind one in a Worker, call <span class="mono">writeDataPoint()</span>, then query it here by the same dataset name.</p>
        <pre class="mono" data-testid="ae-write-example" style="margin:0;font-size:12px;white-space:pre-wrap">{{ writeExample }}</pre>
      </section>
    </template>
  </div>
</template>
