<script setup lang="ts">
/** User-defined metric alert rules plus the firing/resolved alert state.
 *  Team rules (container/tenant buckets) are written by team deployers;
 *  platform-global rules need the master admin token. Rules evaluate on the
 *  plane's maintenance round and notify through the alert.firing event. */
import { nextTick, useTemplateRef } from 'vue'
import { useI18n } from '~/composables/useI18n'
import { useDirtyGuard } from '~/composables/useDirtyGuard'
import { sameVersionValue } from '~/utils/versionDiff'
import type { MetricAlert } from '~/composables/useConsoleApi'

definePageMeta({
  nav: 'Alerts',
  crumbs: () => [{ label: 'alerts' }],
})

interface AlertRule {
  ruleId: string
  teamId: string | null
  name: string
  bucket: string
  metric: string
  denominatorMetric: string | null
  match: Record<string, string>
  groupBy: string[]
  comparison: 'gt' | 'lt'
  threshold: number
  forMs: number
  rate: boolean
  enabled: boolean
  createdAt: string
}

const {
  teams,
  pending: teamsPending,
  error: teamsError,
  refresh: refreshTeams,
} = useTeamSelection()
onMounted(() => {
  if (teams.value.length === 0) void refreshTeams()
})

const action = useAction()
const { t } = useI18n()
const removingRule = ref<AlertRule | null>(null)
const {
  data: ruleData,
  pending: rulesPending,
  error: rulesError,
  refresh: refreshRules,
} = useLazyAsyncData('alert-rules', () =>
  consoleApi<{ rules: AlertRule[] }>('/api/v1/metrics/alert-rules')
)
const {
  data: alertData,
  pending: alertsPending,
  error: alertsError,
  refresh: refreshAlerts,
} = useLazyAsyncData('metric-alerts', () => metricAlerts('all'))

const rules = computed(() => ruleData.value?.rules ?? [])
const ALERT_PAGE = 20
const showAllAlerts = ref(false)
const allAlerts = computed(() => {
  // Firing first, then most recent.
  const list = [...(alertData.value?.alerts ?? [])]
  return list.sort(
    (a, b) => Number(b.state === 'firing') - Number(a.state === 'firing') || b.startedAt - a.startedAt
  )
})
const alerts = computed(() =>
  showAllAlerts.value ? allAlerts.value : allAlerts.value.slice(0, ALERT_PAGE)
)
const firingCount = computed(() => allAlerts.value.filter((a) => a.state === 'firing').length)
const refreshing = computed(() => rulesPending.value || alertsPending.value)
async function refresh() {
  await Promise.all([refreshRules(), refreshAlerts()])
}

const teamName = (id: string | null) =>
  id === null ? 'Platform' : (teams.value.find((t) => t.teamId === id)?.name || id)
const ruleById = computed(() => new Map(rules.value.map((r) => [`user:${r.ruleId}`, r])))
const ruleLabel = (a: MetricAlert) => alertRuleLabel(a, ruleById.value.get(a.rule)?.name)

/* ---------- create/edit form ---------- */
const showForm = ref(false)
const submitted = ref(false)
const submitError = ref<string | null>(null)
/* True only while this form's own submit is in flight. The shared action
 * runner's pending also covers row toggle/delete, which must not spin or
 * relabel the submit button. */
const submitting = ref(false)
const editingRule = ref<AlertRule | null>(null)
// The match text the edit form opened with. The text rendering is lossy (a
// stored value containing ',' or edge whitespace does not survive
// parseMatch), so an untouched match field must never be re-parsed.
const initialMatchText = ref('')
const defaults = () => ({
  name: '',
  scope: teams.value[0]?.teamId ?? '', // '' = platform-global
  bucket: 'container',
  metric: 'memory_bytes',
  denominatorMetric: 'memory_max_bytes',
  comparison: 'gt' as 'gt' | 'lt',
  threshold: 0.9,
  forMinutes: 10,
  groupBy: 'container_id,instance',
  match: '',
  rate: false,
})
const draft = ref(defaults())
const draftBaseline = ref(defaults())
const alertDraftDirty = computed(
  () => showForm.value && !sameVersionValue(draft.value, draftBaseline.value)
)
useDirtyGuard(alertDraftDirty, { contextSensitive: false })
// True while a new-rule draft still carries the scope defaults() picked. It
// clears once the operator picks a scope (Platform-wide included), so a team
// list that lands after New rule was opened fills in the first team without
// overriding an explicit choice.
const scopeIsDefault = ref(true)
watch(teams, (t) => {
  if (editingRule.value || !scopeIsDefault.value || draft.value.scope || !t.length) return
  draft.value.scope = t[0]!.teamId
  draftBaseline.value = { ...draftBaseline.value, scope: t[0]!.teamId }
})

