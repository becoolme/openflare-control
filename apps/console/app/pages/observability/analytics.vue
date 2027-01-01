<script setup lang="ts">
import OperatorSetup from '~/components/OperatorSetup.vue'
import { onBeforeUnmount } from 'vue'
import { useDirtyGuard } from '~/composables/useDirtyGuard'
import { useI18n } from '~/composables/useI18n'
import { OPERATOR_DOCS } from '~/utils/operatorDocs'

definePageMeta({
  nav: 'Analytics',
  crumbs: () => [{ label: 'observability' }, { label: 'analytics engine' }],
})
const { t } = useI18n()
const { activeCell } = useCellSelection()
const { activeTeam } = useTeamSelection()
const caps = useCellCapabilities()
const enabled = computed(() => caps.has('analyticsEngine'))
const capabilitiesPending = computed(() => caps.pending?.value === true)
const capabilitiesError = computed(() => caps.error?.value ?? null)
const capabilitiesLoading = computed(
  () =>
    caps.resolving?.value === true || (capabilitiesPending.value && caps.caps?.value == null)
)
function retryCapabilities() {
  void caps.refresh?.()
}
// Datasets are created on first write by a Worker binding (Cloudflare
// semantics); the platform itself writes none, so the default is an
// obvious placeholder rather than a name that looks built-in.
const EXAMPLE_DATASET = 'my_dataset'
const exampleSql = (name: string) => `SELECT blob1, double1\nFROM ${name}\nLIMIT 100`
const dataset = ref(EXAMPLE_DATASET)
const sql = ref(exampleSql(EXAMPLE_DATASET))
const sqlDirty = computed(() => sql.value !== exampleSql(dataset.value))
useDirtyGuard(sqlDirty, { contextSensitive: false })
const rows = ref<Record<string, unknown>[]>([])
const columns = ref<string[]>([])
const running = ref(false)
const error = ref('')
// Set once a query reaches DONE, so an empty result reads as "0 rows"
// instead of the never-run placeholder. The cell and team are part of the
// context: results from another cell or team are stale even when the SQL
// and dataset still match the editor.
const completed = ref<{
  cell: string
  team: string
  dataset: string
  sql: string
  truncated: boolean
} | null>(null)
const resultsStale = computed(
  () =>
    completed.value !== null &&
    (completed.value.cell !== activeCell.value ||
      completed.value.team !== activeTeam.value ||
      completed.value.dataset !== dataset.value ||
      completed.value.sql !== sql.value)
)
const writeExample = `# wrangler.toml
[[analytics_engine_datasets]]
binding = "AE"
dataset = "${EXAMPLE_DATASET}"

// worker
env.AE.writeDataPoint({ indexes: ['key'], blobs: ['path'], doubles: [1] })`
interface DeclaredDataset {
  dataset: string
  workers: string[]
}
// Datasets declared by the team's Worker bindings (active versions). A
// declared dataset may still be empty; free-form names stay allowed.
const { data: declaredData, pending: declaredPending, error: declaredError, refresh: refreshDeclared } = useLazyAsyncData(
  () => `ae-datasets:${activeCell.value}:${activeTeam.value}`,
  async (): Promise<DeclaredDataset[] | null> => {
    if (!activeCell.value || !activeTeam.value || !enabled.value) return null
    const cell = encodeURIComponent(activeCell.value)
    const team = encodeURIComponent(activeTeam.value)
    const res = await consoleApi<{ datasets: DeclaredDataset[] }>(
      `/api/v1/cells/${cell}/analytics/datasets?teamId=${team}`
    )
    return res.datasets
  },
  { watch: [activeCell, activeTeam, enabled] }
)
const declared = computed(() => declaredData.value ?? [])
function pickDataset(name: string) {
  const previous = dataset.value
  dataset.value = name
  if (previous === name) return
  // Only the untouched example template follows the dataset picker.
  // User-edited SQL is never rewritten: a blanket word replacement would
  // also rewrite string literals, comments and unrelated identifiers that
  // happen to match the previous dataset name.
  if (sql.value === exampleSql(previous) || sql.value === exampleSql(EXAMPLE_DATASET))
    sql.value = exampleSql(name)
}
// Swap the placeholder for the first declared dataset until the user edits.
watch(declared, (list) => {
  const untouched = dataset.value === EXAMPLE_DATASET && sql.value === exampleSql(EXAMPLE_DATASET)
  if (untouched && list[0]) pickDataset(list[0].dataset)
})
interface Op {
  status: string
  result?: { rows_json?: string; rows?: number; truncated?: boolean } | null
  error?: string | null
}
// A run-sequence guard plus a wakeable wait timer: cancelling (the Cancel
// button, switching cell/team, or leaving the page) stops the next poll and
// makes any late response a no-op instead of writing under a new context.
let runSeq = 0
let pollTimer: ReturnType<typeof setTimeout> | undefined
let pollWake: (() => void) | null = null
function stopRun() {
  runSeq++
  if (pollTimer !== undefined) {
    clearTimeout(pollTimer)
    pollTimer = undefined
  }
  const wake = pollWake
  pollWake = null
  wake?.()
}
function cancelRun() {
  stopRun()
  running.value = false
}
function wait(ms: number) {
  return new Promise<void>((resolve) => {
    pollWake = resolve
    pollTimer = setTimeout(() => {
      pollTimer = undefined
      pollWake = null
      resolve()
    }, ms)
  })
}
watch([activeCell, activeTeam], () => {
  if (running.value) cancelRun()
  // Unlike completed results (kept visible but marked stale through their
  // stored cell/team context), an error has no stale treatment, so drop it
  // instead of showing one cell/team's failure as if it happened under the
  // newly selected cell/team.
  error.value = ''
})
onBeforeUnmount(() => stopRun())

