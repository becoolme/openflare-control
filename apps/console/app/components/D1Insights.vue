<script setup lang="ts">
import { formatNumber } from '~/utils/format'
/** D1 Query Insights: operator-opted-in, literal-free normalized query shape
 *  aggregation. The pane deliberately distinguishes "disabled", "enabled but
 *  waiting for the signed desired state/data-plane renewal", and "no matching
 *  traffic" — an empty table is never presented as proof that no queries ran. */
import I18nText from '~/components/I18nText.vue'
import { useI18n } from '~/composables/useI18n'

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

const { t } = useI18n()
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
const num = (value: number) => formatNumber(value)
const ago = (ms: number) => {
  const seconds = Math.max(0, Math.round((Date.now() - ms) / 1000))
  if (seconds < 60) return t('d1db.ago.s', { count: seconds })
  if (seconds < 3600) return t('d1db.ago.m', { count: Math.round(seconds / 60) })
  return t('d1db.ago.h', { count: Math.round(seconds / 3600) })
}

watch([() => props.path, window, sort, source], () => void load(), { immediate: true })
</script>

<template>
  <section class="card d1-insights">
    <div class="ins-head">
      <div>
        <div class="sec-t">{{ t('d1Insights.title') }}</div>
        <div class="muted" style="font-size: 12.5px; margin-top: 3px">
          <I18nText keypath="d1Insights.subtitle"
            ><template #placeholder><span class="mono">?</span></template></I18nText
          >
        </div>
      </div>
      <div style="display: flex; gap: 8px; align-items: center; flex-wrap: wrap">
        <UiButton
          v-if="meta?.enabled"
          variant="secondary"
          size="sm"
          :disabled="toggling"
          @click="setEnabled(false)"
          >{{ t('d1Insights.disable') }}</UiButton
        >
        <UiButton
          v-else-if="meta"
          variant="primary"
          size="sm"
          :disabled="toggling"
          @click="setEnabled(true)"
          >{{ t('d1Insights.enable') }}</UiButton
        >
        <UiIconButton
          icon="redo"
          :size="12"
          :label="t('d1Insights.refresh')"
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
          >{{ t('d1Insights.window') }}
          <UiSelect v-model="window">
            <option value="1h">{{ t('d1Insights.window1h') }}</option><option value="24h">{{
              t('d1Insights.window24h')
            }}</option
            ><option value="7d">{{ t('d1Insights.window7d') }}</option>
          </UiSelect>
        </label>
        <label
          >{{ t('d1Insights.sort') }}
          <UiSelect v-model="sort">
            <option value="duration">{{ t('d1Insights.sortDuration') }}</option><option
              value="rows_read"
              >{{ t('d1Insights.sortRowsRead') }}</option
            >
            <option value="count">{{ t('d1Insights.sortCount') }}</option><option
              value="rows_written"
              >{{ t('d1Insights.sortRowsWritten') }}</option
            >
          </UiSelect>
        </label>
        <label
          >{{ t('d1Insights.source') }}
          <UiSelect v-model="source">
            <option value="">{{ t('d1Insights.sourceAll') }}</option><option value="worker">{{
              t('d1Insights.sourceWorker')
            }}</option
            ><option value="console">{{ t('d1Insights.sourceConsole') }}</option>
            <option value="migration">{{ t('d1Insights.sourceMigration') }}</option><option
              value="internal"
              >{{ t('d1Insights.sourceInternal') }}</option
            ><option value="unknown">{{ t('d1Insights.sourceUnknown') }}</option>
          </UiSelect>
        </label>
      </div>
      <div class="muted" style="font-size: 12px">
        <span v-if="meta.partial">{{ t('d1Insights.partial') }} </span>
        <span v-if="meta.approximate"
          >{{ t('d1Insights.approximate', { count: num(meta.droppedStatements) }) }}
        </span>
        <span>{{ t('d1Insights.percentiles') }}</span>
      </div>
      <UiSkeleton v-if="loading" :lines="3" :label="t('d1Insights.loading')" />
      <div v-else-if="rows.length === 0" class="ins-empty">
        {{ t('d1Insights.empty') }}
      </div>
      <div v-else style="overflow-x: auto">
        <table class="tbl">
          <thead
            ><tr>
              <th>{{ t('d1Insights.colShape') }}</th><th>{{ t('d1Insights.colSource') }}</th
              ><th class="num">{{ t('d1Insights.colCount') }}</th
              ><th class="num"
                >{{ t('d1Insights.colRowsRead') }}<br /><span class="dim">{{
                  t('d1Insights.totalAvg')
                }}</span></th
              ><th class="num"
                >{{ t('d1Insights.colRowsWritten') }}<br /><span class="dim">{{
                  t('d1Insights.totalAvg')
                }}</span></th
              >
              <th class="num">{{ t('d1Insights.colTotalTime') }}</th><th class="num">{{
                t('d1Insights.colAvg')
              }}</th
              ><th class="num">p99</th><th class="num">{{ t('d1Insights.colMax') }}</th
              ><th>{{ t('d1Insights.colLastSeen') }}</th>
            </tr></thead
          >
          <tbody>
            <tr v-for="row in rows" :key="`${row.queryHash}:${row.source}`">
              <td>
                <button
                  type="button"
                  class="mono ins-shape"
                  :title="`${row.shape}\n${t('d1Insights.openInConsole')}`"
                  @click="emit('openInConsole', row.shape)"
                  >{{ row.shape }}</button
                >
                <span v-if="touchedTables(row.shape).length" class="ins-tables">
                  <button
                    v-for="table in touchedTables(row.shape)"
                    :key="table"
                    type="button"
                    class="mono"
                    :title="t('d1Insights.openTable', { table })"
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
                }}<span v-if="row.errors" class="dim">
                  / {{ t('d1Insights.errCount', { count: num(row.errors) }) }}</span
                ></td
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
                :title="row.avgDurationMs === null ? t('d1Insights.noCompleted') : undefined"
                >{{ fmtAvg(row) }}</td
              >
              <td
                class="mono num"
                :title="
                  row.p99Ms === null
                    ? row.count - row.errors > 0
                      ? t('d1Insights.p99Beyond')
                      : t('d1Insights.noCompleted')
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
    <UiSkeleton v-else-if="!meta && !error" :lines="3" :label="t('d1Insights.loading')" />
    <div v-else-if="meta" class="ins-empty">
      {{ t('d1Insights.disabled') }}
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
