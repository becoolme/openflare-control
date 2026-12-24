<script setup lang="ts">
import { formatDate } from '~/utils/format'
import { nextTick, useTemplateRef } from 'vue'
import { useDirtyGuard } from '~/composables/useDirtyGuard'
import { useI18n } from '~/composables/useI18n'
import {
  settingsPayload,
  type BackupSettings,
  type SettingsFieldErrorKey,
} from '~/utils/volumeBackups'

/**
 * System backup scope + schedule/retention settings (Backups → System).
 * Saved settings override backup-runner's env defaults
 * (BACKUP_SCHEDULE_HOURS / BACKUP_RETENTION_COUNT / BACKUP_RETENTION_DAYS);
 * a blank field keeps the env default.
 */
const action = useAction()
const { t, locale } = useI18n()
const { data, pending, error, refresh } = useLazyAsyncData('backup-settings', () =>
  consoleApi<{ settings: BackupSettings }>('/api/v1/backups/settings')
)
// A settings object in hand (even if a later refresh failed, which the
// error banner reports) is enough to save safely; no object at all is not.
const settingsLoaded = computed(() => !!data.value)
const form = reactive<{
  scheduleHours: number | string | null
  retentionCount: number | string | null
  retentionDays: number | string | null
}>({ scheduleHours: null, retentionCount: null, retentionDays: null })
const settingsBaseline = ref<{
  scheduleHours: number | string | null
  retentionCount: number | string | null
  retentionDays: number | string | null
}>({ scheduleHours: null, retentionCount: null, retentionDays: null })
const blankAsNull = (value: number | string | null) => (value === '' ? null : value)
const settingsDirty = computed(
  () =>
    blankAsNull(form.scheduleHours) !== blankAsNull(settingsBaseline.value.scheduleHours) ||
    blankAsNull(form.retentionCount) !== blankAsNull(settingsBaseline.value.retentionCount) ||
    blankAsNull(form.retentionDays) !== blankAsNull(settingsBaseline.value.retentionDays)
)
useDirtyGuard(settingsDirty, { contextSensitive: false })
function snapshotSettingsForm() {
  settingsBaseline.value = {
    scheduleHours: form.scheduleHours,
    retentionCount: form.retentionCount,
    retentionDays: form.retentionDays,
  }
}
watch(
  () => data.value?.settings,
  (s) => {
    if (!s) return
    form.scheduleHours = s.scheduleHours
    form.retentionCount = s.retentionCount
    form.retentionDays = s.retentionDays
    snapshotSettingsForm()
  },
  { immediate: true }
)
const settingsForm = useTemplateRef<HTMLFormElement>('settingsForm')
const errors = ref<string[]>([])
const fieldErrors = reactive<Record<SettingsFieldErrorKey, string>>({
  scheduleHours: '',
  retentionCount: '',
  retentionDays: '',
})
function clearFieldErrors() {
  for (const key of Object.keys(fieldErrors) as SettingsFieldErrorKey[]) fieldErrors[key] = ''
}
async function focusFirstInvalid() {
  await nextTick()
  settingsForm.value?.querySelector<HTMLElement>('[aria-invalid="true"]')?.focus()
}
async function save() {
  // Saving before the stored settings load (or after that load failed) would
  // send the blank fields as null and silently reset them to env defaults.
  if (!settingsLoaded.value || pending.value) return
  const res = settingsPayload(form, t)
  clearFieldErrors()
  Object.assign(fieldErrors, res.fieldErrors)
  const attached = new Set(Object.values(res.fieldErrors))
  errors.value = res.errors.filter((error) => !attached.has(error))
  if (!res.body) {
    await focusFirstInvalid()
    return
  }
  const body = res.body
  const done = await action.run(
    () => consoleApi('/api/v1/backups/settings', { method: 'PUT', body: JSON.stringify(body) }),
    { success: t('backupSettings.savedToast') }
  )
  if (done !== undefined) {
    snapshotSettingsForm()
    await refresh()
  } else if (action.error.value) errors.value = [action.error.value]
}
const fmtDate = (iso: string | null | undefined) => (iso ? formatDate(iso) : '—')
</script>

