<script setup lang="ts">
import { formatDate } from '~/utils/format'
import { useI18n } from '~/composables/useI18n'
import { statusLabel } from '~/utils/statusLabel'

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

const { t, plural } = useI18n()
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
const expandedError = ref<string | null>(null)
const toggleError = (id: string) => (expandedError.value = expandedError.value === id ? null : id)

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
    ? t('ops.error.loadOlder')
    : operations.value.length
      ? t('ops.error.refreshStale')
      : t('ops.error.load')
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
  return since > until ? t('ops.error.rangeOrder') : ''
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

watch(
  params,
  () => {
    // Rows of the previous filter must not pass for the new one's result.
    operations.value = []
    nextCursor.value = null
    expandedError.value = null
    void load()
  },
  { immediate: true }
)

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

const fmt = (iso: string | null) => (iso ? formatDate(iso) : '—')
const latency = (ms: number | null) => {
  if (ms == null) return '—'
  if (ms < 1000) return `${ms} ms`
  return `${(ms / 1000).toFixed(ms < 10_000 ? 1 : 0)} s`
}
const statusTone = (status: OperationRow['status']) => statusLabel('operation', status).tone
const statusText = (status: OperationRow['status']) => statusLabel('operation', status).label
const kindText = (kind: string) => statusLabel('operationKind', kind).label
const resourceTypeText = (type: string) => statusLabel('operationResource', type).label
const submitterText = (row: OperationRow) => {
  const submitter = row.submitter
  if (!submitter.kind) return t('ops.unknown')
  const identity = submitter.label || submitter.id
  if (submitter.kind === 'admin') return t('ops.masterAdmin')
  if (submitter.kind === 'member')
    return t('ops.memberSubmitter', { identity: identity ?? t('ops.unknown') })
  if (submitter.kind === 'system') return t('ops.system')
  return identity ?? submitter.kind
}
const submitterTitle = (row: OperationRow) =>
  [row.submitter.kind, row.submitter.label, row.submitter.id].filter(Boolean).join(' · ')
const targetText = (row: OperationRow) => {
  const target = row.target
  if (!target) return '—'
  if (typeof target.key === 'string') return target.key
  if (typeof target.prefix === 'string')
    return t('ops.target.prefix', { prefix: target.prefix || '/' })
  if (Array.isArray(target.keys)) {
    const keys = target.keys.filter((key): key is string => typeof key === 'string')
    const total = typeof target.keyCount === 'number' ? target.keyCount : keys.length
    if (!keys.length) return t('ops.target.keys', { count: total })
    return total <= 3
      ? keys.join(', ')
      : t('ops.target.keysTruncated', { keys: keys.slice(0, 3).join(', '), remaining: total - 3 })
  }
  if (typeof target.messageCount === 'number')
    return plural(
      { one: 'ops.target.messageOne', other: 'ops.target.messages' },
      target.messageCount
    )
  if (typeof target.migrationCount === 'number')
    return plural(
      { one: 'ops.target.migrationOne', other: 'ops.target.migrations' },
      target.migrationCount
    )
  if (typeof target.tableCount === 'number')
    return plural({ one: 'ops.target.tableOne', other: 'ops.target.tables' }, target.tableCount)
  return '—'
}
const resourceText = (row: OperationRow) =>
  row.resource.name || row.resource.id || t('ops.deletedResource')
</script>

