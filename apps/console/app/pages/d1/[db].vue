<script setup lang="ts">
/** Real D1 database detail: a working SQL console. Queries run as cell ops
 *  (the data plane executes SQLite on the cell); results render as tables.
 *  When no cell is connected the op stays PENDING and the UI says so. */
definePageMeta({
  key: (route) => route.fullPath,
  nav: 'D1',
  crumbs: () => [{ label: 'storage', to: '/storage' }, { label: 'd1', to: '/d1' }, { label: 'database' }],
})
const route = useRoute()
const dbName = computed(() => String((route.params as { db?: string }).db))
const { activeCell } = useCellSelection()
const action = useAction()

/* resolve database row by name */
interface D1Row {
  database_id: string
  team_id: string
  cluster_id: string
  name: string
}
const db = ref<D1Row | null>(null)
const notFound = ref(false)
let lookup = 0
async function resolveDb() {
  const request = ++lookup
  db.value = null
  if (!activeCell.value) return
  const data = await consoleApi<{ databases: D1Row[] }>(
    `/api/v1/cells/${encodeURIComponent(activeCell.value)}/d1/databases`
  )
  if (request !== lookup) return
  const matches = data.databases.filter((d) => d.name === dbName.value && (!route.query.id || d.database_id === route.query.id))
  db.value = matches.length === 1 ? matches[0]! : null
  notFound.value = !db.value
}
watch(activeCell, () => { void resolveDb() }, { immediate: true })

interface OpResult {
  status: string
  result?: unknown
  error?: string | null
}
/* D1 ops return a multi-statement envelope: result.results is an array of
 * per-statement { meta, results, success } — the rows live one level deeper.
 * Flat shapes are tolerated for forward/backward compat. */
function unwrapD1Result(result: unknown): { rows: Record<string, unknown>[]; meta: Record<string, unknown> | null } {
  const r = result as {
    results?: unknown
    rows?: Record<string, unknown>[]
    meta?: Record<string, unknown>
  } | null
  const outer = r?.results ?? r?.rows
  if (
    Array.isArray(outer) &&
    outer.length > 0 &&
    outer[0] !== null &&
    typeof outer[0] === 'object' &&
    Array.isArray((outer[0] as { results?: unknown }).results) &&
    ('meta' in (outer[0] as object) || 'success' in (outer[0] as object))
  ) {
    const first = outer[0] as { results: Record<string, unknown>[]; meta?: Record<string, unknown> }
    return { rows: first.results, meta: first.meta ?? null }
  }
  return { rows: (outer as Record<string, unknown>[]) ?? [], meta: r?.meta ?? null }
}

async function runQuery(sql: string): Promise<OpResult | undefined> {
  return action.run(
    async () => {
      const cell = activeCell.value
      const submitted = await consoleApi<{ opId: string }>(
        `/api/v1/cells/${encodeURIComponent(activeCell.value)}/d1/databases/${encodeURIComponent(db.value!.database_id)}/query`,
        { method: 'POST', body: { sql, params: [] } }
      )
      return waitForOp(cell, submitted.opId, 15_000)
    },
    { silent: true }
  )
}

/* SQL console */
const sql = ref('SELECT name, sql FROM sqlite_master WHERE type = \'table\' ORDER BY name;')
const running = ref(false)
const queryError = ref<string | null>(null)
const resultRows = ref<Record<string, unknown>[] | null>(null)
const resultMeta = ref('')
async function execute() {
  if (!sql.value.trim() || !db.value) return
  running.value = true
  queryError.value = null
  resultRows.value = null
  const op = await runQuery(sql.value)
  running.value = false
  if (!op) {
    queryError.value = 'op submit failed'
    return
  }
  if (op.status !== 'DONE') {
    queryError.value =
      op.status === 'PENDING'
        ? 'query op is still PENDING — no cell is connected to execute it'
        : op.error ?? `op ${op.status}`
    return
  }
  const { rows: rowsOut, meta: m } = unwrapD1Result(op.result)
  resultRows.value = rowsOut
  lastRawResult.value = op.result
  const changes = (m?.changes ?? 0) as number
  const rowsRead = (m?.rows_read ?? '—') as number | string
  const duration = (m?.duration ?? m?.duration_ms) as number | undefined
  resultMeta.value = m
    ? `${rowsOut.length} row${rowsOut.length === 1 ? '' : 's'} · ${changes} changes · ${rowsRead} read${duration !== undefined ? ` · ${Math.round(duration)} ms` : ''}`
    : `${rowsOut.length} row${rowsOut.length === 1 ? '' : 's'}`
}
const columns = computed(() => {
  if (!resultRows.value?.length) return []
  const cols: string[] = []
  for (const row of resultRows.value.slice(0, 50)) {
    for (const k of Object.keys(row)) if (!cols.includes(k)) cols.push(k)
  }
  return cols
})

