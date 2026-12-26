<script setup lang="ts">
import { formatDate } from '~/utils/format'
/** User-defined metric alert rules plus the firing/resolved alert state.
 *  Team rules (container/tenant buckets) are written by team deployers;
 *  platform-global rules need the master admin token. Rules evaluate on the
 *  plane's maintenance round and notify through the alert.firing event. */
import { nextTick, useTemplateRef } from 'vue'
import { useI18n } from '~/composables/useI18n'
import { useDirtyGuard } from '~/composables/useDirtyGuard'
import { sameVersionValue } from '~/utils/versionDiff'
import type { MetricAlert } from '~/composables/useConsoleApi'
import {
  alertRecipients,
  presetsForScope,
  type AlertRulePreset,
  type ChannelLists,
  type RecipientChannel,
} from '~/utils/alertRules'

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
const translate = t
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
  await Promise.all([refreshRules(), refreshAlerts(), loadChannels(true)])
}

/* ---------- who each rule notifies ---------- */
// Channel lists per scope, read to show which channels receive each rule's
// event. undefined = loading, null = unreadable (a member cannot list the
// platform-wide channels, say), so an empty answer is only trusted when every
// list it depends on was read.
const channelLists = ref<ChannelLists>({ global: undefined, teams: {} })
const readChannels = (path: string) =>
  consoleApi<RecipientChannel[]>(path).then(
    (list) => (Array.isArray(list) ? list : null),
    () => null
  )
// Scopes already requested ('' = platform-wide); a forced reload starts a new
// generation so a slower answer from before it cannot land on top.
const requested = new Set<string>()
let channelGeneration = 0
async function loadChannels(force = false) {
  if (force) {
    channelGeneration++
    requested.clear()
    channelLists.value = { global: undefined, teams: {} }
  }
  const generation = channelGeneration
  const teamIds = rules.value.map((r) => r.teamId).filter((id): id is string => !!id)
  const keys = [...new Set(['', ...teamIds])].filter((key) => !requested.has(key))
  if (!keys.length) return
  for (const key of keys) requested.add(key)
  const lists = await Promise.all(
    keys.map((key) =>
      readChannels(
        key
          ? `/api/v1/teams/${encodeURIComponent(key)}/notifications/channels`
          : '/api/v1/notifications/channels'
      )
    )
  )
  if (generation !== channelGeneration) return
  const next: ChannelLists = {
    global: channelLists.value.global,
    teams: { ...channelLists.value.teams },
  }
  keys.forEach((key, i) => {
    if (key) next.teams[key] = lists[i]
    else next.global = lists[i]
  })
  channelLists.value = next
}
onMounted(() => void loadChannels())
watch(rules, () => void loadChannels())
const ruleRecipients = (rule: AlertRule) =>
  alertRecipients('alert.firing', rule.teamId, channelLists.value)

const teamName = (id: string | null) =>
  id === null ? t('alerts.platform') : (teams.value.find((t) => t.teamId === id)?.name || id)
const ruleById = computed(() => new Map(rules.value.map((r) => [`user:${r.ruleId}`, r])))
const ruleLabel = (a: MetricAlert) =>
  alertRuleLabel(a, ruleById.value.get(a.rule)?.name, translate)

