<script setup lang="ts">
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

const props = defineProps<{ lockedWorkerId?: string; title?: string }>()
const route = useRoute()
const router = useRouter()
const { activeTeam } = useTeamSelection()

const keys = [
  'view',
  'q',
  'workers',
  'apps',
  'level',
  'status',
  'trigger',
  'version',
  'country',
  'since',
  'until',
  'where',
] as const
const form = reactive({
  q: '',
  workers: '',
  apps: '',
  level: '',
  status: '',
  trigger: '',
  version: '',
  country: '',
  since: '',
  until: '',
  where: '',
})
const readForm = () => {
  for (const key of keys) {
    if (key === 'view') continue
    const raw = route.query[key]
    const value = typeof raw === 'string' ? raw : ''
    if (key === 'since' || key === 'until') {
      const date = new Date(Number(value))
      form[key] = value && Number.isFinite(date.getTime()) ? date.toISOString().slice(0, 16) : ''
    } else form[key] = value
  }
}
watch(() => route.query, readForm, { immediate: true, deep: true })

const view = computed(() => (route.query.view === 'invocations' ? 'invocations' : 'events'))
const params = computed(() => {
  const p = new URLSearchParams()
  if (!props.lockedWorkerId && activeTeam.value) p.set('team', activeTeam.value)
  if (props.lockedWorkerId) p.set('workers', props.lockedWorkerId)
  for (const key of keys) {
    if (key === 'view' || key === 'since' || key === 'until') continue
    const value = route.query[key]
    if (typeof value === 'string' && value) p.set(key, value)
  }
  for (const key of ['since', 'until'] as const) {
    const value = route.query[key]
    if (typeof value === 'string' && value) p.set(key, value)
  }
  if (!p.has('since')) p.set('since', String(Date.now() - 3_600_000))
  return p.toString()
})

const logs = ref<LogRow[]>([])
const invocations = ref<InvocationRow[]>([])
const nextCursor = ref<string | null>(null)
const invocationCursor = ref<string | null>(null)
const stats = ref<StatsBucket[]>([])
const fieldKeys = ref<string[]>([])
const pending = ref(false)
const error = ref('')
const drawer = ref<{ invocationId: string; logs: LogRow[] } | null>(null)
const drawerError = ref('')

