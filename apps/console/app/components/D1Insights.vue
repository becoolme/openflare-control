<script setup lang="ts">
/** D1 Query Insights: operator-opted-in, literal-free normalized query shape
 *  aggregation. The pane deliberately distinguishes "disabled", "enabled but
 *  waiting for the signed desired state/data-plane renewal", and "no matching
 *  traffic" — an empty table is never presented as proof that no queries ran. */
const props = defineProps<{ path: string; tables?: string[] }>()
const emit = defineEmits<{ openInConsole: [shape: string]; openTable: [table: string] }>()

type Source = 'worker' | 'console' | 'migration' | 'internal' | 'unknown'
interface InsightRow {
  queryHash: string
  source: Source
  shape: string
  count: number
  errors: number
  rowsRead: number
  rowsWritten: number
  avgRowsRead: number
  avgRowsWritten: number
  totalDurationMs: number
  avgDurationMs: number | null
  p99Ms: number | null
  p99Approximate: boolean
  maxDurationMs: number
  lastSeenMs: number
}
interface InsightsResponse {
  enabled: boolean
  window: '1h' | '24h' | '7d'
  sort: 'duration' | 'rows_read' | 'count' | 'rows_written'
  approximate: boolean
  partial: boolean
  droppedStatements: number
  lastIngestedAt?: string | null
  queries: InsightRow[]
}

const window = ref<'1h' | '24h' | '7d'>('24h')
const sort = ref<'duration' | 'rows_read' | 'count' | 'rows_written'>('duration')
const source = ref<'' | Source>('')
const rows = ref<InsightRow[]>([])
const meta = ref<Omit<InsightsResponse, 'queries'> | null>(null)
const loading = ref(false)
const error = ref('')
const toggling = ref(false)
const note = ref('')

let loadSeq = 0
async function load() {
  if (!props.path) return
  const mine = ++loadSeq
  loading.value = true
  error.value = ''
  try {
    const params = new URLSearchParams({ window: window.value, sort: sort.value, limit: '50' })
    if (source.value) params.set('source', source.value)
    const data = await consoleApi<InsightsResponse>(`${props.path}/insights?${params}`)
    if (mine !== loadSeq) return
    rows.value = data.queries
    const { queries: _queries, ...rest } = data
    meta.value = rest
  } catch (e) {
    if (mine !== loadSeq) return
    error.value = e instanceof Error ? e.message : String(e)
    rows.value = []
    meta.value = null
  } finally {
    if (mine === loadSeq) loading.value = false
  }
}

async function setEnabled(enabled: boolean) {
  toggling.value = true
  error.value = ''
  note.value = ''
  try {
    const data = await consoleApi<{ enabled: boolean; note: string }>(
      `${props.path}/insights/settings`,
      {
        method: 'PUT',
        body: { enabled },
      }
    )
    note.value = data.note
    await load()
  } catch (e) {
    error.value = e instanceof Error ? e.message : String(e)
  } finally {
    toggling.value = false
  }
}

/** Best-effort table extraction for explorer links. Aggregation intentionally
 * keeps only shape text, so this is a navigation convenience rather than exact
 * SQL lineage; references that cannot be resolved simply do not render. */