/* ---------- create/edit form ---------- */
const showForm = ref(false)
const submitted = ref(false)
const submitError = ref<unknown>(null)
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
const presets = computed(() => presetsForScope(!!draft.value.scope))
// The label of the preset last applied: a name it filled in is replaced by
// the next preset, while a name the operator typed is kept.
const presetName = ref('')
function applyPreset(preset: AlertRulePreset) {
  const label = t(preset.labelKey)
  const name = draft.value.name.trim()
  draft.value = {
    ...draft.value,
    name: !name || name === presetName.value ? label : draft.value.name,
    bucket: preset.bucket,
    metric: preset.metric,
    denominatorMetric: preset.denominatorMetric,
    comparison: preset.comparison,
    threshold: preset.threshold,
    forMinutes: preset.forMinutes,
    groupBy: preset.groupBy,
    rate: preset.rate,
  }
  presetName.value = label
}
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
      return t('alerts.error.match')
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
    name: d.name.trim() ? '' : t('alerts.error.nameRequired'),
    metric: /^[a-z][a-z0-9_]{0,63}$/.test(d.metric)
      ? ''
      : t('alerts.error.metricName'),
    denominatorMetric:
      d.denominatorMetric && !/^[a-z][a-z0-9_]{0,63}$/.test(d.denominatorMetric)
        ? t('alerts.error.denominatorName')
        : d.denominatorMetric === d.metric && d.denominatorMetric
          ? t('alerts.error.denominatorSame')
          : '',
    threshold: Number.isFinite(d.threshold) ? '' : t('alerts.error.threshold'),
    // Fractional minutes are allowed so an edit round-trips a rule created
    // through the API with a forMs that is not a whole number of minutes.
    forMinutes:
      Number.isFinite(d.forMinutes) && d.forMinutes >= 1 && d.forMinutes <= 24 * 60
        ? ''
        : t('alerts.error.duration'),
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
  presetName.value = ''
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
      submitError.value = t('alerts.noChanges')
      return
    }
    const updated = await action.run(
      () => consoleApi(rulePath(editing), { method: 'PATCH', body: patch }),
      { success: t('alerts.toast.updated', { name }) }
    )
    if (updated === undefined) {
      submitError.value = action.errorDetail?.value ?? action.error.value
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
      { success: t('alerts.toast.created', { name }) }
    )
    if (created === undefined) {
      submitError.value = action.errorDetail?.value ?? action.error.value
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
    {
      success: rule.enabled
        ? t('alerts.toast.disabled', { name: rule.name })
        : t('alerts.toast.enabled', { name: rule.name }),
    }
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
    success: t('alerts.toast.deleted', { name: rule.name }),
  })
  if (done === undefined) return
  removingRule.value = null
  if (editingRule.value?.ruleId === rule.ruleId) closeForm()
  await refreshRules()
}