const teamBuckets = ['container', 'tenant']
const platformBuckets = ['host', 'cell', 'container', 'worker', 'tenant', 'resource']
watch(
  () => draft.value.scope,
  (scope) => {
    // In edit mode bucket is a locked identity field: never rewrite it here.
    if (editingRule.value) return
    if (scope && !teamBuckets.includes(draft.value.bucket)) draft.value.bucket = 'container'
  }
)

const matchError = computed(() => {
  const text = draft.value.match.trim()
  if (!text) return ''
  // An untouched match in edit mode is never re-parsed or re-sent (see
  // initialMatchText), so its lossy text rendering must not block a save.
  if (editingRule.value && draft.value.match === initialMatchText.value) return ''
  for (const pair of text.split(',').map((part) => part.trim()).filter(Boolean)) {
    const separator = pair.indexOf('=')
    if (separator < 1 || !pair.slice(separator + 1).trim())
      return 'Match filters must use key=value with a non-empty key and value.'
  }
  return ''
})

type AlertErrorField =
  | 'name'
  | 'metric'
  | 'denominatorMetric'
  | 'threshold'
  | 'forMinutes'
  | 'match'
const fieldErrors = computed<Record<AlertErrorField, string>>(() => {
  const d = draft.value
  return {
    name: d.name.trim() ? '' : 'Name is required.',
    metric: /^[a-z][a-z0-9_]{0,63}$/.test(d.metric)
      ? ''
      : 'Metric must be a snake_case name.',
    denominatorMetric:
      d.denominatorMetric && !/^[a-z][a-z0-9_]{0,63}$/.test(d.denominatorMetric)
        ? 'Denominator metric must be a snake_case name.'
        : d.denominatorMetric === d.metric && d.denominatorMetric
          ? 'Denominator must differ from the metric.'
          : '',
    threshold: Number.isFinite(d.threshold) ? '' : 'Threshold must be a number.',
    // Fractional minutes are allowed so an edit round-trips a rule created
    // through the API with a forMs that is not a whole number of minutes.
    forMinutes:
      Number.isFinite(d.forMinutes) && d.forMinutes >= 1 && d.forMinutes <= 24 * 60
        ? ''
        : 'Duration must be between 1 minute and 24 hours.',
    match: matchError.value,
  }
})
const formErrors = computed(() => Object.values(fieldErrors.value).filter(Boolean))
const ruleForm = useTemplateRef<HTMLFormElement>('ruleForm')
async function focusFirstInvalid() {
  await nextTick()
  ruleForm.value?.querySelector<HTMLElement>('[aria-invalid="true"]')?.focus()
}

const alertForm = ref<HTMLElement | null>(null)
/* The form renders mid-page between the alerts table and the rules table,
 * while the buttons that open it sit at the top and bottom of the page:
 * bring it into view and focus its first field so the click visibly did
 * something (the SecurityTwoFactor pattern). */
async function focusForm() {
  await nextTick()
  const root = alertForm.value
  if (!root) return
  root.scrollIntoView?.({ block: 'nearest' })
  root.querySelector<HTMLInputElement>('input')?.focus()
}

async function openForm() {
  editingRule.value = null
  draft.value = defaults()
  draftBaseline.value = JSON.parse(JSON.stringify(draft.value)) as typeof draft.value
  scopeIsDefault.value = true
  submitted.value = false
  submitError.value = null
  showForm.value = true
  await focusForm()
}

