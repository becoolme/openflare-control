<script setup lang="ts">
/** User-defined metric alert rules plus the firing/resolved alert state.
 *  Team rules (container/tenant buckets) are written by team deployers;
 *  platform-global rules need the master admin token. Rules evaluate on the
 *  plane's maintenance round and notify through the alert.firing event. */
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

const { teams, refresh: refreshTeams } = useTeamSelection()
onMounted(() => {
  if (teams.value.length === 0) void refreshTeams().catch(() => {})
})

const action = useAction()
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

/* ---------- create form ---------- */
const showForm = ref(false)
const submitted = ref(false)
const createError = ref<string | null>(null)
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
watch(teams, (t) => {
  if (!showForm.value && !draft.value.scope && t.length) draft.value.scope = t[0]!.teamId
})

const teamBuckets = ['container', 'tenant']
const platformBuckets = ['host', 'cell', 'container', 'worker', 'tenant', 'resource']
watch(
  () => draft.value.scope,
  (scope) => {
    if (scope && !teamBuckets.includes(draft.value.bucket)) draft.value.bucket = 'container'
  }
)

const matchError = computed(() => {
  const text = draft.value.match.trim()
  if (!text) return ''
  for (const pair of text.split(',').map((part) => part.trim()).filter(Boolean)) {
    const separator = pair.indexOf('=')
    if (separator < 1 || !pair.slice(separator + 1).trim())
      return 'Match filters must use key=value with a non-empty key and value.'
  }
  return ''
})

const formErrors = computed(() => {
  const d = draft.value
  const errors: string[] = []
  if (!d.name.trim()) errors.push('Name is required.')
  if (!/^[a-z][a-z0-9_]{0,63}$/.test(d.metric)) errors.push('Metric must be a snake_case name.')
  if (d.denominatorMetric && !/^[a-z][a-z0-9_]{0,63}$/.test(d.denominatorMetric))
    errors.push('Denominator metric must be a snake_case name.')
  if (d.denominatorMetric === d.metric && d.denominatorMetric)
    errors.push('Denominator must differ from the metric.')
  if (!Number.isFinite(d.threshold)) errors.push('Threshold must be a number.')
  if (!Number.isInteger(d.forMinutes) || d.forMinutes < 1 || d.forMinutes > 24 * 60)
    errors.push('Duration must be between 1 minute and 24 hours.')
  if (matchError.value) errors.push(matchError.value)
  return errors
})

function openForm() {
  draft.value = defaults()
  submitted.value = false
  createError.value = null
  showForm.value = true
}

async function create() {
  submitted.value = true
  createError.value = null
  if (formErrors.value.length) return
  const match: Record<string, string> = {}
  for (const pair of draft.value.match.split(',').map((x) => x.trim()).filter(Boolean)) {
    const [k, v] = pair.split('=').map((x) => x.trim())
    if (k && v) match[k] = v
  }
  const name = draft.value.name.trim()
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
          groupBy: draft.value.groupBy.split(',').map((x) => x.trim()).filter(Boolean),
          comparison: draft.value.comparison,
          threshold: draft.value.threshold,
          forMs: draft.value.forMinutes * 60_000,
          rate: draft.value.rate,
        },
      }),
    { success: `Rule ${name} created` }
  )
  if (created === undefined) {
    createError.value = action.error.value
    return
  }
  showForm.value = false
  await refreshRules()
}

const rulePath = (rule: AlertRule) => `/api/v1/metrics/alert-rules/${encodeURIComponent(rule.ruleId)}`

async function toggle(rule: AlertRule) {
  await action.run(
    () => consoleApi(rulePath(rule), { method: 'PATCH', body: { enabled: !rule.enabled } }),
    { success: `${rule.name} ${rule.enabled ? 'disabled' : 'enabled'}` }
  )
  await refreshRules()
}

async function remove(rule: AlertRule) {
  if (!window.confirm(`Delete alert rule '${rule.name}'? Its open alerts resolve on the next round.`))
    return
  await action.run(() => consoleApi(rulePath(rule), { method: 'DELETE' }), {
    success: `${rule.name} deleted`,
  })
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

    <section v-if="showForm" class="card pnl">
      <header class="pnl-h"><h2 class="pnl-t">New alert rule</h2></header>
      <form class="pnl-form pnl-grid" novalidate @submit.prevent="create">
        <label class="control-field">Name
          <input v-model="draft.name" class="inp" maxlength="80" placeholder="Container memory high" aria-label="Rule name">
        </label>
        <label class="control-field">Scope
          <UiSelect v-model="draft.scope" aria-label="Scope">
            <option value="">Platform-wide (admin only)</option>
            <option v-for="t in teams" :key="t.teamId" :value="t.teamId">Team: {{ t.name || t.teamId }}</option>
          </UiSelect>
        </label>
        <label class="control-field">Bucket
          <UiSelect v-model="draft.bucket" aria-label="Bucket">
            <option v-for="b in (draft.scope ? teamBuckets : platformBuckets)" :key="b" :value="b">{{ b }}</option>
          </UiSelect>
          <span v-if="draft.scope" class="csf-hint">Team rules read container and tenant metrics.</span>
        </label>
        <label class="control-field">Metric
          <input v-model="draft.metric" class="inp mono" aria-label="Metric" spellcheck="false">
        </label>
        <label class="control-field">Denominator (optional)
          <input v-model="draft.denominatorMetric" class="inp mono" aria-label="Denominator metric" spellcheck="false" placeholder="memory_max_bytes">
          <span class="csf-hint">Compares metric ÷ denominator, e.g. 0.9 = 90%.</span>
        </label>
        <label class="control-field">Comparison
          <UiSelect v-model="draft.comparison" aria-label="Comparison">
            <option value="gt">Greater than</option>
            <option value="lt">Less than</option>
          </UiSelect>
        </label>
        <label class="control-field">Threshold
          <input v-model.number="draft.threshold" class="inp mono" type="number" step="any" aria-label="Threshold">
        </label>
        <label class="control-field">For (minutes)
          <input v-model.number="draft.forMinutes" class="inp mono" type="number" min="1" max="1440" aria-label="Duration minutes">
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
          <span v-if="createError" role="alert">{{ createError }}</span>
          <UiButton size="sm" @click="showForm = false">Cancel</UiButton>
          <UiButton variant="primary" size="sm" type="submit" :loading="action.pending.value">Create rule</UiButton>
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
          <tr v-for="r in rules" v-else :key="r.ruleId">
            <td style="font-weight: 500; min-width: 160px">{{ r.name }}</td>
            <td>{{ teamName(r.teamId) }}</td>
            <td class="sm mono">
              <div>{{ describe(r) }}</div>
              <div v-if="matchText(r)" class="muted">where {{ matchText(r) }}</div>
            </td>
            <td class="sm mono">{{ r.bucket }}</td>
            <td><UiBadge :tone="r.enabled ? 'ok' : 'neu'" dot>{{ r.enabled ? 'Enabled' : 'Disabled' }}</UiBadge></td>
            <td><div class="tbl-acts">
              <UiButton size="sm" :aria-label="`${r.enabled ? 'Disable' : 'Enable'} ${r.name}`" @click="toggle(r)">{{ r.enabled ? 'Disable' : 'Enable' }}</UiButton>
              <UiButton size="sm" class="danger" :aria-label="`Delete ${r.name}`" @click="remove(r)">Delete</UiButton>
            </div></td>
          </tr>
        </tbody>
      </table>
    </section>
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
