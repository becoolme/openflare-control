<script setup lang="ts">
/** D1 database detail, split into tabs (`?tab=`): overview, a table explorer,
 *  the SQL console, metric history, migrations and settings. Queries run as
 *  cell ops (the data plane executes SQLite on the cell); when no cell is
 *  connected the op stays PENDING and the UI says so. */
import { paramText } from '~/utils/routeParam'
import type { D1BoundWorker } from '~/components/D1Settings.vue'
import {
  cellText,
  columnsOf,
  downloadText,
  opFailure,
  quoteIdent,
  runD1Query,
  statementSummary,
  toCsv,
  unwrapD1Statements,
  type D1Statement,
} from '~/utils/d1'

definePageMeta({
  // switching tabs / tables only changes the query: keep the page mounted
  key: (route) => `${route.path}?id=${String(route.query.id ?? '')}`,
  nav: 'D1',
  crumbs: (r) => [{ label: 'storage', to: '/storage' }, { label: 'd1', to: '/d1' }, { label: paramText(r.params.db) }],
})
const route = useRoute()
const dbName = computed(() => String((route.params as { db?: string }).db))
const { activeCell } = useCellSelection()
const { principal, legacyBasicAuth } = useConsoleAuth()
/** D1 management pages are admin-only; a member session (or a future
 *  read-only credential) must not get the insert form. While the principal
 *  is still loading we do not flash the form disabled. */
const canWriteD1 = computed(
  () => legacyBasicAuth.value || principal.value === null || principal.value.kind === 'admin'
)
/** Snapshot-browse links pin a time-travel position in the query; there is no
 *  write path into a snapshot, so the insert form must stay disabled. */
const snapshotBrowse = computed(() => Boolean(route.query.bookmark ?? route.query.at))

/* ---------- tabs ---------- */
const TABS = [
  { key: 'overview', label: 'Overview' },
  { key: 'tables', label: 'Tables' },
  { key: 'console', label: 'Console' },
  { key: 'metrics', label: 'Metrics' },
  { key: 'insights', label: 'Insights' },
  { key: 'migrations', label: 'Migrations' },
  { key: 'time-travel', label: 'Time Travel' },
  { key: 'transfer', label: 'Transfer' },
  { key: 'settings', label: 'Settings' },
] as const
type TabKey = (typeof TABS)[number]['key']
const tab = computed<TabKey>(() => {
  const t = String(route.query.tab ?? '')
  return (TABS.find((x) => x.key === t)?.key ?? 'overview') as TabKey
})
const tabTo = (key: TabKey, extra: Record<string, string> = {}) => {
  const query: Record<string, string> = {}
  if (route.query.id) query.id = String(route.query.id)
  if (key !== 'overview') query.tab = key
  return { path: route.path, query: { ...query, ...extra } }
}
const selectedTable = computed(() => (route.query.table ? String(route.query.table) : null))

/* ---------- resolve database row by name ---------- */
interface D1Row {
  database_id: string
  team_id: string
  cluster_id: string
  name: string
  /** Set by the plane when this handle points at a read replica. */
  read_only?: boolean
}
const db = ref<D1Row | null>(null)
const notFound = ref(false)
const loadError = ref<string | null>(null)
let lookup = 0
async function resolveDb() {
  const request = ++lookup
  db.value = null
  loadError.value = null
  notFound.value = false
  if (!activeCell.value) return
  try {
    const data = await consoleApi<{ databases: D1Row[] }>(`/api/v1/cells/${encodeURIComponent(activeCell.value)}/d1/databases`)
    if (request !== lookup) return
    const matches = data.databases.filter((d) => d.name === dbName.value && (!route.query.id || d.database_id === route.query.id))
    db.value = matches.length === 1 ? matches[0]! : null
    notFound.value = !db.value
  } catch (e) {
    if (request !== lookup) return
    db.value = null
    notFound.value = false
    loadError.value = e instanceof Error ? e.message : String(e)
  }
}
watch(activeCell, () => void resolveDb(), { immediate: true })
const dbPath = computed(() => (db.value ? `/api/v1/cells/${encodeURIComponent(activeCell.value)}/d1/databases/${encodeURIComponent(db.value.database_id)}` : ''))
const readOnlyConnection = computed(() => db.value?.read_only === true)
const query = (sql: string) => runD1Query(activeCell.value, db.value!.database_id, sql)

