<script setup lang="ts">
import { nextTick } from 'vue'
import { teamQuotaPatch, type TeamQuotaLimitKey } from '~/utils/teamQuotas'

interface Quota {
  used: string | null
  limit: string | null
  status: 'below' | 'near' | 'at_limit' | 'over' | null
  firstSample?: string | null
  lastSample?: string | null
}
type Metric = 'requests' | 'cpuMs' | 'currentWorkers'
type LimitKey = TeamQuotaLimitKey
interface Usage {
  teamId: string
  month: string
  requests: Quota
  cpuMs: Quota
  currentWorkers: Quota
  workers: {
    workerId: string
    cellId: string
    requests: string
    errors: string
    responseBytes: string
    cronInvocations: string
  }[]
  subrequests: Record<string, string>
}
const props = defineProps<{ team: string; canEdit?: boolean }>()
const currentMonth = new Date().toISOString().slice(0, 7)
const month = ref(currentMonth)
const base = computed(() => '/api/v1/teams/' + encodeURIComponent(props.team))
const { data, status, error, refresh } = useLazyAsyncData(
  () => 'team-usage:' + props.team + ':' + month.value,
  () => consoleApi<Usage>(base.value + '/usage?month=' + encodeURIComponent(month.value)),
  { server: false }
)
// `label` names the threshold input (entered in raw units); `heading` names
// the table row, whose values are shown compactly (CPU ms as s / min / h).
const fields: {
  key: Metric
  setting: LimitKey
  label: string
  heading: string
  kind: 'count' | 'duration'
  /** Clearing this field back to blank means "unlimited" (explicit null). */
  nullable?: boolean
}[] = [
  {
    key: 'requests',
    setting: 'requestsMonth',
    label: 'Requests',
    heading: 'Requests',
    kind: 'count',
  },
  { key: 'cpuMs', setting: 'cpuMsMonth', label: 'CPU (ms)', heading: 'CPU time', kind: 'duration' },
  {
    key: 'currentWorkers',
    setting: 'workersMax',
    label: 'Workers now',
    heading: 'Workers now',
    kind: 'count',
    nullable: true,
  },
]
const flags = { near: 'Near limit', at_limit: 'At limit', over: 'Over limit', below: '' }
const utc = (date: string) => new Date(date).toISOString().slice(0, 19).replace('T', ' ')
const editing = ref(false)
const saving = ref(false)
const form = reactive<Record<LimitKey, string>>({
  requestsMonth: '',
  cpuMsMonth: '',
  workersMax: '',
})
const issue = ref('')
const note = ref('')
const fieldIssues = reactive<Record<LimitKey, string>>({
  requestsMonth: '',
  cpuMsMonth: '',
  workersMax: '',
})
function clearFieldIssues() {
  for (const key of Object.keys(fieldIssues) as LimitKey[]) fieldIssues[key] = ''
}
function edit() {
  if (!data.value) return
  for (const f of fields) form[f.setting] = data.value[f.key].limit ?? ''
  editing.value = true
  issue.value = ''
  note.value = ''
  clearFieldIssues()
}
function cancelEdit() {
  editing.value = false
  issue.value = ''
  note.value = ''
  clearFieldIssues()
}
async function save() {
  if (!data.value || saving.value) return
  clearFieldIssues()
  note.value = ''
  const stored = Object.fromEntries(
    fields.map((f) => [f.setting, data.value![f.key].limit ?? ''])
  ) as Record<LimitKey, string>
  const { quotas, invalid } = teamQuotaPatch(form, stored, fields)
  let firstInvalid: (typeof fields)[number] | null = null
  for (const f of fields) {
    if (!invalid.includes(f.setting)) continue
    fieldIssues[f.setting] =
      'Enter a valid whole number for ' +
      f.label +
      (f.setting === 'workersMax' ? ' (at most 2147483647)' : '') +
      '.'
    firstInvalid ??= f
  }
  if (firstInvalid) {
    issue.value = ''
    await nextTick()
    document.getElementById(`tmu-${firstInvalid.setting}`)?.focus()
    return
  }
  if (!Object.keys(quotas).length) {
    note.value = 'No changes to save.'
    return
  }
  saving.value = true
  issue.value = ''
  note.value = ''
  try {
    await consoleApi(base.value, { method: 'PATCH', body: { quotas } })
    editing.value = false
    await refresh()
    note.value = 'Thresholds saved.'
  } catch (e) {
    issue.value = e instanceof Error ? e.message : String(e)
  } finally {
    saving.value = false
  }
}
</script>
<template>
  <section class="card pnl team-usage" aria-label="Monthly team usage">
    <header class="pnl-h"
      ><h3 class="pnl-t">Monthly team usage</h3
      ><span class="pnl-sub">{{ team }} · All cells · UTC</span
      ><div class="pnl-acts"
        ><input
          v-model="month"
          type="month"
          :max="currentMonth"
          aria-label="Usage month"
          :disabled="editing"
        />
        <UiButton size="sm" :disabled="status === 'pending' || editing" @click="refresh()"
          >Refresh</UiButton
        ></div
      ></header
    >
    <UiSkeleton
      v-if="!data && (status === 'pending' || status === 'idle')"
      :lines="3"
      label="Loading usage…"
    />
    <p v-else-if="error" role="alert">{{ error.message }}</p>
    <template v-else-if="data">
      <div class="tmu-scroll"
        ><table class="tbl">
          <thead
            ><tr
              ><th>Metric</th><th>Observed</th><th>Current threshold</th
              ><th>First / last observation (UTC)</th></tr
            ></thead
          >
          <tbody
            ><tr v-for="f in fields" :key="f.key">
              <th scope="row">{{ f.heading }}</th><td
                ><template v-if="data[f.key].used === null">No samples</template
                ><UiNum v-else :value="data[f.key].used" :kind="f.kind"
              /></td>
              <td
                ><UiNum :value="data[f.key].limit" :kind="f.kind" />
                <UiBadge
                  v-if="data[f.key].status && flags[data[f.key].status!]"
                  :tone="data[f.key].status === 'over' ? 'err' : 'warn'"
                  dot
                  >{{ flags[data[f.key].status!] }}</UiBadge
                ></td
              >
              <td>{{
                data[f.key].firstSample && data[f.key].lastSample
                  ? utc(data[f.key].firstSample!) + ' / ' + utc(data[f.key].lastSample!)
                  : '—'
              }}</td>
            </tr></tbody
          >
        </table></div
      >
      <details v-if="data.workers.length" class="tmu-more"
        ><summary>Workers ({{ data.workers.length }})</summary>
        <div class="tmu-scroll"
          ><table class="tbl"
            ><thead
              ><tr
                ><th>Worker</th><th>Cell</th><th>Requests</th><th>Errors</th><th>Egress</th
                ><th>Cron</th></tr
              ></thead
            >
            <tbody
              ><tr v-for="w in data.workers" :key="w.cellId + ':' + w.workerId"
                ><td>{{ w.workerId }}</td
                ><td>{{ w.cellId }}</td
                ><td><UiNum :value="w.requests" /></td><td><UiNum :value="w.errors" /></td
                ><td><UiNum :value="w.responseBytes" kind="bytes" /></td
                ><td><UiNum :value="w.cronInvocations" /></td></tr></tbody></table
        ></div>
      </details>
      <details v-if="Object.keys(data.subrequests).length" class="tmu-more"
        ><summary>Subrequests by kind</summary>
        <div class="tmu-scroll"
          ><table class="tbl"
            ><thead
              ><tr><th>Kind</th><th>Subrequests</th></tr></thead
            ><tbody
              ><tr v-for="(n, k) in data.subrequests" :key="k"
                ><td>{{ k }}</td
                ><td><UiNum :value="n" /></td></tr></tbody></table
        ></div>
      </details>
      <div v-if="canEdit && !editing" class="tmu-foot"
        ><UiButton size="sm" @click="edit">Edit thresholds</UiButton></div
      >
      <form v-if="canEdit && editing" class="pnl-form control-row" @submit.prevent="save">
        <label v-for="f in fields" :key="f.key" class="control-field"
          >{{ f.label }}<template v-if="f.nullable"> (blank = unlimited)</template
          ><input
            :id="`tmu-${f.setting}`"
            v-model="form[f.setting]"
            inputmode="numeric"
            :disabled="saving"
            :aria-invalid="!!fieldIssues[f.setting]"
            :aria-describedby="fieldIssues[f.setting] ? `tmu-${f.setting}-error` : undefined"
            @input="fieldIssues[f.setting] = ''"
          />
          <span
            v-if="fieldIssues[f.setting]"
            :id="`tmu-${f.setting}-error`"
            class="tmu-error"
            role="alert"
            >{{ fieldIssues[f.setting] }}</span
          ></label
        >
        <UiButton type="submit" variant="primary" :disabled="saving">{{
          saving ? 'Saving…' : 'Save thresholds'
        }}</UiButton>
        <UiButton type="button" size="sm" :disabled="saving" @click="cancelEdit">Cancel</UiButton>
      </form>
      <p v-if="note" role="status" class="pnl-note">{{ note }}</p>
      <p v-if="issue" role="alert">{{ issue }}</p>
    </template>
  </section>
</template>
<style scoped>
.team-usage {
  width: 100%;
  box-sizing: border-box;
}
.tmu-scroll {
  width: 100%;
  overflow-x: auto;
}
.tmu-more > summary {
  margin-bottom: 10px;
  font-size: 12.5px;
}
.tmu-foot {
  display: flex;
}
.tmu-error {
  max-width: 240px;
  color: var(--err);
  font-size: 12px;
}
/* This card pads its tables instead of running them edge to edge, so the
   last row keeps its rule (td and the row-header th alike): every table
   ends with one complete line. */
.team-usage .tbl > tbody > tr:last-child > td,
.team-usage .tbl > tbody > tr:last-child > th {
  border-bottom: 1px solid var(--b1);
}
</style>