async function load() {
  pending.value = true
  error.value = ''
  try {
    if (view.value === 'events') {
      const p = new URLSearchParams(params.value)
      p.set('limit', '200')
      const data = await consoleApi<{ logs: LogRow[]; nextCursor: string | null }>(
        `/api/v1/observability/logs?${p}`
      )
      logs.value = data.logs
      nextCursor.value = data.nextCursor
    } else {
      const p = new URLSearchParams(params.value)
      p.set('limit', '100')
      const data = await consoleApi<{ invocations: InvocationRow[]; nextCursor: string | null }>(
        `/api/v1/observability/invocations?${p}`
      )
      invocations.value = data.invocations
      invocationCursor.value = data.nextCursor
    }
    const sp = new URLSearchParams(params.value)
    sp.set('groupBy', 'level')
    sp.set('interval', '300000')
    const st = await consoleApi<{ buckets: StatsBucket[] }>(
      `/api/v1/observability/logs/stats?${sp}`
    )
    stats.value = st.buckets
  } catch (e) {
    error.value = e instanceof Error ? e.message : String(e)
  } finally {
    pending.value = false
  }
}
async function loadMore() {
  if (view.value === 'events' && nextCursor.value) {
    const p = new URLSearchParams(params.value)
    p.set('limit', '200')
    p.set('before', nextCursor.value)
    const data = await consoleApi<{ logs: LogRow[]; nextCursor: string | null }>(
      `/api/v1/observability/logs?${p}`
    )
    logs.value = [...logs.value, ...data.logs]
    nextCursor.value = data.nextCursor
  } else if (view.value === 'invocations' && invocationCursor.value) {
    const p = new URLSearchParams(params.value)
    p.set('limit', '100')
    p.set('cursor', invocationCursor.value)
    const data = await consoleApi<{ invocations: InvocationRow[]; nextCursor: string | null }>(
      `/api/v1/observability/invocations?${p}`
    )
    invocations.value = [...invocations.value, ...data.invocations]
    invocationCursor.value = data.nextCursor
  }
}
async function loadFields() {
  const p = new URLSearchParams()
  if (!props.lockedWorkerId && activeTeam.value) p.set('team', activeTeam.value)
  if (props.lockedWorkerId) p.set('workers', props.lockedWorkerId)
  p.set('hours', '24')
  const data = await consoleApi<{ fields: string[] }>(`/api/v1/observability/fields?${p}`)
  fieldKeys.value = data.fields
}
async function applyFilters() {
  const query = { ...route.query }
  for (const key of keys) {
    if (key === 'view') continue
    const value = form[key]
    if (!value) delete query[key]
    else if (key === 'since' || key === 'until') query[key] = String(Date.parse(value))
    else query[key] = value
  }
  await router.push({ path: route.path, query })
}
async function setView(value: string) {
  await router.push({ path: route.path, query: { ...route.query, view: value } })
}
async function loadInvocation(invocationId: string) {
  drawerError.value = ''
  drawer.value = { invocationId, logs: [] }
  try {
    const p = new URLSearchParams()
    if (!props.lockedWorkerId && activeTeam.value) p.set('team', activeTeam.value)
    if (props.lockedWorkerId) p.set('workers', props.lockedWorkerId)
    const data = await consoleApi<{ logs: LogRow[] }>(
      `/api/v1/observability/invocations/${encodeURIComponent(invocationId)}?${p}`
    )
    if (drawer.value?.invocationId === invocationId)
      drawer.value = { invocationId, logs: data.logs }
  } catch (e) {
    drawerError.value = e instanceof Error ? e.message : String(e)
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
async function closeInvocation() {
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
      drawer.value = null
      drawerError.value = ''
    } else if (drawer.value?.invocationId !== invocationId) void loadInvocation(invocationId)
  },
  { immediate: true }
)
watch([params, view], () => void load(), { immediate: true })
const onKeydown = (event: KeyboardEvent) => {
  if (event.key === 'Escape' && drawer.value) void closeInvocation()
}
onMounted(() => {
  window.addEventListener('keydown', onKeydown)
  void loadFields().catch(() => {})
})
onBeforeUnmount(() => window.removeEventListener('keydown', onKeydown))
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
  const metaRow = (outcomeRow?.meta ? outcomeRow : requestRow) as LogRow
  const headers = (metaRow.meta?.headers ?? {}) as Record<string, unknown>
  const geo = (metaRow.meta?.geo ?? {}) as Record<string, unknown>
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
function requestTarget(url: string | null) {
  if (!url) return '—'
  try {
    const parsed = new URL(url, 'https://openflare.invalid')
    return parsed.pathname + parsed.search
  } catch {
    return url
  }
}
const maxBucket = computed(() => Math.max(1, ...stats.value.map((b) => b.total)))
const fmt = (ms: number) => new Date(ms).toLocaleString()
const hint =
  'IP and country require [ingress.clientIp] in the cell configuration; values may be privacy-truncated by the plane.'