<template>
  <div style="display: flex; flex-direction: column; gap: 14px">
    <div style="display: flex; justify-content: flex-end">
      <UiButton variant="secondary" size="sm" :loading="pending" @click="load"
        ><UiIcon name="redo" :size="12" />{{ t('common.refresh') }}</UiButton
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
      <UiSelect v-model="form.resource" :aria-label="t('ops.resourceType')">
        <option value="">{{ t('ops.allResources') }}</option>
        <option value="kv">KV</option>
        <option value="r2">R2</option>
        <option value="d1">D1</option>
        <option value="queue">{{ t('ops.queues') }}</option>
      </UiSelect>
      <UiSelect v-model="form.kind" :aria-label="t('ops.operationKind')">
        <option value="">{{ t('ops.allKinds') }}</option>
        <option v-for="kind in kinds" :key="kind" :value="kind">{{ kindText(kind) }}</option>
      </UiSelect>
      <UiSelect v-model="form.status" :aria-label="t('ops.operationStatus')">
        <option value="">{{ t('ops.allStatuses') }}</option>
        <option
          v-for="status in ['PENDING', 'DONE', 'FAILED', 'EXPIRED']"
          :key="status"
          :value="status"
          >{{ statusText(status) }}</option
        >
      </UiSelect>
      <input
        v-model="form.apiKey"
        :placeholder="t('ops.apiKeyPlaceholder')"
        :aria-label="t('ops.apiKeyPlaceholder')"
      />
      <input v-model="form.cell" :placeholder="t('ops.cellId')" :aria-label="t('ops.cellId')" />
      <input
        v-model="form.since"
        type="datetime-local"
        :aria-label="t('ops.since')"
        :aria-invalid="!!rangeError"
        :aria-describedby="rangeError ? 'operations-range-error' : undefined"
      />
      <input
        v-model="form.until"
        type="datetime-local"
        :aria-label="t('ops.until')"
        :aria-invalid="!!rangeError"
        :aria-describedby="rangeError ? 'operations-range-error' : undefined"
      />
      <UiButton type="submit" :disabled="pending || !!rangeError">{{ t('common.apply') }}</UiButton>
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
        <span class="sec-t">{{ t('ops.title') }}</span>
        <span class="mono dim" style="font-size: 12px">{{ operations.length }}</span>
        <span class="muted" style="margin-left: auto; font-size: 12px">{{
          t('ops.privacyNote')
        }}</span>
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
        <UiButton variant="secondary" size="sm" :loading="pending" @click="retryLoad">{{
          t('common.retry')
        }}</UiButton>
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
        <UiButton variant="secondary" size="sm" :loading="pending" @click="retryLoad">{{
          t('common.retry')
        }}</UiButton>
      </div>
      <div
        v-if="!error || operations.length"
        style="overflow: auto; max-height: 680px"
        :aria-busy="pending || undefined"
      >
        <table class="tbl" style="width: 100%; min-width: 1060px">
          <thead>
            <tr>
              <th>{{ t('common.time') }}</th>
              <th>{{ t('ops.resource') }}</th>
              <th>{{ t('ops.kind') }}</th>
              <th>{{ t('common.status') }}</th>
              <th>{{ t('ops.latency') }}</th>
              <th>{{ t('ops.keyTarget') }}</th>
              <th>{{ t('ops.submittedBy') }}</th>
              <th>{{ t('ops.error') }}</th>
            </tr>
          </thead>
          <tbody>
            <template v-for="row in operations" :key="row.id">
              <tr>
                <td class="mono" style="white-space: nowrap">{{ fmt(row.createdAt) }}</td>
                <td>
                  <div style="display: flex; align-items: center; gap: 6px">
                    <UiBadge tone="info">{{ resourceTypeText(row.resource.type) }}</UiBadge>
                    <span style="font-size: 12px">{{ resourceText(row) }}</span>
                  </div>
                  <div class="mono dim" style="font-size: 11px">
                    {{ row.teamId || t('ops.unknownTeam') }} · {{ row.cellId }}
                  </div>
                </td>
                <td class="sm">{{ kindText(row.kind) }}</td>
                <td
                  ><UiBadge :tone="statusTone(row.status)" dot>{{
                    statusText(row.status)
                  }}</UiBadge></td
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
                <td class="muted" style="max-width: 260px">
                  <button
                    v-if="row.error"
                    type="button"
                    class="ops-error-toggle"
                    :aria-expanded="expandedError === row.id"
                    :aria-controls="expandedError === row.id ? `ops-error-${row.id}` : undefined"
                    :title="expandedError === row.id ? undefined : row.error"
                    @click="toggleError(row.id)"
                  >
                    <span>{{ row.error }}</span>
                    <span class="sr-only">{{
                      expandedError === row.id ? t('ops.errorCollapse') : t('ops.errorExpand')
                    }}</span>
                  </button>
                  <template v-else>—</template>
                </td>
              </tr>
              <tr
                v-if="row.error && expandedError === row.id"
                :id="`ops-error-${row.id}`"
                class="ops-error-detail"
              >
                <td colspan="8">
                  <pre class="mono">{{ row.error }}</pre>
                </td>
              </tr>
            </template>
            <UiSkeletonRows
              v-if="pending && !operations.length"
              :cols="8"
              :rows="5"
              :label="t('ops.loading')"
            />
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
                  <span>{{ t('ops.empty') }}</span>
                  <UiButton variant="secondary" size="sm" @click="clearFilters">{{
                    t('common.clearFilters')
                  }}</UiButton>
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
          :loading="pending"
          @click="loadMore"
          >{{ t('ops.loadOlder') }}</UiButton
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
.ops-error-toggle {
  display: block;
  max-width: 260px;
  padding: 0;
  border: 0;
  background: none;
  color: inherit;
  font: inherit;
  font-size: 12px;
  text-align: left;
  cursor: pointer;
}
.ops-error-toggle > span:first-child {
  display: block;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.ops-error-toggle:hover > span:first-child,
.ops-error-toggle:focus-visible > span:first-child {
  text-decoration: underline;
}
.ops-error-detail td {
  padding: 10px 14px;
  background: var(--s2);
}
.ops-error-detail pre {
  margin: 0;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  font-size: 12px;
  color: var(--t1);
}
</style>
