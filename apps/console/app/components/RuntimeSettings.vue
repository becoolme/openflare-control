<script setup lang="ts">
import { useI18n } from '~/composables/useI18n'
import { useDirtyGuard } from '~/composables/useDirtyGuard'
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

const fieldUnit = (field: Field) => settingFieldUnit(t, field)
const fieldLabel = (field: Field) => settingFieldLabel(t, active.value, field)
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
  if (active.value === 'metrics') return 'runtimeSettings.help.metrics.retention'
  if (active.value === 'sessions') return `runtimeSettings.help.sessions.${field.key}`
  return ''
}
function fieldHelp(field: Field): string {
  const key = fieldHelpKey(field)
  if (!key) return ''
  const message = t(key)
  return message === key ? '' : message
}
function fieldRange(field: Field): string {
  if (field.kind !== 'number' || field.min === undefined || field.max === undefined) return ''
  const unit = fieldUnit(field)
  return t('runtimeSettings.range', {
    min: field.min,
    max: field.max,
    unit: unit && unit !== RATIO_UNIT ? ` ${unit}` : '',
  })
}
const settingInputId = (field: Field) => `runtime-setting-${active.value}-${field.key}`
const settingHelpId = (field: Field) => `${settingInputId(field)}-help`
const settingDescribedBy = (field: Field) =>
  fieldHelp(field) || fieldRange(field) ? settingHelpId(field) : undefined
const changes = computed(() => {
  const result: Record<string, Value> = {}
  for (const f of selected.value?.fields ?? []) {
    const value = draft.value[f.key]
    if (f.kind === 'password' && clearing.value) result[f.key] = ''
    else if (value !== undefined && value !== (f.value ?? '')) result[f.key] = value
  }
  return result
})
const dirty = computed(() => Object.keys(changes.value).length > 0)
useDirtyGuard(dirty, { contextSensitive: false })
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
  <section v-if="admin" class="card runtime-settings">
    <div class="ch-h"
      ><span class="t">{{ t('runtimeSettings.title') }}</span>
      <select
        v-if="selected"
        class="inp"
        :aria-label="t('runtimeSettings.groupAria')"
        :value="active"
        :disabled="action.pending.value || dirty"
        :title="dirty ? t('runtimeSettings.saveOrDiscard') : undefined"
        @change="select(($event.target as HTMLSelectElement).value)"
      >
        <option v-for="g in groups" :key="g.id" :value="g.id">{{ settingGroupTitle(t, g) }}</option>
      </select>
      <span v-if="dirty" class="muted" role="status">{{ t('runtimeSettings.saveOrDiscard') }}</span>
    </div>
    <UiSkeleton v-if="!selected && !action.error.value" :lines="4" />
    <UiErrorState
      v-if="action.error.value"
      :error="action.errorDetail?.value ?? action.error.value"
      :retry="load"
      :retry-label="t('runtimeSettings.reload')"
    />
    <form v-if="selected" @submit.prevent="save">
      <fieldset :disabled="action.pending.value">
        <div v-for="f in selected.fields" :key="active + f.key" class="setting-field">
          <label :for="settingInputId(f)">
            <span
              >{{ fieldLabel(f)
              }}<span v-if="fieldUnit(f)" class="setting-unit">{{ fieldUnit(f) }}</span></span
            >
            <select
              v-if="f.kind === 'select'"
              :id="settingInputId(f)"
              v-model="draft[f.key]"
              class="inp"
              :aria-describedby="settingDescribedBy(f)"
              ><option v-for="option in f.options" :key="option" :value="option">{{
                settingOptionLabel(t, option)
              }}</option></select
            >
            <input
              v-else-if="f.kind === 'checkbox'"
              :id="settingInputId(f)"
              v-model="draft[f.key]"
              type="checkbox"
              :aria-describedby="settingDescribedBy(f)"
            />
            <input
              v-else-if="f.kind === 'number'"
              :id="settingInputId(f)"
              v-model.number="draft[f.key]"
              class="inp"
              type="number"
              required
              :min="f.min"
              :max="f.max"
              :step="f.step"
              :aria-describedby="settingDescribedBy(f)"
            />
            <input
              v-else
              :id="settingInputId(f)"
              v-model="draft[f.key]"
              class="inp"
              :type="f.kind"
              :disabled="f.kind === 'password' && clearing"
              :placeholder="f.configured ? t('runtimeSettings.savedPasswordPlaceholder') : ''"
              :autocomplete="f.kind === 'password' ? 'new-password' : 'off'"
              :aria-describedby="settingDescribedBy(f)"
            />
          </label>
          <p v-if="fieldHelp(f) || fieldRange(f)" :id="settingHelpId(f)" class="setting-help">
            <span v-if="fieldHelp(f)">{{ fieldHelp(f) }}</span>
            <span v-if="fieldRange(f)" class="mono">{{ fieldRange(f) }}</span>
          </p>
        </div>
        <label v-if="selected.fields.some((f) => f.kind === 'password' && f.configured)"
          >{{ t('runtimeSettings.clearSavedPassword') }}<input v-model="clearing" type="checkbox"
        /></label>
      </fieldset>
      <div v-if="dirty" class="actions">
        <label v-if="retentionChange"
          ><input v-model="confirmRetention" type="checkbox" required />
          {{ t('runtimeSettings.retentionWarning') }}</label
        >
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
      </div>
    </form>
  </section>
</template>
<style scoped>
.runtime-settings {
  padding: 16px;
}
.ch-h,
.actions,
label {
  display: flex;
  align-items: center;
  gap: 10px;
  justify-content: space-between;
}
.ch-h select {
  width: auto;
}
fieldset {
  border: 0;
  padding: 0;
  margin: 16px 0 0;
  display: grid;
  gap: 12px 24px;
  grid-template-columns: repeat(auto-fit, minmax(min(100%, 320px), 1fr));
}
label {
  font-size: 13px;
}
label .inp {
  width: 48%;
  min-width: 0;
}
.setting-field {
  min-width: 0;
}
.setting-unit {
  margin-left: 6px;
  color: var(--t3);
  font-size: 11.5px;
}
.setting-help {
  display: flex;
  flex-direction: column;
  gap: 2px;
  margin: 4px 0 0;
  color: var(--t3);
  font-size: 12px;
  line-height: 1.4;
}
.actions {
  margin-top: 16px;
  justify-content: flex-end;
  flex-wrap: wrap;
}
</style>