/* schema browser: tables through a real query */
const tables = ref<string[]>([])
async function loadSchema() {
  if (!db.value) return
  const op = await runQuery('SELECT name FROM sqlite_master WHERE type = \'table\' AND name NOT LIKE \'sqlite_%\' AND name NOT LIKE \'_litestream%\' ORDER BY name;')
  if (op?.status === 'DONE') {
    const { rows } = unwrapD1Result(op.result)
    tables.value = rows.map((r) => r.name as string)
  }
}
watch(db, () => {
  if (db.value) void loadSchema()
})
function browseTable(t: string) {
  sql.value = `SELECT * FROM "${t}" LIMIT 100;`
  void execute()
}
async function copyId() {
  if (!db.value) return
  await navigator.clipboard.writeText(db.value.database_id)
  useToasts().ok('database id copied')
}

/* ---------- cell value viewer: click any cell to inspect full JSON ---------- */
const viewerOpen = ref(false)
const viewerTitle = ref('')
const viewerText = ref('')
function openViewer(title: string, value: unknown) {
  viewerTitle.value = title
  viewerText.value =
    typeof value === 'string' ? value : JSON.stringify(value, null, 2) ?? 'null'
  viewerOpen.value = true
}
async function copyViewer() {
  await navigator.clipboard.writeText(viewerText.value)
  useToasts().ok('copied')
}

/* ---------- raw response viewer ---------- */
const lastRawResult = ref<unknown>(null)
function openRawResult() {
  if (lastRawResult.value == null) return
  openViewer('raw query result', lastRawResult.value)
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
  const cols = createCols.value
    .filter((c) => c.name.trim())
    .map((c) => {
      let d = `"${c.name.trim()}" ${c.type}`
      if (c.pk) d += ' PRIMARY KEY'
      if (c.notNull) d += ' NOT NULL'
      return d
    })
  if (cols.length === 0) return ''
  return `CREATE TABLE "${t}" (\n  ${cols.join(',\n  ')}\n);`
})
async function submitCreate() {
  createError.value = null
  if (!createSql.value) {
    createError.value = 'Table name and at least one column are required.'
    return
  }
  const op = await runQuery(createSql.value)
  if (op?.status === 'DONE') {
    createOpen.value = false
    createName.value = ''
    createCols.value = [{ name: 'id', type: 'INTEGER', pk: true, notNull: true }]
    useToasts().ok('table created')
    await loadSchema()
  } else {
    createError.value = op?.error ?? `op ${op?.status ?? 'submit failed'}`
  }
}
</script>

