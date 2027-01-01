<script setup lang="ts">
import { watch } from 'vue'
import { formatDate } from '~/utils/format'
import {
  AUDIT_OUTCOMES,
  auditActorLabel,
  auditFiltersFromQuery,
  auditRouteQuery,
  auditSuggestions,
  sameAuditQuery,
  auditOutcomeTone,
  auditQuery,
  auditResourceLabel,
  type AuditEvent,
  type AuditFilters,
  type AuditPage,
} from '~/utils/audit'
import { useI18n } from '~/composables/useI18n'

definePageMeta({
  nav: 'Audit',
  crumbs: () => [{ label: 'audit log' }],
})

const { t } = useI18n()

const PAGE_SIZE = 100

const route = useRoute()
const router = useRouter()

// The filters live in the query string too: a reload, a shared link or
// Back opens the same view.
const filters = reactive<AuditFilters>(auditFiltersFromQuery(route.query))
const events = ref<AuditEvent[]>([])
const nextCursor = ref<string | null>(null)
const pending = ref(false)
const error = ref<unknown>(null)
const expanded = ref<string | null>(null)

let loadSeq = 0
async function load(append = false) {
  const seq = ++loadSeq
  pending.value = true
  error.value = null
  try {
    const page = await consoleApi<AuditPage>(
      '/api/v1/audit-events' +
        auditQuery(filters, { limit: PAGE_SIZE, cursor: append ? nextCursor.value : null })
    )
    if (seq !== loadSeq) return
    events.value = append ? [...events.value, ...page.events] : page.events
    nextCursor.value = page.nextCursor
  } catch (e) {
    if (seq === loadSeq) error.value = e
  } finally {
    if (seq === loadSeq) pending.value = false
  }
}

const currentQuery = () => {
  const query: Record<string, string> = {}
  for (const [key, value] of Object.entries(route.query))
    if (typeof value === 'string') query[key] = value
  return query
}

function syncUrl() {
  const next = auditRouteQuery(filters)
  if (sameAuditQuery(next, currentQuery())) return
  void router.replace({ query: next })
}

function apply() {
  syncUrl()
  void load()
}

function reset() {
  for (const key of Object.keys(filters) as (keyof AuditFilters)[]) filters[key] = ''
  apply()
}

// Back and Forward (or a link to this page) change the query: follow it.
watch(
  () => route.query,
  (query) => {
    const next = auditFiltersFromQuery(query)
    if (sameAuditQuery(auditRouteQuery(next), auditRouteQuery(filters))) return
    Object.assign(filters, next)
    void load()
  }
)

const suggestions = computed(() => auditSuggestions(events.value))

const exportHref = (format: 'csv' | 'json') =>
  '/api/v1/audit-events' + auditQuery(filters, { format })

// Reading the audit log is a step-up action: a plain download link cannot
// carry the confirmation, so the export goes through stepUpDownload.
const exportError = ref<unknown>(null)
const exportPending = ref(false)
const exportFormat = ref<'csv' | 'json' | null>(null)
async function exportAudit(format: 'csv' | 'json') {
  if (exportPending.value) return
  exportPending.value = true
  exportError.value = null
  exportFormat.value = format
  try {
    await stepUpDownload(exportHref(format), `audit-events.${format}`)
  } catch (e) {
    // Kept separate from the list error so a failed export never hides the
    // events already on screen.
    exportError.value = e
  } finally {
    exportPending.value = false
  }
}

const fmtTime = (value: string) => formatDate(value)
const toggle = (id: string) => (expanded.value = expanded.value === id ? null : id)

onMounted(() => load())
</script>