function closeForm() {
  showForm.value = false
  editingRule.value = null
}

/** Populate the create form from an existing rule. Scope, bucket, metric and
 *  denominator are identity fields the PATCH endpoint refuses, so the form
 *  locks them in edit mode (see the template). */
async function openEdit(rule: AlertRule) {
  editingRule.value = rule
  draft.value = {
    name: rule.name,
    scope: rule.teamId ?? '',
    bucket: rule.bucket,
    metric: rule.metric,
    denominatorMetric: rule.denominatorMetric ?? '',
    comparison: rule.comparison,
    threshold: rule.threshold,
    forMinutes: rule.forMs / 60_000,
    groupBy: rule.groupBy.join(', '),
    match: matchText(rule),
    rate: rule.rate,
  }
  initialMatchText.value = draft.value.match
  draftBaseline.value = JSON.parse(JSON.stringify(draft.value)) as typeof draft.value
  submitted.value = false
  submitError.value = null
  showForm.value = true
  await focusForm()
}

function parseMatch(text: string): Record<string, string> {
  const match: Record<string, string> = {}
  for (const pair of text.split(',').map((x) => x.trim()).filter(Boolean)) {
    // Split on the first '=' only, so a value containing '=' round-trips.
    const eq = pair.indexOf('=')
    if (eq <= 0) continue
    const k = pair.slice(0, eq).trim()
    const v = pair.slice(eq + 1).trim()
    if (k && v) match[k] = v
  }
  return match
}

const sameList = (a: string[], b: string[]) =>
  a.length === b.length && a.every((v, i) => v === b[i])
const sameMatch = (a: Record<string, string>, b: Record<string, string>) => {
  const ak = Object.keys(a)
  return ak.length === Object.keys(b).length && ak.every((k) => a[k] === b[k])
}

async function submit() {
  // A second submit (double-Enter in a field) while one is in flight is a
  // no-op: resetting submitted/submitError here would wipe the in-flight
  // run's feedback, and useAction would silently drop the duplicate anyway.
  if (action.pending.value) return
  submitting.value = true
  try {
    await runSubmit()
  } finally {
    submitting.value = false
  }
}

async function runSubmit() {
  submitted.value = true
  submitError.value = null
  if (formErrors.value.length) {
    await focusFirstInvalid()
    return
  }
  const match = parseMatch(draft.value.match)
  const name = draft.value.name.trim()
  const groupBy = draft.value.groupBy.split(',').map((x) => x.trim()).filter(Boolean)
  const forMs = Math.round(draft.value.forMinutes * 60_000)
  const editing = editingRule.value
  if (editing) {
    // Send only the fields that changed: untouched values (a match value
    // containing ',', say) keep their stored form instead of being re-parsed
    // from the text rendering, and the audit entry still records the update.
    // The match field is compared as text first for that reason: re-parsing
    // the untouched rendering would drop a ',' value and look like a change.
    const patch: Record<string, unknown> = {}
    // Compare trimmed names so an untouched stored name with surrounding
    // whitespace is not silently rewritten by an unrelated edit.
    if (name !== editing.name.trim()) patch.name = name
    if (draft.value.match !== initialMatchText.value && !sameMatch(match, editing.match))
      patch.match = match
    if (!sameList(groupBy, editing.groupBy)) patch.groupBy = groupBy
    if (draft.value.comparison !== editing.comparison) patch.comparison = draft.value.comparison
    if (draft.value.threshold !== editing.threshold) patch.threshold = draft.value.threshold
    if (forMs !== editing.forMs) patch.forMs = forMs
    if (draft.value.rate !== editing.rate) patch.rate = draft.value.rate
    if (Object.keys(patch).length === 0) {
      submitError.value = 'No changes to save.'
      return
    }
    const updated = await action.run(
      () => consoleApi(rulePath(editing), { method: 'PATCH', body: patch }),
      { success: `Rule ${name} updated` }
    )
    if (updated === undefined) {
      submitError.value = action.error.value
      return
    }
  } else {
    const created = await action.run(
      () =>
        consoleApi('/api/v1/metrics/alert-rules', {
          method: 'POST',
          body: {
            name,
            teamId: draft.value.scope || null,
            bucket: draft.value.bucket,
            metric: draft.value.metric,
            ...(draft.value.denominatorMetric
              ? { denominatorMetric: draft.value.denominatorMetric }
              : {}),
            ...(Object.keys(match).length ? { match } : {}),
            groupBy,
            comparison: draft.value.comparison,
            threshold: draft.value.threshold,
            forMs,
            rate: draft.value.rate,
          },
        }),
      { success: `Rule ${name} created` }
    )
    if (created === undefined) {
      submitError.value = action.error.value
      return
    }
  }
  closeForm()
  await refreshRules()
}

