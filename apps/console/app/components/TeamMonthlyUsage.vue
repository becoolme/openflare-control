<script setup lang="ts">
interface Quota {
  used: string | null
  limit: string | null
  status: 'below' | 'near' | 'at_limit' | 'over' | null
  firstSample?: string | null
  lastSample?: string | null
}
type Metric = 'requests' | 'cpuMs' | 'currentWorkers'
type LimitKey = 'requestsMonth' | 'cpuMsMonth' | 'workersMax'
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
const { data, status, error, refresh } = await useAsyncData(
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
function edit() {
  if (!data.value) return
  for (const f of fields) form[f.setting] = data.value[f.key].limit ?? ''
  editing.value = true
  issue.value = ''
}
function cancelEdit() {
  editing.value = false
  issue.value = ''
}
async function save() {
  if (!data.value || saving.value) return
  const quotas: Partial<Record<LimitKey, number>> = {}
  for (const f of fields) {
    const raw = form[f.setting]
    if (raw === (data.value[f.key].limit ?? '')) continue
    const n = Number(raw)
    if (
      !/^\d+$/.test(raw) ||
      !Number.isSafeInteger(n) ||
      (f.setting === 'workersMax' && n > 2147483647)
    ) {
      issue.value = 'Enter a valid whole number for ' + f.label
      return
    }
    quotas[f.setting] = n
  }
  saving.value = true
  issue.value = ''
  try {
    if (Object.keys(quotas).length)
      await consoleApi(base.value, { method: 'PATCH', body: { quotas } })
    editing.value = false
    await refresh()
  } catch (e) {
    issue.value = e instanceof Error ? e.message : String(e)
  } finally {
    saving.value = false
  }
}
</script>
<template>
  <section class="card team-usage" aria-label="Monthly team usage">
    <header
      ><div
        ><strong>Monthly team usage</strong
        ><div class="muted">{{ team }} · All cells · UTC</div></div
      >
      <input
        v-model="month"
        type="month"
        :max="currentMonth"
        aria-label="Usage month"
        :disabled="editing"
      />
      <UiButton size="sm" :disabled="status === 'pending' || editing" @click="refresh()"
        >Refresh</UiButton
      >
    </header>
    <p v-if="!data && (status === 'pending' || status === 'idle')" role="status">Loading usage…</p>
    <p v-else-if="error" role="alert">{{ error.message }}</p>
    <template v-else-if="data">
      <div class="scroll"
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
                <strong v-if="data[f.key].status && flags[data[f.key].status!]" class="flag">{{
                  flags[data[f.key].status!]
                }}</strong></td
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
      <details v-if="data.workers.length"
        ><summary>Workers ({{ data.workers.length }})</summary>
        <div class="scroll"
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
      <details v-if="Object.keys(data.subrequests).length"
        ><summary>Subrequests by kind</summary>
        <table class="tbl"
          ><thead
            ><tr><th>Kind</th><th>Subrequests</th></tr></thead
          ><tbody
            ><tr v-for="(n, k) in data.subrequests" :key="k"
              ><td>{{ k }}</td
              ><td><UiNum :value="n" /></td></tr></tbody
        ></table>
      </details>
      <UiButton v-if="canEdit && !editing" size="sm" @click="edit">Edit thresholds</UiButton>
      <form v-if="canEdit && editing" @submit.prevent="save">
        <label v-for="f in fields" :key="f.key"
          >{{ f.label }}<input v-model="form[f.setting]" inputmode="numeric" :disabled="saving"
        /></label>
        <UiButton type="submit" size="sm" :disabled="saving">Save thresholds</UiButton>
        <UiButton type="button" size="sm" :disabled="saving" @click="cancelEdit">Cancel</UiButton>
      </form>
      <p v-if="issue" role="alert">{{ issue }}</p>
    </template>
  </section>
</template>
<style scoped>
.team-usage {
  padding: 16px;
  display: grid;
  gap: 12px;
  justify-items: start;
  width: 100%;
  box-sizing: border-box;
}
header,
form {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 10px;
  width: 100%;
}
header > div {
  margin-right: auto;
}
label {
  display: grid;
  gap: 4px;
}
header .muted,
label,
summary {
  font-size: 13px;
}
summary {
  cursor: pointer;
}
.scroll,
details {
  width: 100%;
  overflow-x: auto;
}
.tbl {
  text-align: left;
  width: 100%;
}
/* This card pads its tables instead of running them edge to edge, so the
   last row keeps its rule (td and the row-header th alike): every table
   ends with one complete line. */
.tbl tbody tr:last-child td,
.tbl tbody tr:last-child th {
  border-bottom: 1px solid var(--b1);
}
.flag {
  color: var(--warn);
  font-weight: 600;
}
</style>