/* ---------- overview: data-plane snapshot + control-plane op ledger ---------- */
interface D1Stats {
  sizeBytes: number | null
  tableCount: number | null
  indexCount: number | null
  ops: number
  pendingOps: number
  failedOps: number
  lastOpAt: string | null
  sampledAt: string | null
  /** Whole-window query totals; null when the runtime is too old to count
   *  queries or none were observed in the window. */
  queries24h: {
    reads: number
    writes: number
    rowsRead: number
    rowsWritten: number
    errors: Record<string, number>
    latencyCount: number
    meanMs: number | null
    p50Ms: number | null
    p99Ms: number | null
  } | null
}
const errorTotal = (q: D1Stats['queries24h']) =>
  q ? Object.values(q.errors).reduce((a, b) => a + b, 0) : 0
const stats = ref<D1Stats | null>(null)
async function loadStats() {
  try {
    stats.value = await consoleApi<D1Stats>(`${dbPath.value}/stats`)
  } catch {
    stats.value = null
  }
}
const ago = (iso: string | null) => {
  if (!iso) return 'never'
  const s = Math.max(0, Math.round((Date.now() - new Date(iso).getTime()) / 1000))
  return s < 60 ? `${s}s ago` : s < 3600 ? `${Math.round(s / 60)}m ago` : s < 86400 ? `${Math.round(s / 3600)}h ago` : `${Math.round(s / 86400)}d ago`
}

/* ---------- bound workers ---------- */
const workers = ref<D1BoundWorker[] | null>(null)
const workersError = ref('')
async function loadWorkers() {
  workersError.value = ''
  try {
    workers.value = (await consoleApi<{ workers: D1BoundWorker[] }>(`${dbPath.value}/workers`)).workers
  } catch (e) {
    workersError.value = e instanceof Error ? e.message : String(e)
  }
}

/* ---------- table list ---------- */
const tables = ref<string[]>([])
const tablesLoaded = ref(false)
const schemaError = ref<string | null>(null)
async function loadSchema() {
  if (!db.value) return
  const databaseId = db.value.database_id
  schemaError.value = null
  try {
    // Views are browsable too; the table explorer disables inserts for them.
    const op = await query("SELECT name FROM sqlite_master WHERE type IN ('table', 'view') AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_litestream%' ORDER BY name, type;")
    if (db.value?.database_id !== databaseId) return
    if (op.status === 'DONE') {
      const [first] = unwrapD1Statements(op.result)
      // runtime-internal bookkeeping tables (e.g. _of_dedup) are not user-queryable
      tables.value = (first?.rows ?? []).map((r) => r.name as string).filter((n) => !n.startsWith('_of_') && !n.startsWith('_cf_'))
      tablesLoaded.value = true
    } else {
      // Keep any previously loaded list under the error banner instead of
      // discarding it for a blank "no tables" claim.
      tablesLoaded.value = false
      schemaError.value = opFailure(op)
    }
  } catch (e) {
    if (db.value?.database_id !== databaseId) return
    tablesLoaded.value = false
    schemaError.value = e instanceof Error ? e.message : String(e)
  }
}

watch(db, () => {
  if (!db.value) return
  void loadSchema()
  void loadStats()
  void loadWorkers()
})

async function copyId() {
  if (!db.value) return
  await navigator.clipboard.writeText(db.value.database_id)
  useToasts().ok('database id copied')
}

