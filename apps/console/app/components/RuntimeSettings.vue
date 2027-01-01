<script setup lang="ts">
import { useI18n } from '~/composables/useI18n'
import { useDirtyGuard } from '~/composables/useDirtyGuard'
import UiField from '~/components/ui/Field.vue'
import UiFormActions from '~/components/ui/FormActions.vue'
import UiTabList, { type TabListItem } from '~/components/ui/TabList.vue'
import UiToggle from '~/components/ui/Toggle.vue'
import {
  RATIO_UNIT,
  settingFieldLabel,
  settingFieldUnit,
  settingGroupTitle,
  settingOptionLabel,
} from '~/utils/serverCopy'

type Value = string | boolean | number
interface Field {
  key: string
  label: string
  kind: 'text' | 'select' | 'password' | 'number' | 'checkbox'
  value?: Value
  options?: string[]
  configured?: boolean
  min?: number
  max?: number
  step?: number
}
interface Group {
  id: string
  title: string
  revision: number
  fields: Field[]
}
/** Metric retention fields are `<bucket>_<tier>`: one table row per bucket. */
const METRIC_TIERS = ['rawHours', 'fiveMinDays', 'hourDays'] as const
type MetricTier = (typeof METRIC_TIERS)[number]
interface MetricRow {
  bucket: string
  cells: Partial<Record<MetricTier, Field>>
}

const { t } = useI18n()
const auth = useConsoleAuth()
const admin = computed(
  () => auth.legacyBasicAuth.value === true || auth.principal.value?.kind === 'admin'
)
const action = useAction()
const groups = ref<Group[]>([])
const active = ref('')
const draft = ref<Record<string, Value>>({})
const clearing = ref(false)
const confirmRetention = ref(false)
const selected = computed(() => groups.value.find((g) => g.id === active.value))
function select(id: string) {
  active.value = id
  draft.value = Object.fromEntries(
    groups.value.find((g) => g.id === id)?.fields.map((f) => [f.key, f.value ?? '']) ?? []
  )
  clearing.value = false
  confirmRetention.value = false
}
const retentionChange = computed(() => ['retention', 'metrics'].includes(active.value))

/** Translate `key`, or fall back when the catalog has no entry for it. */
function tr(key: string, fallback: string): string {
  const message = t(key)
  return message === key ? fallback : message
}
const groupTitle = (group: Group) => settingGroupTitle(t, group)
const groupHelp = computed(() => tr(`runtimeSettings.groupHelp.${active.value}`, ''))

/** Unit shown after a number input; ratios show their range in the hint instead. */
function fieldUnit(field: Field): string {
  const unit = settingFieldUnit(t, field)
  return unit === RATIO_UNIT ? '' : unit
}
const fieldLabel = (field: Field) => settingFieldLabel(t, active.value, field)
function optionLabel(field: Field, option: string): string {
  return tr(
    `runtimeSettings.option.${active.value}.${field.key}.${option}`,
    settingOptionLabel(t, option)
  )
}
function fieldHelpKey(field: Field): string {
  if (active.value === 'smtp') return `runtimeSettings.help.smtp.${field.key}`
  if (active.value === 'privacy') return `runtimeSettings.help.privacy.${field.key}`
  if (active.value === 'alerts') {
    if (field.key.endsWith('Ratio')) return 'runtimeSettings.help.alerts.ratio'
    if (field.key.endsWith('ForMs')) return 'runtimeSettings.help.alerts.duration'
    if (field.key === 'cellSilentPeriods') return 'runtimeSettings.help.alerts.cellSilentPeriods'
    if (field.key === 'certExpiryWarnDays') return 'runtimeSettings.help.alerts.certExpiry'
  }
  if (active.value === 'retention')
    return field.key.endsWith('Days') || field.key.endsWith('Hours')
      ? 'runtimeSettings.help.retention.time'
      : 'runtimeSettings.help.retention.count'
  if (active.value === 'sessions') return `runtimeSettings.help.sessions.${field.key}`
  return ''
}
function fieldHelp(field: Field): string {
  const key = fieldHelpKey(field)
  return key ? tr(key, '') : ''
}
function fieldRange(field: Field): string {
  if (field.kind !== 'number' || field.min === undefined || field.max === undefined) return ''
  const unit = fieldUnit(field)
  return t('runtimeSettings.range', {
    min: field.min,
    max: field.max,
    unit: unit ? ` ${unit}` : '',
  })
}
const settingInputId = (field: Field) => `runtime-setting-${active.value}-${field.key}`