async function run() {
  if (!activeCell.value || !activeTeam.value) return
  stopRun()
  const seq = ++runSeq
  running.value = true
  error.value = ''
  rows.value = []
  columns.value = []
  completed.value = null
  const queried = dataset.value
  const cell = activeCell.value
  const team = activeTeam.value
  const querySql = sql.value
  const isCurrent = () => seq === runSeq
  try {
    const encodedCell = encodeURIComponent(cell)
    const submission = await consoleApi<{ opId: string }>(`/api/v1/cells/${encodedCell}/analytics/query`, {
      method: 'POST',
      body: JSON.stringify({ teamId: team, dataset: queried, sql: querySql }),
    })
    if (!isCurrent()) return
    for (let attempt = 0; attempt < 120; attempt++) {
      await wait(500)
      if (!isCurrent()) return
      const data = await consoleApi<{ op: Op }>(`/api/v1/cells/${encodedCell}/analytics/ops/${submission.opId}`)
      if (!isCurrent()) return
      if (data.op.status === 'DONE') {
        const parsed = JSON.parse(data.op.result?.rows_json || '[]') as Record<string, unknown>[]
        rows.value = parsed
        columns.value = [...new Set(parsed.flatMap((row) => Object.keys(row)))]
        completed.value = {
          cell,
          team,
          dataset: queried,
          sql: querySql,
          truncated: Boolean(data.op.result?.truncated),
        }
        return
      }
      if (data.op.status === 'FAILED' || data.op.status === 'EXPIRED') throw new Error(
          data.op.error ||
            (data.op.status === 'FAILED' ? t('aePage.queryFailed') : t('aePage.queryExpired'))
        )
    }
    if (isCurrent()) throw new Error(t('aePage.timedOut'))
  } catch (e) {
    if (isCurrent()) error.value = e instanceof Error ? e.message : String(e)
  } finally {
    if (isCurrent()) running.value = false
  }
}
</script>