const metaOf = (row: LogRow | InvocationRow) =>
  [
    row.method && row.url ? `${row.method} ${row.url}` : row.url,
    row.clientIp ? `IP ${row.clientIp}` : null,
    row.country ? `country ${row.country}` : null,
    row.asn ? `ASN ${row.asn}` : null,
    row.cpuMs != null ? `CPU ${row.cpuMs} ms` : null,
    row.wallMs != null ? `wall ${row.wallMs} ms` : null,
    row.scriptVersion ? `version ${row.scriptVersion}` : null,
  ]
    .filter(Boolean)
    .join(' · ')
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
      <UiSegmented aria-label="Log view">
        <UiSegment :pressed="view === 'events'" @click="setView('events')">Events</UiSegment>
        <UiSegment :pressed="view === 'invocations'" @click="setView('invocations')"
          >Invocations</UiSegment
        >
      </UiSegmented>
      <UiButton variant="secondary" size="sm" @click="load"
        ><UiIcon name="redo" :size="12" />Refresh</UiButton
      >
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
        placeholder="Search messages"
        aria-label="Search messages"
      />
      <input
        v-if="!lockedWorkerId"
        v-model="form.workers"
        placeholder="Workers, comma separated"
        aria-label="Workers"
      />
      <input
        v-if="!lockedWorkerId"
        v-model="form.apps"
        placeholder="Apps, comma separated"
        aria-label="Apps"
      />
      <UiSelect v-model="form.level" aria-label="Level"
        ><option value="">All levels</option><option>debug</option><option>info</option
        ><option>warn</option><option>error</option></UiSelect
      >
      <input v-model="form.status" placeholder="Status or 5xx" aria-label="Status" />
      <input v-model="form.trigger" placeholder="Trigger" aria-label="Trigger" />
      <input v-model="form.version" placeholder="Version" aria-label="Version" />
      <input v-model="form.country" placeholder="Country" aria-label="Country" :title="hint" />
      <input v-model="form.since" type="datetime-local" aria-label="Since" />
      <input v-model="form.until" type="datetime-local" aria-label="Until" />
      <input
        v-model="form.where"
        placeholder="where: fields.cacheStatus = HIT"
        aria-label="Where clause"
        style="grid-column: span 2"
      />
      <UiButton type="submit" size="sm">Apply</UiButton>
    </form>

    <div class="card" style="padding: 10px 12px">
      <div
        style="display: flex; align-items: end; gap: 3px; height: 64px"
        aria-label="Log volume histogram"
      >
        <div
          v-for="b in stats"
          :key="b.startMs"
          :title="`${fmt(b.startMs)} · ${b.total}`"
          style="flex: 1; min-width: 3px; background: var(--accent); border-radius: 2px 2px 0 0"
          :style="{
            height: `${Math.max(2, (b.total / maxBucket) * 62)}px`,
            opacity: b.levels.error ? 0.95 : 0.55,
          }"
        />
        <div v-if="!stats.length" class="muted" style="font-size: 12px"
          >No events in the selected window</div
        >
      </div>
    </div>

    <div
      style="
        display: grid;
        grid-template-columns: minmax(0, 1fr) 240px;
        gap: 14px;
        align-items: start;
      "
    >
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
          <span class="sec-t">{{ view === 'events' ? 'Events' : 'Invocations' }}</span>
          <span class="mono dim" style="font-size: 12px">{{
            view === 'events' ? logs.length : invocations.length
          }}</span>
          <UiSkeleton
            v-if="pending && !logs.length && !invocations.length"
            width="80px"
            height="14px"
            style="margin-left: auto"
          />
        </div>
        <div v-if="error" style="padding: 14px; color: var(--err)" role="alert">{{ error }}</div>
        <div v-else-if="view === 'events'" style="overflow: auto; max-height: 680px">
          <table class="tbl" style="width: 100%; min-width: 840px"
            ><thead
              ><tr
                ><th>Time</th><th>Level</th><th>Worker</th><th>Message</th
                ><th :title="hint">IP / country</th><th>Status</th></tr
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
                <td class="mono" style="font-size: 12px">{{ row.workerId.split(':').at(-1) }}</td>
                <td style="max-width: 520px"
                  ><div style="overflow: hidden; text-overflow: ellipsis; white-space: nowrap">{{
                    row.message
                  }}</div
                  ><div v-if="row.invocationId" class="mono dim" style="font-size: 11px">{{
                    row.invocationId
                  }}</div></td
                >
                <td class="mono" style="font-size: 12px" :title="hint"
                  >{{ row.clientIp || '—' }}
                  <span v-if="row.country" class="dim">{{ row.country }}</span></td
                >
                <td class="mono">{{ row.status ?? row.outcome ?? '—' }}</td>
              </tr>
              <tr v-if="!pending && !logs.length"
                ><td colspan="6" class="muted" style="padding: 18px"
                  >No log events match these filters.</td
                ></tr
              >
            </tbody></table
          >
        </div>
        <div v-else style="overflow: auto; max-height: 680px">
          <table class="tbl" style="width: 100%; min-width: 820px"
            ><thead
              ><tr
                ><th>Started</th><th>Trigger</th><th>Worker</th><th>Request</th><th>Outcome</th
                ><th>CPU/wall</th><th>Logs</th></tr
              ></thead
            ><tbody>
              <tr
                v-for="row in invocations"
                :key="row.invocationId"
                style="cursor: pointer"
                @click="openInvocation(row.invocationId)"
              >
                <td class="mono">{{ fmt(row.startedAtMs) }}</td><td>{{ row.trigger || '—' }}</td
                ><td class="mono" style="font-size: 12px">{{ row.workerId.split(':').at(-1) }}</td>
                <td
                  style="
                    max-width: 340px;
                    overflow: hidden;
                    text-overflow: ellipsis;
                    white-space: nowrap;
                  "
                  >{{ row.method }} {{ row.url || '' }}</td
                >
                <td
                  ><UiBadge
                    :tone="row.outcome === 'exception' || (row.status ?? 0) >= 500 ? 'err' : 'neu'"
                    >{{ row.status ?? row.outcome ?? 'running' }}</UiBadge
                  ></td
                >
                <td class="mono">{{ row.cpuMs ?? '—' }} / {{ row.wallMs ?? '—' }} ms</td
                ><td class="mono">{{ row.logCount }}</td>
              </tr>
              <tr v-if="!pending && !invocations.length"
                ><td colspan="7" class="muted" style="padding: 18px"
                  >No invocations match these filters.</td
                ></tr
              >
            </tbody></table
          >
        </div>
        <div style="padding: 10px 14px; border-top: 1px solid var(--b1)"
          ><UiButton
            v-if="nextCursor || invocationCursor"
            variant="secondary"
            size="sm"
            @click="loadMore"
            >Load older</UiButton
          ></div
        >
      </section>

      <aside class="card" style="padding: 12px">
        <div class="sec-t" style="margin-bottom: 8px">Structured fields</div>
        <p class="muted" style="font-size: 12px; margin: 0 0 8px"
          >Use as <span class="mono">where: fields.key = value</span>.</p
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
            @click="form.where = `fields.${key} = `"
            >fields.{{ key }}</button
          >
          <span v-if="!fieldKeys.length" class="muted" style="font-size: 12px"
            >No structured fields seen in the last 24 hours.</span
          >
        </div>
        <p class="muted" style="font-size: 12px; margin-top: 14px">{{ hint }}</p>
      </aside>
    </div>

    <div
      v-if="drawer"
      style="position: fixed; inset: 0; background: rgba(0, 0, 0, 0.35); z-index: 50"
      @click.self="closeInvocation"
    >
      <aside class="card inv-drawer" role="dialog" aria-modal="true" aria-label="Invocation detail">
        <div class="inv-head">
          <div style="min-width: 0">
            <div v-if="summary" class="inv-title">
              <span class="mono">{{ summary.method || 'REQ' }}</span>
              <span class="mono inv-path" :title="summary.path || ''">{{
                requestTarget(summary.path)
              }}</span>
              <UiBadge :tone="Number(summary.status ?? 0) >= 500 ? 'err' : 'neu'">{{
                summary.status ?? 'running'
              }}</UiBadge>
              <span v-if="summary.duration != null" class="mono dim">{{ summary.duration }}ms</span>
            </div>
            <div v-else class="inv-title"><strong>Invocation</strong></div>
            <div class="mono dim" style="font-size: 11px; margin-top: 3px">{{
              drawer.invocationId
            }}</div>
          </div>
          <UiButton size="sm" variant="secondary" @click="closeInvocation">Close</UiButton>
        </div>

        <div v-if="summary" class="inv-meta">
          <div v-if="summary.trigger"
            ><span class="dim">trigger</span> <span class="mono">{{ summary.trigger }}</span></div
          >
          <div v-if="summary.duration != null"
            ><span class="dim">wall</span> <span class="mono">{{ summary.duration }} ms</span></div
          >
          <div v-if="summary.cpu != null"
            ><span class="dim">cpu</span> <span class="mono">{{ summary.cpu }} ms</span></div
          >
          <div v-if="summary.version"
            ><span class="dim">version</span> <span class="mono">{{ summary.version }}</span></div
          >
          <div v-if="summary.clientIp"
            ><span class="dim">client IP</span>
            <span class="mono">{{ summary.clientIp }}</span></div
          >
          <div v-if="summary.country || summary.city || summary.asn"
            ><span class="dim">geo</span>
            <span class="mono"
              >{{ [summary.country, summary.city].filter(Boolean).join(' · ') || '—'
              }}<template v-if="summary.asn"> · AS{{ summary.asn }}</template></span
            ></div
          >
          <div v-if="summary.userAgent"
            ><span class="dim">user agent</span>
            <span class="mono">{{ summary.userAgent }}</span></div
          >
          <div v-if="summary.referer"
            ><span class="dim">referer</span> <span class="mono">{{ summary.referer }}</span></div
          >
          <div v-if="summary.contentType"
            ><span class="dim">content type</span>
            <span class="mono">{{ summary.contentType }}</span></div
          >
        </div>

        <div v-if="drawerError" style="color: var(--err); margin-top: 12px">{{ drawerError }}</div>
        <template v-else-if="drawer.logs.length">
          <div class="inv-timeline-title">Log timeline</div>
          <div class="inv-timeline">
            <div v-for="row in drawer.logs" :key="row.id" class="inv-row">
              <div style="display: flex; gap: 8px; align-items: center"
                ><UiBadge :tone="row.level === 'error' ? 'err' : 'neu'">{{ row.level }}</UiBadge
                ><span class="mono dim" style="font-size: 11px"
                  >{{ fmt(row.tsMs) }} · {{ row.kind }}</span
                ></div
              >
              <div style="margin-top: 4px; white-space: pre-wrap">{{ row.message }}</div>
              <div v-if="metaOf(row)" class="muted" style="font-size: 12px; margin-top: 4px">{{
                metaOf(row)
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
        </template>
        <UiSkeleton v-else width="100%" height="120px" style="margin-top: 16px" />
        <p class="muted inv-hint"
          >Request bodies are not captured. URL query values are redacted and request headers are
          limited to a fixed allowlist before storage.</p
        >
      </aside>
    </div>
  </div>
</template>

<style scoped>
.inv-drawer {
  position: absolute;
  right: 0;
  top: 0;
  bottom: 0;
  width: min(680px, 94vw);
  border-radius: 0;
  overflow: auto;
  padding: 16px;
}
.inv-head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 12px;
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
  max-width: 380px;
}
.inv-meta {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(180px, 1fr));
  gap: 6px 14px;
  margin-top: 14px;
  padding: 10px 12px;
  border: 1px solid var(--b1);
  border-radius: 8px;
  background: var(--s2);
  font-size: 12px;
  overflow-wrap: anywhere;
}
.inv-timeline-title {
  margin-top: 16px;
  font-size: 12px;
  font-weight: 600;
  text-transform: uppercase;
  letter-spacing: 0.04em;
}
.inv-timeline {
  margin-top: 8px;
  display: flex;
  flex-direction: column;
  gap: 10px;
}
.inv-row {
  border-bottom: 1px solid var(--b1);
  padding-bottom: 9px;
}
.inv-hint {
  font-size: 11px;
  margin: 16px 0 0;
}
</style>