const metricRows = computed<MetricRow[] | null>(() => {
  if (active.value !== 'metrics' || !selected.value) return null
  const rows = new Map<string, MetricRow>()
  for (const f of selected.value.fields) {
    const match = f.key.match(/^(.+)_(rawHours|fiveMinDays|hourDays)$/)
    if (!match) return null
    const bucket = match[1]!
    const row = rows.get(bucket) ?? { bucket, cells: {} }
    row.cells[match[2] as MetricTier] = f
    rows.set(bucket, row)
  }
  return [...rows.values()]
})
const metricBucketLabel = (bucket: string) => tr(`runtimeSettings.metricBucket.${bucket}`, bucket)

/** Outgoing-mail fields that belong to one sending method. */
const MAIL_PROVIDER_FIELDS: Record<string, readonly string[]> = {
  smtp: ['host', 'port', 'user', 'pass', 'secure', 'requireTls'],
  cloudflare: ['accountId', 'apiToken'],
}
/** The active group's fields, without those of the mail methods not chosen. */
const visibleFields = computed(() => {
  const fields = selected.value?.fields ?? []
  if (active.value !== 'smtp') return fields
  const provider = String(draft.value.provider ?? 'smtp')
  const hidden = new Set(
    Object.entries(MAIL_PROVIDER_FIELDS).flatMap(([id, keys]) => (id === provider ? [] : keys))
  )
  return fields.filter((f) => !hidden.has(f.key))
})

const changes = computed(() => {
  const result: Record<string, Value> = {}
  for (const f of visibleFields.value) {
    const value = draft.value[f.key]
    if (f.kind === 'password' && clearing.value) result[f.key] = ''
    else if (value !== undefined && value !== (f.value ?? '')) result[f.key] = value
  }
  return result
})
const dirty = computed(() => Object.keys(changes.value).length > 0)
useDirtyGuard(dirty, { contextSensitive: false })

const tabId = (id: string) => `runtime-settings-tab-${id}`
const panelId = 'runtime-settings-panel'
/** Switching groups would drop unsaved edits: other tabs wait for save or discard. */
const tabItems = computed<TabListItem[]>(() =>
  groups.value.map((g) => {
    const locked = g.id !== active.value && (dirty.value || action.pending.value)
    return {
      id: g.id,
      label: groupTitle(g),
      disabled: locked,
      title: locked && dirty.value ? t('runtimeSettings.saveOrDiscard') : undefined,
    }
  })
)

const path = '/api/v1/system/settings'
async function load() {
  const result = await action.run(() => consoleApi<{ groups: Group[] }>(path))
  if (result && admin.value) {
    groups.value = result.groups
    select(active.value || result.groups[0]?.id || '')
  }
}
watch(
  admin,
  (enabled) => {
    if (enabled) void load()
    else {
      groups.value = []
      select('')
    }
  },
  { immediate: true }
)
async function save() {
  const group = selected.value
  if (!group || !dirty.value || action.pending.value) return
  if (retentionChange.value && !confirmRetention.value) return
  const body = { group: group.id, revision: group.revision, changes: changes.value }
  const result = await action.run(
    () => consoleApi<{ groups: Group[] }>(path, { method: 'PUT', body }),
    { success: t('runtimeSettings.saved') }
  )
  if (result && admin.value) {
    groups.value = result.groups
    select(group.id)
  }
}
</script>

