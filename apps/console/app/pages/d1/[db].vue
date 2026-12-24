<script setup lang="ts">
/** D1 database detail, split into tabs (`?tab=`): overview, a table explorer,
 *  the SQL console, metric history, migrations and settings. Queries run as
 *  cell ops (the data plane executes SQLite on the cell); when no cell is
 *  connected the op stays PENDING and the UI says so. */
import { useI18n } from '~/composables/useI18n'
import { useDirtyGuard } from '~/composables/useDirtyGuard'
import { sameVersionValue } from '~/utils/versionDiff'
import { formatCount } from '~/utils/format'
import { paramText } from '~/utils/routeParam'
import type { D1BoundWorker } from '~/components/D1Settings.vue'
import {
  cellText,
  columnsOf,
  downloadText,
  followD1Op,
  newD1SubmissionKey,
  opFailure,
  quoteIdent,
  runD1Query,
  statementSummary,
  toCsv,
  unwrapD1Statements,
  type D1Statement,
} from '~/utils/d1'
import { d1HistoryKey, legacyD1HistoryKey } from '~/utils/d1History'
import { inspectD1SqlSafety, type D1DestructiveKind } from '~/utils/d1SqlSafety'
import { parseTimeTravelOutcome } from '~/utils/d1TimeTravel'

definePageMeta({
  // switching tabs / tables only changes the query: keep the page mounted
  key: (route) => `${route.path}?id=${String(route.query.id ?? '')}`,
  nav: 'D1',
  crumbs: (r) => [{ label: 'storage', to: '/storage' }, { label: 'd1', to: '/d1' }, { label: paramText(r.params.db), dynamic: true }],
})
const { t } = useI18n()
const route = useRoute()
const dbName = computed(() => String((route.params as { db?: string }).db))
const { activeCell, resolving: cellResolving } = useCellSelection()
const { principal, legacyBasicAuth } = useConsoleAuth()
const features = useFeatures()
void features.resolve()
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
const TABS = computed(
  () =>
    [
      { key: 'overview', label: t('d1db.tab.overview') },
      { key: 'tables', label: t('d1db.tab.tables') },
      { key: 'console', label: t('d1db.tab.console') },
      { key: 'metrics', label: t('d1db.tab.metrics') },
      { key: 'insights', label: t('d1db.tab.insights') },
      { key: 'migrations', label: t('d1db.tab.migrations') },
      ...(features.on('d1TimeTravel')
        ? [{ key: 'time-travel', label: t('d1db.tab.timeTravel') } as const]
        : []),
      { key: 'transfer', label: t('d1db.tab.transfer') },
      { key: 'settings', label: t('d1db.tab.settings') },
    ] as const
)
type TabKey =
  | 'overview'
  | 'tables'
  | 'console'
  | 'metrics'
  | 'insights'
  | 'migrations'
  | 'time-travel'
  | 'transfer'
  | 'settings'
