<script setup lang="ts">
/** User-defined metric alert rules plus the firing/resolved alert state.
 *  Team rules (container/tenant buckets) are written by team deployers;
 *  platform-global rules need the master admin token. Rules evaluate on the
 *  plane's maintenance round and notify through the alert.firing event. */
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
interface MetricAlert {
  rule: string
  subject: string
  teamId: string | null
  state: 'firing' | 'resolved'
  startedAt: number
  detail: Record<string, unknown>
}

const { teams, refresh: refreshTeams } = useTeamSelection()
onMounted(() => {
  if (teams.value.length === 0) void refreshTeams().catch(() => {})
})

const rules = ref<AlertRule[]>([])
const alerts = ref<MetricAlert[]>([])
const pending = ref(false)
const error = ref('')

async function refresh() {
  pending.value = true
  error.value = ''
  try {
    const [r, a] = await Promise.all([
      consoleApi<{ rules: AlertRule[] }>('/api/v1/metrics/alert-rules'),
      consoleApi<{ alerts: MetricAlert[] }>('/api/v1/metrics/alerts?state=all'),
    ])
    rules.value = r.rules
    alerts.value = a.alerts.slice(0, 20)
  } catch (e) {
    error.value = e instanceof Error ? e.message : String(e)
  } finally {
    pending.value = false
  }
}
onMounted(() => void refresh())

const teamName = (id: string | null) => (id === null ? 'platform' : id)
const ruleOf = (alert: MetricAlert) =>
  alert.rule.startsWith('user:') ? rules.value.find((r) => `user:${r.ruleId}` === alert.rule) : null

/* ---------- create form ---------- */
const showForm = ref(false)
const draft = ref({
  name: '',
  scope: '' as string, // '' = platform-global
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
watch(
  teams,
  (t) => {
    if (!draft.value.scope && t.length) draft.value.scope = t[0]!.teamId
  },
  { immediate: true }
)

const teamBuckets = ['container', 'tenant']
watch(
  () => draft.value.scope,
  (scope) => {
    if (scope && !teamBuckets.includes(draft.value.bucket)) draft.value.bucket = 'container'
  }
)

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
  return errors
})

const creating = ref(false)
async function create() {
  if (formErrors.value.length || creating.value) return
  creating.value = true
  error.value = ''
  try {
    const match: Record<string, string> = {}
    for (const pair of draft.value.match.split(',').map((x) => x.trim()).filter(Boolean)) {
      const [k, v] = pair.split('=').map((x) => x.trim())
      if (k && v) match[k] = v
    }
    await consoleApi('/api/v1/metrics/alert-rules', {
      method: 'POST',
      body: {
        name: draft.value.name.trim(),
        teamId: draft.value.scope || null,
        bucket: draft.value.bucket,
        metric: draft.value.metric,
        ...(draft.value.denominatorMetric ? { denominatorMetric: draft.value.denominatorMetric } : {}),
        ...(Object.keys(match).length ? { match } : {}),
        groupBy: draft.value.groupBy.split(',').map((x) => x.trim()).filter(Boolean),
        comparison: draft.value.comparison,
        threshold: draft.value.threshold,
        forMs: draft.value.forMinutes * 60_000,
        rate: draft.value.rate,
      },
    })
    showForm.value = false
    await refresh()
  } catch (e) {
    error.value = e instanceof Error ? e.message : String(e)
  } finally {
    creating.value = false
  }
}

async function toggle(rule: AlertRule) {
  try {
    await consoleApi(`/api/v1/metrics/alert-rules/${encodeURIComponent(rule.ruleId)}`, {
      method: 'PATCH',
      body: { enabled: !rule.enabled },
    })
    await refresh()
  } catch (e) {
    error.value = e instanceof Error ? e.message : String(e)
  }
}

async function remove(rule: AlertRule) {
  if (!confirm(`Delete alert rule "${rule.name}"? Open alerts resolve on the next round.`)) return
  try {
    await consoleApi(`/api/v1/metrics/alert-rules/${encodeURIComponent(rule.ruleId)}`, {
      method: 'DELETE',
    })
    await refresh()
  } catch (e) {
    error.value = e instanceof Error ? e.message : String(e)
  }
}

function describe(rule: AlertRule): string {
  const cmp = rule.comparison === 'gt' ? '>' : '<'
  const what = rule.denominatorMetric
    ? `${rule.metric}/${rule.denominatorMetric}`
    : rule.metric
  const rate = rule.rate ? 'rate ' : ''
  return `${rate}${what} ${cmp} ${rule.threshold} for ${Math.round(rule.forMs / 60000)}m`
}
</script>