const rulePath = (rule: AlertRule) => `/api/v1/metrics/alert-rules/${encodeURIComponent(rule.ruleId)}`

async function toggle(rule: AlertRule) {
  const done = await action.run(
    () => consoleApi(rulePath(rule), { method: 'PATCH', body: { enabled: !rule.enabled } }),
    { success: `${rule.name} ${rule.enabled ? 'disabled' : 'enabled'}` }
  )
  if (done !== undefined) await refreshRules()
}

function remove(rule: AlertRule) {
  if (action.pending.value) return
  action.error.value = null
  removingRule.value = rule
}

async function confirmRemoveRule() {
  const rule = removingRule.value
  if (!rule || action.pending.value) return
  const done = await action.run(() => consoleApi(rulePath(rule), { method: 'DELETE' }), {
    success: `${rule.name} deleted`,
  })
  if (done === undefined) return
  removingRule.value = null
  if (editingRule.value?.ruleId === rule.ruleId) closeForm()
  await refreshRules()
}

function describe(rule: AlertRule): string {
  const cmp = rule.comparison === 'gt' ? '>' : '<'
  const what = rule.denominatorMetric ? `${rule.metric} / ${rule.denominatorMetric}` : rule.metric
  const rate = rule.rate ? 'rate ' : ''
  return `${rate}${what} ${cmp} ${rule.threshold} for ${Math.round(rule.forMs / 60000)} min`
}
const matchText = (rule: AlertRule) =>
  Object.entries(rule.match)
    .map(([k, v]) => `${k}=${v}`)
    .join(', ')
</script>