function describe(rule: AlertRule): string {
  const cmp = rule.comparison === 'gt' ? '>' : '<'
  const what = rule.denominatorMetric ? `${rule.metric} / ${rule.denominatorMetric}` : rule.metric
  const expr = `${what} ${cmp} ${rule.threshold}`
  const minutes = Math.round(rule.forMs / 60000)
  return rule.rate
    ? t('alerts.conditionRate', { expr, minutes })
    : t('alerts.condition', { expr, minutes })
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
        <div class="gl" style="margin-bottom: 6px">{{ t('alerts.eyebrow') }}</div>
        <h1 style="margin: 0; font-size: 26px; font-weight: 600; letter-spacing: -0.03em">{{ t('alerts.title') }}</h1>
        <p class="muted" style="margin: 6px 0 0; font-size: 13.5px; max-width: 720px">
          <I18nText keypath="alerts.subtitle">
            <template #event><span class="mono">alert.firing</span></template>
            <template #channels><NuxtLink to="/notifications" class="csf-link">{{ t('alerts.notificationChannels') }}</NuxtLink></template>
          </I18nText>
        </p>
      </div>
      <div style="display: flex; gap: 8px; flex-wrap: wrap">
        <UiButton :loading="refreshing" @click="refresh"><UiIcon name="redo" />{{ t('common.refresh') }}</UiButton>
        <UiButton v-if="!showForm" variant="primary" @click="openForm">
          <UiIcon name="plus" />{{ t('alerts.newRule') }}
        </UiButton>
      </div>
    </div>

    <div v-if="teamsError" data-test="alert-team-scope-error" class="card" style="padding: 12px 16px">
      <UiErrorState :error="teamsError" :retry="refreshTeams" :title="t('alerts.teamScopesFailed')" />
    </div>

    <section class="card pnl-alerts" style="padding: 0">
      <header class="sec-h">
        <h2 class="pnl-t">{{ t('alerts.recentTitle') }}</h2>
        <UiBadge v-if="firingCount" tone="err" dot>{{ t('alerts.firingCount', { count: firingCount }) }}</UiBadge>
      </header>
      <table class="tbl">
        <thead>
          <tr><th>{{ t('alerts.col.state') }}</th><th>{{ t('alerts.col.rule') }}</th><th>{{ t('alerts.col.subject') }}</th><th>{{ t('alerts.col.value') }}</th><th>{{ t('alerts.col.since') }}</th></tr>
        </thead>
        <tbody>
          <UiSkeletonRows v-if="alertsPending && !alertData" :cols="5" />
          <tr v-else-if="alertsError">
            <td colspan="5" style="padding: 12px 14px">
              <UiErrorState :error="alertsError" :retry="refreshAlerts" />
            </td>
          </tr>
          <tr v-else-if="alerts.length === 0">
            <td colspan="5" class="muted" style="padding: 18px">{{ t('alerts.emptyAlerts') }}</td>
          </tr>
          <tr v-for="a in alerts" v-else :key="`${a.rule}:${a.subject}`" data-alert-row>
            <td><UiBadge :tone="a.state === 'firing' ? 'err' : 'ok'" dot>{{ a.state === 'firing' ? t('alerts.state.firing') : t('alerts.state.resolved') }}</UiBadge></td>
            <td>
              <div style="font-weight: 500">{{ ruleLabel(a) }}</div>
              <div v-if="a.teamId" class="al-sub">{{ teamName(a.teamId) }}</div>
            </td>
            <td class="sm mono subj">{{ a.subject }}</td>
            <td class="sm mono" style="white-space: nowrap">{{ alertValue(a, translate) || '—' }}</td>
            <td class="al-sub" style="white-space: nowrap" :title="formatDate(a.startedAt)">{{ sinceLabel(a.startedAt, Date.now(), translate) }}</td>
          </tr>
        </tbody>
      </table>
      <footer v-if="allAlerts.length > ALERT_PAGE" class="sec-f">
        <span class="muted sm">{{ t('alerts.showing', { shown: alerts.length, total: allAlerts.length }) }}</span>
        <UiButton size="sm" @click="showAllAlerts = !showAllAlerts">{{ showAllAlerts ? t('alerts.showFewer') : t('alerts.showAll') }}</UiButton>
      </footer>
    </section>

    <section v-if="showForm" ref="alertForm" class="card pnl">
      <header class="pnl-h"><h2 class="pnl-t">{{ editingRule ? t('alerts.editTitle') : t('alerts.newTitle') }}</h2></header>
      <form ref="ruleForm" class="pnl-form pnl-grid" novalidate @submit.prevent="submit">
        <p v-if="editingRule" class="csf-hint span-all">
          {{ t('alerts.lockedHint') }}
        </p>
        <div v-else class="presets span-all" role="group" :aria-label="t('alerts.presets')" data-test="alert-presets">
          <span class="muted sm">{{ t('alerts.presets') }}</span>
          <UiButton
            v-for="p in presets"
            :key="p.id"
            size="sm"
            :data-preset="p.id"
            @click="applyPreset(p)"
          >{{ t(p.labelKey) }}</UiButton>
        </div>
        <label class="control-field">{{ t('common.name') }}
          <input
            v-model="draft.name"
            class="inp"
            maxlength="80"
            :placeholder="t('alerts.namePlaceholder')"
            :aria-label="t('alerts.ruleName')"
            :aria-invalid="submitted && !!fieldErrors.name"
            :aria-describedby="submitted && fieldErrors.name ? 'alert-name-error' : undefined"
          >
          <span v-if="submitted && fieldErrors.name" id="alert-name-error" class="alert-error" role="alert">
            {{ fieldErrors.name }}
          </span>
        </label>
        <label class="control-field">{{ t('alerts.scope') }}
          <UiSelect v-model="draft.scope" :aria-label="t('alerts.scope')" :disabled="!!editingRule" @change="scopeIsDefault = false">
            <option value="">{{ t('alerts.platformWide') }}</option>
            <option v-if="teamsPending && !teams.length" value="__loading" disabled>{{ t('common.loading') }}</option>
            <option v-for="t in teams" :key="t.teamId" :value="t.teamId">{{ translate('alerts.teamOption', { team: t.name || t.teamId }) }}</option>
            <!-- A rule whose team is gone from the team list still has to show its stored scope. -->
            <option
              v-if="editingRule && draft.scope && !teams.some((t) => t.teamId === draft.scope)"
              :value="draft.scope"
            >{{ translate('alerts.teamOption', { team: draft.scope }) }}</option>
          </UiSelect>
        </label>
        <label class="control-field">{{ t('alerts.bucket') }}
          <UiSelect v-model="draft.bucket" :aria-label="t('alerts.bucket')" :disabled="!!editingRule">
            <option v-for="b in (editingRule || !draft.scope ? platformBuckets : teamBuckets)" :key="b" :value="b">{{ b }}</option>
          </UiSelect>
          <span v-if="draft.scope" class="csf-hint">{{ t('alerts.teamBucketHint') }}</span>
        </label>
        <label class="control-field">{{ t('alerts.metric') }}
          <input
            v-model="draft.metric"
            class="inp mono"
            :aria-label="t('alerts.metric')"
            spellcheck="false"
            :disabled="!!editingRule"
            :aria-invalid="submitted && !!fieldErrors.metric"
            :aria-describedby="submitted && fieldErrors.metric ? 'alert-metric-error' : undefined"
          >
          <span v-if="submitted && fieldErrors.metric" id="alert-metric-error" class="alert-error" role="alert">
            {{ fieldErrors.metric }}
          </span>
        </label>
        <label class="control-field">{{ t('alerts.denominatorOptional') }}
          <input
            v-model="draft.denominatorMetric"
            class="inp mono"
            :aria-label="t('alerts.denominatorMetric')"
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
          <span class="csf-hint">{{ t('alerts.denominatorHint') }}</span>
        </label>
        <label class="control-field">{{ t('alerts.comparison') }}
          <UiSelect v-model="draft.comparison" :aria-label="t('alerts.comparison')">
            <option value="gt">{{ t('alerts.greaterThan') }}</option>
            <option value="lt">{{ t('alerts.lessThan') }}</option>
          </UiSelect>
        </label>
        <label class="control-field">{{ t('alerts.threshold') }}
          <input
            v-model.number="draft.threshold"
            class="inp mono"
            type="number"
            step="any"
            :aria-label="t('alerts.threshold')"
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
        <label class="control-field">{{ t('alerts.forMinutes') }}
          <input
            v-model.number="draft.forMinutes"
            class="inp mono"
            type="number"
            min="1"
            max="1440"
            :aria-label="t('alerts.durationMinutes')"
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
          <span class="csf-hint">{{ t('alerts.forHint') }}</span>
        </label>
        <label class="control-field">{{ t('alerts.groupByLabels') }}
          <input v-model="draft.groupBy" class="inp mono" :aria-label="t('alerts.groupBy')" spellcheck="false" placeholder="container_id,instance">
          <span class="csf-hint">{{ t('alerts.groupByHint') }}</span>
        </label>
        <label class="control-field">{{ t('alerts.matchOptional') }}
          <input
            v-model="draft.match"
            class="inp mono"
            :aria-label="t('alerts.match')"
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
          <input v-model="draft.rate" type="checkbox" :aria-label="t('alerts.rate')">
          {{ t('alerts.rateHint') }}
        </label>
        <ul v-if="submitted && formErrors.length" class="err-list span-all" role="alert">
          <li v-for="e in formErrors" :key="e">{{ e }}</li>
        </ul>
        <div class="pnl-form-acts span-all">
          <UiErrorInline v-if="submitError" :error="submitError" />
          <UiButton size="sm" :disabled="action.pending.value" @click="closeForm">{{ t('common.cancel') }}</UiButton>
          <UiButton variant="primary" size="sm" type="submit" :disabled="action.pending.value" :loading="submitting">{{ submitting ? (editingRule ? t('common.saving') : t('common.creating')) : editingRule ? t('alerts.saveChanges') : t('alerts.createRule') }}</UiButton>
        </div>
      </form>
    </section>

    <section class="card" style="padding: 0">
      <header class="sec-h">
        <h2 class="pnl-t">{{ t('alerts.customRules') }}</h2>
      </header>
      <table class="tbl">
        <thead>
          <tr><th>{{ t('alerts.col.rule') }}</th><th>{{ t('alerts.scope') }}</th><th>{{ t('alerts.col.condition') }}</th><th>{{ t('alerts.bucket') }}</th><th>{{ t('common.status') }}</th><th style="text-align: right"></th></tr>
        </thead>
        <tbody>
          <UiSkeletonRows v-if="rulesPending && !ruleData" :cols="6" />
          <tr v-else-if="rulesError">
            <td colspan="6" style="padding: 12px 14px">
              <UiErrorState :error="rulesError" :retry="refreshRules" />
            </td>
          </tr>
          <tr v-else-if="rules.length === 0">
            <td colspan="6" class="muted" style="padding: 18px">{{ t('alerts.emptyRules') }}</td>
          </tr>
          <tr v-for="r in rules" v-else :key="r.ruleId" data-rule-row>
            <td style="min-width: 160px">
              <div style="font-weight: 500">{{ r.name }}</div>
              <div class="rule-rcp">
                <span class="muted sm">{{ t('alerts.col.notifies') }}</span>
                <AlertRecipients :recipients="ruleRecipients(r)" />
              </div>
            </td>
            <td>{{ teamName(r.teamId) }}</td>
            <td class="sm mono">
              <div>{{ describe(r) }}</div>
              <div v-if="matchText(r)" class="muted">{{ t('alerts.where', { match: matchText(r) }) }}</div>
            </td>
            <td class="sm mono">{{ r.bucket }}</td>
            <td><UiBadge :tone="r.enabled ? 'ok' : 'neu'" dot>{{ r.enabled ? t('alerts.enabled') : t('alerts.disabled') }}</UiBadge></td>
            <td><div class="tbl-acts">
              <UiButton size="sm" :disabled="action.pending.value" :aria-label="t('alerts.editAria', { name: r.name })" @click="openEdit(r)">{{ t('common.edit') }}</UiButton>
              <UiButton size="sm" :disabled="action.pending.value" :aria-label="r.enabled ? t('alerts.disableAria', { name: r.name }) : t('alerts.enableAria', { name: r.name })" @click="toggle(r)">{{ r.enabled ? t('common.disable') : t('common.enable') }}</UiButton>
              <UiButton size="sm" class="danger" :disabled="action.pending.value" :aria-label="t('alerts.deleteAria', { name: r.name })" @click="remove(r)">{{ t('common.delete') }}</UiButton>
            </div></td>
          </tr>
        </tbody>
      </table>
    </section>
    <AlertBuiltInRules :lists="channelLists" />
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
        <UiErrorInline v-if="action.error.value" :error="action.errorDetail?.value ?? action.error.value" />
        <div class="dlg-acts">
          <UiButton
            variant="secondary"
            :disabled="action.pending.value"
            @click="removingRule = null"
            >{{ t('common.cancel') }}</UiButton
          >
          <UiButton
            variant="danger"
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
.rule-rcp {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
  margin-top: 3px;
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
.presets {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
}
.err-list {
  color: var(--err);
  font-size: 13px;
  margin: 0;
  padding-left: 18px;
}
</style>
