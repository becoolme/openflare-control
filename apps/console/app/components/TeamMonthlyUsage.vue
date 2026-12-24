<script setup lang="ts">
import { nextTick } from 'vue'
import { teamQuotaPatch, type TeamQuotaLimitKey } from '~/utils/teamQuotas'
import { useI18n } from '~/composables/useI18n'
import { formatDate, localTimeZoneName } from '~/utils/format'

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
const { t } = useI18n()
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
const fields = computed<
  {
    key: Metric
    setting: LimitKey
    label: string
    heading: string
    kind: 'count' | 'duration'
    /** Clearing this field back to blank means "unlimited" (explicit null). */
    nullable?: boolean
  }[]
>(() => [
  {
    key: 'requests',
    setting: 'requestsMonth',
    label: t('teamUsage.metric.requests'),
    heading: t('teamUsage.metric.requests'),
    kind: 'count',
  },
  {
    key: 'cpuMs',
    setting: 'cpuMsMonth',
    label: t('teamUsage.metric.cpuMs'),
    heading: t('teamUsage.metric.cpuTime'),
    kind: 'duration',
  },
  {
    key: 'currentWorkers',
    setting: 'workersMax',
    label: t('teamUsage.metric.workersNow'),
    heading: t('teamUsage.metric.workersNow'),
    kind: 'count',
    nullable: true,
  },
])
const flags = computed(() => ({
  near: t('teamUsage.flag.near'),
  at_limit: t('teamUsage.flag.atLimit'),
  over: t('teamUsage.flag.over'),
  below: '',
}))
const when = (date: string) => formatDate(date)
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
  for (const f of fields.value) form[f.setting] = data.value[f.key].limit ?? ''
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
    fields.value.map((f) => [f.setting, data.value![f.key].limit ?? ''])
  ) as Record<LimitKey, string>
  const { quotas, invalid } = teamQuotaPatch(form, stored, fields.value)
  let firstInvalid: (typeof fields.value)[number] | null = null
  for (const f of fields.value) {
    if (!invalid.includes(f.setting)) continue
    fieldIssues[f.setting] =
      f.setting === 'workersMax'
        ? t('teamUsage.invalidNumberMax', { field: f.label, max: 2147483647 })
        : t('teamUsage.invalidNumber', { field: f.label })
    firstInvalid ??= f
  }
  if (firstInvalid) {
    issue.value = ''
    await nextTick()
    document.getElementById(`tmu-${firstInvalid.setting}`)?.focus()
    return
  }
  if (!Object.keys(quotas).length) {
    note.value = t('teamUsage.noChanges')
    return
  }
  saving.value = true
  issue.value = ''
  note.value = ''
  try {
    await consoleApi(base.value, { method: 'PATCH', body: { quotas } })
    editing.value = false
    await refresh()
    note.value = t('teamUsage.saved')
  } catch (e) {
    issue.value = e instanceof Error ? e.message : String(e)
  } finally {
    saving.value = false
  }
}
</script>
<template>
  <section class="card pnl team-usage" :aria-label="t('teamUsage.title')">
    <header class="pnl-h"
      ><h3 class="pnl-t">{{ t('teamUsage.title') }}</h3
      ><span class="pnl-sub">{{ t('teamUsage.subtitle', { team }) }}</span
      ><div class="pnl-acts"
        ><input
          v-model="month"
          type="month"
          :max="currentMonth"
          :aria-label="t('teamUsage.month')"
          :disabled="editing"
        />
        <UiButton size="sm" :disabled="status === 'pending' || editing" @click="refresh()">{{
          t('common.refresh')
        }}</UiButton></div
      ></header
    >
    <UiSkeleton
      v-if="!data && (status === 'pending' || status === 'idle')"
      :lines="3"
      :label="t('teamUsage.loading')"
    />
    <p v-else-if="error" role="alert">{{ error.message }}</p>
    <template v-else-if="data">
      <div class="tmu-scroll"
        ><table class="tbl">
          <thead
            ><tr
              ><th>{{ t('teamUsage.col.metric') }}</th
              ><th>{{ t('teamUsage.col.observed') }}</th
              ><th>{{ t('teamUsage.col.threshold') }}</th
              ><th>{{ t('teamUsage.col.observations', { zone: localTimeZoneName() }) }}</th></tr
            ></thead
          >
          <tbody
            ><tr v-for="f in fields" :key="f.key">
              <th scope="row">{{ f.heading }}</th><td
                ><template v-if="data[f.key].used === null">{{ t('teamUsage.noSamples') }}</template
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
                  ? when(data[f.key].firstSample!) + ' / ' + when(data[f.key].lastSample!)
                  : '—'
              }}</td>
            </tr></tbody
          >
        </table></div
      >
      <details v-if="data.workers.length" class="tmu-more"
        ><summary>{{ t('teamUsage.workers', { count: data.workers.length }) }}</summary>
        <div class="tmu-scroll"
          ><table class="tbl"
            ><thead
              ><tr
                ><th>{{ t('teamUsage.col.worker') }}</th
                ><th>{{ t('common.cell') }}</th
                ><th>{{ t('teamUsage.metric.requests') }}</th
                ><th>{{ t('teamUsage.col.errors') }}</th
                ><th>{{ t('teamUsage.col.egress') }}</th
                ><th>{{ t('teamUsage.col.cron') }}</th></tr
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
        ><summary>{{ t('teamUsage.subrequestsByKind') }}</summary>
        <div class="tmu-scroll"
          ><table class="tbl"
            ><thead
              ><tr
                ><th>{{ t('common.kind') }}</th
                ><th>{{ t('teamUsage.col.subrequests') }}</th></tr
              ></thead
            ><tbody
              ><tr v-for="(n, k) in data.subrequests" :key="k"
                ><td>{{ k }}</td
                ><td><UiNum :value="n" /></td></tr></tbody></table
        ></div>
      </details>
      <div v-if="canEdit && !editing" class="tmu-foot"
        ><UiButton size="sm" @click="edit">{{ t('teamUsage.editThresholds') }}</UiButton></div
      >
      <form v-if="canEdit && editing" class="pnl-form control-row" @submit.prevent="save">
        <label v-for="f in fields" :key="f.key" class="control-field"
          >{{ f.label }}<template v-if="f.nullable"> {{ t('teamUsage.blankUnlimited') }}</template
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
          saving ? t('common.saving') : t('teamUsage.saveThresholds')
        }}</UiButton>
        <UiButton type="button" :disabled="saving" @click="cancelEdit">{{
          t('common.cancel')
        }}</UiButton>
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