<template>
  <section v-if="admin" class="card pnl runtime-settings" data-runtime-settings>
    <header class="pnl-h">
      <div class="pnl-hd">
        <h2 class="pnl-t">{{ t('runtimeSettings.title') }}</h2>
        <p class="pnl-sub">{{ t('runtimeSettings.subtitle') }}</p>
      </div>
    </header>
    <UiTabList
      v-if="groups.length"
      :model-value="active"
      :items="tabItems"
      :label="t('runtimeSettings.groupAria')"
      id-prefix="runtime-settings-tab"
      :panel-id="panelId"
      @update:model-value="select"
    />
    <UiSkeleton v-if="!selected && !action.error.value" :lines="4" />
    <UiErrorState
      v-if="action.error.value"
      :error="action.errorDetail?.value ?? action.error.value"
      :retry="load"
      :retry-label="t('runtimeSettings.reload')"
    />
    <form
      v-if="selected"
      :id="panelId"
      role="tabpanel"
      :aria-labelledby="tabId(active)"
      class="rs-panel"
      @submit.prevent="save"
    >
      <p v-if="groupHelp" class="rs-intro">{{ groupHelp }}</p>
      <fieldset :disabled="action.pending.value">
        <legend class="sr-only">{{ groupTitle(selected) }}</legend>
        <div v-if="metricRows" class="rs-metrics">
          <table class="tbl">
            <thead>
              <tr>
                <th scope="col">{{ t('runtimeSettings.metrics.bucket') }}</th>
                <th v-for="tier in METRIC_TIERS" :key="tier" scope="col">
                  {{ t(`runtimeSettings.metrics.${tier}`) }}
                </th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="row in metricRows" :key="row.bucket">
                <th scope="row">{{ metricBucketLabel(row.bucket) }}</th>
                <td v-for="tier in METRIC_TIERS" :key="tier">
                  <input
                    v-if="row.cells[tier]"
                    :id="settingInputId(row.cells[tier]!)"
                    v-model.number="draft[row.cells[tier]!.key]"
                    class="inp"
                    type="number"
                    required
                    :min="row.cells[tier]!.min"
                    :max="row.cells[tier]!.max"
                    :step="row.cells[tier]!.step"
                    :aria-label="`${metricBucketLabel(row.bucket)} · ${t(`runtimeSettings.metrics.${tier}`)}`"
                  />
                </td>
              </tr>
            </tbody>
          </table>
        </div>
        <template v-else>
          <UiField
            v-for="f in visibleFields"
            :key="active + f.key"
            layout="row"
            :label="fieldLabel(f)"
            :data-setting="f.key"
          >
            <template v-if="fieldHelp(f) || fieldRange(f)" #hint>
              <span v-if="fieldHelp(f)">{{ fieldHelp(f) }}</span>
              <span v-if="fieldRange(f)" class="rs-range">{{ fieldRange(f) }}</span>
            </template>
            <UiToggle
              v-if="f.kind === 'checkbox'"
              :id="settingInputId(f)"
              :model-value="draft[f.key] === true"
              @update:model-value="draft[f.key] = $event"
            />
            <select v-else-if="f.kind === 'select'" :id="settingInputId(f)" v-model="draft[f.key]">
              <option v-for="option in f.options" :key="option" :value="option">
                {{ optionLabel(f, option) }}
              </option>
            </select>
            <div v-else-if="f.kind === 'number'" class="rs-number">
              <input
                :id="settingInputId(f)"
                v-model.number="draft[f.key]"
                type="number"
                required
                :min="f.min"
                :max="f.max"
                :step="f.step"
              />
              <span v-if="fieldUnit(f)" class="rs-unit" aria-hidden="true">{{ fieldUnit(f) }}</span>
            </div>
            <input
              v-else
              :id="settingInputId(f)"
              v-model="draft[f.key]"
              :type="f.kind"
              :disabled="f.kind === 'password' && clearing"
              :placeholder="f.configured ? t('runtimeSettings.savedPasswordPlaceholder') : ''"
              :autocomplete="f.kind === 'password' ? 'new-password' : 'off'"
            />
            <label v-if="f.kind === 'password' && f.configured" class="chk rs-clear">
              <input v-model="clearing" type="checkbox" />
              {{ t('runtimeSettings.clearSavedPassword') }}
            </label>
          </UiField>
        </template>
      </fieldset>
      <UiFormActions v-if="dirty" sticky>
        <template #start>
          <label v-if="retentionChange" class="chk rs-confirm">
            <input v-model="confirmRetention" type="checkbox" required />
            {{ t('runtimeSettings.retentionWarning') }}
          </label>
          <span v-else role="status">{{ t('runtimeSettings.unsaved') }}</span>
        </template>
        <UiButton
          type="button"
          variant="secondary"
          size="sm"
          :disabled="action.pending.value"
          @click="select(active)"
          >{{ t('runtimeSettings.discard') }}</UiButton
        >
        <UiButton type="submit" variant="primary" size="sm" :disabled="action.pending.value">{{
          t('runtimeSettings.save')
        }}</UiButton>
      </UiFormActions>
    </form>
  </section>
</template>
<style scoped>
.rs-panel {
  display: flex;
  flex-direction: column;
  gap: 4px;
}
.rs-intro {
  margin: 0 0 4px;
  max-width: 760px;
  color: var(--t3);
  font-size: 12.5px;
  line-height: 1.5;
}
fieldset {
  border: 0;
  padding: 0;
  margin: 0;
  min-width: 0;
}
.rs-range {
  color: var(--t4);
}
.rs-number {
  position: relative;
  width: 100%;
  display: flex;
  align-items: center;
}
.rs-number input {
  width: 100%;
}
.rs-number:has(.rs-unit) input {
  padding-right: 52px;
}
.rs-unit {
  position: absolute;
  right: 10px;
  color: var(--t3);
  font-size: 12px;
  pointer-events: none;
}
.rs-clear {
  font-size: 12.5px;
}
.rs-metrics {
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.rs-metrics .tbl th[scope='row'] {
  font-weight: 500;
  color: var(--t1);
  white-space: nowrap;
}
.rs-metrics .tbl td .inp {
  width: 100%;
  min-width: 96px;
  max-width: 180px;
}
.rs-confirm {
  font-size: 12.5px;
}
</style>