const tab = computed<TabKey>(() => {
  const key = String(route.query.tab ?? '')
  return (TABS.value.find((x) => x.key === key)?.key ?? 'overview') as TabKey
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
const resolving = ref(false)
let lookup = 0
async function resolveDb() {
  const request = ++lookup
  db.value = null
  loadError.value = null
  notFound.value = false
  resolving.value = Boolean(activeCell.value)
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
  } finally {
    if (request === lookup) resolving.value = false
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
const statsError = ref<string | null>(null)
/** First snapshot still on its way: cards show a placeholder, not "not reported". */
const statsLoading = computed(() => !stats.value && !statsError.value)
let statsSeq = 0
async function loadStats() {
  const path = dbPath.value
  if (!path) return
  const seq = ++statsSeq
  try {
    const result = await consoleApi<D1Stats>(`${path}/stats`)
    if (seq !== statsSeq || dbPath.value !== path) return
    stats.value = result
    statsError.value = null
  } catch (e) {
    if (seq !== statsSeq || dbPath.value !== path) return
    stats.value = null
    statsError.value = e instanceof Error ? e.message : String(e)
  }
}
const statsSampledFoot = computed(() =>
  statsLoading.value ? t('common.loading') : statsError.value
    ? t('d1db.statsUnavailable')
    : stats.value?.sampledAt
      ? t('d1db.sampledAgo', { time: ago(stats.value.sampledAt) })
      : t('d1db.notReported')
)
const statsReportFoot = computed(() =>
  statsLoading.value ? t('common.loading') : statsError.value ? t('d1db.statsUnavailable') : t('d1db.notReported')
)
const statsLastOpFoot = computed(() =>
  statsLoading.value ? t('common.loading') : statsError.value
    ? t('d1db.statsUnavailable')
    : t('d1db.lastOperation', { time: ago(stats.value?.lastOpAt ?? null) })
)
const ago = (iso: string | null) => {
  if (!iso) return t('d1db.never')
  const s = Math.max(0, Math.round((Date.now() - new Date(iso).getTime()) / 1000))
  const count =
    s < 60
      ? s
      : s < 3600
        ? Math.round(s / 60)
        : s < 86400
          ? Math.round(s / 3600)
          : Math.round(s / 86400)
  const unit = s < 60 ? 's' : s < 3600 ? 'm' : s < 86400 ? 'h' : 'd'
  return t(`d1db.ago.${unit}`, { count })
}

/* ---------- bound workers ---------- */
const workers = ref<D1BoundWorker[] | null>(null)
const workersError = ref('')
let workersSeq = 0
async function loadWorkers() {
  const path = dbPath.value
  if (!path) return
  const seq = ++workersSeq
  workersError.value = ''
  try {
    const result = await consoleApi<{ workers: D1BoundWorker[] }>(`${path}/workers`)
    if (seq !== workersSeq || dbPath.value !== path) return
    workers.value = result.workers
  } catch (e) {
    if (seq === workersSeq && dbPath.value === path)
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
      schemaError.value = opFailure(op, t)
    }
  } catch (e) {
    if (db.value?.database_id !== databaseId) return
    tablesLoaded.value = false
    schemaError.value = e instanceof Error ? e.message : String(e)
  }
}

watch(db, () => {
  // The database (or cell) changed underneath loads already in flight:
  // invalidate them and drop the previous database's stats (and, with no
  // database left, its workers) so they are never shown as the new one's.
  statsSeq++
  stats.value = null
  statsError.value = null
  tables.value = []
  tablesLoaded.value = false
  schemaError.value = null
  if (!db.value) {
    workersSeq++
    workers.value = null
    workersError.value = ''
    return
  }
  void loadSchema()
  void loadStats()
  void loadWorkers()
})

async function copyId() {
  if (!db.value) return
  try {
    await navigator.clipboard.writeText(db.value.database_id)
    useToasts().ok(t('d1db.databaseIdCopied'))
  } catch {
    useToasts().err(t('common.copyFailed'))
  }
}

/* ---------- SQL console ---------- */
const MAX_ROWS = 200
const INITIAL_SQL = "SELECT name, sql FROM sqlite_master WHERE type = 'table' ORDER BY name;"
const sql = ref(INITIAL_SQL)
/** Last SQL that was submitted or recalled programmatically. Text typed after
 *  that point is unsaved work; the submitted text itself is already in query
 *  history and is not a pending edit. */
const sqlBaseline = ref(INITIAL_SQL)
const sqlDirty = computed(() => sql.value !== sqlBaseline.value)
const running = ref(false)
const queryError = ref<string | null>(null)
const statements = ref<(D1Statement & { cols: string[] })[] | null>(null)
const lastRawResult = ref<unknown>(null)
/** A submitted console query still running on the cell: following it in the
 *  background instead of reporting failure, so a manual retry cannot send
 *  the same write twice. The idempotency key is kept until the op reaches
 *  a known terminal state. */
const pendingQuery = ref<{ opId: string; sql: string } | null>(null)
const submittedNotice = ref<string | null>(null)
const consoleKey = ref<{ key: string; sql: string } | null>(null)
/** Separate generations for the console run and the create-table submit:
 *  starting one must never abort the other's background follow. */
let executeGen = 0
let createGen = 0
onBeforeUnmount(() => {
  executeGen += 1
  createGen += 1
})
function keyForConsole(text: string): string {
  if (!consoleKey.value || consoleKey.value.sql !== text)
    consoleKey.value = { key: newD1SubmissionKey(), sql: text }
  return consoleKey.value.key
}
function showQueryResult(result: unknown) {
  lastRawResult.value = result
  statements.value = unwrapD1Statements(result).map((s) => ({ ...s, cols: columnsOf(s.rows) }))
}

/* ---------- destructive SQL confirmation ---------- */
const destructiveSql = ref<string | null>(null)
const destructiveKinds = ref<D1DestructiveKind[]>([])
const destructiveBookmark = ref<string | null>(null)
const destructiveBookmarkBusy = ref(false)
const destructiveBookmarkError = ref('')
let destructiveBookmarkGen = 0

function destructiveKindLabel(kind: D1DestructiveKind): string {
  return t(`d1db.destructive.kind.${kind}`)
}
function openDestructiveConfirm(text: string, kinds: D1DestructiveKind[]) {
  destructiveBookmarkGen += 1
  destructiveSql.value = text
  destructiveKinds.value = kinds
  destructiveBookmark.value = null
  destructiveBookmarkBusy.value = false
  destructiveBookmarkError.value = ''
}
function closeDestructiveConfirm() {
  if (running.value || destructiveBookmarkBusy.value) return
  destructiveBookmarkGen += 1
  destructiveSql.value = null
  destructiveKinds.value = []
  destructiveBookmark.value = null
  destructiveBookmarkError.value = ''
}
async function confirmDestructiveRun() {
  const text = destructiveSql.value
  if (!text || running.value) return
  destructiveBookmarkGen += 1
  destructiveSql.value = null
  destructiveKinds.value = []
  // Never execute a stale captured statement. The modal normally prevents
  // edits, but a cell/database switch or programmatic recall can replace the
  // editor text while the op is being chosen.
  if (sql.value.trim() !== text) return
  await execute(true)
}
async function createDestructiveBookmark() {
  const database = db.value
  const cell = activeCell.value
  if (!database || destructiveBookmarkBusy.value) return
  const gen = ++destructiveBookmarkGen
  destructiveBookmarkBusy.value = true
  destructiveBookmarkError.value = ''
  try {
    // A dry run aimed at now mutates nothing; its previousBookmark is the
    // signed current-head position the operator can restore to later.
    const { opId } = await consoleApi<{ opId: string }>(`${dbPath.value}/time-travel`, {
      method: 'POST',
      body: { atMs: Date.now(), dryRun: true },
    })
    const op = await waitForOp(cell, opId, 15_000)
    if (gen !== destructiveBookmarkGen) return
    if (op.status === 'DONE') {
      const outcome = parseTimeTravelOutcome(op.result)
      if (outcome?.previousBookmark) {
        destructiveBookmark.value = outcome.previousBookmark
      } else {
        destructiveBookmarkError.value = t('d1TimeTravel.noSignedBookmark')
      }
    } else if (op.status === 'PENDING') {
      destructiveBookmarkError.value = t('d1TimeTravel.readQueued')
    } else {
      destructiveBookmarkError.value =
        op.error ?? t('d1TimeTravel.opStatus', { status: op.status })
    }
  } catch (e) {
    if (gen === destructiveBookmarkGen)
      destructiveBookmarkError.value = e instanceof Error ? e.message : String(e)
  } finally {
    if (gen === destructiveBookmarkGen) destructiveBookmarkBusy.value = false
  }
}
async function copyDestructiveBookmark() {
  if (!destructiveBookmark.value) return
  try {
    await navigator.clipboard.writeText(destructiveBookmark.value)
    useToasts().ok(t('d1TimeTravel.bookmarkCopied'))
  } catch {
    useToasts().err(t('d1TimeTravel.copyFailed'))
  }
}

async function execute(destructiveConfirmed = false) {
  const text = sql.value.trim()
  if (!text || !db.value || running.value) return
  const safety = inspectD1SqlSafety(text)
  if (!destructiveConfirmed && safety.destructiveKinds.length) {
    openDestructiveConfirm(text, safety.destructiveKinds)
    return
  }
  if (pendingQuery.value) {
    // Same SQL still in flight: resending would duplicate it. Different
    // SQL (e.g. opened from the table explorer) abandons the follow and
    // the retained key explicitly — the earlier op may still land on the
    // plane, so its submitted notice stays visible in the op history.
    if (pendingQuery.value.sql === text) return
    executeGen += 1
    pendingQuery.value = null
    submittedNotice.value = null
    consoleKey.value = null
  }
  const cell = activeCell.value
  const databaseId = db.value.database_id
  const gen = ++executeGen
  running.value = true
  queryError.value = null
  submittedNotice.value = null
  statements.value = null
  lastRawResult.value = null
  remember(text)
  sqlBaseline.value = sql.value
  const op = await runD1Query(cell, databaseId, sql.value, {
    idempotencyKey: keyForConsole(text),
  })
  if (gen !== executeGen) return
  running.value = false
  if (op.status === 'DONE') {
    consoleKey.value = null
    showQueryResult(op.result)
    return
  }
  if (op.id && (op.status === 'PENDING' || op.outcomeUnknown)) {
    pendingQuery.value = { opId: op.id, sql: text }
    submittedNotice.value = op.outcomeUnknown
      ? opFailure(op, t)
      : t('d1db.opSubmittedPending', { opId: op.id })
    void (async () => {
      const latest = await followD1Op(cell, op.id!, {
        isAborted: () => gen !== executeGen,
        expiresAt: op.expiresAt ?? null,
      })
      if (latest === null || gen !== executeGen) return
      if (latest.status === 'DONE') {
        pendingQuery.value = null
        submittedNotice.value = null
        consoleKey.value = null
        showQueryResult(latest.result)
        void loadSchema()
      } else if (latest.status === 'PENDING') {
        // Follow bound passed with the ack still missing: keep the
        // submitted state (and the key) rather than inviting a resend.
        submittedNotice.value = opFailure(latest, t)
      } else {
        pendingQuery.value = null
        submittedNotice.value = null
        consoleKey.value = null
        queryError.value = opFailure(latest, t)
      }
    })()
    return
  }
  queryError.value = opFailure(op, t)
  // A terminal op failure is known-finished: the next run is a new intent.
  // A submit failure with no op id may still have been accepted by the
  // plane, so its key (tied to this exact SQL) is kept for a safe replay.
  if (op.id && !op.outcomeUnknown) consoleKey.value = null
}
function exportResult(s: D1Statement & { cols: string[] }, i: number, format: 'csv' | 'json') {
  const stem = `${db.value?.name ?? 'd1'}-result${statements.value && statements.value.length > 1 ? `-${i + 1}` : ''}`
  if (format === 'csv') downloadText(`${stem}.csv`, toCsv(s.rows, columnsOf(s.rows, s.rows.length)), 'text/csv')
  else downloadText(`${stem}.json`, JSON.stringify(s.rows, null, 2) + '\n', 'application/json')
}
function openInConsole(text: string, executeNow = true) {
  sql.value = text
  sqlBaseline.value = text
  void navigateTo(tabTo('console'))
  // Programmatic recall may run a plain read immediately. Writes always wait
  // for the operator's explicit Run (and destructive SQL for its confirm).
  if (executeNow && inspectD1SqlSafety(text).readOnly) void execute()
}

/* query history: per database and signed-in principal, this browser only */
const HISTORY_MAX = 30
const historyOpen = ref(false)
const history = ref<string[]>([])
const historyScope = computed(() => {
  if (legacyBasicAuth.value) return 'basic'
  if (!principal.value) return ''
  return `${principal.value.kind}:${principal.value.login}`
})
const historyKey = computed(() =>
  db.value && historyScope.value ? d1HistoryKey(historyScope.value, db.value.database_id) : ''
)
function readHistory() {
  try {
    if (db.value && historyKey.value) {
      // Drop the unscoped entry written before history was principal-scoped.
      localStorage.removeItem(legacyD1HistoryKey(db.value.database_id))
    }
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
  sqlBaseline.value = text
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
  try {
    await navigator.clipboard.writeText(viewerText.value)
    useToasts().ok(t('common.copiedToast'))
  } catch {
    useToasts().err(t('common.copyFailed'))
  }
}
function openRawResult() {
  if (lastRawResult.value == null) return
  openViewer(t('d1db.rawQueryResult'), lastRawResult.value)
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
function defaultCreateCols(): ColDraft[] {
  return [{ name: 'id', type: 'INTEGER', pk: true, notNull: true }]
}
const createCols = ref<ColDraft[]>(defaultCreateCols())
function addCol() {
  createCols.value.push({ name: '', type: 'TEXT', pk: false, notNull: false })
}
function removeCol(i: number) {
  createCols.value.splice(i, 1)
}
const createTableDirty = computed(
  () =>
    createOpen.value &&
    (createName.value !== '' || !sameVersionValue(createCols.value, defaultCreateCols()))
)
// The console text and the create-table dialog are page-level state: the
// query-driven tab switches this page performs never reset either one.
useDirtyGuard(computed(() => sqlDirty.value || createTableDirty.value), {
  querySensitive: false,
})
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
const createPending = ref<string | null>(null)
const createKey = ref<{ key: string; sql: string } | null>(null)
function finishCreate(name: string) {
  createPending.value = null
  createKey.value = null
  creating.value = false
  createOpen.value = false
  createName.value = ''
  createCols.value = defaultCreateCols()
  useToasts().ok(t('d1db.tableCreated'))
  void loadSchema()
  void navigateTo(tabTo('tables', { table: name }))
}
function closeCreate() {
  if (!creating.value) createOpen.value = false
}
async function submitCreate() {
  createError.value = null
  if (!createSql.value || creating.value || createPending.value) {
    if (!createSql.value) createError.value = t('d1db.createTableRequired')
    return
  }
  const cell = activeCell.value
  const databaseId = db.value!.database_id
  const createText = createSql.value
  if (!createKey.value || createKey.value.sql !== createText)
    createKey.value = { key: newD1SubmissionKey(), sql: createText }
  const name = createName.value.trim()
  const gen = ++createGen
  creating.value = true
  const op = await runD1Query(cell, databaseId, createText, {
    idempotencyKey: createKey.value.key,
  })
  if (gen !== createGen) return
  creating.value = false
  if (op.status === 'DONE') {
    finishCreate(name)
    return
  }
  if (op.id && (op.status === 'PENDING' || op.outcomeUnknown)) {
    // Submitted, not failed: follow it instead of inviting a duplicate
    // CREATE. The dialog stays open with resubmission disabled.
    createPending.value = op.id
    createError.value = op.outcomeUnknown
      ? opFailure(op, t)
      : t('d1db.opSubmittedPending', { opId: op.id })
    void (async () => {
      const latest = await followD1Op(cell, op.id!, {
        isAborted: () => gen !== createGen,
        expiresAt: op.expiresAt ?? null,
      })
      if (latest === null || gen !== createGen) return
      if (latest.status === 'DONE') {
        if (createOpen.value) {
          finishCreate(name)
        } else {
          // The dialog was closed while following: record the outcome
          // without yanking the operator to the tables tab.
          createPending.value = null
          createKey.value = null
          useToasts().ok(t('d1db.tableCreated'))
          void loadSchema()
        }
      } else if (latest.status === 'PENDING') {
        createError.value = opFailure(latest, t)
      } else {
        createPending.value = null
        createKey.value = null
        createError.value = opFailure(latest, t)
      }
    })()
    return
  }
  createError.value = opFailure(op, t)
  if (op.id && !op.outcomeUnknown) createKey.value = null
}
/** A cell switch abandons background follows (their ops belong to the old
 *  cell's database) so the new cell's console is never blocked by them. */
watch(activeCell, () => {
  executeGen += 1
  createGen += 1
  running.value = false
  pendingQuery.value = null
  submittedNotice.value = null
  consoleKey.value = null
  destructiveBookmarkGen += 1
  destructiveSql.value = null
  destructiveKinds.value = []
  destructiveBookmark.value = null
  destructiveBookmarkBusy.value = false
  destructiveBookmarkError.value = ''
  creating.value = false
  createPending.value = null
  createKey.value = null
  sql.value = INITIAL_SQL
  sqlBaseline.value = INITIAL_SQL
  createOpen.value = false
  createName.value = ''
  createCols.value = defaultCreateCols()
})
</script>

<template><div class="wrap pg-d1">
    <div v-if="loadError" style="padding: 30px 0">
      <h1 style="font-size: 20px; margin: 0 0 8px">{{ t('d1db.loadFailedTitle') }}</h1>
      <p class="muted" role="alert" style="font-size: 13.5px; color: var(--err)">{{ loadError }}</p>
      <UiButton variant="primary" size="sm" @click="resolveDb">{{ t('common.retry') }}</UiButton>
      <NuxtLink class="lnk" to="/d1" style="font-size: 13.5px; margin-left: 10px">{{ t('d1db.backToD1') }}</NuxtLink>
    </div>
    <div v-else-if="notFound" style="padding: 30px 0">
      <h1 style="font-size: 20px; margin: 0 0 8px">{{ t('d1db.notFoundTitle') }}</h1>
      <p class="muted" style="font-size: 13.5px">{{ t('d1db.notFoundBefore') }} <span class="mono">{{ dbName }}</span> {{ t('d1db.notFoundAfter') }}</p>
      <NuxtLink class="lnk" to="/d1" style="font-size: 13.5px">{{ t('d1db.backToD1') }}</NuxtLink>
    </div>
    <template v-else>
    <div>
      <div class="gl" style="margin-bottom: 6px; display: flex; gap: 8px; align-items: center"><ResourceBindingChip kind="d1" />{{ t('d1db.eyebrow') }}</div>
      <h1 style="margin: 0; font-size: 26px; font-weight: 600; letter-spacing: -0.03em; font-family: 'Geist Mono', monospace">{{ dbName }}</h1>
      <p class="muted" style="margin: 6px 0 0; font-size: 13.5px; display: flex; flex-wrap: wrap; gap: 10px; align-items: center">
        <span class="mono" style="min-width: 0; overflow-wrap: anywhere">{{ db?.database_id }}</span>
        <UiIconButton icon="copy" :label="t('d1db.copyId')" @click="copyId" />
        <span v-if="db">{{ t('d1db.team') }} <span class="mono" style="color: var(--t2)">{{ db.team_id }}</span></span>
      </p>
    </div>

    <UiTabs><UiTab v-for="t in TABS" :key="t.key" :to="tabTo(t.key)" :active="tab === t.key" :aria-current="tab === t.key ? 'page' : undefined">{{ t.label }}</UiTab></UiTabs>

    <UiSkeletonPage v-if="!db && (resolving || cellResolving)" :tiles="6" :cards="2" style="margin-top: 18px" />
    <template v-if="db">
    <!-- ============ overview ============ -->
    <template v-if="tab === 'overview'">
      <div v-if="statsError" role="alert" data-d1-stats-error style="display: flex; gap: 10px; align-items: center; flex-wrap: wrap; color: var(--err); font-size: 13px">
        <span>{{ t('d1db.statsUnavailable') }}: {{ statsError }}</span>
        <UiButton variant="secondary" size="sm" @click="loadStats">{{ t('common.retry') }}</UiButton>
      </div>
      <div class="d1-ov">
        <UiMetricCard :label="t('d1db.databaseSize')">
          <template #value><UiSkeleton v-if="statsLoading" width="56px" height="22px" /><UiNum v-else :value="stats?.sizeBytes ?? null" kind="bytes" /></template>
          <UiMetricFoot>{{ statsSampledFoot }}</UiMetricFoot>
        </UiMetricCard>
        <UiMetricCard :label="t('d1db.tab.tables')">
          <template #value><UiSkeleton v-if="statsLoading" width="56px" height="22px" /><UiNum v-else :value="stats?.tableCount ?? null" /></template>
          <UiMetricFoot>{{ t('d1db.indexes', { count: stats?.indexCount ?? '—' }) }}</UiMetricFoot>
        </UiMetricCard>
        <UiMetricCard :label="t('d1db.operations')">
          <template #value><UiSkeleton v-if="statsLoading" width="56px" height="22px" /><UiNum v-else :value="stats?.ops ?? null" /></template>
          <UiMetricFoot>{{ statsLastOpFoot }}</UiMetricFoot>
        </UiMetricCard>
        <UiMetricCard :label="t('d1db.failedPendingOps')">
          <template #value><UiSkeleton v-if="statsLoading" width="56px" height="22px" /><template v-else><span :style="stats?.failedOps ? 'color: var(--err)' : ''">{{ stats?.failedOps ?? '—' }}</span><small> / {{ stats?.pendingOps ?? '—' }}</small></template></template>
          <UiMetricFoot>{{ t('d1db.opLedger') }}</UiMetricFoot>
        </UiMetricCard>
        <UiMetricCard :label="t('d1db.readsWrites24h')">
          <template #value>
            <UiSkeleton v-if="statsLoading" width="56px" height="22px" />
            <template v-else-if="stats?.queries24h">
              <UiNum :value="stats.queries24h.reads" /><small> / </small><UiNum :value="stats.queries24h.writes" />
            </template>
            <template v-else>—</template>
          </template>
          <UiMetricFoot>
            <template v-if="stats?.queries24h">
              {{ t('d1db.rowsReadWritten', {
                read: formatCount(stats.queries24h.rowsRead),
                written: formatCount(stats.queries24h.rowsWritten),
              }) }}<template v-if="errorTotal(stats.queries24h)">
                · <span style="color: var(--err)">{{ t('d1db.errorsCount', { count: formatCount(errorTotal(stats.queries24h)) }) }}</span></template>
            </template>
            <template v-else>{{ statsReportFoot }}</template>
          </UiMetricFoot>
        </UiMetricCard>
        <UiMetricCard :label="t('d1db.queryLatency24h')">
          <template #value><UiSkeleton v-if="statsLoading" width="56px" height="22px" /><template v-else><UiNum :value="stats?.queries24h?.p50Ms ?? null" kind="duration" /><small> p50</small></template></template>
          <UiMetricFoot>
            <template v-if="stats?.queries24h">
              {{ t('d1db.p99Before') }} <UiNum :value="stats.queries24h.p99Ms" kind="duration" /> {{ t('d1db.p99After') }}
            </template>
            <template v-else>{{ statsReportFoot }}</template>
          </UiMetricFoot>
        </UiMetricCard>
      </div>
      <div class="d1-2col">
        <section class="card d1-panel">
          <div class="d1-ph"><span class="sec-t">{{ t('d1db.tab.tables') }}</span><span v-if="tablesLoaded" class="dim">{{ tables.length }}</span><div style="flex: 1"></div><NuxtLink :to="tabTo('tables')" class="d1-more">{{ t('d1db.exploreTables') }}</NuxtLink></div>
          <div v-if="schemaError" class="d1-pad" role="alert" style="color: var(--err); font-size: 12.5px">{{ t('d1db.schemaLoadFailed', { error: schemaError }) }} <UiButton size="sm" @click="loadSchema">{{ t('common.retry') }}</UiButton></div>
          <div v-else-if="!tablesLoaded" class="d1-pad"><UiSkeleton :lines="2" :label="t('d1db.loadingSchema')" /></div>
          <div v-else-if="tables.length === 0" class="muted d1-pad">{{ t('d1db.noUserTables') }}</div>
          <div v-else class="d1-chips">
            <NuxtLink v-for="t in tables.slice(0, 24)" :key="t" :to="tabTo('tables', { table: t })" class="mono d1-chip">{{ t }}</NuxtLink>
            <span v-if="tables.length > 24" class="dim" style="font-size: 12px">{{ t('d1db.moreCount', { count: tables.length - 24 }) }}</span>
          </div>
        </section>
        <section class="card d1-panel">
          <div class="d1-ph"><span class="sec-t">{{ t('d1db.boundWorkers') }}</span><span class="dim">{{ workers?.length ?? '—' }}</span><div style="flex: 1"></div><NuxtLink :to="tabTo('settings')" class="d1-more">{{ t('d1db.settingsLink') }}</NuxtLink></div>
          <div v-if="workersError" class="d1-pad" role="alert" style="color: var(--err); font-size: 12.5px">{{ workersError }} <UiButton size="sm" style="margin-left: 10px" @click="loadWorkers">{{ t('common.retry') }}</UiButton></div>
          <div v-else-if="!workers" class="d1-pad"><UiSkeleton :lines="2" /></div>
          <div v-else-if="workers.length === 0" class="muted d1-pad">{{ t('d1db.noBoundWorkers') }}</div>
          <div v-else class="d1-chips">
            <NuxtLink v-for="w in workers" :key="w.workerId" :to="workerPath(w)" class="d1-chip"><span class="mono">{{ w.name }}</span><span class="dim"> · {{ w.bindingNames.map((n) => `env.${n}`).join(', ') }}</span></NuxtLink>
          </div>
        </section>
      </div>
    </template>

    <!-- ============ tables ============ -->
    <div v-else-if="tab === 'tables'" class="d1-main">
      <section class="card" style="padding: 12px">
        <div class="ch-h" style="margin-bottom: 8px; display: flex; align-items: center; justify-content: space-between"><span class="t">{{ t('d1db.tab.tables') }}</span><UiIconButton icon="redo" :label="t('d1db.reload')" @click="loadSchema" /></div>
        <div v-if="schemaError" role="alert" style="font-size: 12.5px; color: var(--err)">{{ t('d1db.schemaLoadFailed', { error: schemaError }) }} <UiButton size="sm" @click="loadSchema">{{ t('common.retry') }}</UiButton></div>
        <UiSkeleton v-else-if="!tablesLoaded && tables.length === 0" :lines="4" :label="t('d1db.loadingSchema')" />
        <div v-else-if="tables.length === 0" class="muted" style="font-size: 12.5px">{{ t('d1db.noUserTables') }}</div>
        <NuxtLink
          v-for="t in tables"
          :key="t"
          :to="tabTo('tables', { table: t })"
          class="mono d1-tbl"
          :class="{ on: selectedTable === t }"
          :aria-current="selectedTable === t ? 'true' : undefined"
        >{{ t }}</NuxtLink>
        <UiButton variant="secondary" size="sm" style="margin-top: 8px; width: 100%" @click="createOpen = true"><UiIcon name="plus" :size="12" />{{ t('d1db.newTable') }}</UiButton>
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
      <section v-else class="card d1-pad muted" style="font-size: 13px">{{ t('d1db.selectTable') }}</section>
    </div>

    <!-- ============ console ============ -->
    <section v-else-if="tab === 'console'" class="card" style="padding: 0">
      <div class="d1-ph">
        <span class="sec-t">{{ t('d1db.sqlConsole') }}</span>
        <span class="muted" style="font-size: 12px">{{ t('d1db.sqlConsoleHint') }}</span>
      </div>
      <div style="padding: 12px 14px; display: flex; flex-direction: column; gap: 10px">
        <textarea
          v-model="sql"
          rows="6"
          spellcheck="false"
          class="mono"
          :aria-label="t('d1db.sql')"
          @keydown.meta.enter="execute()"
          @keydown.ctrl.enter="execute()"
        />
        <div style="display: flex; align-items: center; gap: 10px">
          <UiButton variant="primary" size="sm" :disabled="running || !!pendingQuery" @click="execute()">{{ running || pendingQuery ? t('d1db.running') : t('d1db.runQuery') }}</UiButton>
          <span class="muted" style="font-size: 12px">{{ t('d1db.runShortcutBefore') }} <span class="mono">;</span></span>
          <div style="flex: 1"></div>
          <a class="lnk" v-if="lastRawResult" href="#" style="font-size: 12px" @click.prevent="openRawResult">{{ t('d1db.rawJson') }}</a>
          <UiButton variant="secondary" size="sm" :aria-expanded="historyOpen" @click="historyOpen = !historyOpen">{{ t('d1db.history') }}<span class="dim" style="margin-left: 4px">{{ history.length }}</span></UiButton>
        </div>
        <div v-if="historyOpen" class="d1-hist" role="list" :aria-label="t('d1db.queryHistory')">
          <div v-if="history.length === 0" class="muted" style="padding: 10px; font-size: 12.5px">{{ t('d1db.noQueries') }}</div>
          <button v-for="(h, i) in history" :key="i" type="button" role="listitem" class="mono d1-hist-i" :title="h" @click="pickHistory(h)">{{ h }}</button>
          <div v-if="history.length" style="padding: 6px 10px; text-align: right"><a class="lnk" href="#" style="font-size: 12px" @click.prevent="clearHistory">{{ t('d1db.clearHistory') }}</a></div>
        </div>
        <div v-if="submittedNotice" role="status" style="font-size: 12.5px; color: var(--t2)">{{ submittedNotice }}</div>
        <div v-if="queryError" style="color: var(--err); font-size: 12.5px">{{ queryError }}</div>
      </div>
      <div v-for="(s, si) in statements ?? []" :key="si" class="d1-stmt" :aria-label="t('d1db.statementResult', { number: si + 1 })">
        <div class="d1-stmt-h">
          <span v-if="statements!.length > 1" class="sec-t" style="font-size: 12.5px">{{ t('d1db.statementNumber', { number: si + 1 }) }}</span>
          <span class="mono dim">{{ statementSummary(s, t) }}</span>
          <div style="flex: 1"></div>
          <template v-if="s.rows.length">
            <UiButton variant="secondary" size="sm" @click="exportResult(s, si, 'csv')">{{ t('d1db.exportCsv') }}</UiButton>
            <UiButton variant="secondary" size="sm" @click="exportResult(s, si, 'json')">{{ t('d1db.exportJson') }}</UiButton>
          </template>
        </div>
        <div v-if="s.rows.length > MAX_ROWS" class="d1-trunc">{{ t('d1db.showingRows', { shown: MAX_ROWS, total: s.rows.length.toLocaleString('en-US') }) }}</div>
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
                    :aria-label="t('d1db.inspectCellAria', { column: c, row: i + 1 })"
                    :title="t('d1db.inspectFullValue')"
                    @click="openViewer(t('d1db.columnRowTitle', { column: c, row: i + 1 }), row[c])"
                  >{{ cellText(row[c]) }}</button>
                </td>
              </tr>
            </tbody>
          </table>
        </div>
        <div v-else class="muted" style="padding: 12px 14px; font-size: 13px">{{ t('d1db.queryNoRows') }}</div>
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

    <!-- destructive SQL confirmation -->
    <UiDialog
      :open="destructiveSql !== null"
      :label="t('d1db.destructive.dialogLabel')"
      width="520px"
      alert
      :static="running || destructiveBookmarkBusy"
      @close="closeDestructiveConfirm"
    >
      <template #title>{{ t('d1db.destructive.title') }}</template>
      <div class="dlg-body" style="display: grid; gap: 12px">
        <p class="muted" style="font-size: 13px; margin: 0">
          {{ t('d1db.destructive.body', { name: db?.name ?? dbName }) }}
        </p>
        <div style="display: flex; flex-wrap: wrap; gap: 6px">
          <UiBadge v-for="kind in destructiveKinds" :key="kind" tone="err" dot>{{
            destructiveKindLabel(kind)
          }}</UiBadge>
        </div>
        <pre
          class="mono"
          style="margin: 0; max-height: 160px; overflow: auto; white-space: pre-wrap; overflow-wrap: anywhere; font-size: 12px"
        >{{ destructiveSql }}</pre>
        <div
          v-if="features.on('d1TimeTravel')"
          style="border: 1px solid var(--b1); border-radius: 8px; padding: 10px; display: grid; gap: 8px"
        >
          <strong style="font-size: 12.5px">{{ t('d1db.destructive.bookmarkTitle') }}</strong>
          <p class="muted" style="font-size: 12.5px; margin: 0">
            {{ t('d1db.destructive.bookmarkBody') }}
          </p>
          <div v-if="destructiveBookmark" style="display: grid; gap: 6px">
            <code class="mono" style="overflow-wrap: anywhere">{{ destructiveBookmark }}</code>
            <div>
              <UiButton variant="secondary" size="sm" @click="copyDestructiveBookmark">{{
                t('d1TimeTravel.copyCurrentBookmark')
              }}</UiButton>
            </div>
          </div>
          <div v-if="destructiveBookmarkError" role="alert" style="color: var(--err); font-size: 12.5px">
            {{ destructiveBookmarkError }}
          </div>
          <div>
            <UiButton
              variant="secondary"
              size="sm"
              :disabled="destructiveBookmarkBusy"
              :loading="destructiveBookmarkBusy"
              @click="createDestructiveBookmark"
            >
              {{
                destructiveBookmarkBusy
                  ? t('d1db.destructive.bookmarkCreating')
                  : destructiveBookmark
                    ? t('d1db.destructive.bookmarkCreateAgain')
                    : t('d1db.destructive.bookmarkCreate')
              }}
            </UiButton>
          </div>
        </div>
        <div class="dlg-acts">
          <UiButton variant="secondary" :disabled="running || destructiveBookmarkBusy" @click="closeDestructiveConfirm">{{
            t('common.cancel')
          }}</UiButton>
          <UiButton
            variant="primary"
            style="background: var(--err)"
            :disabled="running || destructiveBookmarkBusy"
            @click="confirmDestructiveRun"
            >{{ running ? t('d1db.running') : t('d1db.destructive.confirm') }}</UiButton
          >
        </div>
      </div>
    </UiDialog>

    <!-- cell / raw json viewer -->
    <UiDialog :open="viewerOpen" :label="t('d1db.valueViewer')" width="560px" @close="viewerOpen = false">
      <div class="dlg-h">
        <span>{{ viewerTitle }}</span>
        <span class="dlg-h-acts"><UiIconButton icon="copy" :size="13" :label="t('d1db.copy')" @click="copyViewer" /></span>
      </div>
      <div class="dlg-body">
        <pre class="dlg-pre mono" style="max-height: 56vh">{{ viewerText }}</pre>
        <div class="dlg-acts">
          <UiButton variant="secondary" @click="viewerOpen = false">{{ t('common.close') }}</UiButton>
        </div>
      </div>
    </UiDialog>

    <!-- create table dialog -->
    <UiDialog :open="createOpen" :label="t('d1db.createTable')" width="560px" :static="creating" @close="closeCreate">
      <template #title>{{ t('d1db.createTable') }}</template>
      <div class="dlg-body">
        <label>
          {{ t('d1db.tableName') }}
          <input v-model="createName" class="inp mono" placeholder="users" />
        </label>
        <div class="dlg-field">
          {{ t('d1db.columns') }}
          <div style="color: var(--t3); font-size: 11.5px; display: grid; grid-template-columns: minmax(0, 1fr) 110px 52px 64px 28px; gap: 6px"><span>{{ t('d1db.column') }}</span><span>{{ t('d1db.type') }}</span><span>{{ t('d1db.pk') }}</span><span>{{ t('d1db.notNull') }}</span><span></span></div>
          <div v-for="(col, i) in createCols" :key="i" style="display: grid; grid-template-columns: minmax(0, 1fr) 110px 52px 64px 28px; gap: 6px; align-items: center">
            <input v-model="col.name" class="inp mono" placeholder="name" :aria-label="t('d1db.columnNameAria', { index: i + 1 })" />
            <UiSelect v-model="col.type" class="mono" :aria-label="t('d1db.columnTypeAria', { index: i + 1 })">
              <option>INTEGER</option><option>TEXT</option><option>REAL</option><option>BLOB</option>
            </UiSelect>
            <input v-model="col.pk" type="checkbox" style="justify-self: center" :aria-label="t('d1db.columnPkAria', { index: i + 1 })" />
            <input v-model="col.notNull" type="checkbox" style="justify-self: center" :aria-label="t('d1db.columnNotNullAria', { index: i + 1 })" />
            <UiIconButton icon="trash" :label="t('d1db.removeColumnFor', { index: i + 1 })" :disabled="createCols.length <= 1" @click="removeCol(i)" />
          </div>
          <UiButton variant="secondary" size="sm" style="align-self: flex-start" @click="addCol"><UiIcon name="plus" :size="12" />{{ t('d1db.addColumn') }}</UiButton>
        </div>
        <pre v-if="createSql" class="dlg-pre mono" style="color: var(--t2)">{{ createSql }}</pre>
        <p v-if="createError" style="color: var(--err); font-size: 12.5px; margin: 0">{{ createError }}</p>
        <div class="dlg-acts">
          <UiButton variant="secondary" :disabled="creating" @click="closeCreate">{{ t('common.cancel') }}</UiButton>
          <UiButton variant="primary" :disabled="!createSql || creating || !!createPending" @click="submitCreate">{{ t('d1db.createTable') }}</UiButton>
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