/* ---------- SQL console ---------- */
const MAX_ROWS = 200
const sql = ref("SELECT name, sql FROM sqlite_master WHERE type = 'table' ORDER BY name;")
const running = ref(false)
const queryError = ref<string | null>(null)
const statements = ref<(D1Statement & { cols: string[] })[] | null>(null)
const lastRawResult = ref<unknown>(null)
async function execute() {
  const text = sql.value.trim()
  if (!text || !db.value || running.value) return
  running.value = true
  queryError.value = null
  statements.value = null
  lastRawResult.value = null
  remember(text)
  const op = await query(sql.value)
  running.value = false
  if (op.status !== 'DONE') {
    queryError.value = opFailure(op)
    return
  }
  lastRawResult.value = op.result
  statements.value = unwrapD1Statements(op.result).map((s) => ({ ...s, cols: columnsOf(s.rows) }))
}
function exportResult(s: D1Statement & { cols: string[] }, i: number, format: 'csv' | 'json') {
  const stem = `${db.value?.name ?? 'd1'}-result${statements.value && statements.value.length > 1 ? `-${i + 1}` : ''}`
  if (format === 'csv') downloadText(`${stem}.csv`, toCsv(s.rows, columnsOf(s.rows, s.rows.length)), 'text/csv')
  else downloadText(`${stem}.json`, JSON.stringify(s.rows, null, 2) + '\n', 'application/json')
}
function openInConsole(text: string, executeNow = true) {
  sql.value = text
  void navigateTo(tabTo('console'))
  if (executeNow) void execute()
}

/* query history: per database, this browser only */
const HISTORY_MAX = 30
const historyOpen = ref(false)
const history = ref<string[]>([])
const historyKey = computed(() => (db.value ? `openflare:d1-history:${db.value.database_id}` : ''))
function readHistory() {
  try {
    const raw = historyKey.value ? localStorage.getItem(historyKey.value) : null
    const parsed: unknown = raw ? JSON.parse(raw) : []
    history.value = Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === 'string') : []
  } catch {
    history.value = []
  }
}
function writeHistory() {
  try {
    if (historyKey.value) localStorage.setItem(historyKey.value, JSON.stringify(history.value))
  } catch {
    /* storage unavailable: history stays in memory */
  }
}
function remember(text: string) {
  history.value = [text, ...history.value.filter((h) => h !== text)].slice(0, HISTORY_MAX)
  writeHistory()
}
function clearHistory() {
  history.value = []
  writeHistory()
}
function pickHistory(text: string) {
  sql.value = text
  historyOpen.value = false
}
watch(historyKey, readHistory, { immediate: true })

/* ---------- cell value viewer: click any cell to inspect full JSON ---------- */
const viewerOpen = ref(false)
const viewerTitle = ref('')
const viewerText = ref('')
function openViewer(title: string, value: unknown) {
  viewerTitle.value = title
  viewerText.value = typeof value === 'string' ? value : JSON.stringify(value, null, 2) ?? 'null'
  viewerOpen.value = true
}
async function copyViewer() {
  await navigator.clipboard.writeText(viewerText.value)
  useToasts().ok('copied')
}
function openRawResult() {
  if (lastRawResult.value == null) return
  openViewer('Raw query result', lastRawResult.value)
}

/* ---------- create table ---------- */
const createOpen = ref(false)
const createName = ref('')
const createError = ref<string | null>(null)
interface ColDraft {
  name: string
  type: 'INTEGER' | 'TEXT' | 'REAL' | 'BLOB'
  pk: boolean
  notNull: boolean
}
const createCols = ref<ColDraft[]>([{ name: 'id', type: 'INTEGER', pk: true, notNull: true }])
function addCol() {
  createCols.value.push({ name: '', type: 'TEXT', pk: false, notNull: false })
}
function removeCol(i: number) {
  createCols.value.splice(i, 1)
}
const createSql = computed(() => {
  const t = createName.value.trim()
  if (!t || createCols.value.length === 0) return ''
  const named = createCols.value.filter((c) => c.name.trim())
  // SQLite allows one PRIMARY KEY clause: several pk columns become a table constraint
  const pks = named.filter((c) => c.pk).map((c) => quoteIdent(c.name.trim()))
  const cols = named.map((c) => {
    let d = `${quoteIdent(c.name.trim())} ${c.type}`
    if (c.pk && pks.length === 1) d += ' PRIMARY KEY'
    if (c.notNull) d += ' NOT NULL'
    return d
  })
  if (cols.length === 0) return ''
  if (pks.length > 1) cols.push(`PRIMARY KEY (${pks.join(', ')})`)
  return `CREATE TABLE ${quoteIdent(t)} (\n  ${cols.join(',\n  ')}\n);`
})
const creating = ref(false)
async function submitCreate() {
  createError.value = null
  if (!createSql.value) {
    createError.value = 'Table name and at least one column are required.'
    return
  }
  creating.value = true
  const name = createName.value.trim()
  const op = await query(createSql.value)
  creating.value = false
  if (op.status === 'DONE') {
    createOpen.value = false
    createName.value = ''
    createCols.value = [{ name: 'id', type: 'INTEGER', pk: true, notNull: true }]
    useToasts().ok('table created')
    await loadSchema()
    void navigateTo(tabTo('tables', { table: name }))
  } else {
    createError.value = opFailure(op)
  }
}
</script>