<template>
  <div class="wrap pg-audit" style="display: flex; flex-direction: column; gap: 20px">
    <div class="pg-head">
      <div>
        <div class="gl" style="margin-bottom: 6px">{{ t('audit.access') }}</div>
        <h1 style="margin: 0; font-size: 26px; font-weight: 600; letter-spacing: -0.03em">{{ t('audit.title') }}</h1>
        <p class="muted" style="margin: 6px 0 0; font-size: 13.5px; max-width: 720px">
          {{ t('audit.subtitle') }}
        </p>
      </div>
      <div style="display: flex; gap: 8px; align-items: center">
        <UiButton size="sm" data-export="csv" :disabled="exportPending" @click="exportAudit('csv')">{{ t('audit.exportCsv') }}</UiButton>
        <UiButton size="sm" data-export="json" :disabled="exportPending" @click="exportAudit('json')">{{ t('audit.exportJson') }}</UiButton>
      </div>
    </div>
    <UiErrorInline
      v-if="exportError"
      :error="exportError"
      :retry="exportFormat ? () => exportAudit(exportFormat!) : undefined"
    />

    <section class="card pnl">
      <form class="pnl-form pnl-grid audit-filters" @submit.prevent="apply">
        <label class="control-field">{{ t('ops.since') }}<input v-model="filters.since" type="datetime-local" class="inp" name="since"></label>
        <label class="control-field">{{ t('ops.until') }}<input v-model="filters.until" type="datetime-local" class="inp" name="until"></label>
        <label class="control-field">{{ t('audit.team') }}<input v-model="filters.team" class="inp" name="team" list="audit-teams" :placeholder="t('audit.teamIdPlaceholder')"></label>
        <label class="control-field">{{ t('audit.action') }}<input v-model="filters.action" class="inp" name="action" list="audit-actions" :placeholder="t('audit.actionPlaceholder')"></label>
        <datalist id="audit-teams" data-test="audit-suggest-team">
          <option v-for="value in suggestions.team" :key="value" :value="value" />
        </datalist>
        <datalist id="audit-actions" data-test="audit-suggest-action">
          <option v-for="value in suggestions.action" :key="value" :value="value" />
        </datalist>
        <datalist id="audit-actors" data-test="audit-suggest-actor">
          <option v-for="value in suggestions.actor" :key="value" :value="value" />
        </datalist>
        <datalist id="audit-resources" data-test="audit-suggest-resource">
          <option v-for="value in suggestions.resource" :key="value" :value="value" />
        </datalist>
        <label class="control-field">{{ t('audit.actor') }}<input v-model="filters.actor" class="inp" name="actor" list="audit-actors" placeholder="member:alice, api_key, admin"></label>
        <label class="control-field">{{ t('audit.resource') }}<input v-model="filters.resource" class="inp" name="resource" list="audit-resources" placeholder="mcp_access_request:…, worker:team:name"></label>
        <label class="control-field">{{ t('audit.outcome') }}
          <UiSelect v-model="filters.outcome" :aria-label="t('audit.outcome')">
            <option value="">{{ t('audit.anyOutcome') }}</option>
            <option v-for="o in AUDIT_OUTCOMES" :key="o" :value="o">{{ o }}</option>
          </UiSelect>
        </label>
        <div class="pnl-form-acts span-all">
          <UiButton type="button" @click="reset">{{ t('common.clear') }}</UiButton>
          <UiButton variant="primary" type="submit" :loading="pending">{{ t('common.apply') }}</UiButton>
        </div>
      </form>
    </section>

    <section class="card" style="padding: 0; overflow-x: auto">
      <table class="tbl audit-tbl">
        <thead>
          <tr><th>{{ t('common.time') }}</th><th>{{ t('audit.actor') }}</th><th>{{ t('audit.action') }}</th><th>{{ t('audit.resource') }}</th><th>{{ t('audit.team') }}</th><th>{{ t('audit.outcome') }}</th><th>{{ t('audit.source') }}</th></tr>
        </thead>
        <tbody v-if="pending && events.length === 0">
          <UiSkeletonRows :cols="7" />
        </tbody>
        <tbody v-else-if="events.length === 0">
          <tr v-if="error">
            <td colspan="7" style="padding: 12px 14px">
              <UiErrorState :error="error" :retry="() => load()" />
            </td>
          </tr>
          <tr v-else>
            <td colspan="7" class="muted" style="padding: 18px">{{ t('audit.empty') }}</td>
          </tr>
        </tbody>
        <template v-else>
          <tbody v-for="(event, index) in events" :key="event.id" class="tbl-grp">
            <tr class="audit-row" style="cursor: pointer" @click="toggle(event.id)">
              <td class="sm" style="white-space: nowrap">
                <button
                  type="button"
                  class="audit-row-toggle mono"
                  :aria-expanded="expanded === event.id"
                  :aria-controls="expanded === event.id ? `audit-detail-${index}` : undefined"
                  :aria-label="expanded === event.id ? t('audit.collapseEvent', { id: event.id }) : t('audit.expandEvent', { id: event.id })"
                  @click.stop="toggle(event.id)"
                >{{ fmtTime(event.occurredAt) }}</button>
              </td>
              <td class="sm mono">{{ auditActorLabel(event.actor) }}</td>
              <td class="sm mono">{{ event.action }}</td>
              <td class="sm mono" style="max-width: 260px; word-break: break-all">{{ auditResourceLabel(event) }}</td>
              <td class="sm mono">{{ event.teamId ?? '—' }}</td>
              <td><UiBadge :tone="auditOutcomeTone(event.outcome)" dot>{{ event.outcome }}</UiBadge></td>
              <td class="sm mono">{{ event.sourceIp ?? '—' }}</td>
            </tr>
            <tr v-if="expanded === event.id" :id="`audit-detail-${index}`" class="audit-detail tbl-sub">
              <td colspan="7">
                <div class="sm muted">{{ t('audit.requestEvent', { request: event.requestId ?? '—', id: event.id }) }}</div>
                <pre class="mono sm" style="margin: 6px 0 0; white-space: pre-wrap; word-break: break-all">{{ JSON.stringify(event.details, null, 2) }}</pre>
              </td>
            </tr>
          </tbody>
        </template>
        <tbody v-if="error && events.length">
          <tr>
            <td colspan="7" style="padding: 12px 14px">
              <UiErrorState :error="error" :retry="() => load(true)" />
            </td>
          </tr>
        </tbody>
      </table>
    </section>

    <div v-if="nextCursor" style="display: flex; justify-content: center">
      <UiButton size="sm" :loading="pending" data-more @click="load(true)">{{ t('common.loadMore') }}</UiButton>
    </div>
  </div>
</template>

<style scoped>
.audit-row-toggle {
  border: 0;
  padding: 0;
  background: none;
  color: inherit;
  font: inherit;
  text-align: left;
  cursor: pointer;
}
</style>
