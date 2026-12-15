<script setup lang="ts">
interface OperationRow {
  id: string
  cellId: string
  teamId: string | null
  resource: { type: 'kv' | 'r2' | 'd1' | 'queue'; id: string | null; name: string | null }
  kind: string
  status: 'PENDING' | 'DONE' | 'FAILED' | 'EXPIRED'
  error: string | null
  createdAt: string
  finishedAt: string | null
  expiresAt: string | null
  latencyMs: number | null
  submitter: { kind: string | null; id: string | null; label: string | null }
  target: Record<string, unknown> | null
}

const route = useRoute()
const router = useRouter()
const { activeTeam } = useTeamSelection()

const keys = ['resource', 'kind', 'status', 'apiKey', 'cell', 'since', 'until'] as const
const kinds = [
  'KV_GET',
  'KV_PUT',
  'KV_DELETE',
  'KV_LIST',
  'KV_BULK_PUT',
  'KV_BULK_DELETE',
  'R2_LIST',
  'R2_HEAD',
  'R2_GET',
  'R2_PUT',
  'R2_DELETE',
  'EXECUTE',
  'MIGRATIONS_APPLY',
  'PROMOTE',
  'TIME_TRAVEL',
  'EXPORT',
  'IMPORT',
  'DROP',
  'QUEUE_SEND',
  'QUEUE_PULL',
  'QUEUE_ACK',
  'QUEUE_HTTP_CONFIG',
]
const form = reactive({
  resource: '',
  kind: '',
  status: '',
  apiKey: '',
  cell: '',
  since: '',
  until: '',
})
const datetimeLocal = (ms: number) => {
  const date = new Date(ms)
  if (!Number.isFinite(date.getTime())) return ''
  const pad = (value: number) => String(value).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`
}
const readForm = () => {
  for (const key of keys) {
    const raw = route.query[key]
    const value = typeof raw === 'string' ? raw : ''
    if (key === 'since' || key === 'until') {
      form[key] = value ? datetimeLocal(Number(value)) : ''
    } else form[key] = value
  }
}
watch(() => route.query, readForm, { immediate: true, deep: true })

const params = computed(() => {
  const p = new URLSearchParams()
  if (activeTeam.value) p.set('team', activeTeam.value)
  for (const key of keys) {
    const value = route.query[key]
    if (typeof value === 'string' && value) p.set(key, value)
  }
  return p.toString()
})

const operations = ref<OperationRow[]>([])
const nextCursor = ref<string | null>(null)
const pending = ref(false)
const error = ref('')
const errorContext = ref<'refresh' | 'older' | null>(null)
const loadedOlder = ref(false)

let requestSeq = 0

async function load() {
  const seq = ++requestSeq
  pending.value = true
  try {
    const p = new URLSearchParams(params.value)
    p.set('limit', '100')
    const data = await consoleApi<{ operations: OperationRow[]; nextCursor: string | null }>(
      `/api/v1/observability/operations?${p}`
    )
    if (seq !== requestSeq) return
    operations.value = data.operations
    nextCursor.value = data.nextCursor
    loadedOlder.value = false
    error.value = ''
    errorContext.value = null
  } catch (e) {
    if (seq === requestSeq) {
      error.value = e instanceof Error ? e.message : String(e)
      errorContext.value = 'refresh'
    }
  } finally {
    if (seq === requestSeq) pending.value = false
  }
}

async function loadMore() {
  if (!nextCursor.value || pending.value) return
  const seq = ++requestSeq
  pending.value = true
  const p = new URLSearchParams(params.value)
  p.set('limit', '100')
  p.set('before', nextCursor.value)
  try {
    const data = await consoleApi<{ operations: OperationRow[]; nextCursor: string | null }>(
      `/api/v1/observability/operations?${p}`
    )
    if (seq !== requestSeq) return
    operations.value = [...operations.value, ...data.operations]
    nextCursor.value = data.nextCursor
    loadedOlder.value = true
    error.value = ''
    errorContext.value = null
  } catch (e) {
    if (seq === requestSeq) {
      error.value = e instanceof Error ? e.message : String(e)
      errorContext.value = 'older'
    }
  } finally {
    if (seq === requestSeq) pending.value = false
  }
}

const errorBannerText = computed(() =>
  errorContext.value === 'older'
    ? "Couldn't load older operations — showing the results already loaded. Press Load older to retry."
    : operations.value.length
      ? "Couldn't refresh operations — showing last loaded results. Press Refresh to retry."
      : "Couldn't load operations."
)
async function retryLoad() {
  if (errorContext.value === 'older') await loadMore()
  else await load()
}

const rangeError = computed(() => {
  if (!form.since || !form.until) return ''
  const since = Date.parse(form.since)
  const until = Date.parse(form.until)
  if (!Number.isFinite(since) || !Number.isFinite(until)) return ''
  return since > until ? 'Since must be before or equal to Until.' : ''
})

async function applyFilters() {
  if (rangeError.value) return
  const query = { ...route.query }
  for (const key of keys) {
    const value = form[key]
    if (!value) delete query[key]
    else if (key === 'since' || key === 'until') query[key] = String(Date.parse(value))
    else query[key] = value
  }
  await router.push({ path: route.path, query })
}
async function clearFilters() {
  for (const key of keys) form[key] = ''
  await applyFilters()
}

watch(params, () => void load(), { immediate: true })

let timer: ReturnType<typeof setInterval> | undefined
onMounted(() => {
  timer = setInterval(() => {
    // Newly completed operations are written synchronously. Poll the first
    // page only; once the operator pages into older rows, refresh stays manual
    // so their position in the history is not pulled away.
    if (!loadedOlder.value && !pending.value && document.visibilityState !== 'hidden') void load()
  }, 5_000)
})
onBeforeUnmount(() => {
  if (timer) clearInterval(timer)
})

const fmt = (iso: string | null) => (iso ? new Date(iso).toLocaleString() : '—')
const latency = (ms: number | null) => {
  if (ms == null) return '—'
  if (ms < 1000) return `${ms} ms`
  return `${(ms / 1000).toFixed(ms < 10_000 ? 1 : 0)} s`
}
const statusTone = (status: OperationRow['status']) =>
  status === 'DONE' ? 'ok' : status === 'PENDING' ? 'warn' : 'err'
const submitterText = (row: OperationRow) => {
  const submitter = row.submitter
  if (!submitter.kind) return 'unknown'
  const identity = submitter.label || submitter.id
  if (submitter.kind === 'admin') return 'master admin'
  if (submitter.kind === 'member') return `member ${identity ?? 'unknown'}`
  if (submitter.kind === 'system') return 'system'
  return identity ?? submitter.kind
}
const submitterTitle = (row: OperationRow) =>
  [row.submitter.kind, row.submitter.label, row.submitter.id].filter(Boolean).join(' · ')
const targetText = (row: OperationRow) => {
  const target = row.target
  if (!target) return '—'
  if (typeof target.key === 'string') return target.key
  if (typeof target.prefix === 'string') return `prefix ${target.prefix || '/'}`
  if (Array.isArray(target.keys)) {
    const keys = target.keys.filter((key): key is string => typeof key === 'string')
    const total = typeof target.keyCount === 'number' ? target.keyCount : keys.length
    if (!keys.length) return `${total} keys`
    return total <= 3 ? keys.join(', ') : `${keys.slice(0, 3).join(', ')} +${total - 3}`
  }
  if (typeof target.messageCount === 'number')
    return `${target.messageCount} message${target.messageCount === 1 ? '' : 's'}`
  if (typeof target.migrationCount === 'number')
    return `${target.migrationCount} migration${target.migrationCount === 1 ? '' : 's'}`
  if (typeof target.tableCount === 'number')
    return `${target.tableCount} table${target.tableCount === 1 ? '' : 's'}`
  return '—'
}
const resourceText = (row: OperationRow) =>
  row.resource.name || row.resource.id || 'deleted resource'
</script>

<template>
  <div style="display: flex; flex-direction: column; gap: 14px">
    <div style="display: flex; justify-content: flex-end">
      <UiButton variant="secondary" size="sm" :disabled="pending" @click="load"
        ><UiIcon name="redo" :size="12" />Refresh</UiButton
      >
    </div>

    <form
      class="card"
      style="
        padding: 12px;
        display: grid;
        grid-template-columns: repeat(auto-fit, minmax(145px, 1fr));
        gap: 8px;
      "
      @submit.prevent="applyFilters"
    >
      <UiSelect v-model="form.resource" aria-label="Resource type">
        <option value="">All resources</option>
        <option value="kv">KV</option>
        <option value="r2">R2</option>
        <option value="d1">D1</option>
        <option value="queue">Queues</option>
      </UiSelect>
      <UiSelect v-model="form.kind" aria-label="Operation kind">
        <option value="">All kinds</option>
        <option v-for="kind in kinds" :key="kind" :value="kind">{{ kind }}</option>
      </UiSelect>
      <UiSelect v-model="form.status" aria-label="Operation status">
        <option value="">All statuses</option>
        <option value="PENDING">Pending</option>
        <option value="DONE">Done</option>
        <option value="FAILED">Failed</option>
        <option value="EXPIRED">Expired</option>
      </UiSelect>
      <input
        v-model="form.apiKey"
        placeholder="API key label or id"
        aria-label="API key label or id"
      />
      <input v-model="form.cell" placeholder="Cell id" aria-label="Cell id" />
      <input
        v-model="form.since"
        type="datetime-local"
        aria-label="Since"
        :aria-invalid="!!rangeError"
        :aria-describedby="rangeError ? 'operations-range-error' : undefined"
      />
      <input
        v-model="form.until"
        type="datetime-local"
        aria-label="Until"
        :aria-invalid="!!rangeError"
        :aria-describedby="rangeError ? 'operations-range-error' : undefined"
      />
      <UiButton type="submit" size="sm" :disabled="pending || !!rangeError">Apply</UiButton>
      <p v-if="rangeError" id="operations-range-error" class="op-range-error" role="alert">
        {{ rangeError }}
      </p>
    </form>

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
        <span class="sec-t">Operations</span>
        <span class="mono dim" style="font-size: 12px">{{ operations.length }}</span>
        <span class="muted" style="margin-left: auto; font-size: 12px"
          >Payload values and SQL text are never shown.</span
        >
      </div>
      <div
        v-if="error && operations.length"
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
        <UiButton variant="secondary" size="sm" :disabled="pending" @click="retryLoad"
          >Retry</UiButton
        >
      </div>
      <div
        v-if="error && !operations.length"
        style="
          padding: 14px;
          color: var(--err);
          display: flex;
          flex-wrap: wrap;
          gap: 8px;
          align-items: center;
        "
        role="alert"
      >
        <span>{{ errorBannerText }}</span>
        <span class="dim">{{ error }}</span>
        <UiButton variant="secondary" size="sm" :disabled="pending" @click="retryLoad"
          >Retry</UiButton
        >
      </div>
      <div
        v-if="!error || operations.length"
        style="overflow: auto; max-height: 680px"
        :aria-busy="pending || undefined"
      >
        <table class="tbl" style="width: 100%; min-width: 1060px">
          <thead>
            <tr>
              <th>Time</th>
              <th>Resource</th>
              <th>Kind</th>
              <th>Status</th>
              <th>Latency</th>
              <th>Key / target</th>
              <th>Submitted by</th>
              <th>Error</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="row in operations" :key="row.id">
              <td class="mono" style="white-space: nowrap">{{ fmt(row.createdAt) }}</td>
              <td>
                <div style="display: flex; align-items: center; gap: 6px">
                  <UiBadge tone="info">{{ row.resource.type }}</UiBadge>
                  <span style="font-size: 12px">{{ resourceText(row) }}</span>
                </div>
                <div class="mono dim" style="font-size: 11px">
                  {{ row.teamId || 'unknown team' }} · {{ row.cellId }}
                </div>
              </td>
              <td class="mono" style="font-size: 12px">{{ row.kind }}</td>
              <td
                ><UiBadge :tone="statusTone(row.status)">{{ row.status }}</UiBadge></td
              >
              <td class="mono">{{ latency(row.latencyMs) }}</td>
              <td
                class="mono"
                style="
                  max-width: 220px;
                  overflow: hidden;
                  text-overflow: ellipsis;
                  white-space: nowrap;
                  font-size: 12px;
                "
                :title="targetText(row)"
                >{{ targetText(row) }}</td
              >
              <td style="max-width: 180px" :title="submitterTitle(row)">
                <div style="overflow: hidden; text-overflow: ellipsis; white-space: nowrap">
                  {{ submitterText(row) }}
                </div>
              </td>
              <td
                class="muted"
                style="
                  max-width: 260px;
                  overflow: hidden;
                  text-overflow: ellipsis;
                  white-space: nowrap;
                  font-size: 12px;
                "
                :title="row.error || undefined"
                >{{ row.error || '—' }}</td
              >
            </tr>
            <tr v-if="pending && !operations.length">
              <td colspan="8" class="muted" style="padding: 18px">
                <span role="status">Loading operations…</span>
              </td>
            </tr>
            <tr v-else-if="!pending && !operations.length">
              <td colspan="8" class="muted" style="padding: 18px">
                <div
                  style="
                    display: flex;
                    align-items: center;
                    justify-content: center;
                    gap: 10px;
                    flex-wrap: wrap;
                  "
                >
                  <span>No management operations match these filters.</span>
                  <UiButton variant="secondary" size="sm" @click="clearFilters"
                    >Clear filters</UiButton
                  >
                </div>
              </td>
            </tr>
          </tbody>
        </table>
      </div>
      <div style="padding: 10px 14px; border-top: 1px solid var(--b1)">
        <UiButton
          v-if="nextCursor"
          variant="secondary"
          size="sm"
          :disabled="pending"
          @click="loadMore"
          >Load older</UiButton
        >
      </div>
    </section>
  </div>
</template>

<style scoped>
.op-range-error {
  grid-column: 1 / -1;
  margin: 0;
  color: var(--err);
  font-size: 12.5px;
}
</style>
