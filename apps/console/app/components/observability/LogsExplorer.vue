<script setup lang="ts">
import { formatDate, formatDuration } from '~/utils/format'
import OperatorSetup from '~/components/OperatorSetup.vue'
import { useConsoleAuth } from '~/composables/useConsoleAuth'
import { useI18n } from '~/composables/useI18n'
import { useCopy } from '~/composables/useCopy'
import { logVolumeInterval, type LogVolumeWindow } from '~/utils/logVolume'
import { OPERATOR_DOCS } from '~/utils/operatorDocs'
import LogVolumeChart from './LogVolumeChart.vue'

interface LogRow {
  id: string
  cursor: string
  workerId: string
  teamId: string
  tsMs: number
  level: string
  kind: string
  message: string
  outcome: string | null
  status: number | null
  invocationId: string | null
  trigger: string | null
  method: string | null
  url: string | null
  cpuMs: number | null
  wallMs: number | null
  scriptVersion: string | null
  clientIp: string | null
  country: string | null
  asn: number | null
  meta: Record<string, unknown> | null
  fields: Record<string, unknown> | null
}
interface InvocationRow {
  invocationId: string
  workerId: string
  teamId: string
  startedAtMs: number
  finishedAtMs: number
  trigger: string | null
  method: string | null
  url: string | null
  status: number | null
  outcome: string | null
  cpuMs: number | null
  wallMs: number | null
  scriptVersion: string | null
  clientIp: string | null
  country: string | null
  asn: number | null
  logCount: number
  exceptions: number
}
interface StatsBucket {
  startMs: number
  total: number
  groups: Record<string, number>
  levels: Record<string, number>
}
type LogPageResult =
  | { view: 'events'; rows: LogRow[]; cursor: string | null }
  | { view: 'invocations'; rows: InvocationRow[]; cursor: string | null }

/** `lockedWorkerId` scopes every request (events, invocations, stats, fields
 *  and the invocation drawer) to one worker, as the worker Logs tab does; the
 *  Workers and Apps filters are then hidden and their URL values ignored. */
const props = defineProps<{ lockedWorkerId?: string; title?: string }>()
const { t } = useI18n()
const { copy } = useCopy()
const route = useRoute()
const router = useRouter()
const { activeTeam, resolving: teamResolving } = useTeamSelection()

const keys = [
  'view',
  'q',
  'workers',
  'apps',
  'level',
  'path',
  'kind',
  'status',
  'trigger',
  'version',
  'country',
  'since',
  'until',
  'where',
] as const
const LOG_LEVELS = ['debug', 'info', 'warn', 'error'] as const
const form = reactive({
  q: '',
  workers: '',
  apps: '',
  level: '',
  path: '',
  kind: '',
  status: '',
  trigger: '',
  version: '',
  country: '',
  since: '',
  until: '',
  where: '',
})
const advancedOpen = ref(Boolean(route.query.where))
function onAdvancedToggle(event: Event) {
  advancedOpen.value = (event.target as HTMLDetailsElement).open
}
function pickField(key: string) {
  advancedOpen.value = true
  form.where = `fields.${key} = `
}
/** `<input type="datetime-local">` holds local wall-clock minutes, which is
 *  also how Date.parse reads them back. */
