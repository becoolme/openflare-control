<script setup lang="ts">
/** One D1 table: paginated rows (with total count), its schema
 *  (PRAGMA table_info / index_list / foreign_key_list + the CREATE statement),
 *  and a generated insert form. Data and schema load in one multi-statement
 *  op each so the Add data tab can be gated before it is opened. */
import {
  cellText,
  columnsOf,
  opFailure,
  quoteIdent,
  quoteText,
  runD1Query,
  unwrapD1Statements,
  type D1Row,
} from '../utils/d1'
import { insertGuardReason, type D1Column } from '../utils/d1Insert'

const props = defineProps<{
  cell: string
  database: string
  table: string
  /** The connection is read-only (a future replica/snapshot connection). */
  readOnly?: boolean
  /** The table is being browsed at a time-travel snapshot. */
  snapshot?: boolean
  /** False when the signed-in user may read but not write this database. */
  canWrite?: boolean
}>()
const emit = defineEmits<{ query: [sql: string]; inspect: [title: string, value: unknown] }>()

const PAGE = 50
const view = ref<'data' | 'schema' | 'insert'>('data')
/** An insert happened while this view was hidden: reload on the next visit. */
const dataDirty = ref(false)

/* ---------- data ---------- */
const page = ref(0)
const total = ref<number | null>(null)
const rows = ref<D1Row[] | null>(null)
const dataError = ref<string | null>(null)
const dataLoading = ref(false)
const cols = computed(() => columnsOf(rows.value ?? []))
const pageSql = computed(
  () => `SELECT * FROM ${quoteIdent(props.table)} LIMIT ${PAGE} OFFSET ${page.value * PAGE};`
)
let dataSeq = 0
async function loadData() {
  const seq = ++dataSeq
  dataLoading.value = true
  dataError.value = null
  const op = await runD1Query(
    props.cell,
    props.database,
    `SELECT COUNT(*) AS n FROM ${quoteIdent(props.table)}; ${pageSql.value}`
  )
  if (seq !== dataSeq) return
  dataLoading.value = false
  if (op.status !== 'DONE') {
    dataError.value = opFailure(op)
    rows.value = null
    return
  }
  const [count, data] = unwrapD1Statements(op.result)
  total.value = data ? Number(count?.rows[0]?.n ?? NaN) : null
  rows.value = (data ?? count)?.rows ?? []
  if (Number.isNaN(total.value)) total.value = null
}
const pages = computed(() =>
  total.value === null ? null : Math.max(1, Math.ceil(total.value / PAGE))
)
const rangeLabel = computed(() => {
  if (!rows.value) return ''
  if (rows.value.length === 0) return total.value ? `page ${page.value + 1} is empty` : '0 rows'
  const from = page.value * PAGE + 1
  const to = page.value * PAGE + rows.value.length
  return `${from.toLocaleString('en-US')}–${to.toLocaleString('en-US')} of ${total.value === null ? '?' : total.value.toLocaleString('en-US')} rows`
})
const hasNext = computed(() =>
  total.value === null ? (rows.value?.length ?? 0) === PAGE : (page.value + 1) * PAGE < total.value
)
function go(delta: number) {
  page.value = Math.max(0, page.value + delta)
  void loadData()
}

/* ---------- schema ---------- */
interface IndexInfo {
  name: string
  unique: number
  origin: string
  partial: number
}
interface ForeignKey {
  table: string
  from: string
  to: string | null
  on_update: string
  on_delete: string
}
const schema = ref<{
  columns: D1Column[]
  indexes: IndexInfo[]
  foreignKeys: ForeignKey[]
  createSql: string | null
  tableType: string | null
} | null>(null)
const schemaError = ref<string | null>(null)
const schemaLoading = ref(false)
let schemaSeq = 0
async function loadSchema() {
  const seq = ++schemaSeq
  schemaLoading.value = true
  schemaError.value = null
  const t = quoteIdent(props.table)
  const op = await runD1Query(
    props.cell,
    props.database,
    `PRAGMA table_info(${t}); PRAGMA index_list(${t}); PRAGMA foreign_key_list(${t}); SELECT type, sql FROM sqlite_master WHERE type IN ('table', 'view') AND name = ${quoteText(props.table)};`
  )
  if (seq !== schemaSeq) return
  schemaLoading.value = false
  if (op.status !== 'DONE') {
    schemaError.value = opFailure(op)
    schema.value = null
    return
  }
  const [c, i, f, s] = unwrapD1Statements(op.result)
  schema.value = {
    columns: (c?.rows ?? []) as unknown as D1Column[],
    indexes: (i?.rows ?? []) as unknown as IndexInfo[],
    foreignKeys: (f?.rows ?? []) as unknown as ForeignKey[],
    createSql: (s?.rows[0]?.sql as string | undefined) ?? null,
    tableType: (s?.rows[0]?.type as string | undefined) ?? null,
  }
}
const indexOrigin = (o: string) =>
  o === 'pk' ? 'primary key' : o === 'u' ? 'unique constraint' : 'CREATE INDEX'