<template><div class="wrap pg-d1">
    <div v-if="loadError" style="padding: 30px 0">
      <h1 style="font-size: 20px; margin: 0 0 8px">Database could not be loaded</h1>
      <p class="muted" role="alert" style="font-size: 13.5px; color: var(--err)">{{ loadError }}</p>
      <UiButton variant="primary" size="sm" @click="resolveDb">Retry</UiButton>
      <NuxtLink class="lnk" to="/d1" style="font-size: 13.5px; margin-left: 10px">← Back to D1</NuxtLink>
    </div>
    <div v-else-if="notFound" style="padding: 30px 0">
      <h1 style="font-size: 20px; margin: 0 0 8px">Database not found</h1>
      <p class="muted" style="font-size: 13.5px">No D1 database named <span class="mono">{{ dbName }}</span> on this cell.</p>
      <NuxtLink class="lnk" to="/d1" style="font-size: 13.5px">← Back to D1</NuxtLink>
    </div>
    <template v-else>
    <div>
      <div class="gl" style="margin-bottom: 6px; display: flex; gap: 8px; align-items: center"><ResourceBindingChip kind="d1" />D1 database</div>
      <h1 style="margin: 0; font-size: 26px; font-weight: 600; letter-spacing: -0.03em; font-family: 'Geist Mono', monospace">{{ dbName }}</h1>
      <p class="muted" style="margin: 6px 0 0; font-size: 13.5px; display: flex; flex-wrap: wrap; gap: 10px; align-items: center">
        <span class="mono" style="min-width: 0; overflow-wrap: anywhere">{{ db?.database_id }}</span>
        <UiIconButton icon="copy" label="Copy ID" @click="copyId" />
        <span v-if="db">team <span class="mono" style="color: var(--t2)">{{ db.team_id }}</span></span>
      </p>
    </div>

    <UiTabs><UiTab v-for="t in TABS" :key="t.key" :to="tabTo(t.key)" :active="tab === t.key" :aria-current="tab === t.key ? 'page' : undefined">{{ t.label }}</UiTab></UiTabs>

    <template v-if="db">
    <!-- ============ overview ============ -->
    <template v-if="tab === 'overview'">
      <div class="d1-ov">
        <UiMetricCard label="Database size">
          <template #value><UiNum :value="stats?.sizeBytes ?? null" kind="bytes" /></template>
          <UiMetricFoot>{{ stats?.sampledAt ? `sampled ${ago(stats.sampledAt)}` : 'not reported yet' }}</UiMetricFoot>
        </UiMetricCard>
        <UiMetricCard label="Tables">
          <template #value><UiNum :value="stats?.tableCount ?? null" /></template>
          <UiMetricFoot>{{ stats?.indexCount ?? '—' }} indexes</UiMetricFoot>
        </UiMetricCard>
        <UiMetricCard label="Operations">
          <template #value><UiNum :value="stats?.ops ?? null" /></template>
          <UiMetricFoot>last {{ ago(stats?.lastOpAt ?? null) }}</UiMetricFoot>
        </UiMetricCard>
        <UiMetricCard label="Failed / pending ops">
          <template #value><span :style="stats?.failedOps ? 'color: var(--err)' : ''">{{ stats?.failedOps ?? '—' }}</span><small> / {{ stats?.pendingOps ?? '—' }}</small></template>
          <UiMetricFoot>control-plane op ledger</UiMetricFoot>
        </UiMetricCard>
        <UiMetricCard label="Reads / writes (24h)">
          <template #value>
            <template v-if="stats?.queries24h">
              <UiNum :value="stats.queries24h.reads" /><small> / </small><UiNum :value="stats.queries24h.writes" />
            </template>
            <template v-else>—</template>
          </template>
          <UiMetricFoot>
            <template v-if="stats?.queries24h">
              <UiNum :value="stats.queries24h.rowsRead" /> rows read · <UiNum :value="stats.queries24h.rowsWritten" /> written<template v-if="errorTotal(stats.queries24h)">
                · <span style="color: var(--err)"><UiNum :value="errorTotal(stats.queries24h)" /> errors</span></template>
            </template>
            <template v-else>not reported yet</template>
          </UiMetricFoot>
        </UiMetricCard>
        <UiMetricCard label="Query latency (24h)">
          <template #value><UiNum :value="stats?.queries24h?.p50Ms ?? null" kind="duration" /><small> p50</small></template>
          <UiMetricFoot>
            <template v-if="stats?.queries24h">
              p99 <UiNum :value="stats.queries24h.p99Ms" kind="duration" /> · bucket upper bound
            </template>
            <template v-else>not reported yet</template>
          </UiMetricFoot>
        </UiMetricCard>
      </div>
      <div class="d1-2col">
        <section class="card d1-panel">
          <div class="d1-ph"><span class="sec-t">Tables</span><span class="dim">{{ tables.length }}</span><div style="flex: 1"></div><NuxtLink :to="tabTo('tables')" class="d1-more">Explore tables →</NuxtLink></div>
          <div v-if="schemaError" class="d1-pad" role="alert" style="color: var(--err); font-size: 12.5px">Could not load schema: {{ schemaError }} <UiButton size="sm" @click="loadSchema">Retry</UiButton></div>
          <div v-else-if="tablesLoaded && tables.length === 0" class="muted d1-pad">No user tables yet.</div>
          <div v-else class="d1-chips">
            <NuxtLink v-for="t in tables.slice(0, 24)" :key="t" :to="tabTo('tables', { table: t })" class="mono d1-chip">{{ t }}</NuxtLink>
            <span v-if="tables.length > 24" class="dim" style="font-size: 12px">+{{ tables.length - 24 }} more</span>
          </div>
        </section>
        <section class="card d1-panel">
          <div class="d1-ph"><span class="sec-t">Bound Workers</span><span class="dim">{{ workers?.length ?? '—' }}</span><div style="flex: 1"></div><NuxtLink :to="tabTo('settings')" class="d1-more">Settings →</NuxtLink></div>
          <div v-if="workersError" class="d1-pad" role="alert" style="color: var(--err); font-size: 12.5px">{{ workersError }} <UiButton size="sm" style="margin-left: 10px" @click="loadWorkers">Retry</UiButton></div>
          <div v-else-if="workers && workers.length === 0" class="muted d1-pad">No Worker binds this database yet.</div>
          <div v-else-if="workers" class="d1-chips">
            <NuxtLink v-for="w in workers" :key="w.workerId" :to="workerPath(w)" class="d1-chip"><span class="mono">{{ w.name }}</span><span class="dim"> · {{ w.bindingNames.map((n) => `env.${n}`).join(', ') }}</span></NuxtLink>
          </div>
        </section>
      </div>
    </template>

    <!-- ============ tables ============ -->
    <div v-else-if="tab === 'tables'" class="d1-main">
      <section class="card" style="padding: 12px">
        <div class="ch-h" style="margin-bottom: 8px; display: flex; align-items: center; justify-content: space-between"><span class="t">Tables</span><UiIconButton icon="redo" label="Reload" @click="loadSchema" /></div>
        <div v-if="schemaError" role="alert" style="font-size: 12.5px; color: var(--err)">Could not load schema: {{ schemaError }} <UiButton size="sm" @click="loadSchema">Retry</UiButton></div>
        <div v-else-if="tables.length === 0" class="muted" style="font-size: 12.5px">{{ tablesLoaded ? 'No user tables yet.' : 'Loading schema…' }}</div>
        <NuxtLink
          v-for="t in tables"
          :key="t"
          :to="tabTo('tables', { table: t })"
          class="mono d1-tbl"
          :class="{ on: selectedTable === t }"
          :aria-current="selectedTable === t ? 'true' : undefined"
        >{{ t }}</NuxtLink>
        <UiButton variant="secondary" size="sm" style="margin-top: 8px; width: 100%" @click="createOpen = true"><UiIcon name="plus" :size="12" />New table</UiButton>
      </section>
      <D1TableExplorer
        v-if="selectedTable"
        :cell="activeCell"
        :database="db.database_id"
        :table="selectedTable"
        :read-only="readOnlyConnection"
        :snapshot="snapshotBrowse"
        :can-write="canWriteD1"
        @query="openInConsole"
        @inspect="openViewer"
      />
      <section v-else class="card d1-pad muted" style="font-size: 13px">Select a table to browse its rows and schema.</section>
    </div>

    <!-- ============ console ============ -->
    <section v-else-if="tab === 'console'" class="card" style="padding: 0">
      <div class="d1-ph">
        <span class="sec-t">SQL console</span>
        <span class="muted" style="font-size: 12px">executes as a cell op against the real SQLite file</span>
      </div>
      <div style="padding: 12px 14px; display: flex; flex-direction: column; gap: 10px">
        <textarea
          v-model="sql"
          rows="6"
          spellcheck="false"
          class="mono"
          aria-label="SQL"
          @keydown.meta.enter="execute"
          @keydown.ctrl.enter="execute"
        />
        <div style="display: flex; align-items: center; gap: 10px">
          <UiButton variant="primary" size="sm" :disabled="running" @click="execute">{{ running ? 'Running…' : 'Run query' }}</UiButton>
          <span class="muted" style="font-size: 12px">⌘⏎ to run · separate statements with <span class="mono">;</span></span>
          <div style="flex: 1"></div>
          <a class="lnk" v-if="lastRawResult" href="#" style="font-size: 12px" @click.prevent="openRawResult">raw json</a>
          <UiButton variant="secondary" size="sm" :aria-expanded="historyOpen" @click="historyOpen = !historyOpen">History<span class="dim" style="margin-left: 4px">{{ history.length }}</span></UiButton>
        </div>
        <div v-if="historyOpen" class="d1-hist" role="list" aria-label="Query history">
          <div v-if="history.length === 0" class="muted" style="padding: 10px; font-size: 12.5px">No queries yet — they are kept in this browser.</div>
          <button v-for="(h, i) in history" :key="i" type="button" role="listitem" class="mono d1-hist-i" :title="h" @click="pickHistory(h)">{{ h }}</button>
          <div v-if="history.length" style="padding: 6px 10px; text-align: right"><a class="lnk" href="#" style="font-size: 12px" @click.prevent="clearHistory">Clear history</a></div>
        </div>
        <div v-if="queryError" style="color: var(--err); font-size: 12.5px">{{ queryError }}</div>
      </div>
      <div v-for="(s, si) in statements ?? []" :key="si" class="d1-stmt" :aria-label="`Statement ${si + 1} result`">
        <div class="d1-stmt-h">
          <span v-if="statements!.length > 1" class="sec-t" style="font-size: 12.5px">Statement {{ si + 1 }}</span>
          <span class="mono dim">{{ statementSummary(s) }}</span>
          <div style="flex: 1"></div>
          <template v-if="s.rows.length">
            <UiButton variant="secondary" size="sm" @click="exportResult(s, si, 'csv')">Export CSV</UiButton>
            <UiButton variant="secondary" size="sm" @click="exportResult(s, si, 'json')">Export JSON</UiButton>
          </template>
        </div>
        <div v-if="s.rows.length > MAX_ROWS" class="d1-trunc">Showing the first {{ MAX_ROWS }} of {{ s.rows.length.toLocaleString('en-US') }} rows — export to get all of them.</div>
        <div v-if="s.rows.length > 0" style="overflow-x: auto">
          <table class="tbl">
            <thead><tr><th v-for="c in s.cols" :key="c" class="mono">{{ c }}</th></tr></thead>
            <tbody>
              <tr v-for="(row, i) in s.rows.slice(0, MAX_ROWS)" :key="i">
                <td v-for="c in s.cols" :key="c" class="mono sm d1-cell">
                  <button
                    type="button"
                    class="d1-cell-btn"
                    :class="{ dim: row[c] === null }"
                    :aria-label="`Inspect ${c} in row ${i + 1}`"
                    title="Inspect full value"
                    @click="openViewer(`${c} — row ${i + 1}`, row[c])"
                  >{{ cellText(row[c]) }}</button>
                </td>
              </tr>
            </tbody>
          </table>
        </div>
        <div v-else class="muted" style="padding: 12px 14px; font-size: 13px">Query succeeded — no rows returned.</div>
      </div>
    </section>

    <!-- ============ metrics ============ -->
    <div v-else-if="tab === 'metrics'" class="d1-metrics">
      <D1QueryMetrics :path="`${dbPath}/stats`" />
      <ResourceMetricHistory kind="d1" :path="`${dbPath}/stats`" />
    </div>

    <!-- ============ insights ============ -->
    <D1Insights v-else-if="tab === 'insights'" :key="db.database_id" :path="dbPath" :tables="tables" @open-in-console="(shape) => openInConsole(shape, false)" @open-table="(table) => navigateTo(tabTo('tables', { table }))" />

    <!-- ============ migrations ============ -->
    <D1Migrations v-else-if="tab === 'migrations'" :key="db.database_id" :cell="activeCell" :database="db.database_id" />

    <!-- ============ time travel ============ -->
    <D1TimeTravel v-else-if="tab === 'time-travel'" :key="db.database_id" :cell="activeCell" :db="db" @restored="loadSchema(); loadStats()" />
    <D1Transfer v-else-if="tab === 'transfer'" :key="db.database_id" :cell="activeCell" :db="db" />

    <!-- ============ settings ============ -->
    <D1Settings v-else-if="tab === 'settings'" :cell="activeCell" :db="db" :workers="workers" :workers-error="workersError" @deleted="navigateTo('/d1')" @retry-workers="loadWorkers" />
    </template>

    <!-- cell / raw json viewer -->
    <UiDialog :open="viewerOpen" label="Value viewer" width="560px" @close="viewerOpen = false">
      <div class="dlg-h">
        <span>{{ viewerTitle }}</span>
        <span class="dlg-h-acts"><UiIconButton icon="copy" :size="13" label="Copy" @click="copyViewer" /></span>
      </div>
      <div class="dlg-body">
        <pre class="dlg-pre mono" style="max-height: 56vh">{{ viewerText }}</pre>
        <div class="dlg-acts">
          <UiButton variant="secondary" @click="viewerOpen = false">Close</UiButton>
        </div>
      </div>
    </UiDialog>

    <!-- create table dialog -->
    <UiDialog :open="createOpen" label="Create table" width="560px" @close="createOpen = false">
      <template #title>Create table</template>
      <div class="dlg-body">
        <label>
          Table name
          <input v-model="createName" class="inp mono" placeholder="users" />
        </label>
        <div class="dlg-field">
          Columns
          <div style="color: var(--t3); font-size: 11.5px; display: grid; grid-template-columns: minmax(0, 1fr) 110px 52px 64px 28px; gap: 6px"><span>column</span><span>type</span><span>pk</span><span>not null</span><span></span></div>
          <div v-for="(col, i) in createCols" :key="i" style="display: grid; grid-template-columns: minmax(0, 1fr) 110px 52px 64px 28px; gap: 6px; align-items: center">
            <input v-model="col.name" class="inp mono" placeholder="name" />
            <UiSelect v-model="col.type" class="mono">
              <option>INTEGER</option><option>TEXT</option><option>REAL</option><option>BLOB</option>
            </UiSelect>
            <input v-model="col.pk" type="checkbox" style="justify-self: center" />
            <input v-model="col.notNull" type="checkbox" style="justify-self: center" />
            <UiIconButton icon="trash" label="Remove column" :disabled="createCols.length <= 1" @click="removeCol(i)" />
          </div>
          <UiButton variant="secondary" size="sm" style="align-self: flex-start" @click="addCol"><UiIcon name="plus" :size="12" />Add column</UiButton>
        </div>
        <pre v-if="createSql" class="dlg-pre mono" style="color: var(--t2)">{{ createSql }}</pre>
        <p v-if="createError" style="color: var(--err); font-size: 12.5px; margin: 0">{{ createError }}</p>
        <div class="dlg-acts">
          <UiButton variant="secondary" @click="createOpen = false">Cancel</UiButton>
          <UiButton variant="primary" :disabled="!createSql || creating" @click="submitCreate">Create table</UiButton>
        </div>
      </div>
    </UiDialog>
    </template>
  </div></template>