function touchedTables(shape: string): string[] {
  const known = new Set(props.tables ?? [])
  const found = new Set<string>()
  const pattern =
    /\b(?:from|join|into|update|table)\s+(?:main\.)?[`"\[]?([A-Za-z_][A-Za-z0-9_$]*)/gi
  for (const match of shape.matchAll(pattern)) {
    const name = match[1]
    if (name && known.has(name)) found.add(name)
  }
  return [...found].sort()
}

const fmtMs = (value: number) => {
  if (value < 1) return `${value.toFixed(2)}ms`
  if (value < 100) return `${value.toFixed(1)}ms`
  if (value < 1000) return `${Math.round(value)}ms`
  return `${(value / 1000).toFixed(2)}s`
}
/** Null means different things per column, so it is never one vague string:
 *  errored statements carry no latency sample. For the mean, null is simply
 *  "no completed statement to average". For p99 with completed statements the
 *  percentile is real but past the largest 5s histogram bucket. */
const fmtAvg = (row: InsightRow) => (row.avgDurationMs === null ? '—' : fmtMs(row.avgDurationMs))
const fmtP99 = (row: InsightRow) => {
  if (row.p99Ms !== null) return fmtMs(row.p99Ms)
  return row.count - row.errors > 0 ? '>5s' : '—'
}
const num = (value: number) => value.toLocaleString('en-US')
const ago = (ms: number) => {
  const seconds = Math.max(0, Math.round((Date.now() - ms) / 1000))
  if (seconds < 60) return `${seconds}s ago`
  if (seconds < 3600) return `${Math.round(seconds / 60)}m ago`
  return `${Math.round(seconds / 3600)}h ago`
}

watch([() => props.path, window, sort, source], () => void load(), { immediate: true })
</script>

<template>
  <section class="card d1-insights">
    <div class="ins-head">
      <div>
        <div class="sec-t">Query Insights</div>
        <div class="muted" style="font-size: 12.5px; margin-top: 3px">
          Normalized query shapes only — literals are replaced with
          <span class="mono">?</span> before leaving the data plane.
        </div>
      </div>
      <div style="display: flex; gap: 8px; align-items: center; flex-wrap: wrap">
        <UiButton
          v-if="meta?.enabled"
          variant="secondary"
          size="sm"
          :disabled="toggling"
          @click="setEnabled(false)"
          >Disable</UiButton
        >
        <UiButton
          v-else-if="meta"
          variant="primary"
          size="sm"
          :disabled="toggling"
          @click="setEnabled(true)"
          >Enable insights</UiButton
        >
        <UiIconButton
          icon="redo"
          :size="12"
          label="Refresh"
          style="width: 24px; height: 24px"
          @click="load"
        />
      </div>
    </div>

    <div v-if="error" style="color: var(--err); font-size: 12.5px">{{ error }}</div>
    <div v-if="note" class="muted" style="font-size: 12.5px">{{ note }}</div>

    <template v-if="meta?.enabled">
      <div class="ins-controls">
        <label
          >Window
          <UiSelect v-model="window">
            <option value="1h">1 hour</option><option value="24h">24 hours</option
            ><option value="7d">7 days</option>
          </UiSelect>
        </label>
        <label
          >Sort
          <UiSelect v-model="sort">
            <option value="duration">total duration</option
            ><option value="rows_read">rows read</option> <option value="count">count</option
            ><option value="rows_written">rows written</option>
          </UiSelect>
        </label>
        <label
          >Source
          <UiSelect v-model="source">
            <option value="">all</option><option value="worker">worker</option
            ><option value="console">console</option> <option value="migration">migration</option
            ><option value="internal">internal</option><option value="unknown">unknown</option>
          </UiSelect>
        </label>
      </div>
      <div class="muted" style="font-size: 12px">
        <span v-if="meta.partial">Includes the live current minute; it can still change. </span>
        <span v-if="meta.approximate"
          >High-cardinality overflow: {{ num(meta.droppedStatements) }} statements were not
          shape-attributed, so leaders are approximate.
        </span>
        <span>Latency percentiles are histogram approximations.</span>
      </div>
      <div v-if="loading" class="muted" style="font-size: 13px">Loading insights…</div>
      <div v-else-if="rows.length === 0" class="ins-empty">
        No attributed query shapes in this window yet. Capture starts only after the signed desired
        revision reaches the cell; traffic before enabling is never backfilled.
      </div>
      <div v-else style="overflow-x: auto">
        <table class="tbl">
          <thead
            ><tr>
              <th>Query shape</th><th>Source</th><th class="num">Count</th
              ><th class="num">Rows read<br /><span class="dim">total / avg</span></th
              ><th class="num">Rows written<br /><span class="dim">total / avg</span></th>
              <th class="num">Total time</th><th class="num">Avg</th><th class="num">p99</th
              ><th class="num">Max</th><th>Last seen</th>
            </tr></thead
          >
          <tbody>
            <tr v-for="row in rows" :key="`${row.queryHash}:${row.source}`">
              <td>
                <button
                  type="button"
                  class="mono ins-shape"
                  :title="`${row.shape}\nOpen in Console`"
                  @click="emit('openInConsole', row.shape)"
                  >{{ row.shape }}</button
                >
                <span v-if="touchedTables(row.shape).length" class="ins-tables">
                  <button
                    v-for="table in touchedTables(row.shape)"
                    :key="table"
                    type="button"
                    class="mono"
                    :title="`Open ${table} in Table explorer`"
                    @click="emit('openTable', table)"
                    >{{ table }}</button
                  >
                </span>
              </td>
              <td
                ><span class="ins-src" :class="`src-${row.source}`">{{ row.source }}</span></td
              >
              <td class="mono num"
                >{{ num(row.count)
                }}<span v-if="row.errors" class="dim"> / {{ num(row.errors) }} err</span></td
              >
              <td class="mono num"
                >{{ num(row.rowsRead)
                }}<span class="dim"> / {{ row.avgRowsRead.toFixed(1) }}</span></td
              >
              <td class="mono num"
                >{{ num(row.rowsWritten)
                }}<span class="dim"> / {{ row.avgRowsWritten.toFixed(1) }}</span></td
              >
              <td class="mono num">{{ fmtMs(row.totalDurationMs) }}</td>
              <td
                class="mono num"
                :title="
                  row.avgDurationMs === null
                    ? 'no completed statements — every observation errored'
                    : undefined
                "
                >{{ fmtAvg(row) }}</td
              >
              <td
                class="mono num"
                :title="
                  row.p99Ms === null
                    ? row.count - row.errors > 0
                      ? 'p99 is beyond the largest histogram bucket (5s)'
                      : 'no completed statements — every observation errored'
                    : undefined
                "
                >{{ fmtP99(row) }}</td
              >
              <td class="mono num">{{ fmtMs(row.maxDurationMs) }}</td>
              <td class="dim" style="white-space: nowrap">{{ ago(row.lastSeenMs) }}</td>
            </tr>
          </tbody>
        </table>
      </div>
    </template>
    <div v-else-if="!meta && !error" role="status" class="muted" style="font-size: 13px">
      Loading insights…
    </div>
    <div v-else-if="meta" class="ins-empty">
      Query Insights is disabled for this database. Enabling it authorizes literal-free shape
      capture through signed desired state; it never captures past traffic. Shapes can still reveal
      table and column names and are stored in the control plane for up to 8 days.
    </div>
  </section>
</template>

<style scoped>
.d1-insights {
  padding: 12px;
  display: grid;
  gap: 12px;
  min-width: 0;
}
.ins-head {
  display: flex;
  justify-content: space-between;
  gap: 12px;
  align-items: flex-start;
}
.ins-controls {
  display: flex;
  gap: 12px;
  flex-wrap: wrap;
  align-items: end;
}
.ins-controls label {
  display: grid;
  gap: 4px;
  color: var(--t3);
  font-size: 11.5px;
}
.ins-empty {
  border: 1px dashed var(--b1);
  border-radius: 6px;
  padding: 18px;
  color: var(--t3);
  font-size: 13px;
  line-height: 1.45;
}
.ins-shape {
  all: unset;
  cursor: pointer;
  color: var(--link);
  font-size: 12px;
  max-width: 560px;
  display: inline-block;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  vertical-align: bottom;
}
.ins-shape:hover {
  text-decoration: underline;
}
.ins-tables {
  display: block;
  margin-top: 2px;
}
.ins-tables button {
  all: unset;
  cursor: pointer;
  color: var(--t3);
  font-size: 10.5px;
  border: 1px solid var(--b1);
  border-radius: 999px;
  padding: 0 5px;
  margin-right: 4px;
}
.ins-tables button:hover {
  color: var(--link);
  border-color: var(--link);
}
.ins-src {
  font-size: 10.5px;
  border: 1px solid var(--b1);
  border-radius: 999px;
  padding: 1px 6px;
  color: var(--t3);
}
.src-console,
.src-migration {
  color: var(--warn, #a16207);
  border-color: color-mix(in srgb, var(--warn, #a16207) 45%, transparent);
}
.num {
  text-align: right;
}
</style>