/** Why the Add data tab cannot be used, or null when it can. Schema-derived
 *  reasons (views, virtual tables) appear once the schema has loaded. */
const addGuardReason = computed(() =>
  insertGuardReason({
    tableType: schema.value?.tableType ?? null,
    createSql: schema.value?.createSql ?? null,
    readOnly: props.readOnly,
    snapshot: props.snapshot,
    canWrite: props.canWrite,
  })
)

function reload() {
  if (view.value === 'data') void loadData()
  else void loadSchema()
}
watch(
  () => props.table,
  () => {
    page.value = 0
    total.value = null
    rows.value = null
    schema.value = null
    dataDirty.value = false
    // The schema decides whether Add data is available, so load it alongside
    // the rows instead of waiting for the Schema tab to be opened.
    void loadSchema()
    if (view.value === 'data') void loadData()
  },
  { immediate: true }
)
watch(view, (v) => {
  if ((v === 'schema' || v === 'insert') && !schema.value) void loadSchema()
  if (v === 'data' && (!rows.value || dataDirty.value)) {
    dataDirty.value = false
    void loadData()
  }
})
watch(addGuardReason, (reason) => {
  // The table changed under an open form (or the connection became read-only):
  // never leave an unusable form on screen without switching the tab.
  if (reason && view.value === 'insert') view.value = 'data'
})

function inserted() {
  dataDirty.value = true
  total.value = null
}
function showInsertedRows() {
  dataDirty.value = false
  page.value = 0
  view.value = 'data'
  void loadData()
}
</script>