<template><div class="wrap pg-d1" style="display: flex; flex-direction: column; gap: 18px">
    <div v-if="notFound" style="padding: 30px 0">
      <h1 style="font-size: 20px; margin: 0 0 8px">Database not found</h1>
      <p class="muted" style="font-size: 13.5px">No D1 database named <span class="mono">{{ dbName }}</span> on this cell.</p>
      <NuxtLink to="/d1" style="color: var(--accent); font-size: 13.5px">← Back to D1</NuxtLink>
    </div>
    <template v-else>
    <div style="display: flex; align-items: flex-end; justify-content: space-between; gap: 16px">
      <div>
        <div class="gl" style="margin-bottom: 6px; display: flex; gap: 8px; align-items: center"><ResourceBindingChip kind="d1" />D1 database</div>
        <h1 style="margin: 0; font-size: 26px; font-weight: 600; letter-spacing: -0.03em; font-family: 'Geist Mono', monospace">{{ dbName }}</h1>
        <p class="muted" style="margin: 6px 0 0; font-size: 13.5px; display: flex; gap: 10px; align-items: center">
          <span class="mono">{{ db?.database_id }}</span>
          <UiIconButton icon="copy" :size="12" label="Copy ID" style="width: 22px; height: 22px" @click="copyId" />
          <span v-if="db">team <span class="mono" style="color: var(--t2)">{{ db.team_id }}</span></span>
        </p>
      </div>
    </div>

    <div style="display: grid; grid-template-columns: 240px minmax(0, 1fr); gap: 12px; align-items: start">
      <section class="card" style="padding: 12px">
        <div class="ch-h" style="margin-bottom: 8px; display: flex; align-items: center; justify-content: space-between"><span class="t">Tables</span><span style="display: flex; gap: 2px"><UiIconButton icon="plus" :size="12" label="New table" style="width: 22px; height: 22px" @click="createOpen = true" /><UiIconButton icon="redo" :size="12" label="Reload" style="width: 22px; height: 22px" @click="loadSchema" /></span></div>
        <div v-if="tables.length === 0" class="muted" style="font-size: 12.5px">No user tables yet — or the schema query is still pending on the cell.</div>
        <a v-for="t in tables" :key="t" href="#" class="mono" style="display: block; padding: 5px 6px; border-radius: 5px; font-size: 12.5px; color: var(--accent)" @click.prevent="browseTable(t)">{{ t }}</a>
        <UiButton variant="secondary" size="sm" style="margin-top: 8px; width: 100%" @click="createOpen = true"><UiIcon name="plus" :size="12" />New table</UiButton>
      </section>

      <section class="card" style="padding: 0">
        <div style="padding: 12px 14px; border-bottom: 1px solid var(--b1); display: flex; gap: 10px; align-items: center">
          <span class="sec-t" style="font-size: 14px">SQL console</span>
          <span class="muted" style="font-size: 12px">executes as a cell op against the real SQLite file</span>
        </div>
        <div style="padding: 12px 14px; display: flex; flex-direction: column; gap: 10px">
          <textarea
            v-model="sql"
            rows="5"
            spellcheck="false"
            class="mono"
            style="padding: 10px; background: var(--s2); border: 1px solid var(--b1); border-radius: 6px; color: inherit; font-size: 12.5px; resize: vertical"
            @keydown.meta.enter="execute"
            @keydown.ctrl.enter="execute"
          />
          <div style="display: flex; align-items: center; gap: 10px">
            <UiButton variant="primary" size="sm" :disabled="running" @click="execute">{{ running ? 'Running…' : 'Run query' }}</UiButton>
            <span class="muted" style="font-size: 12px">⌘⏎ to run</span>
            <div style="flex: 1"></div>
            <span v-if="resultMeta" class="mono dim" style="font-size: 12px">{{ resultMeta }}</span>
            <a v-if="lastRawResult" href="#" style="font-size: 12px; color: var(--accent)" @click.prevent="openRawResult">raw json</a>
          </div>
          <div v-if="queryError" style="color: var(--err); font-size: 12.5px">{{ queryError }}</div>
        </div>
        <table v-if="resultRows && resultRows.length > 0" class="tbl" style="border-top: 1px solid var(--b1)">
          <thead><tr><th v-for="c in columns" :key="c" class="mono">{{ c }}</th></tr></thead>
          <tbody>
            <tr v-for="(row, i) in resultRows.slice(0, 200)" :key="i">
              <td
                v-for="c in columns"
                :key="c"
                class="mono sm"
                style="max-width: 320px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; cursor: pointer"
                :title="'click to inspect'"
                @click="openViewer(`${c} — row ${i + 1}`, row[c])"
              >{{ row[c] === null ? 'NULL' : typeof row[c] === 'object' ? JSON.stringify(row[c]) : String(row[c]) }}</td>
            </tr>
          </tbody>
        </table>
        <div v-else-if="resultRows" class="muted" style="padding: 14px; font-size: 13px; border-top: 1px solid var(--b1)">Query succeeded — no rows returned.</div>
      </section>
    </div>

    <!-- cell / raw json viewer -->
    <Teleport to="body">
      <div v-if="viewerOpen" class="dlg-backdrop" @click.self="viewerOpen = false">
        <div class="dlg" role="dialog" aria-label="Value viewer" style="width: 560px">
          <div style="padding: 14px 18px; border-bottom: 1px solid var(--b1); display: flex; align-items: center; justify-content: space-between">
            <span class="mono" style="font-weight: 600; font-size: 13px">{{ viewerTitle }}</span>
            <UiIconButton icon="copy" :size="13" label="Copy" style="width: 26px; height: 26px" @click="copyViewer" />
          </div>
          <div style="padding: 14px 18px; max-height: 60vh; overflow: auto">
            <pre class="mono" style="margin: 0; font-size: 12px; white-space: pre-wrap; word-break: break-all">{{ viewerText }}</pre>
          </div>
          <div style="padding: 12px 18px; border-top: 1px solid var(--b1); display: flex; justify-content: flex-end">
            <UiButton variant="secondary" size="sm" @click="viewerOpen = false">Close</UiButton>
          </div>
        </div>
      </div>
    </Teleport>

    <ResourceMetricHistory v-if="db && activeCell" kind="d1" :path="`/api/v1/cells/${encodeURIComponent(activeCell)}/d1/databases/${encodeURIComponent(db.database_id)}/stats`" />
    <D1Migrations v-if="db" :key="db.database_id" :cell="activeCell" :database="db.database_id" />

    <!-- create table dialog -->
    <Teleport to="body">
      <div v-if="createOpen" class="dlg-backdrop" @click.self="createOpen = false">
        <div class="dlg" role="dialog" aria-label="Create table" style="width: 560px">
          <div style="padding: 14px 18px; border-bottom: 1px solid var(--b1); font-weight: 600">Create table</div>
          <div style="padding: 14px 18px; display: flex; flex-direction: column; gap: 12px; max-height: 64vh; overflow: auto">
            <label style="display: flex; flex-direction: column; gap: 6px; font-size: 13px">
              <span class="muted">Table name</span>
              <input v-model="createName" class="mono" placeholder="users" style="padding: 7px 10px; background: var(--s2); border: 1px solid var(--b1); border-radius: 6px; color: inherit; font: inherit; outline: none" />
            </label>
            <div style="display: flex; flex-direction: column; gap: 6px">
              <div class="mono dim" style="font-size: 11px; display: grid; grid-template-columns: 1fr 110px 52px 64px 28px; gap: 6px"><span>column</span><span>type</span><span>pk</span><span>not null</span><span></span></div>
              <div v-for="(col, i) in createCols" :key="i" style="display: grid; grid-template-columns: 1fr 110px 52px 64px 28px; gap: 6px; align-items: center">
                <input v-model="col.name" class="mono" placeholder="name" style="padding: 6px 8px; background: var(--s2); border: 1px solid var(--b1); border-radius: 6px; color: inherit; font: inherit; font-size: 12px; outline: none" />
                <select v-model="col.type" class="mono" style="padding: 6px 8px; background: var(--s2); border: 1px solid var(--b1); border-radius: 6px; color: inherit; font: inherit; font-size: 12px; outline: none">
                  <option>INTEGER</option><option>TEXT</option><option>REAL</option><option>BLOB</option>
                </select>
                <input v-model="col.pk" type="checkbox" style="justify-self: center" />
                <input v-model="col.notNull" type="checkbox" style="justify-self: center" />
                <UiIconButton icon="trash" :size="12" label="Remove column" style="width: 24px; height: 24px" :disabled="createCols.length <= 1" @click="removeCol(i)" />
              </div>
              <UiButton variant="secondary" size="sm" style="align-self: flex-start" @click="addCol"><UiIcon name="plus" :size="12" />Add column</UiButton>
            </div>
            <pre v-if="createSql" class="mono dim" style="margin: 0; font-size: 11.5px; padding: 8px 10px; background: var(--s2); border-radius: 6px; white-space: pre-wrap">{{ createSql }}</pre>
            <p v-if="createError" style="color: var(--err); font-size: 12.5px; margin: 0">{{ createError }}</p>
            <div style="display: flex; justify-content: flex-end; gap: 8px">
              <UiButton variant="secondary" @click="createOpen = false">Cancel</UiButton>
              <UiButton variant="primary" :disabled="!createSql" @click="submitCreate">Create table</UiButton>
            </div>
          </div>
        </div>
      </div>
    </Teleport>
    </template>
  </div></template>