<style scoped>
.pg-d1 {
  display: flex;
  flex-direction: column;
  gap: 18px;
}
.pg-d1 :deep(.sub) {
  margin-top: -6px;
}
.d1-ov {
  display: grid;
  grid-template-columns: repeat(4, minmax(0, 1fr));
  gap: 12px;
}
.d1-metrics {
  display: grid;
  gap: 12px;
  min-width: 0;
  align-items: start;
}
.d1-2col {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 12px;
  align-items: start;
}
.d1-main {
  display: grid;
  grid-template-columns: 220px minmax(0, 1fr);
  gap: 12px;
  align-items: start;
}
@media (max-width: 900px) {
  .d1-ov { grid-template-columns: repeat(2, minmax(0, 1fr)); }
  .d1-2col, .d1-main { grid-template-columns: minmax(0, 1fr); }
}
.d1-panel {
  padding: 0;
}
.d1-ph {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 12px 14px;
  border-bottom: 1px solid var(--b1);
  font-size: 12.5px;
}
.d1-ph .sec-t {
  font-size: 14px;
}
.d1-more {
  color: var(--t1);
  text-decoration: underline;
  text-decoration-color: var(--b2);
  text-underline-offset: 3px;
  font-size: 12.5px;
}
.d1-pad {
  padding: 14px;
  font-size: 13px;
}
.d1-chips {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  padding: 12px 14px;
}
.d1-chip {
  padding: 3px 8px;
  border: 1px solid var(--b1);
  border-radius: 5px;
  font-size: 12.5px;
  color: var(--t1);
  text-decoration: none;
}
.d1-chip:hover {
  background: var(--s2);
}
.d1-tbl {
  display: block;
  padding: 5px 8px;
  border-radius: 5px;
  font-size: 12.5px;
  color: var(--t1);
  text-decoration: none;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.d1-tbl:hover,
.d1-tbl.on {
  background: var(--s2);
}
.d1-tbl.on {
  font-weight: 600;
}
.d1-hist {
  border: 1px solid var(--b1);
  border-radius: 6px;
  max-height: 260px;
  overflow-y: auto;
}
.d1-hist-i {
  display: block;
  width: 100%;
  text-align: left;
  padding: 7px 10px;
  border: 0;
  border-bottom: 1px solid var(--b1);
  background: none;
  color: var(--t1);
  font-size: 12px;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  cursor: pointer;
}
.d1-hist-i:hover {
  background: var(--s2);
}
.d1-stmt {
  border-top: 1px solid var(--b1);
}
.d1-stmt-h {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 8px 14px;
  font-size: 12px;
}
.d1-trunc {
  margin: 0 14px 8px;
  padding: 6px 10px;
  border-radius: 5px;
  font-size: 12px;
  background: color-mix(in srgb, var(--warn, #d97706) 12%, transparent);
  color: var(--t1);
}
.d1-cell {
  max-width: 320px;
}
.d1-cell-btn {
  display: block;
  width: 100%;
  max-width: 320px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  border: 0;
  padding: 0;
  background: none;
  color: inherit;
  font: inherit;
  text-align: left;
  cursor: pointer;
}
</style>
