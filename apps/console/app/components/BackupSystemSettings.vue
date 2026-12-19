<script setup lang="ts">
import { nextTick, useTemplateRef } from 'vue'
import { useDirtyGuard } from '~/composables/useDirtyGuard'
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
  const res = settingsPayload(form)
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
    { success: 'backup settings saved — backup-runner applies them within a minute' }
  )
  if (done !== undefined) {
    snapshotSettingsForm()
    await refresh()
  } else if (action.error.value) errors.value = [action.error.value]
}
</script>

<template>
  <section class="card pnl" data-backup-scope>
    <header class="pnl-h">
      <div class="pnl-hd">
        <h2 class="pnl-t">What a system backup contains</h2>
        <p class="pnl-sub">
          Enough to rebuild the control plane on a new host with
          <span class="mono">scripts/restore.sh</span>.
        </p>
      </div>
    </header>
    <div class="scope">
      <div>
        <div class="scope-t" style="color: var(--ok)">Included</div>
        <ul>
          <li
            >Control-plane Postgres database — teams, workers, routes, containers, encrypted
            secrets</li
          >
          <li>Worker bundle and static asset stores</li>
          <li
            >Installer state — <span class="mono">.env</span>, generated secrets, rendered
            configs</li
          >
        </ul>
      </div>
      <div>
        <div class="scope-t muted">Not included</div>
        <ul class="muted">
          <li>Cell-local data — KV, D1, R2 objects, queue messages</li>
          <li>
            Container volumes — back them up per volume in the
            <NuxtLink :to="{ query: { tab: 'apps' } }">Apps</NuxtLink> tab
          </li>
          <li>Container images, logs and metrics history</li>
        </ul>
      </div>
    </div>
  </section>

  <section class="card pnl" data-backup-settings>
    <header class="pnl-h">
      <div class="pnl-hd">
        <h2 class="pnl-t">Schedule and retention</h2>
        <p class="pnl-sub">
          Either retention rule deletes a backup (locally and on offsite destinations); the newest
          successful backup is never deleted. Leave a field blank to use the installer default.
        </p>
      </div>
    </header>
    <UiSkeleton v-if="pending && !data" :lines="4" label="Loading backup settings…" />
    <p v-else-if="error" class="pnl-note" role="alert" style="color: var(--err)"
      >Backup settings could not be loaded: {{ error.message }}
      <UiButton size="sm" @click="refresh()">Retry</UiButton></p
    >
    <form
      v-if="data"
      ref="settingsForm"
      class="pnl-form pnl-grid"
      novalidate
      @submit.prevent="save"
    >
      <label class="control-field"
        >Back up every (hours, 0 = off)
        <input
          v-model.number="form.scheduleHours"
          class="inp mono"
          type="number"
          min="0"
          max="720"
          placeholder="default"
          aria-label="Schedule interval hours"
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
        >Keep at most (backups)
        <input
          v-model.number="form.retentionCount"
          class="inp mono"
          type="number"
          min="1"
          max="1000"
          placeholder="default"
          aria-label="Retention count"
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
        >Keep for (days, 0 = no limit)
        <input
          v-model.number="form.retentionDays"
          class="inp mono"
          type="number"
          min="0"
          max="3650"
          placeholder="default"
          aria-label="Retention days"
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
        <span v-else-if="data?.settings.updatedAt" class="muted sm"
          >saved {{ new Date(data.settings.updatedAt).toLocaleString() }}</span
        >
        <UiButton
          variant="primary"
          size="sm"
          type="submit"
          :disabled="action.pending.value || pending || !settingsLoaded"
          >Save settings</UiButton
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