<template>
  <div class="wrap" style="display:flex;flex-direction:column;gap:20px">
    <div><div class="gl" style="margin-bottom:6px">{{ t('nav.group.observability') }}</div><h1 style="margin:0;font-size:26px;font-weight:600;letter-spacing:-0.03em">{{ t('nav.Analytics') }}</h1><p class="muted" style="margin:6px 0 0;font-size:13.5px">{{ t('aePage.subtitle') }}</p></div>
    <section v-if="capabilitiesError" class="card" style="padding:18px" role="alert" data-testid="ae-capabilities-error">
      <strong>{{ t('aePage.capabilitiesFailed') }}</strong>
      <p class="muted">{{ t('aePage.availabilityUnknown', { error: String(capabilitiesError) }) }} <UiButton size="sm" style="margin-left:10px" :disabled="capabilitiesPending" @click="retryCapabilities">{{ t('common.retry') }}</UiButton></p>
    </section>
    <section v-else-if="capabilitiesLoading" class="card" style="padding:18px" data-testid="ae-capabilities-loading"><strong>{{ t('aePage.checking') }}</strong><UiSkeleton :lines="2" style="margin-top:12px" /></section>
    <section v-else-if="!enabled" class="card" style="padding:18px;display:flex;flex-direction:column;gap:8px" data-ae-not-enabled>
      <strong>{{ t('aePage.notEnabled') }}</strong>
      <OperatorSetup :docs="OPERATOR_DOCS.analyticsEngine">
        <p class="muted" style="margin:0"><I18nText keypath="aePage.requiresCapability"><template #capability><span class="mono">analyticsEngine=true</span></template></I18nText></p>
      </OperatorSetup>
    </section>
    <template v-else>
      <section class="card" style="padding:14px;display:flex;flex-direction:column;gap:10px">
        <label style="display:flex;gap:8px;align-items:center">{{ t('aePage.dataset') }} <input v-model="dataset" class="mono" list="ae-declared-datasets" style="max-width:260px"></label>
        <datalist id="ae-declared-datasets"><option v-for="d in declared" :key="d.dataset" :value="d.dataset" /></datalist>
        <div v-if="declared.length" data-testid="ae-declared" style="display:flex;flex-wrap:wrap;gap:6px;align-items:center;font-size:12.5px">
          <span class="muted">{{ t('aePage.declaredBy') }}</span>
          <button v-for="d in declared" :key="d.dataset" type="button" class="mono" :aria-pressed="d.dataset === dataset" :title="t('aePage.boundBy', { workers: d.workers.join(', ') })" style="padding:2px 8px;border:1px solid var(--b1);border-radius:6px;background:transparent;cursor:pointer" :style="d.dataset === dataset ? 'border-color:var(--t1)' : ''" @click="pickDataset(d.dataset)">{{ d.dataset }}</button>
        </div>
        <div v-if="declaredError && activeTeam" data-testid="ae-declared-error" role="alert" style="color:var(--err);font-size:12.5px">{{ t('aePage.declaredFailed', { error: declaredError.message }) }}<UiButton size="sm" style="margin-left:10px" :disabled="declaredPending" @click="refreshDeclared()">{{ t('common.retry') }}</UiButton></div>
        <UiSkeleton v-if="declaredPending && !declared.length && !declaredError" :lines="1" />
        <div v-if="!declared.length && !declaredPending && !declaredError && activeTeam" data-testid="ae-declared-none" class="muted" style="font-size:12.5px">{{ t('aePage.declaredNone') }}</div>
        <textarea v-model="sql" class="mono" rows="8" :aria-label="t('aePage.sqlQuery')" style="width:100%;resize:vertical" spellcheck="false" />
        <div><UiButton data-testid="ae-run" :disabled="running || !activeTeam" @click="run">{{ running ? t('aePage.running') : t('aePage.runQuery') }}</UiButton><UiButton v-if="running" variant="secondary" data-testid="ae-cancel" style="margin-left:8px" @click="cancelRun">{{ t('aePage.cancelQuery') }}</UiButton><span v-if="!activeTeam" class="muted" style="margin-left:8px;font-size:12px">{{ t('aePage.selectTeam') }}</span></div>
        <div v-if="error" role="alert" style="color:var(--err)">{{ error }}</div>
      </section>
      <section class="card" style="padding:0;overflow:auto">
        <div v-if="completed && resultsStale" data-testid="ae-results-stale" role="status" style="padding:10px 18px;border-bottom:1px solid var(--b1);color:var(--warn);font-size:12.5px"><I18nText keypath="aePage.stale"><template #cell><span class="mono">{{ completed.cell }}</span></template><template #team><span class="mono">{{ completed.team }}</span></template><template #dataset><span class="mono">{{ completed.dataset }}</span></template></I18nText></div>
        <table v-if="rows.length" class="tbl" style="width:100%">
          <caption data-testid="ae-result-context" style="padding:10px 18px;text-align:left;font-size:12.5px;color:var(--t2)">
            <I18nText keypath="aePage.resultContext"><template #cell><span class="mono">{{ completed?.cell }}</span></template><template #team><span class="mono">{{ completed?.team }}</span></template><template #dataset><span class="mono">{{ completed?.dataset }}</span></template><template #sql><span class="mono" style="white-space:pre-wrap">{{ completed?.sql }}</span></template></I18nText>
          </caption>
          <thead><tr><th v-for="c in columns" :key="c" style="text-align:left">{{ c }}</th></tr></thead><tbody><tr v-for="(row,i) in rows" :key="i"><td v-for="c in columns" :key="c" class="mono">{{ row[c] == null ? 'null' : typeof row[c] === 'object' ? JSON.stringify(row[c]) : String(row[c]) }}</td></tr></tbody></table>
        <div v-else-if="running" class="muted" style="padding:18px">{{ t('aePage.waiting') }}</div>
        <div v-else-if="completed?.truncated" data-testid="ae-truncated-empty-result" role="status" style="padding:18px;display:flex;flex-direction:column;gap:6px">
          <strong>{{ t('aePage.truncatedTitle') }}</strong>
          <span class="muted" style="font-size:13px"><I18nText keypath="aePage.truncatedBody"><template #dataset><span class="mono">{{ completed.dataset }}</span></template><template #cell><span class="mono">{{ completed.cell }}</span></template><template #team><span class="mono">{{ completed.team }}</span></template><template #sql><span class="mono" style="white-space:pre-wrap">{{ completed.sql }}</span></template></I18nText></span>
        </div>
        <div v-else-if="completed" data-testid="ae-empty-result" style="padding:18px;display:flex;flex-direction:column;gap:6px">
          <strong>{{ t('aePage.emptyTitle') }}</strong>
          <span class="muted" style="font-size:13px"><I18nText keypath="aePage.emptyBody"><template #dataset><span class="mono">{{ completed.dataset }}</span></template><template #cell><span class="mono">{{ completed.cell }}</span></template><template #team><span class="mono">{{ completed.team }}</span></template><template #sql><span class="mono" style="white-space:pre-wrap">{{ completed.sql }}</span></template><template #call><span class="mono">writeDataPoint()</span></template></I18nText></span>
        </div>
        <div v-else class="muted" style="padding:18px">{{ t('aePage.runToSee') }}</div>
        <div v-if="completed?.truncated && rows.length" data-testid="ae-result-truncated" role="status" class="muted" style="padding:8px 18px;font-size:12px">{{ t('aePage.resultTruncated') }}</div>
      </section>
      <section class="card" style="padding:14px;display:flex;flex-direction:column;gap:8px">
        <strong style="font-size:13.5px">{{ t('aePage.writingTitle') }}</strong>
        <p class="muted" style="margin:0;font-size:13px"><I18nText keypath="aePage.writingBody"><template #call><span class="mono">writeDataPoint()</span></template></I18nText></p>
        <pre class="mono" data-testid="ae-write-example" style="margin:0;font-size:12px;white-space:pre-wrap">{{ writeExample }}</pre>
      </section>
    </template>
  </div>
</template>