<template>
  <div class="page">
    <section class="card csf-sec">
      <div class="csf-sec-head">
        <h2>Alerts</h2>
        <button class="btn" :disabled="pending" @click="refresh">{{ pending ? 'Loading…' : 'Refresh' }}</button>
      </div>
      <p v-if="error" class="err" role="alert">{{ error }}</p>
      <table v-if="alerts.length" class="tbl">
        <thead>
          <tr><th>state</th><th>rule</th><th>subject</th><th>since</th></tr>
        </thead>
        <tbody>
          <tr v-for="a in alerts" :key="`${a.rule}${a.subject}`">
            <td><span class="pill" :class="a.state === 'firing' ? 'pill-err' : 'pill-ok'">{{ a.state }}</span></td>
            <td>{{ ruleOf(a)?.name ?? a.rule }}</td>
            <td class="mono">{{ a.subject }}</td>
            <td class="mono">{{ new Date(a.startedAt).toLocaleString() }}</td>
          </tr>
        </tbody>
      </table>
      <p v-else class="dim">No firing or recent alerts.</p>
    </section>

    <section class="card csf-sec">
      <div class="csf-sec-head">
        <h2>Rules</h2>
        <button class="btn btn-pri" @click="showForm = !showForm">{{ showForm ? 'Cancel' : 'New rule' }}</button>
      </div>

      <form v-if="showForm" class="csf-grid" @submit.prevent="create">
        <label class="csf-f">Name<input v-model="draft.name" class="inp" aria-label="Rule name" /></label>
        <label class="csf-f">Scope
          <select v-model="draft.scope" class="inp" aria-label="Scope">
            <option value="">platform (global — admin only)</option>
            <option v-for="t in teams" :key="t.teamId" :value="t.teamId">{{ t.teamId }}</option>
          </select>
        </label>
        <label class="csf-f">Bucket
          <select v-model="draft.bucket" class="inp" aria-label="Bucket">
            <option v-for="b in (draft.scope ? teamBuckets : ['host', 'cell', 'container', 'worker', 'tenant', 'resource'])" :key="b" :value="b">{{ b }}</option>
          </select>
        </label>
        <label class="csf-f">Metric<input v-model="draft.metric" class="inp mono" aria-label="Metric" spellcheck="false" /></label>
        <label class="csf-f">Denominator (optional)<input v-model="draft.denominatorMetric" class="inp mono" aria-label="Denominator metric" spellcheck="false" placeholder="memory_max_bytes" /></label>
        <label class="csf-f">Comparison
          <select v-model="draft.comparison" class="inp" aria-label="Comparison">
            <option value="gt">greater than</option>
            <option value="lt">less than</option>
          </select>
        </label>
        <label class="csf-f">Threshold<input v-model.number="draft.threshold" class="inp mono" type="number" step="any" aria-label="Threshold" /></label>
        <label class="csf-f">For (minutes)<input v-model.number="draft.forMinutes" class="inp mono" type="number" min="1" max="1440" aria-label="Duration minutes" /></label>
        <label class="csf-f">Group by labels<input v-model="draft.groupBy" class="inp mono" aria-label="Group by" spellcheck="false" placeholder="container_id,instance" /></label>
        <label class="csf-f">Match (k=v, …)<input v-model="draft.match" class="inp mono" aria-label="Match" spellcheck="false" placeholder="optional" /></label>
        <label class="csf-check"><input v-model="draft.rate" type="checkbox" aria-label="Rate" /> counter rate (per-second)</label>
        <ul v-if="formErrors.length" class="err-list">
          <li v-for="e in formErrors" :key="e">{{ e }}</li>
        </ul>
        <div>
          <button class="btn btn-pri" type="submit" :disabled="creating || formErrors.length > 0">
            {{ creating ? 'Creating…' : 'Create rule' }}
          </button>
        </div>
      </form>

      <table v-if="rules.length" class="tbl">
        <thead>
          <tr><th>name</th><th>scope</th><th>condition</th><th>bucket</th><th>enabled</th><th></th></tr>
        </thead>
        <tbody>
          <tr v-for="r in rules" :key="r.ruleId">
            <td>{{ r.name }}</td>
            <td class="mono">{{ teamName(r.teamId) }}</td>
            <td class="mono">{{ describe(r) }}</td>
            <td>{{ r.bucket }}</td>
            <td>
              <button class="btn btn-sm" :aria-label="`Toggle ${r.name}`" @click="toggle(r)">
                {{ r.enabled ? 'on' : 'off' }}
              </button>
            </td>
            <td><button class="btn btn-sm btn-danger" :aria-label="`Delete ${r.name}`" @click="remove(r)">delete</button></td>
          </tr>
        </tbody>
      </table>
      <p v-else class="dim">No rules yet. Built-in alerts (disk, memory, cell silence) stay active regardless.</p>
    </section>
  </div>
</template>

<style scoped>
.page { display: grid; gap: 16px; }
.tbl { width: 100%; border-collapse: collapse; font-size: 13px; }
.tbl th { text-align: left; padding: 6px 8px; color: var(--dim); font-weight: 500; border-bottom: 1px solid var(--line); }
.tbl td { padding: 6px 8px; border-bottom: 1px solid var(--line); vertical-align: middle; }
.mono { font-family: var(--mono); font-size: 12px; }
.dim { color: var(--dim); }
.err { color: var(--err); }
.err-list { color: var(--err); font-size: 13px; margin: 4px 0; padding-left: 18px; }
.pill { padding: 1px 8px; border-radius: 999px; font-size: 12px; }
.pill-err { background: color-mix(in srgb, var(--err) 15%, transparent); color: var(--err); }
.pill-ok { background: color-mix(in srgb, var(--ok) 15%, transparent); color: var(--ok); }
.csf-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(220px, 1fr)); gap: 10px 14px; margin-bottom: 14px; }
.csf-f { display: grid; gap: 4px; font-size: 13px; }
.csf-check { display: flex; align-items: center; gap: 8px; font-size: 13px; align-self: end; }
.btn-sm { padding: 2px 10px; font-size: 12px; }
.btn-danger { color: var(--err); }
</style>