const toLocalInput = (raw: string) => {
  const date = new Date(Number(raw))
  if (!raw || !Number.isFinite(date.getTime())) return ''
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`
}
const readForm = () => {
  for (const key of keys) {
    if (key === 'view') continue
    const raw = route.query[key]
    const value = typeof raw === 'string' ? raw : ''
    form[key] = key === 'since' || key === 'until' ? toLocalInput(value) : value
  }
  if (form.where) advancedOpen.value = true
}
watch(() => route.query, readForm, { immediate: true, deep: true })

const view = computed(() => (route.query.view === 'invocations' ? 'invocations' : 'events'))
/** What the URL and team select, before the default time window. A string, so
 *  a URL change that is not a filter (opening the drawer) leaves it equal and
 *  `params`, which reads the clock, is not evaluated again. */
const filterParams = computed(() => {
  const p = new URLSearchParams()
  if (!props.lockedWorkerId && activeTeam.value) p.set('team', activeTeam.value)
  if (props.lockedWorkerId) p.set('workers', props.lockedWorkerId)
  for (const key of keys) {
    if (key === 'view' || key === 'since' || key === 'until') continue
    if (props.lockedWorkerId && (key === 'workers' || key === 'apps')) continue
    const value = route.query[key]
    if (typeof value === 'string' && value) p.set(key, value)
  }
  for (const key of ['since', 'until'] as const) {
    const value = route.query[key]
    if (typeof value === 'string' && value) p.set(key, value)
  }
  return p.toString()
})
const params = computed(() => {
  const p = new URLSearchParams(filterParams.value)
  // Switching the view loads afresh, so it moves the default window too.
  void view.value
  if (!p.has('since')) p.set('since', String(Date.now() - 3_600_000))
  return p.toString()
})

const logs = ref<LogRow[]>([])
const invocations = ref<InvocationRow[]>([])
const nextCursor = ref<string | null>(null)
const invocationCursor = ref<string | null>(null)
const stats = ref<StatsBucket[]>([])
/** Time axis of the loaded `stats`; null when no loaded chart matches the
 *  current filters. */
const statsWindow = ref<LogVolumeWindow | null>(null)
const statsPending = ref(false)
const fieldKeys = ref<string[]>([])
const fieldsState = ref<'pending' | 'ready' | 'error'>('pending')
const pending = ref(false)
const loadingMore = ref(false)
const loadMoreError = ref('')
const error = ref('')
/** `complete` is false while `logs` holds only the rows the list had. */
const drawer = ref<{ invocationId: string; logs: LogRow[]; complete: boolean } | null>(null)
const drawerPending = ref(false)
const drawerError = ref('')
const bodyCopied = ref(false)
let bodyCopyTimer: ReturnType<typeof setTimeout> | undefined

/* Sequence guards: a slow response for an older filter (or an older drawer
 * invocation) must never overwrite the rows for the current selection. */
let requestSeq = 0
let statsSeq = 0
let drawerSeq = 0
let fieldsSeq = 0
const drawerPanel = ref<HTMLElement | null>(null)
let drawerReturnFocus: HTMLElement | null = null

const hasLoadedRows = computed(() =>
  view.value === 'events' ? logs.value.length > 0 : invocations.value.length > 0
)
const errorBannerText = computed(() => {
  const isEvents = view.value === 'events'
  if (hasLoadedRows.value)
    return t(isEvents ? 'logsExplorer.refreshFailedLogs' : 'logsExplorer.refreshFailedInvocations')
  return t(isEvents ? 'logsExplorer.loadFailedLogs' : 'logsExplorer.loadFailedInvocations')
})

const boundMs = (raw: string | null) => {
  if (!raw) return null
  const ms = /^\d+$/.test(raw) ? Number(raw) : Date.parse(raw)
  return Number.isFinite(ms) ? ms : null
}
/** The rows and the chart settle on their own: the chart reads the whole window
 *  and can take far longer than one page. The plane runs log reads one at a
 *  time, so the rows get a head start; otherwise they could queue behind the
 *  chart. The wait is bounded, so slow rows do not hold the chart back. */
const ROWS_HEAD_START_MS = 100
function load() {
  void loadStats(loadRows())
}
async function loadRows() {
  const seq = ++requestSeq
  const snapshotParams = params.value
  const snapshotView = view.value
  pending.value = true
  // A fresh load supersedes any in-flight older-page fetch.
  loadingMore.value = false
  loadMoreError.value = ''
  try {
    const p = new URLSearchParams(snapshotParams)
    p.set('limit', snapshotView === 'events' ? '200' : '100')
    const page: LogPageResult = await (snapshotView === 'events'
      ? consoleApi<{ logs: LogRow[]; nextCursor: string | null }>(
          `/api/v1/observability/logs?${p}`
        ).then((data) => ({ view: 'events' as const, rows: data.logs, cursor: data.nextCursor }))
      : consoleApi<{ invocations: InvocationRow[]; nextCursor: string | null }>(
          `/api/v1/observability/invocations?${p}`
        ).then((data) => ({
          view: 'invocations' as const,
          rows: data.invocations,
          cursor: data.nextCursor,
        })))
    if (seq !== requestSeq) return
    if (page.view === 'events') {
      logs.value = page.rows
      nextCursor.value = page.cursor
    } else {
      invocations.value = page.rows
      invocationCursor.value = page.cursor
    }
    error.value = ''
  } catch (e) {
    // Keep any already-loaded rows visible; the banner marks them stale.
    if (seq === requestSeq) error.value = e instanceof Error ? e.message : String(e)
  } finally {
    if (seq === requestSeq) pending.value = false
  }
}
/** Filters of the chart on screen, without the default window's clock. */
let statsFilters = ''
async function loadStats(rows?: Promise<void>) {
  const seq = ++statsSeq
  const filters = filterParams.value
  // The rows may arrive first. A chart of other filters must not stand beside
  // them; one of the same filters stays, dimmed, until its refresh arrives.
  if (filters !== statsFilters) statsWindow.value = null
  statsPending.value = true
  // The team is about to change the filters; this chart would be thrown away
  // after holding up the rows of the real one.
  if (teamResolving.value && !props.lockedWorkerId) return
  if (rows) {
    await Promise.race([rows, new Promise((done) => setTimeout(done, ROWS_HEAD_START_MS))])
    if (seq !== statsSeq) return
  }
  const p = new URLSearchParams(params.value)
  p.set('groupBy', 'level')
  const sinceMs = boundMs(p.get('since')) ?? Date.now() - 3_600_000
  const untilMs = boundMs(p.get('until')) ?? Date.now()
  const intervalMs = logVolumeInterval(sinceMs, untilMs)
  p.set('interval', String(intervalMs))
  try {
    const data = await consoleApi<{ buckets: StatsBucket[] }>(
      `/api/v1/observability/logs/stats?${p}`
    )
    if (seq !== statsSeq) return
    stats.value = data.buckets
    statsWindow.value = { sinceMs, untilMs, intervalMs }
    statsFilters = filters
  } catch {
    // The chart shows that it is unavailable, with its own Retry.
    if (seq === statsSeq) statsWindow.value = null
  } finally {
    if (seq === statsSeq) statsPending.value = false
  }
}
async function loadMore() {
  if (loadingMore.value || pending.value || error.value) return
  const snapshotView = view.value
  const cursor = snapshotView === 'events' ? nextCursor.value : invocationCursor.value
  if (!cursor) return
  const seq = ++requestSeq
  const snapshotParams = params.value
  loadingMore.value = true
  loadMoreError.value = ''
  try {
    if (snapshotView === 'events') {
      const p = new URLSearchParams(snapshotParams)
      p.set('limit', '200')
      p.set('before', cursor)
      const data = await consoleApi<{ logs: LogRow[]; nextCursor: string | null }>(
        `/api/v1/observability/logs?${p}`
      )
      if (seq !== requestSeq) return
      logs.value = [...logs.value, ...data.logs]
      nextCursor.value = data.nextCursor
    } else {
      const p = new URLSearchParams(snapshotParams)
      p.set('limit', '100')
      p.set('cursor', cursor)
      const data = await consoleApi<{ invocations: InvocationRow[]; nextCursor: string | null }>(
        `/api/v1/observability/invocations?${p}`
      )
      if (seq !== requestSeq) return
      invocations.value = [...invocations.value, ...data.invocations]
      invocationCursor.value = data.nextCursor
    }
  } catch (e) {
    // Keep the loaded rows; only the older-page fetch failed.
    if (seq === requestSeq) loadMoreError.value = e instanceof Error ? e.message : String(e)
  } finally {
    if (seq === requestSeq) loadingMore.value = false
  }
}
async function loadFields() {
  const seq = ++fieldsSeq
  const p = new URLSearchParams()
  if (!props.lockedWorkerId && activeTeam.value) p.set('team', activeTeam.value)
  if (props.lockedWorkerId) p.set('workers', props.lockedWorkerId)
  p.set('hours', '24')
  fieldKeys.value = []
  fieldsState.value = 'pending'
  try {
    const data = await consoleApi<{ fields: string[] }>(`/api/v1/observability/fields?${p}`)
    if (seq !== fieldsSeq) return
    fieldKeys.value = data.fields
    fieldsState.value = 'ready'
  } catch {
    if (seq === fieldsSeq) fieldsState.value = 'error'
  }
}
async function applyFilters() {
  const query = { ...route.query }
  for (const key of keys) {
    if (key === 'view') continue
    const value = form[key]
    if (!value) delete query[key]
    else if (key === 'since' || key === 'until') {
      // Keep a deep-linked millisecond bound (a traffic interval, say) when
      // the minute-precision input still shows it unchanged.
      const current = route.query[key]
      if (typeof current !== 'string' || toLocalInput(current) !== value)
        query[key] = String(Date.parse(value))
    } else query[key] = value
  }
  await router.push({ path: route.path, query })
}
async function clearFilters() {
  for (const key of keys) {
    if (key !== 'view') form[key] = ''
  }
  await applyFilters()
}
async function setView(value: string) {
  await router.push({ path: route.path, query: { ...route.query, view: value } })
}
async function loadInvocation(invocationId: string) {
  bodyCopied.value = false
  const seq = ++drawerSeq
  drawerError.value = ''
  // Show what the list already holds; it is newest first, the drawer oldest first.
  drawer.value = {
    invocationId,
    logs: logs.value.filter((row) => row.invocationId === invocationId).reverse(),
    complete: false,
  }
  drawerPending.value = true
  try {
    const p = new URLSearchParams()
    if (!props.lockedWorkerId && activeTeam.value) p.set('team', activeTeam.value)
    if (props.lockedWorkerId) p.set('workers', props.lockedWorkerId)
    const data = await consoleApi<{ logs: LogRow[] }>(
      `/api/v1/observability/invocations/${encodeURIComponent(invocationId)}?${p}`
    )
    if (seq === drawerSeq && drawer.value?.invocationId === invocationId)
      drawer.value = { invocationId, logs: data.logs, complete: true }
  } catch (e) {
    if (seq === drawerSeq && drawer.value?.invocationId === invocationId)
      drawerError.value = e instanceof Error ? e.message : String(e)
  } finally {
    if (seq === drawerSeq) drawerPending.value = false
  }
}
/** Open the drawer and mirror the selection in the URL, so a copied link
 *  reopens the same invocation; the watcher below handles that case. */
async function openInvocation(invocationId: string) {
  await router.push({
    path: route.path,
    query: { ...route.query, invocation: invocationId },
  })
  if (drawer.value?.invocationId !== invocationId) await loadInvocation(invocationId)
}
/** Retry keeps focus inside the drawer: the Retry button itself unmounts
 *  when the error clears, which would otherwise drop focus to the page. */
function retryInvocation() {
  const invocationId = drawer.value?.invocationId
  if (!invocationId) return
  void loadInvocation(invocationId)
  drawerPanel.value?.focus({ preventScroll: true })
}
async function closeInvocation() {
  ++drawerSeq
  drawer.value = null
  drawerError.value = ''
  const query = { ...route.query }
  delete query.invocation
  await router.push({ path: route.path, query })
}
watch(
  () => route.query.invocation,
  (value) => {
    const invocationId = typeof value === 'string' ? value : ''
    if (!invocationId) {
      ++drawerSeq
      drawer.value = null
      drawerError.value = ''
    } else if (drawer.value?.invocationId !== invocationId) void loadInvocation(invocationId)
  },
  { immediate: true }
)
watch([params, view], load, { immediate: true })
// Without any team the filters stay as they are, so nothing else starts it.
watch(teamResolving, (resolving) => {
  if (!resolving && !activeTeam.value) void loadStats()
})

/* The drawer is a right-hand panel, not the centered UiDialog shell, so it
 * replicates that dialog's focus handling: remember the opener, focus the
 * panel on open, trap Tab inside, and return focus on close. */
const DRAWER_FOCUSABLE = [
  'a[href]',
  'button:not([disabled])',
  'input:not([disabled]):not([type="hidden"])',
  'select:not([disabled])',
  'textarea:not([disabled])',
  '[tabindex]:not([tabindex="-1"])',
].join(',')
function drawerFocusables() {
  return Array.from(
    drawerPanel.value?.querySelectorAll<HTMLElement>(DRAWER_FOCUSABLE) ?? []
  ).filter((el) => !el.closest('[hidden], [aria-hidden="true"]'))
}
function restoreDrawerFocus() {
  if (typeof document === 'undefined') return
  const active = document.activeElement
  const focusWasInside = drawerPanel.value?.contains(active) || active === document.body
  if (focusWasInside && drawerReturnFocus?.isConnected)
    drawerReturnFocus.focus({ preventScroll: true })
  drawerReturnFocus = null
}
watch(
  () => drawer.value,
  (next, prev) => {
    if (next && !prev) {
      drawerReturnFocus =
        typeof document !== 'undefined' &&
        document.activeElement instanceof HTMLElement &&
        document.activeElement !== document.body
          ? document.activeElement
          : null
      drawerPanel.value?.focus({ preventScroll: true })
    } else if (!next && prev) {
      restoreDrawerFocus()
    }
  },
  { flush: 'post' }
)
function onDrawerKeydown(event: KeyboardEvent) {
  if (event.key !== 'Tab') return
  const all = drawerFocusables()
  if (!all.length) {
    event.preventDefault()
    drawerPanel.value?.focus()
    return
  }
  const index = all.indexOf(document.activeElement as HTMLElement)
  const wrap = event.shiftKey ? index <= 0 : index === -1 || index === all.length - 1
  if (!wrap) return
  event.preventDefault()
  ;(event.shiftKey ? all[all.length - 1] : all[0])?.focus()
}
const onKeydown = (event: KeyboardEvent) => {
  if (event.key === 'Escape' && drawer.value) void closeInvocation()
}
onMounted(() => {
  window.addEventListener('keydown', onKeydown)
  void loadFields()
})
watch([activeTeam, () => props.lockedWorkerId], () => void loadFields())
onBeforeUnmount(() => {
  ++requestSeq
  ++statsSeq
  ++drawerSeq
  ++fieldsSeq
  restoreDrawerFocus()
  window.removeEventListener('keydown', onKeydown)
  if (bodyCopyTimer) clearTimeout(bodyCopyTimer)
})
const summary = computed(() => {
  const rows = drawer.value?.logs ?? []
  const requestRow = rows.find((row) => row.method || row.url) ?? rows[0]
  // The final outcome row carries the response status and total duration; the
  // request row carries the request metadata. Prefer each field's owner and
  // fall back to the other row when a runtime version omits it.
  const outcomeRow = [...rows].reverse().find((row) => row.outcome != null)
  const pick = <K extends keyof LogRow>(key: K): LogRow[K] =>
    (outcomeRow?.[key] ?? requestRow?.[key]) as LogRow[K]
  if (!requestRow) return null
  // Pick headers and geo per key, not per row: the outcome row can carry its
  // own meta (a captured request body, say) without repeating the request
  // row's headers or geo.
  const metaObject = (key: 'headers' | 'geo') => {
    for (const row of [outcomeRow, requestRow]) {
      const value = row?.meta?.[key]
      if (value && typeof value === 'object' && !Array.isArray(value))
        return value as Record<string, unknown>
    }
    return {}
  }
  const headers = metaObject('headers')
  const geo = metaObject('geo')
  const header = (name: string) =>
    typeof headers[name] === 'string' && headers[name] ? String(headers[name]) : null
  return {
    method: pick('method'),
    path: pick('url'),
    status: pick('status') ?? pick('outcome'),
    duration: pick('wallMs'),
    cpu: pick('cpuMs'),
    version: pick('scriptVersion'),
    trigger: pick('trigger'),
    clientIp: pick('clientIp'),
    country: pick('country'),
    city: typeof geo.city === 'string' ? geo.city : null,
    asn: pick('asn'),
    userAgent: header('user-agent'),
    referer: header('referer'),
    contentType: header('content-type'),
  }
})
const instanceSettings = ref<{ requestBody?: string; logRetentionDays?: number } | null>(null)
onMounted(async () => {
  try {
    instanceSettings.value = await consoleApi('/api/v1/observability/settings')
  } catch {
    instanceSettings.value = null
  }
})

interface RequestBodySegment {
  text: string
  redacted: boolean
}
const segmentize = (text: string): RequestBodySegment[] =>
  text
    .split(/(\[REDACTED(?::[a-z_]+)?\])/g)
    .filter((part) => part !== '')
    .map((part) => ({ text: part, redacted: /^\[REDACTED(?::[a-z_]+)?\]$/.test(part) }))

const MASK_KIND_KEYS: Record<string, string> = {
  jwt: 'token',
  bearer: 'token',
  aws_key: 'awsKey',
  github_key: 'githubToken',
  stripe_key: 'stripeKey',
  slack_key: 'slackToken',
  sk_key: 'apiKey',
  card: 'card',
  pem: 'privateKey',
  email: 'email',
  phone: 'phone',
  high_entropy: 'token',
}
const maskKindLabel = (kind: string) => {
  const key = MASK_KIND_KEYS[kind]
  return key ? t('logsExplorer.maskKind.' + key) : null
}

function maskedKeyNames(value: unknown, out: string[]): void {
  if (Array.isArray(value)) {
    for (const item of value) maskedKeyNames(item, out)
  } else if (value && typeof value === 'object') {
    for (const [key, child] of Object.entries(value)) {
      if (typeof child === 'string' && child.startsWith('[REDACTED')) out.push(key)
      else maskedKeyNames(child, out)
    }
  }
}

interface RequestBodyView {
  state: 'captured' | 'not-captured' | 'absent'
  text?: string
  segments: RequestBodySegment[]
  formFields?: Array<{ name: string; segments: RequestBodySegment[] }>
  summaryText?: string
  truncated?: boolean
  size?: number | null
  contentType?: string | null
  reason?: string
  message: string
  settingsUrl?: string
}

// Only an admin can turn capture back on for the whole instance.
const { principal, legacyBasicAuth } = useConsoleAuth()
const instanceSettingsUrl = computed(() =>
  legacyBasicAuth.value || principal.value?.kind === 'admin' ? '/settings?tab=platform' : undefined
)

const requestBodyView = computed<RequestBodyView | null>(() => {
  const rows = drawer.value?.logs ?? []
  if (!rows.length) return null
  const row = rows.find(
    (candidate) =>
      candidate.meta?.requestBody &&
      typeof candidate.meta.requestBody === 'object' &&
      !Array.isArray(candidate.meta.requestBody)
  )
  const workerParts = (row?.workerId ?? rows[0]?.workerId ?? '').split(':')
  const settingsUrl =
    workerParts.length === 2
      ? `/workers/${encodeURIComponent(workerParts[1]!)}?team=${encodeURIComponent(workerParts[0]!)}&configure=observability`
      : undefined
  const instanceOff = instanceSettings.value?.requestBody === 'off'
  if (!row) {
    // The row carrying the body may not have loaded yet.
    if (!drawer.value?.complete) return null
    return {
      state: 'absent',
      segments: [],
      message: instanceOff
        ? t('logsExplorer.requestBody.instanceOff')
        : t('logsExplorer.requestBody.absent'),
      settingsUrl: instanceOff ? instanceSettingsUrl.value : settingsUrl,
    }
  }
  const rb = row.meta!.requestBody as Record<string, unknown>
  const contentType = typeof rb.contentType === 'string' ? rb.contentType : null
  const size = typeof rb.size === 'number' ? rb.size : null
  if (rb.captured === true && typeof rb.body === 'string') {
    const body = rb.body
    const masked =
      rb.masked && typeof rb.masked === 'object' && !Array.isArray(rb.masked)
        ? (rb.masked as Record<string, unknown>)
        : {}
    const maskedTotal = Object.values(masked).reduce<number>(
      (sum, count) => sum + (typeof count === 'number' ? count : 0),
      0
    )
    const names: string[] = []
    let parsed: unknown
    let isJson = false
    try {
      parsed = JSON.parse(body)
      isJson = true
    } catch {
      isJson = false
    }
    if (isJson) maskedKeyNames(parsed, names)
    const formFields =
      contentType === 'application/x-www-form-urlencoded'
        ? [...new URLSearchParams(body).entries()].map(([name, value]) => {
            if (/^\[REDACTED/.test(value)) names.push(name)
            return { name, segments: segmentize(value) }
          })
        : undefined
    for (const kind of Object.keys(masked)) {
      const label = maskKindLabel(kind)
      if (label && !names.includes(label)) names.push(label)
    }
    const shown = names.slice(0, 4)
    const maskedNames = shown.join(', ')
    const more = names.length > shown.length ? names.length - shown.length : 0
    const summaryKey =
      maskedTotal === 1
        ? more
          ? 'logsExplorer.requestBody.maskedSummaryOneMore'
          : 'logsExplorer.requestBody.maskedSummaryOne'
        : more
          ? 'logsExplorer.requestBody.maskedSummaryMore'
          : 'logsExplorer.requestBody.maskedSummary'
    const summaryText =
      maskedTotal > 0
        ? t(summaryKey, { count: maskedTotal, names: maskedNames, more })
        : t('logsExplorer.requestBody.noValuesMasked')
    return {
      state: 'captured',
      text: isJson ? JSON.stringify(parsed, null, 2) : body,
      segments: segmentize(isJson ? JSON.stringify(parsed, null, 2) : body),
      formFields,
      summaryText,
      truncated: rb.truncated === true,
      size,
      contentType,
      message: '',
    }
  }
  const reason = typeof rb.reason === 'string' ? rb.reason : 'unknown'
  const messages: Record<string, string> = {
    disabled: t('logsExplorer.requestBody.disabled'),
    too_large:
      size != null
        ? t('logsExplorer.requestBody.tooLargeSize', { size })
        : t('logsExplorer.requestBody.tooLarge'),
    unsupported_content_type: t('logsExplorer.requestBody.unsupportedContentType', {
      contentType: contentType ?? t('logsExplorer.unknown'),
    }),
    mask_error: t('logsExplorer.requestBody.maskError'),
    read_error: t('logsExplorer.requestBody.readError'),
    read_timeout: t('logsExplorer.requestBody.readTimeout'),
  }
  return {
    state: 'not-captured',
    segments: [],
    size,
    contentType,
    reason,
    message: messages[reason] ?? t('logsExplorer.requestBody.notCaptured'),
    settingsUrl: instanceOff ? instanceSettingsUrl.value : settingsUrl,
  }
})

async function copyRequestBody() {
  const text = requestBodyView.value?.text
  if (!text) return
  bodyCopied.value = false
  if (!(await copy(text))) return
  bodyCopied.value = true
  if (bodyCopyTimer) clearTimeout(bodyCopyTimer)
  bodyCopyTimer = setTimeout(() => (bodyCopied.value = false), 3000)
}

function requestTarget(url: string | null) {
  if (!url) return '—'
  try {
    const parsed = new URL(url, 'https://openflare.invalid')
    return parsed.pathname + parsed.search
  } catch {
    return url
  }
}
const fmt = (ms: number) => formatDate(ms)
const hint = computed(() => t('logsExplorer.ipHint'))
const metaOf = (row: LogRow | InvocationRow) =>
  [
    row.method && row.url ? `${row.method} ${row.url}` : row.url,
    row.clientIp ? t('logsExplorer.meta.ip', { value: row.clientIp }) : null,
    row.country ? t('logsExplorer.meta.country', { value: row.country }) : null,
    row.asn ? t('logsExplorer.meta.asn', { value: row.asn }) : null,
    row.cpuMs != null ? t('logsExplorer.meta.cpu', { duration: formatDuration(row.cpuMs) }) : null,
    row.wallMs != null
      ? t('logsExplorer.meta.wall', { duration: formatDuration(row.wallMs) })
      : null,
    row.scriptVersion ? t('logsExplorer.meta.version', { value: row.scriptVersion }) : null,
  ]
    .filter(Boolean)
    .join(' · ')
/** Timeline variant of metaOf: the outcome message already names the request, so drop that part. */
const geoText = computed(() => {
  const value = summary.value
  if (!value) return ''
  const place = [value.country, value.city].filter(Boolean).join(' · ') || '—'
  return value.asn ? `${place} · AS${value.asn}` : place
})
const timelineMetaOf = (row: LogRow) => {
  const request = row.method && row.url ? `${row.method} ${row.url}` : row.url
  const meta = metaOf(row)
  if (!request || !row.message.includes(request)) return meta
  return meta
    .split(' · ')
    .filter((part) => part !== request)
    .join(' · ')
}
</script>

<template>
  <div style="display: flex; flex-direction: column; gap: 14px">
    <div
      style="
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 12px;
        flex-wrap: wrap;
      "
    >
      <UiSegmented :aria-label="t('logsExplorer.viewAria')">
        <UiSegment :pressed="view === 'events'" @click="setView('events')">{{
          t('logsExplorer.events')
        }}</UiSegment>
        <UiSegment :pressed="view === 'invocations'" @click="setView('invocations')">{{
          t('logsExplorer.invocations')
        }}</UiSegment>
      </UiSegmented>
      <div style="display: flex; align-items: center; gap: 8px">
        <slot name="actions" />
        <UiButton variant="secondary" size="sm" :loading="pending" @click="load"
          ><UiIcon name="redo" :size="12" />{{ t('common.refresh') }}</UiButton
        >
      </div>
    </div>

    <form
      class="card"
      style="
        padding: 12px;
        display: grid;
        grid-template-columns: repeat(auto-fit, minmax(150px, 1fr));
        gap: 8px;
      "
      @submit.prevent="applyFilters"
    >
      <input
        v-model="form.q"
        class="tbar-q"
        type="search"
        :placeholder="t('logsExplorer.searchMessages')"
        :aria-label="t('logsExplorer.searchMessages')"
      />
      <input
        v-if="!lockedWorkerId"
        v-model="form.workers"
        :placeholder="t('logsExplorer.workersPlaceholder')"
        :aria-label="t('logsExplorer.workersAria')"
      />
      <input
        v-if="!lockedWorkerId"
        v-model="form.apps"
        :placeholder="t('logsExplorer.appsPlaceholder')"
        :aria-label="t('logsExplorer.appsAria')"
      />
      <UiSelect v-model="form.level" :aria-label="t('logsExplorer.level')"
        ><option value="">{{ t('logsExplorer.allLevels') }}</option
        ><option v-for="level in LOG_LEVELS" :key="level" :value="level">{{
          t('common.logLevel.' + level)
        }}</option></UiSelect
      >
      <input
        v-model="form.path"
        :placeholder="t('logsExplorer.pathPlaceholder')"
        :aria-label="t('logsExplorer.path')"
      />
      <UiSelect v-model="form.kind" :aria-label="t('ops.kind')"
        ><option value="">{{ t('ops.allKinds') }}</option
        ><option>log</option><option>exception</option><option>outcome</option><option>cron</option
        ><option>internal</option></UiSelect
      >
      <input
        v-model="form.status"
        :placeholder="t('logsExplorer.statusPlaceholder')"
        :aria-label="t('common.status')"
      />
      <input
        v-model="form.trigger"
        :placeholder="t('logsExplorer.trigger')"
        :aria-label="t('logsExplorer.trigger')"
      />
      <input
        v-model="form.version"
        :placeholder="t('workerContainerClass.version')"
        :aria-label="t('workerContainerClass.version')"
      />
      <input
        v-model="form.country"
        :placeholder="t('logsExplorer.country')"
        :aria-label="t('logsExplorer.country')"
        :title="hint"
      />
      <input v-model="form.since" type="datetime-local" :aria-label="t('ops.since')" />
      <input v-model="form.until" type="datetime-local" :aria-label="t('ops.until')" />
      <details class="logs-advanced" :open="advancedOpen" @toggle="onAdvancedToggle">
        <summary>{{ t('logsExplorer.advanced') }}</summary>
        <input
          v-model="form.where"
          class="logs-where"
          :placeholder="t('logsExplorer.wherePlaceholder')"
          :aria-label="t('logsExplorer.whereClause')"
        />
      </details>
      <UiButton type="submit">{{ t('common.apply') }}</UiButton>
    </form>
    <p
      v-if="!route.query.since"
      class="muted"
      style="font-size: 12px; margin: 0"
      data-testid="logs-default-since"
    >
      {{ t('logsExplorer.defaultWindowHint') }}
    </p>

    <LogVolumeChart
      :buckets="stats"
      :window="statsWindow"
      :pending="statsPending"
      @retry="loadStats()"
    />

    <div class="logs-layout">
      <section class="card" style="padding: 0; min-width: 0">
        <div
          style="
            padding: 10px 14px;
            border-bottom: 1px solid var(--b1);
            display: flex;
            gap: 8px;
            align-items: center;
          "
        >
          <span class="sec-t">{{
            view === 'events' ? t('logsExplorer.events') : t('logsExplorer.invocations')
          }}</span>
          <span
            v-if="hasLoadedRows || (!pending && !error)"
            class="mono dim"
            style="font-size: 12px"
            >{{ view === 'events' ? logs.length : invocations.length }}</span
          >
          <span
            v-if="pending && hasLoadedRows"
            class="muted"
            style="margin-left: auto; font-size: 12px"
            role="status"
            >{{ t('common.loading') }}</span
          >
        </div>
        <div
          v-if="error && hasLoadedRows"
          role="alert"
          style="
            padding: 10px 14px;
            border-bottom: 1px solid var(--b1);
            color: var(--err);
            display: flex;
            flex-wrap: wrap;
            gap: 8px;
            align-items: center;
            font-size: 12.5px;
          "
        >
          <span>{{ errorBannerText }}</span>
          <UiButton variant="secondary" size="sm" :loading="pending" @click="load">{{
            t('common.retry')
          }}</UiButton>
        </div>
        <div
          v-if="error && !hasLoadedRows && !pending"
          role="alert"
          style="
            padding: 14px;
            color: var(--err);
            display: flex;
            flex-wrap: wrap;
            gap: 8px;
            align-items: center;
          "
        >
          <span>{{ errorBannerText }}</span>
          <span class="dim">{{ error }}</span>
          <UiButton variant="secondary" size="sm" :loading="pending" @click="load">{{
            t('common.retry')
          }}</UiButton>
        </div>
        <div
          v-if="(!error || hasLoadedRows || pending) && view === 'events'"
          style="overflow: auto; max-height: 680px"
          :aria-busy="pending || undefined"
        >
          <table class="tbl" style="width: 100%; min-width: 840px"
            ><thead
              ><tr
                ><th>{{ t('common.time') }}</th
                ><th>{{ t('logsExplorer.level') }}</th
                ><th>{{ t('secretReferences.worker') }}</th
                ><th>{{ t('common.message') }}</th
                ><th :title="hint">{{ t('logsExplorer.ipCountry') }}</th
                ><th>{{ t('common.status') }}</th></tr
              ></thead
            ><tbody>
              <tr
                v-for="row in logs"
                :key="row.id"
                style="cursor: pointer"
                @click="row.invocationId && openInvocation(row.invocationId)"
              >
                <td class="mono" style="white-space: nowrap">{{ fmt(row.tsMs) }}</td>
                <td
                  ><UiBadge :tone="row.level === 'error' ? 'err' : 'neu'">{{
                    row.level
                  }}</UiBadge></td
                >
                <td class="mono" style="font-size: 12px" :title="row.workerId">{{
                  row.workerId.split(':').at(-1)
                }}</td>
                <td style="max-width: 520px">
                  <button
                    v-if="row.invocationId"
                    type="button"
                    class="log-open"
                    :aria-label="t('logsExplorer.openInvocation', { id: row.invocationId })"
                    :title="row.message"
                    @click.stop="openInvocation(row.invocationId)"
                  >
                    <span class="log-open-msg">{{ row.message }}</span>
                    <span class="mono dim log-open-id">{{ row.invocationId }}</span>
                  </button>
                  <div
                    v-else
                    style="overflow: hidden; text-overflow: ellipsis; white-space: nowrap"
                    :title="row.message"
                    >{{ row.message }}</div
                  >
                </td>
                <td class="mono" style="font-size: 12px" :title="hint"
                  >{{ row.clientIp || '—' }}
                  <span v-if="row.country" class="dim">{{ row.country }}</span></td
                >
                <td class="mono">{{ row.status ?? row.outcome ?? '—' }}</td>
              </tr>
              <UiSkeletonRows v-if="pending && !logs.length" :cols="6" :rows="8" />
              <tr v-else-if="!logs.length"
                ><td colspan="6" class="muted" style="padding: 18px">
                  <div
                    style="
                      display: flex;
                      align-items: center;
                      justify-content: center;
                      gap: 10px;
                      flex-wrap: wrap;
                    "
                  >
                    <span>{{ t('logsExplorer.noLogEvents') }}</span>
                    <UiButton variant="secondary" size="sm" @click="clearFilters">{{
                      t('common.clearFilters')
                    }}</UiButton>
                  </div></td
                ></tr
              >
            </tbody></table
          >
        </div>
        <div
          v-else-if="!error || hasLoadedRows || pending"
          style="overflow: auto; max-height: 680px"
          :aria-busy="pending || undefined"
        >
          <table class="tbl" style="width: 100%; min-width: 820px"
            ><thead
              ><tr
                ><th>{{ t('logsExplorer.started') }}</th
                ><th>{{ t('logsExplorer.trigger') }}</th
                ><th>{{ t('secretReferences.worker') }}</th
                ><th>{{ t('logsExplorer.request') }}</th
                ><th>{{ t('logsExplorer.outcome') }}</th
                ><th>{{ t('logsExplorer.cpuWall') }}</th
                ><th>{{ t('logsExplorer.logs') }}</th></tr
              ></thead
            ><tbody>
              <tr
                v-for="row in invocations"
                :key="row.invocationId"
                style="cursor: pointer"
                @click="openInvocation(row.invocationId)"
              >
                <td class="mono">{{ fmt(row.startedAtMs) }}</td><td>{{ row.trigger || '—' }}</td
                ><td class="mono" style="font-size: 12px" :title="row.workerId">{{
                  row.workerId.split(':').at(-1)
                }}</td>
                <td style="max-width: 340px">
                  <button
                    type="button"
                    class="log-open log-open-request"
                    :aria-label="t('logsExplorer.openInvocation', { id: row.invocationId })"
                    :title="
                      row.method && row.url ? `${row.method} ${row.url}` : row.url || undefined
                    "
                    @click.stop="openInvocation(row.invocationId)"
                    ><span v-if="row.method" class="mono">{{ row.method }} </span
                    >{{ row.url || '' }}</button
                  >
                </td>
                <td
                  ><UiBadge
                    :tone="row.outcome === 'exception' || (row.status ?? 0) >= 500 ? 'err' : 'neu'"
                    >{{ row.status ?? row.outcome ?? t('logsExplorer.running') }}</UiBadge
                  ></td
                >
                <td class="mono">
                  {{ formatDuration(row.cpuMs) }} / {{ formatDuration(row.wallMs) }}
                </td>
                <td class="mono">{{ row.logCount }}</td>
              </tr>
              <UiSkeletonRows v-if="pending && !invocations.length" :cols="7" :rows="8" />
              <tr v-else-if="!invocations.length"
                ><td colspan="7" class="muted" style="padding: 18px">
                  <div
                    style="
                      display: flex;
                      align-items: center;
                      justify-content: center;
                      gap: 10px;
                      flex-wrap: wrap;
                    "
                  >
                    <span>{{ t('logsExplorer.noInvocations') }}</span>
                    <UiButton variant="secondary" size="sm" @click="clearFilters">{{
                      t('common.clearFilters')
                    }}</UiButton>
                  </div></td
                ></tr
              >
            </tbody></table
          >
        </div>
        <div style="padding: 10px 14px; border-top: 1px solid var(--b1)"
          ><UiButton
            v-if="(view === 'events' ? nextCursor : invocationCursor) && !error"
            variant="secondary"
            size="sm"
            :disabled="loadingMore"
            :loading="loadingMore"
            @click="loadMore"
            >{{ loadingMore ? t('common.loading') : t('ops.loadOlder') }}</UiButton
          >
          <span v-if="loadMoreError" role="alert" style="color: var(--err); margin-left: 10px">{{
            t('logsExplorer.loadOlderFailed', { error: loadMoreError })
          }}</span></div
        >
      </section>

      <aside class="card" style="padding: 12px">
        <div class="sec-t" style="margin-bottom: 8px">{{ t('logsExplorer.structuredFields') }}</div>
        <p class="muted" style="font-size: 12px; margin: 0 0 8px"
          >{{ t('logsExplorer.useAs') }} <span class="mono">where: fields.key = value</span>.</p
        >
        <div style="display: flex; flex-wrap: wrap; gap: 6px">
          <button
            v-for="key in fieldKeys"
            :key="key"
            class="mono"
            style="
              border: 1px solid var(--b1);
              background: var(--s2);
              border-radius: 999px;
              padding: 3px 8px;
              font-size: 11px;
            "
            @click="pickField(key)"
            >fields.{{ key }}</button
          >
          <UiSkeleton v-if="fieldsState === 'pending'" :lines="3" style="width: 100%" />
          <template v-else-if="fieldsState === 'error'">
            <span role="alert" class="muted" style="font-size: 12px">{{
              t('logsExplorer.fieldsFailed')
            }}</span>
            <UiButton variant="secondary" size="sm" @click="loadFields">{{
              t('common.retry')
            }}</UiButton>
          </template>
          <span v-else-if="!fieldKeys.length" class="muted" style="font-size: 12px">{{
            t('logsExplorer.noStructuredFields')
          }}</span>
        </div>
        <OperatorSetup
          class="logs-ip-setup"
          style="font-size: 12px; margin-top: 14px"
          :docs="OPERATOR_DOCS.clientIp"
          message-key="logsExplorer.ipHint"
        >
          <p class="muted" style="font-size: 12px; margin: 0">
            {{ t('logsExplorer.ipHintAdmin') }}
          </p>
        </OperatorSetup>
      </aside>
    </div>

    <div
      v-if="drawer"
      style="position: fixed; inset: 0; background: rgba(0, 0, 0, 0.35); z-index: 50"
      @click.self="closeInvocation"
    >
      <aside
        ref="drawerPanel"
        tabindex="-1"
        class="card inv-drawer"
        role="dialog"
        aria-modal="true"
        :aria-label="t('logsExplorer.invocationDetail')"
        @keydown="onDrawerKeydown"
      >
        <div class="inv-head">
          <div style="min-width: 0">
            <div
              v-if="summary && (drawer.complete || summary.method || summary.path)"
              class="inv-title"
            >
              <span class="mono">{{ summary.method || 'REQ' }}</span>
              <span class="mono inv-path" :title="summary.path || ''">{{
                requestTarget(summary.path)
              }}</span>
              <UiBadge
                v-if="drawer.complete || summary.status != null"
                :tone="Number(summary.status ?? 0) >= 500 ? 'err' : 'neu'"
                >{{ summary.status ?? t('logsExplorer.running') }}</UiBadge
              >
              <span v-if="summary.duration != null" class="mono dim">{{
                formatDuration(summary.duration)
              }}</span>
            </div>
            <div v-else class="inv-title"
              ><strong>{{ t('logsExplorer.invocation') }}</strong></div
            >
            <div class="mono dim" style="font-size: 11px; margin-top: 3px">{{
              drawer.invocationId
            }}</div>
          </div>
          <UiButton size="sm" variant="secondary" @click="closeInvocation">{{
            t('common.close')
          }}</UiButton>
        </div>

        <dl v-if="summary" class="inv-meta">
          <div v-if="summary.trigger" class="inv-kv"
            ><dt>{{ t('logsExplorer.fields.trigger') }}</dt
            ><dd class="mono">{{ summary.trigger }}</dd></div
          >
          <div v-if="summary.duration != null" class="inv-kv"
            ><dt>{{ t('logsExplorer.fields.wall') }}</dt
            ><dd class="mono">{{ formatDuration(summary.duration) }}</dd></div
          >
          <div v-if="summary.cpu != null" class="inv-kv"
            ><dt>{{ t('logsExplorer.fields.cpu') }}</dt
            ><dd class="mono">{{ formatDuration(summary.cpu) }}</dd></div
          >
          <div v-if="summary.version" class="inv-kv"
            ><dt>{{ t('logsExplorer.fields.version') }}</dt
            ><dd class="mono">{{ summary.version }}</dd></div
          >
          <div v-if="summary.clientIp" class="inv-kv"
            ><dt>{{ t('logsExplorer.fields.clientIp') }}</dt
            ><dd class="mono">{{ summary.clientIp }}</dd></div
          >
          <div v-if="summary.country || summary.city || summary.asn" class="inv-kv"
            ><dt>{{ t('logsExplorer.fields.geo') }}</dt
            ><dd class="mono">{{ geoText }}</dd></div
          >
          <div v-if="summary.userAgent" class="inv-kv"
            ><dt>{{ t('logsExplorer.fields.userAgent') }}</dt
            ><dd class="mono">{{ summary.userAgent }}</dd></div
          >
          <div v-if="summary.referer" class="inv-kv"
            ><dt>{{ t('logsExplorer.fields.referer') }}</dt
            ><dd class="mono">{{ summary.referer }}</dd></div
          >
          <div v-if="summary.contentType" class="inv-kv"
            ><dt>{{ t('logsExplorer.fields.contentType') }}</dt
            ><dd class="mono">{{ summary.contentType }}</dd></div
          >
        </dl>

        <section
          v-if="requestBodyView"
          class="inv-sec"
          :aria-label="t('logsExplorer.requestBody.title')"
        >
          <div class="rb-head">
            <h3 class="inv-sec-t">{{ t('logsExplorer.requestBody.title') }}</h3>
            <span v-if="requestBodyView.state === 'captured'" class="mono dim rb-summary">
              {{ requestBodyView.summaryText }}
              <template v-if="requestBodyView.truncated">
                · {{ t('logsExplorer.requestBody.truncated') }}</template
              >
              <template v-if="requestBodyView.size != null">
                ·
                {{ t('logsExplorer.requestBody.bytes', { count: requestBodyView.size }) }}</template
              >
            </span>
            <UiButton
              v-if="requestBodyView.state === 'captured'"
              style="margin-left: auto"
              size="sm"
              variant="secondary"
              @click="copyRequestBody"
              >{{
                bodyCopied ? t('common.copied') : t('logsExplorer.requestBody.copyBody')
              }}</UiButton
            >
          </div>
          <div v-if="requestBodyView.state === 'captured'" class="rb-body">
            <div v-if="requestBodyView.formFields" class="rb-form">
              <div v-for="field in requestBodyView.formFields" :key="field.name" class="rb-row">
                <span class="mono rb-name">{{ field.name }}</span>
                <span class="mono"
                  ><template v-for="(seg, i) in field.segments" :key="i"
                    ><mark v-if="seg.redacted" class="rb-redacted">{{ seg.text }}</mark
                    ><span v-else>{{ seg.text }}</span></template
                  ></span
                >
              </div>
            </div>
            <pre
              v-else
              class="mono rb-pre"
            ><template v-for="(seg, i) in requestBodyView.segments" :key="i"
                ><mark v-if="seg.redacted" class="rb-redacted">{{ seg.text }}</mark
                ><span v-else>{{ seg.text }}</span></template
              ></pre>
          </div>
          <div v-else class="rb-empty">
            <span class="muted">{{ requestBodyView.message }}</span>
            <NuxtLink
              v-if="requestBodyView.settingsUrl"
              class="rb-link"
              :to="requestBodyView.settingsUrl"
              >{{ t('logsExplorer.requestBody.enableCapture') }}</NuxtLink
            >
          </div>
        </section>

        <div
          v-if="drawerError"
          role="alert"
          style="
            color: var(--err);
            display: flex;
            flex-wrap: wrap;
            gap: 8px;
            align-items: center;
            font-size: 12.5px;
          "
        >
          <span>{{ drawerError }}</span>
          <UiButton size="sm" variant="secondary" @click="retryInvocation">{{
            t('common.retry')
          }}</UiButton>
        </div>
        <section
          v-if="drawer.logs.length"
          class="inv-sec"
          :aria-label="t('logsExplorer.logTimeline')"
        >
          <h3 class="inv-sec-t">{{ t('logsExplorer.logTimeline') }}</h3>
          <div class="inv-timeline">
            <div v-for="row in drawer.logs" :key="row.id" class="inv-row">
              <div class="inv-row-h"
                ><UiBadge :tone="row.level === 'error' ? 'err' : 'neu'">{{ row.level }}</UiBadge
                ><span class="mono dim">{{ fmt(row.tsMs) }} · {{ row.kind }}</span></div
              >
              <div class="inv-row-msg">{{ row.message }}</div>
              <div v-if="timelineMetaOf(row)" class="muted inv-row-meta">{{
                timelineMetaOf(row)
              }}</div>
              <pre
                v-if="row.fields"
                class="mono"
                style="
                  font-size: 11px;
                  background: var(--s2);
                  padding: 8px;
                  border-radius: 6px;
                  overflow: auto;
                "
                >{{ JSON.stringify(row.fields, null, 2) }}</pre>
            </div>
          </div>
        </section>
        <UiSkeleton v-if="drawerPending" :lines="drawer.logs.length ? 2 : 6" />
        <p
          v-if="drawer.complete && !drawer.logs.length"
          class="muted"
          style="margin: 0; font-size: 12.5px"
          >{{ t('logsExplorer.noInvocationLogs') }}</p
        >
        <p class="muted inv-hint">{{ t('logsExplorer.privacyHint') }}</p>
      </aside>
    </div>
  </div>
</template>

<style scoped>
.log-open {
  display: block;
  width: 100%;
  max-width: inherit;
  overflow: hidden;
  border: 0;
  padding: 0;
  background: none;
  color: inherit;
  font: inherit;
  text-align: left;
  cursor: pointer;
}
.log-open-msg,
.log-open-request {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.log-open-msg {
  display: block;
}
.log-open-id {
  display: block;
  font-size: 11px;
}
.logs-layout {
  display: grid;
  grid-template-columns: minmax(0, 1fr) 240px;
  gap: 14px;
  align-items: start;
}
.logs-layout > * {
  min-width: 0;
}
.logs-advanced {
  grid-column: 1 / -1;
  min-width: 0;
}
.logs-advanced summary {
  cursor: pointer;
  color: var(--t2);
  font-size: 12px;
  user-select: none;
}
.logs-advanced .logs-where {
  width: 100%;
  min-width: 0;
  margin-top: 6px;
}
@media (max-width: 900px) {
  .logs-layout {
    grid-template-columns: minmax(0, 1fr);
  }
}
.inv-drawer {
  position: absolute;
  right: 0;
  top: 0;
  bottom: 0;
  width: min(680px, 94vw);
  border-radius: 0;
  overflow: auto;
  padding: 0 24px 24px;
  display: flex;
  flex-direction: column;
  gap: 22px;
}
.inv-head {
  position: sticky;
  top: 0;
  z-index: 1;
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 12px;
  margin: 0 -24px;
  padding: 18px 24px 14px;
  background: var(--s1, var(--bg));
  border-bottom: 1px solid var(--b1);
}
.inv-title {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
  font-size: 14px;
  min-width: 0;
}
.inv-path {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  max-width: 100%;
  min-width: 0;
}
.inv-meta {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(150px, 1fr));
  gap: 12px 20px;
  margin: 0;
  padding: 14px 16px;
  border: 1px solid var(--b1);
  border-radius: 8px;
  background: var(--s2);
}
.inv-kv {
  min-width: 0;
}
.inv-kv dt {
  font-size: 11px;
  color: var(--t3, var(--t2));
  margin-bottom: 3px;
}
.inv-kv dd {
  margin: 0;
  font-size: 12.5px;
  overflow-wrap: anywhere;
}
.inv-sec {
  display: flex;
  flex-direction: column;
  gap: 10px;
}
.inv-sec-t {
  margin: 0;
  font-size: 11.5px;
  font-weight: 600;
  text-transform: uppercase;
  letter-spacing: 0.05em;
  color: var(--t2);
}
.inv-timeline {
  display: flex;
  flex-direction: column;
}
.inv-row {
  padding: 10px 0;
  border-bottom: 1px solid var(--b1);
}
.inv-row:first-child {
  padding-top: 0;
}
.inv-row-h {
  display: flex;
  gap: 8px;
  align-items: center;
  font-size: 11px;
}
.inv-row-msg {
  margin-top: 6px;
  font-size: 13px;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}
.inv-row-meta {
  font-size: 12px;
  margin-top: 3px;
}
.inv-hint {
  font-size: 11px;
  line-height: 1.5;
  margin: auto 0 0;
  padding-top: 14px;
  border-top: 1px solid var(--b1);
}
.rb-head {
  display: flex;
  align-items: center;
  gap: 10px;
  flex-wrap: wrap;
}
.rb-summary {
  font-size: 12px;
}
.rb-pre {
  font-size: 12px;
  background: var(--s2);
  padding: 8px;
  border-radius: 6px;
  overflow: auto;
  margin: 0;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}
.rb-form {
  display: grid;
  gap: 4px;
}
.rb-row {
  display: grid;
  grid-template-columns: minmax(120px, 220px) 1fr;
  gap: 10px;
  font-size: 12px;
  overflow-wrap: anywhere;
}
@media (max-width: 520px) {
  .rb-row {
    grid-template-columns: minmax(0, 1fr);
    gap: 2px;
  }
}
.rb-name {
  color: var(--t2);
}
.rb-redacted {
  background: var(--err, #b42318);
  color: #fff;
  border-radius: 3px;
  padding: 0 4px;
  font-weight: 700;
}
.rb-empty {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 8px 16px;
  padding: 12px 14px;
  border: 1px dashed var(--b1);
  border-radius: 8px;
  font-size: 12.5px;
}
.rb-link {
  color: var(--t1);
  font-weight: 500;
  text-decoration: underline;
  text-underline-offset: 3px;
  white-space: nowrap;
}
</style>