<template>
  <section class="card pnl" data-backup-scope>
    <header class="pnl-h">
      <div class="pnl-hd">
        <h2 class="pnl-t">{{ t('backupSettings.scopeTitle') }}</h2>
        <p class="pnl-sub">
          <I18nText keypath="backupSettings.scopeSubtitle">
            <template #restoreScript><span class="mono">scripts/restore.sh</span></template>
          </I18nText>
        </p>
      </div>
    </header>
    <div class="scope">
      <div>
        <div class="scope-t" style="color: var(--ok)">{{ t('backupSettings.included') }}</div>
        <ul>
          <li>{{ t('backupSettings.includedDatabase') }}</li>
          <li>{{ t('backupSettings.includedBundles') }}</li>
          <li>
            <I18nText keypath="backupSettings.includedInstaller">
              <template #envFile><span class="mono">.env</span></template>
            </I18nText>
          </li>
        </ul>
      </div>
      <div>
        <div class="scope-t muted">{{ t('backupSettings.notIncluded') }}</div>
        <ul class="muted">
          <li>{{ t('backupSettings.excludedCellData') }}</li>
          <li>
            <I18nText keypath="backupSettings.excludedVolumes">
              <template #appsLink>
                <NuxtLink :to="{ query: { tab: 'apps' } }">{{ t('backups.tab.apps') }}</NuxtLink>
              </template>
            </I18nText>
          </li>
          <li>{{ t('backupSettings.excludedImages') }}</li>
        </ul>
      </div>
    </div>
  </section>

  <section class="card pnl" data-backup-settings>
    <header class="pnl-h">
      <div class="pnl-hd">
        <h2 class="pnl-t">{{ t('backupSettings.title') }}</h2>
        <p class="pnl-sub">{{ t('backupSettings.subtitle') }}</p>
      </div>
    </header>
    <UiSkeleton v-if="pending && !data" :lines="4" :label="t('backupSettings.loading')" />
    <p v-else-if="error" class="pnl-note" role="alert" style="color: var(--err)">
      {{ t('backupSettings.loadFailed', { error: error.message }) }}
      <UiButton size="sm" @click="refresh()">{{ t('common.retry') }}</UiButton>
    </p>
    <form
      v-if="data"
      ref="settingsForm"
      class="pnl-form pnl-grid"
      novalidate
      @submit.prevent="save"
    >
      <label class="control-field"
        >{{ t('backupSettings.scheduleHours') }}
        <input
          v-model.number="form.scheduleHours"
          class="inp mono"
          type="number"
          min="0"
          max="720"
          :placeholder="t('backupSettings.placeholderDefault')"
          :aria-label="t('backupSettings.scheduleHoursAria')"
          :aria-invalid="!!fieldErrors.scheduleHours"
          :aria-describedby="fieldErrors.scheduleHours ? 'backup-schedule-hours-error' : undefined"
          @input="fieldErrors.scheduleHours = ''"
        />
        <span
          v-if="fieldErrors.scheduleHours"
          id="backup-schedule-hours-error"
          class="backup-field-error"
          role="alert"
          >{{ fieldErrors.scheduleHours }}</span
        >
      </label>
      <label class="control-field"
        >{{ t('backupSettings.retentionCount') }}
        <input
          v-model.number="form.retentionCount"
          class="inp mono"
          type="number"
          min="1"
          max="1000"
          :placeholder="t('backupSettings.placeholderDefault')"
          :aria-label="t('backupSettings.retentionCountAria')"
          :aria-invalid="!!fieldErrors.retentionCount"
          :aria-describedby="
            fieldErrors.retentionCount ? 'backup-retention-count-error' : undefined
          "
          @input="fieldErrors.retentionCount = ''"
        />
        <span
          v-if="fieldErrors.retentionCount"
          id="backup-retention-count-error"
          class="backup-field-error"
          role="alert"
          >{{ fieldErrors.retentionCount }}</span
        >
      </label>
      <label class="control-field"
        >{{ t('backupSettings.retentionDays') }}
        <input
          v-model.number="form.retentionDays"
          class="inp mono"
          type="number"
          min="0"
          max="3650"
          :placeholder="t('backupSettings.placeholderDefault')"
          :aria-label="t('backupSettings.retentionDaysAria')"
          :aria-invalid="!!fieldErrors.retentionDays"
          :aria-describedby="fieldErrors.retentionDays ? 'backup-retention-days-error' : undefined"
          @input="fieldErrors.retentionDays = ''"
        />
        <span
          v-if="fieldErrors.retentionDays"
          id="backup-retention-days-error"
          class="backup-field-error"
          role="alert"
          >{{ fieldErrors.retentionDays }}</span
        >
      </label>
      <div class="pnl-form-acts span-all">
        <span v-if="errors.length" role="alert">{{ errors.join(' ') }}</span>
        <span v-else-if="data?.settings.updatedAt" class="muted sm">{{
          t('backupSettings.savedAt', { date: fmtDate(data.settings.updatedAt) })
        }}</span>
        <UiButton
          variant="primary"
          size="sm"
          type="submit"
          :disabled="action.pending.value || pending || !settingsLoaded"
          >{{ t('backupSettings.save') }}</UiButton
        >
      </div>
    </form>
  </section>
</template>

<style scoped>
.scope {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(260px, 1fr));
  gap: 16px;
  padding: 4px 18px 16px;
  font-size: 13px;
}
.scope ul {
  margin: 6px 0 0;
  padding-left: 18px;
  display: grid;
  gap: 4px;
}
.scope-t {
  font-weight: 600;
  font-size: 12.5px;
}
.backup-field-error {
  color: var(--err);
  font-size: 12px;
}
</style>