<template>
  <div class="wrap pg-alerts" style="display: flex; flex-direction: column; gap: 20px">
    <div class="pg-head">
      <div>
        <div class="gl" style="margin-bottom: 6px">Operations</div>
        <h1 style="margin: 0; font-size: 26px; font-weight: 600; letter-spacing: -0.03em">Alerts</h1>
        <p class="muted" style="margin: 6px 0 0; font-size: 13.5px; max-width: 720px">
          Metric alerts evaluate on every maintenance round. Built-in rules watch disk, host
          memory, container memory and silent cells; add your own rules for any metric. Firing
          and resolved alerts are delivered as <span class="mono">alert.firing</span> events to
          your <NuxtLink to="/notifications" class="csf-link">notification channels</NuxtLink>.
        </p>
      </div>
      <div style="display: flex; gap: 8px; flex-wrap: wrap">
        <UiButton :loading="refreshing" @click="refresh"><UiIcon name="redo" />Refresh</UiButton>
        <UiButton v-if="!showForm" variant="primary" @click="openForm">
          <UiIcon name="plus" />New rule
        </UiButton>
      </div>
    </div>

    <div v-if="teamsError" role="alert" data-test="alert-team-scope-error" class="card" style="padding: 12px 16px; color: var(--err); font-size: 13px">
      Could not load team scopes, so team alert rules may be shown by ID and new rules may default to platform scope: {{ teamsError }}
      <UiButton variant="secondary" size="sm" style="margin-left: 10px" :disabled="teamsPending" @click="refreshTeams()">Retry</UiButton>
    </div>

    <section class="card pnl-alerts" style="padding: 0">
      <header class="sec-h">
        <h2 class="pnl-t">Firing and recent alerts</h2>
        <UiBadge v-if="firingCount" tone="err" dot>{{ firingCount }} firing</UiBadge>
      </header>
      <table class="tbl">
        <thead>
          <tr><th>State</th><th>Rule</th><th>Subject</th><th>Value</th><th>Since</th></tr>
        </thead>
        <tbody>
          <UiSkeletonRows v-if="alertsPending && !alertData" :cols="5" />
          <tr v-else-if="alertsError">
            <td colspan="5" role="alert" style="padding: 18px; color: var(--err)">{{ alertsError.message }}</td>
          </tr>
          <tr v-else-if="alerts.length === 0">
            <td colspan="5" class="muted" style="padding: 18px">No firing or recently resolved alerts.</td>
          </tr>
          <tr v-for="a in alerts" v-else :key="`${a.rule}:${a.subject}`" data-alert-row>
            <td><UiBadge :tone="a.state === 'firing' ? 'err' : 'ok'" dot>{{ a.state === 'firing' ? 'Firing' : 'Resolved' }}</UiBadge></td>
            <td>
              <div style="font-weight: 500">{{ ruleLabel(a) }}</div>
              <div v-if="a.teamId" class="al-sub">{{ teamName(a.teamId) }}</div>
            </td>
            <td class="sm mono subj">{{ a.subject }}</td>
            <td class="sm mono" style="white-space: nowrap">{{ alertValue(a) || '—' }}</td>
            <td class="al-sub" style="white-space: nowrap" :title="new Date(a.startedAt).toLocaleString()">{{ sinceLabel(a.startedAt) }}</td>
          </tr>
        </tbody>
      </table>
      <footer v-if="allAlerts.length > ALERT_PAGE" class="sec-f">
        <span class="muted sm">Showing {{ alerts.length }} of {{ allAlerts.length }}</span>
        <UiButton size="sm" @click="showAllAlerts = !showAllAlerts">{{ showAllAlerts ? 'Show fewer' : 'Show all' }}</UiButton>
      </footer>
    </section>

    <section v-if="showForm" ref="alertForm" class="card pnl">
      <header class="pnl-h"><h2 class="pnl-t">{{ editingRule ? 'Edit alert rule' : 'New alert rule' }}</h2></header>
      <form ref="ruleForm" class="pnl-form pnl-grid" novalidate @submit.prevent="submit">
        <p v-if="editingRule" class="csf-hint span-all">
          Scope, bucket, metric and denominator are fixed for a rule — delete and recreate the
          rule to change them.
        </p>
        <label class="control-field">Name
          <input
            v-model="draft.name"
            class="inp"
            maxlength="80"
            placeholder="Container memory high"
            aria-label="Rule name"
            :aria-invalid="submitted && !!fieldErrors.name"
            :aria-describedby="submitted && fieldErrors.name ? 'alert-name-error' : undefined"
          >
          <span v-if="submitted && fieldErrors.name" id="alert-name-error" class="alert-error" role="alert">
            {{ fieldErrors.name }}
          </span>
        </label>
        <label class="control-field">Scope
          <UiSelect v-model="draft.scope" aria-label="Scope" :disabled="!!editingRule" @change="scopeIsDefault = false">
            <option value="">Platform-wide (admin only)</option>
            <option v-if="teamsPending && !teams.length" value="__loading" disabled>{{ t('common.loading') }}</option>
            <option v-for="t in teams" :key="t.teamId" :value="t.teamId">Team: {{ t.name || t.teamId }}</option>
            <!-- A rule whose team is gone from the team list still has to show its stored scope. -->
            <option
              v-if="editingRule && draft.scope && !teams.some((t) => t.teamId === draft.scope)"
              :value="draft.scope"
            >Team: {{ draft.scope }}</option>
          </UiSelect>
        </label>
        <label class="control-field">Bucket
          <UiSelect v-model="draft.bucket" aria-label="Bucket" :disabled="!!editingRule">
            <option v-for="b in (editingRule || !draft.scope ? platformBuckets : teamBuckets)" :key="b" :value="b">{{ b }}</option>
          </UiSelect>
          <span v-if="draft.scope" class="csf-hint">Team rules read container and tenant metrics.</span>
        </label>
        <label class="control-field">Metric
          <input
            v-model="draft.metric"
            class="inp mono"
            aria-label="Metric"
            spellcheck="false"
            :disabled="!!editingRule"
            :aria-invalid="submitted && !!fieldErrors.metric"
            :aria-describedby="submitted && fieldErrors.metric ? 'alert-metric-error' : undefined"
          >
          <span v-if="submitted && fieldErrors.metric" id="alert-metric-error" class="alert-error" role="alert">
            {{ fieldErrors.metric }}
          </span>
        </label>
        <label class="control-field">Denominator (optional)
          <input
            v-model="draft.denominatorMetric"
            class="inp mono"
            aria-label="Denominator metric"
            spellcheck="false"
            placeholder="memory_max_bytes"
            :disabled="!!editingRule"
            :aria-invalid="submitted && !!fieldErrors.denominatorMetric"
            :aria-describedby="
              submitted && fieldErrors.denominatorMetric ? 'alert-denominator-error' : undefined
            "
          >
          <span
            v-if="submitted && fieldErrors.denominatorMetric"
            id="alert-denominator-error"
            class="alert-error"
            role="alert"
          >
            {{ fieldErrors.denominatorMetric }}
          </span>
          <span class="csf-hint">Compares metric ÷ denominator, e.g. 0.9 = 90%.</span>
        </label>
        <label class="control-field">Comparison
          <UiSelect v-model="draft.comparison" aria-label="Comparison">
            <option value="gt">Greater than</option>
            <option value="lt">Less than</option>
          </UiSelect>
        </label>
        <label class="control-field">Threshold
          <input
            v-model.number="draft.threshold"
            class="inp mono"
            type="number"
            step="any"
            aria-label="Threshold"
            :aria-invalid="submitted && !!fieldErrors.threshold"
            :aria-describedby="submitted && fieldErrors.threshold ? 'alert-threshold-error' : undefined"
          >
          <span
            v-if="submitted && fieldErrors.threshold"
            id="alert-threshold-error"
            class="alert-error"
            role="alert"
          >
            {{ fieldErrors.threshold }}
          </span>
        </label>
        <label class="control-field">For (minutes)
          <input
            v-model.number="draft.forMinutes"
            class="inp mono"
            type="number"
            min="1"
            max="1440"
            aria-label="Duration minutes"
            :aria-invalid="submitted && !!fieldErrors.forMinutes"
            :aria-describedby="submitted && fieldErrors.forMinutes ? 'alert-duration-error' : undefined"
          >
          <span
            v-if="submitted && fieldErrors.forMinutes"
            id="alert-duration-error"
            class="alert-error"
            role="alert"
          >
            {{ fieldErrors.forMinutes }}
          </span>
          <span class="csf-hint">Fires once the condition holds this long.</span>
        </label>
        <label class="control-field">Group by labels
          <input v-model="draft.groupBy" class="inp mono" aria-label="Group by" spellcheck="false" placeholder="container_id,instance">
          <span class="csf-hint">One alert per distinct label set.</span>
        </label>
        <label class="control-field">Match (optional)
          <input
            v-model="draft.match"
            class="inp mono"
            aria-label="Match"
            spellcheck="false"
            placeholder="k=v, k2=v2"
            :aria-invalid="submitted && !!matchError"
            :aria-describedby="submitted && matchError ? 'alert-match-error' : undefined"
          >
          <span v-if="submitted && matchError" id="alert-match-error" class="alert-error" role="alert">
            {{ matchError }}
          </span>
        </label>
        <label class="chk-inline span-all">
          <input v-model="draft.rate" type="checkbox" aria-label="Rate">
          Compare the per-second counter rate instead of the raw value
        </label>
        <ul v-if="submitted && formErrors.length" class="err-list span-all" role="alert">
          <li v-for="e in formErrors" :key="e">{{ e }}</li>
        </ul>
        <div class="pnl-form-acts span-all">
          <span v-if="submitError" role="alert">{{ submitError }}</span>
          <UiButton size="sm" :disabled="action.pending.value" @click="closeForm">Cancel</UiButton>
          <UiButton variant="primary" size="sm" type="submit" :disabled="action.pending.value" :loading="submitting">{{ submitting ? (editingRule ? 'Saving…' : 'Creating…') : editingRule ? 'Save changes' : 'Create rule' }}</UiButton>
        </div>
      </form>
    </section>

    <section class="card" style="padding: 0">
      <header class="sec-h">
        <h2 class="pnl-t">Custom rules</h2>
      </header>
      <table class="tbl">
        <thead>
          <tr><th>Rule</th><th>Scope</th><th>Condition</th><th>Bucket</th><th>Status</th><th style="text-align: right"></th></tr>
        </thead>
        <tbody>
          <UiSkeletonRows v-if="rulesPending && !ruleData" :cols="6" />
          <tr v-else-if="rulesError">
            <td colspan="6" role="alert" style="padding: 18px; color: var(--err)">{{ rulesError.message }}</td>
          </tr>
          <tr v-else-if="rules.length === 0">
            <td colspan="6" class="muted" style="padding: 18px">No custom rules yet. Built-in alerts (disk, memory, cell silence) stay active regardless.</td>
          </tr>
          <tr v-for="r in rules" v-else :key="r.ruleId" data-rule-row>
            <td style="font-weight: 500; min-width: 160px">{{ r.name }}</td>
            <td>{{ teamName(r.teamId) }}</td>
            <td class="sm mono">
              <div>{{ describe(r) }}</div>
              <div v-if="matchText(r)" class="muted">where {{ matchText(r) }}</div>
            </td>
            <td class="sm mono">{{ r.bucket }}</td>
            <td><UiBadge :tone="r.enabled ? 'ok' : 'neu'" dot>{{ r.enabled ? 'Enabled' : 'Disabled' }}</UiBadge></td>
            <td><div class="tbl-acts">
              <UiButton size="sm" :disabled="action.pending.value" :aria-label="`Edit ${r.name}`" @click="openEdit(r)">Edit</UiButton>
              <UiButton size="sm" :disabled="action.pending.value" :aria-label="`${r.enabled ? 'Disable' : 'Enable'} ${r.name}`" @click="toggle(r)">{{ r.enabled ? 'Disable' : 'Enable' }}</UiButton>
              <UiButton size="sm" class="danger" :disabled="action.pending.value" :aria-label="`Delete ${r.name}`" @click="remove(r)">Delete</UiButton>
            </div></td>
          </tr>
        </tbody>
      </table>
    </section>
    <UiDialog
      :open="!!removingRule"
      :title="removingRule ? t('alerts.deleteTitle', { name: removingRule.name }) : ''"
      width="420px"
      alert
      :static="action.pending.value"
      @close="!action.pending.value && (removingRule = null)"
    >
      <div v-if="removingRule" class="dlg-body">
        <p class="muted" style="font-size: 13px; margin: 0">{{ t('alerts.deleteBody') }}</p>
        <p v-if="action.error.value" role="alert" style="color: var(--err); font-size: 12.5px; margin: 0">
          {{ action.error.value }}
        </p>
        <div class="dlg-acts">
          <UiButton
            variant="secondary"
            :disabled="action.pending.value"
            @click="removingRule = null"
            >{{ t('common.cancel') }}</UiButton
          >
          <UiButton
            variant="primary"
            style="background: var(--err)"
            :disabled="action.pending.value"
            @click="confirmRemoveRule"
            >{{ action.pending.value ? t('common.deleting') : t('alerts.deleteAction') }}</UiButton
          >
        </div>
      </div>
    </UiDialog>
  </div>
</template>

<style scoped>
.sec-h {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 14px 16px;
  border-bottom: 1px solid var(--b1);
}
.sec-f {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding: 10px 16px;
  border-top: 1px solid var(--b1);
}
.al-sub {
  margin-top: 2px;
  color: var(--t3);
  font-size: 12px;
}
.subj {
  max-width: 360px;
  white-space: normal;
  word-break: break-all;
}
.alert-error {
  color: var(--err);
  font-size: 12px;
}
.err-list {
  color: var(--err);
  font-size: 13px;
  margin: 0;
  padding-left: 18px;
}
</style>