<template>
  <section class="card d1x" :aria-label="`Table ${table}`">
    <div class="d1x-h">
      <span class="mono d1x-name">{{ table }}</span>
      <UiSegmented aria-label="Table view">
        <UiSegment :pressed="view === 'data'" @click="view = 'data'">Data</UiSegment>
        <UiSegment :pressed="view === 'schema'" @click="view = 'schema'">Schema</UiSegment>
        <UiSegment
          :pressed="view === 'insert'"
          :disabled="Boolean(addGuardReason)"
          :title="addGuardReason ?? undefined"
          :aria-label="addGuardReason ? `Add data unavailable: ${addGuardReason}` : 'Add data'"
          @click="view = 'insert'"
          >Add data</UiSegment
        >
      </UiSegmented>
      <div style="flex: 1"></div>
      <UiButton variant="secondary" size="sm" @click="emit('query', pageSql)"
        >Query in console</UiButton
      >
      <UiIconButton
        icon="redo"
        :size="12"
        label="Reload table"
        style="width: 26px; height: 26px"
        @click="reload"
      />
    </div>

    <div v-if="addGuardReason" class="d1x-guard">
      Add data is unavailable: {{ addGuardReason }}
    </div>

    <!-- data -->
    <template v-if="view === 'data'">
      <div v-if="dataError" class="d1x-err">{{ dataError }}</div>
      <UiSkeletonRows v-else-if="!rows && dataLoading" :rows="4" :cols="3" />
      <template v-else-if="rows">
        <div v-if="rows.length === 0" class="muted d1x-empty">{{
          total ? 'No rows on this page.' : 'This table has no rows.'
        }}</div>
        <div v-else class="d1x-scroll">
          <table class="tbl">
            <thead
              ><tr
                ><th v-for="c in cols" :key="c" class="mono">{{ c }}</th></tr
              ></thead
            >
            <tbody>
              <tr v-for="(row, i) in rows" :key="i">
                <td v-for="c in cols" :key="c" class="mono sm d1x-cell">
                  <button
                    type="button"
                    class="d1x-cell-btn"
                    :class="{ dim: row[c] === null }"
                    :aria-label="`Inspect ${c} in row ${page * PAGE + i + 1}`"
                    title="Inspect full value"
                    @click="emit('inspect', `${c} — row ${page * PAGE + i + 1}`, row[c])"
                    >{{ cellText(row[c]) }}</button
                  >
                </td>
              </tr>
            </tbody>
          </table>
        </div>
        <div class="d1x-foot">
          <span class="mono dim">{{ rangeLabel }}</span>
          <div style="flex: 1"></div>
          <span v-if="pages" class="dim">page {{ page + 1 }} / {{ pages }}</span>
          <UiButton
            variant="secondary"
            size="sm"
            :disabled="page === 0 || dataLoading"
            @click="go(-1)"
            >Previous</UiButton
          >
          <UiButton variant="secondary" size="sm" :disabled="!hasNext || dataLoading" @click="go(1)"
            >Next</UiButton
          >
        </div>
      </template>
    </template>

    <!-- schema -->
    <template v-else-if="view === 'schema'">
      <div v-if="schemaError" class="d1x-err">{{ schemaError }}</div>
      <UiSkeletonRows v-else-if="!schema" :rows="4" :cols="5" />
      <div v-else class="d1x-schema">
        <div>
          <div class="d1x-sub"
            >Columns <span class="dim">{{ schema.columns.length }}</span></div
          >
          <table class="tbl">
            <thead
              ><tr
                ><th>Name</th><th>Type</th><th>Nullable</th><th>Default</th><th>Key</th></tr
              ></thead
            >
            <tbody>
              <tr v-for="c in schema.columns" :key="c.cid">
                <td class="mono sm">{{ c.name }}</td>
                <td class="mono sm">{{ c.type || '—' }}</td>
                <td class="sm">{{ c.notnull ? 'NOT NULL' : 'yes' }}</td>
                <td class="mono sm">{{
                  c.dflt_value === null || c.dflt_value === undefined ? '—' : String(c.dflt_value)
                }}</td>
                <td
                  ><UiBadge v-if="c.pk" tone="neu"
                    >PK{{
                      schema.columns.filter((x) => x.pk).length > 1 ? ` ${c.pk}` : ''
                    }}</UiBadge
                  ></td
                >
              </tr>
            </tbody>
          </table>
        </div>
        <div>
          <div class="d1x-sub"
            >Indexes <span class="dim">{{ schema.indexes.length }}</span></div
          >
          <div v-if="schema.indexes.length === 0" class="muted d1x-empty">No indexes.</div>
          <table v-else class="tbl">
            <thead
              ><tr><th>Name</th><th>Unique</th><th>Origin</th><th>Partial</th></tr></thead
            >
            <tbody>
              <tr v-for="ix in schema.indexes" :key="ix.name">
                <td class="mono sm">{{ ix.name }}</td>
                <td class="sm">{{ ix.unique ? 'yes' : 'no' }}</td>
                <td class="sm">{{ indexOrigin(ix.origin) }}</td>
                <td class="sm">{{ ix.partial ? 'yes' : 'no' }}</td>
              </tr>
            </tbody>
          </table>
        </div>
        <div v-if="schema.foreignKeys.length">
          <div class="d1x-sub"
            >Foreign keys <span class="dim">{{ schema.foreignKeys.length }}</span></div
          >
          <table class="tbl">
            <thead
              ><tr
                ><th>Column</th><th>References</th><th>On update</th><th>On delete</th></tr
              ></thead
            >
            <tbody>
              <tr v-for="(fk, i) in schema.foreignKeys" :key="i">
                <td class="mono sm">{{ fk.from }}</td>
                <td class="mono sm"
                  >{{ fk.table }}<template v-if="fk.to">.{{ fk.to }}</template></td
                >
                <td class="sm">{{ fk.on_update }}</td>
                <td class="sm">{{ fk.on_delete }}</td>
              </tr>
            </tbody>
          </table>
        </div>
        <div v-if="schema.createSql">
          <div class="d1x-sub">Definition</div>
          <pre class="dlg-pre mono d1x-ddl">{{ schema.createSql }}</pre>
        </div>
      </div>
    </template>

    <!-- add data -->
    <template v-else>
      <div v-if="schemaError" class="d1x-err">{{ schemaError }}</div>
      <UiSkeletonRows v-else-if="!schema" :rows="4" :cols="4" />
      <D1InsertPanel
        v-else
        :cell="cell"
        :database="database"
        :table="table"
        :columns="schema.columns"
        :foreign-keys="schema.foreignKeys"
        :create-sql="schema.createSql"
        :table-type="schema.tableType"
        :read-only="readOnly"
        :snapshot="snapshot"
        :can-write="canWrite"
        @inserted="inserted"
        @view-rows="showInsertedRows"
      />
    </template>
  </section>
</template>

<style scoped>
.d1x {
  padding: 0;
  min-width: 0;
}
.d1x-h {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 10px 14px;
  border-bottom: 1px solid var(--b1);
}
.d1x-name {
  font-size: 14px;
  font-weight: 600;
}
.d1x-scroll {
  overflow-x: auto;
}
.d1x-cell {
  max-width: 320px;
}
.d1x-cell-btn {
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
.d1x-foot {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 10px 14px;
  border-top: 1px solid var(--b1);
  font-size: 12px;
}
.d1x-err {
  color: var(--err);
  font-size: 12.5px;
  padding: 14px;
}
.d1x-guard {
  padding: 8px 14px;
  font-size: 12px;
  color: var(--t2);
  border-bottom: 1px solid var(--b1);
  background: color-mix(in srgb, var(--warn, #d97706) 8%, transparent);
}
.d1x-empty {
  font-size: 13px;
  padding: 14px;
}
.d1x-schema {
  display: flex;
  flex-direction: column;
  gap: 18px;
  padding: 14px 0;
}
.d1x-sub {
  font-size: 12px;
  font-weight: 600;
  color: var(--t2);
  padding: 0 14px 6px;
}
.d1x-ddl {
  margin: 0 14px;
  color: var(--t2);
  white-space: pre-wrap;
}
</style>
