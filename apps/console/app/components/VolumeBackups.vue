<script setup lang="ts">
import { nextTick, useTemplateRef } from 'vue'
import { useVisiblePolling } from '~/composables/useVisiblePolling'
import { useDirtyGuard } from '~/composables/useDirtyGuard'
import { sameVersionValue } from '~/utils/versionDiff'
import { formatBytes } from '~/utils/format'
import type { VolumeRestore } from '~/types/generated/plane-openapi.v1'
import { useI18n } from '~/composables/useI18n'
import {
  backupFailure,
  backupStatusTone,
  policyFormFrom,
  policyPayload,
  policySummary,
  restorableBackup,
  restoreApplyCommand,
  restoreCommand,
  restoreEvidence,
  unavailableReason,
  type BackupableVolume,
  type PolicyFieldErrorKey,
  type PolicyForm,
  type VolumeBackup,
  type VolumeBackupReadiness,
} from '~/utils/volumeBackups'

const fmtUsed = (v: BackupableVolume) => (v.usedBytes == null ? '—' : formatBytes(v.usedBytes))

/**
 * Backups → Apps: container volume backups. Cells archive the volume
 * (tar → zstd → age) and upload straight to the S3 destination; this page
 * manages per-volume policies, manual runs and the backup history.
 */
const action = useAction()
const { t } = useI18n()
const { copy } = useCopy()
const { data, pending, error, refresh } = useLazyAsyncData('volume-backups', () =>
  consoleApi<{ volumes: BackupableVolume[]; readiness: VolumeBackupReadiness }>(
    '/api/v1/backups/volumes'
  )
)
const volumes = computed(() => data.value?.volumes ?? [])
const readiness = computed(() => data.value?.readiness ?? null)
const ready = computed(
  () => !!readiness.value && readiness.value.encryption && readiness.value.destinations.length > 0
)

// Running backups update in place without a manual refresh. Polling pauses
// while the tab is hidden and refreshes once when it becomes visible again.
const backupsActive = computed(() => volumes.value.some((v) => v.active))
useVisiblePolling(() => void refresh(), 5000, backupsActive)

const selectable = (v: BackupableVolume) => !v.deleted
const selected = ref<string[]>([])
const selectableIds = computed(() => volumes.value.filter(selectable).map((v) => v.volumeId))
const allSelected = computed(
  () =>
    selectableIds.value.length > 0 && selectableIds.value.every((id) => selected.value.includes(id))
)
function toggle(id: string, on: boolean) {
  selected.value = on
    ? [...new Set([...selected.value, id])]
    : selected.value.filter((x) => x !== id)
}
function toggleAll(on: boolean) {
  selected.value = on ? [...selectableIds.value] : []
}
watch(volumes, (list) => {
  const live = new Set(list.filter(selectable).map((v) => v.volumeId))
  selected.value = selected.value.filter((id) => live.has(id))
})

const fmtDate = (iso: string | null | undefined) => (iso ? new Date(iso).toLocaleString() : '—')
const fmtBytes = (n: number | null | undefined) => {
  if (n == null) return '—'
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(0)} KiB`
  if (n < 1024 ** 3) return `${(n / 1024 / 1024).toFixed(1)} MiB`
  return `${(n / 1024 ** 3).toFixed(2)} GiB`
}

// ---- batch policy dialog ----
const policyOpen = ref(false)
const policyFormEl = useTemplateRef<HTMLFormElement>('policyFormEl')
const form = reactive<PolicyForm>(policyFormFrom([]))
const policyBaseline = ref<PolicyForm>(policyFormFrom([]))
const policyDirty = computed(
  () => policyOpen.value && !sameVersionValue(form, policyBaseline.value)
)
useDirtyGuard(policyDirty, { contextSensitive: false })
const policyErrors = ref<string[]>([])
const policyFieldErrors = reactive<Record<PolicyFieldErrorKey, string>>({
  intervalHours: '',
  dailyAtUtc: '',
  retentionCount: '',
  retentionDays: '',
  beforeDeployMode: '',
})
function clearPolicyFieldErrors() {
  for (const key of Object.keys(policyFieldErrors) as PolicyFieldErrorKey[])
    policyFieldErrors[key] = ''
}
function clearCadenceErrors() {
  policyFieldErrors.intervalHours = ''
  policyFieldErrors.dailyAtUtc = ''
}
async function focusFirstInvalidPolicyField() {
  await nextTick()
  policyFormEl.value?.querySelector<HTMLElement>('[aria-invalid="true"]')?.focus()
}
const selectedVolumes = computed(() =>
  volumes.value.filter((v) => selected.value.includes(v.volumeId))
)
const confirmRemovePolicy = ref(false)
function openPolicy() {
  confirmRemovePolicy.value = false
  Object.assign(form, policyFormFrom(selectedVolumes.value))
  policyBaseline.value = JSON.parse(JSON.stringify(form)) as PolicyForm
  policyErrors.value = []
  clearPolicyFieldErrors()
  policyOpen.value = true
}
function closePolicy() {
  if (action.pending.value) return
  confirmRemovePolicy.value = false
  policyOpen.value = false
}
async function savePolicy() {
  const res = policyPayload(form, [...selected.value])
  clearPolicyFieldErrors()
  Object.assign(policyFieldErrors, res.fieldErrors)
  const attached = new Set(Object.values(res.fieldErrors))
  policyErrors.value = res.errors.filter((error) => !attached.has(error))
  if (!res.body) {
    await focusFirstInvalidPolicyField()
    return
  }
  const body = res.body
  const done = await action.run(
    () =>
      consoleApi('/api/v1/backups/volumes/policies', { method: 'PUT', body: JSON.stringify(body) }),
    {
      success: `backup policy saved for ${selected.value.length} volume${selected.value.length === 1 ? '' : 's'}`,
    }
  )
  if (done === undefined) {
    policyErrors.value = [action.error.value ?? 'Save failed']
    return
  }
  policyOpen.value = false
  await refresh()
}
async function removePolicy() {
  confirmRemovePolicy.value = false
  const ids = [...selected.value]
  const done = await action.run(
    () =>
      consoleApi('/api/v1/backups/volumes/policies', {
        method: 'DELETE',
        body: JSON.stringify({ volumeIds: ids }),
      }),
    { success: 'backup policy removed — existing backups are kept' }
  )
  if (done === undefined) {
    policyErrors.value = [action.error.value ?? 'Remove failed']
    return
  }
  policyOpen.value = false
  await refresh()
}

// ---- run now ----
const runError = ref<string | null>(null)
async function runNow(v: BackupableVolume) {
  runError.value = null
  const done = await action.run(
    () =>
      consoleApi(`/api/v1/backups/volumes/${encodeURIComponent(v.volumeId)}/run`, {
        method: 'POST',
        body: JSON.stringify({}),
      }),
    { success: `backup of ${v.containerName}/${v.name} started` }
  )
  if (done === undefined) runError.value = action.error.value
  await refresh()
}

// ---- history ----
type HistoryFilter = 'all' | 'recoverable' | 'protected'
const historyFor = shallowRef<BackupableVolume | null>(null)
const history = ref<VolumeBackup[] | null>(null)
const historyError = ref<string | null>(null)
const historyNextCursor = ref<string | null>(null)
const historyFilter = ref<HistoryFilter>('all')
const historyLoadingMore = ref(false)
let historySeq = 0
function closeHistory() {
  if (action.pending.value) return
  ++historySeq
  historyFor.value = null
}
function historyRequestCurrent(volumeId: string, seq: number) {
  return seq === historySeq && historyFor.value?.volumeId === volumeId
}
function historyPath(volumeId: string, cursor?: string) {
  const query = new URLSearchParams()
  if (historyFilter.value !== 'all') query.set('filter', historyFilter.value)
  if (cursor) query.set('cursor', cursor)
  const suffix = query.toString()
  return `/api/v1/backups/volumes/${encodeURIComponent(volumeId)}/history${suffix ? `?${suffix}` : ''}`
}
async function fetchHistory(volumeId: string, seq: number, cursor?: string) {
  const append = cursor !== undefined
  if (append) historyLoadingMore.value = true
  try {
    const res = await consoleApi<{ backups: VolumeBackup[]; nextCursor?: string | null }>(
      historyPath(volumeId, cursor)
    )
    if (!historyRequestCurrent(volumeId, seq)) return
    if (append) {
      const loaded = history.value ?? []
      const seen = new Set(loaded.map((entry) => entry.id))
      history.value = [...loaded, ...res.backups.filter((entry) => !seen.has(entry.id))]
    } else {
      history.value = res.backups
    }
    historyNextCursor.value = res.nextCursor ?? null
  } catch (e) {
    if (historyRequestCurrent(volumeId, seq))
      historyError.value = e instanceof Error ? e.message : String(e)
  } finally {
    if (historyRequestCurrent(volumeId, seq)) historyLoadingMore.value = false
  }
}
function reloadHistory() {
  const v = historyFor.value
  if (!v) return
  const seq = ++historySeq
  history.value = null
  historyError.value = null
  historyNextCursor.value = null
  historyLoadingMore.value = false
  protectError.value = null
  void fetchHistory(v.volumeId, seq)
}
function changeHistoryFilter(value: unknown) {
  const next: HistoryFilter = value === 'recoverable' || value === 'protected' ? value : 'all'
  if (next === historyFilter.value) return
  historyFilter.value = next
  reloadHistory()
}
function loadMoreHistory() {
  const v = historyFor.value
  const cursor = historyNextCursor.value
  if (!v || !cursor || historyLoadingMore.value) return
  historyError.value = null
  void fetchHistory(v.volumeId, historySeq, cursor)
}
function openHistory(v: BackupableVolume) {
  const volumeId = v.volumeId
  const seq = ++historySeq
  historyFor.value = v
  history.value = null
  historyError.value = null
  historyNextCursor.value = null
  historyFilter.value = 'all'
  historyLoadingMore.value = false
  protectError.value = null
  void fetchHistory(volumeId, seq)
}

// ---- protection ----
const protectError = ref<string | null>(null)
async function toggleProtected(b: VolumeBackup) {
  protectError.value = null
  const v = historyFor.value
  if (!v) return
  const done = await action.run(
    () =>
      consoleApi<{ backup: VolumeBackup }>(
        `/api/v1/backups/volumes/${encodeURIComponent(v.volumeId)}/backups/${encodeURIComponent(b.id)}/protection`,
        { method: 'PUT', body: JSON.stringify({ protected: !b.protected }) }
      ),
    { success: b.protected ? 'backup unprotected' : 'backup protected from retention' }
  )
  if (done === undefined) {
    protectError.value = action.error.value
    return
  }
  const item = history.value?.find((entry) => entry.id === b.id)
  if (item) Object.assign(item, done.backup)
  await refresh()
}

// ---- cell-executed staged restore ----
const RESTORE_RESUMABLE_STATUSES = new Set<VolumeRestore['status']>([
  'PREPARE_PENDING',
  'PREPARING',
  'READY',
  'APPLY_PENDING',
  'APPLYING',
])
const RESTORE_POLL_STATUSES = new Set<VolumeRestore['status']>([
  'PREPARE_PENDING',
  'PREPARING',
  'APPLY_PENDING',
  'APPLYING',
])
const restoreBackup = shallowRef<VolumeBackup | null>(null)
const restore = ref<VolumeRestore | null>(null)
const restoreLoading = ref(false)
const restoreError = ref<string | null>(null)
const restoreRecipient = ref('')
const applyStageInput = ref('')
let restoreSeq = 0
let restoreFetchSeq = 0

const restoreVolumePath = (volumeId: string) =>
  `/api/v1/backups/volumes/${encodeURIComponent(volumeId)}`
const restoreErrorMessage = (e: unknown) => (e instanceof Error ? e.message : String(e))
const restoreStageMatches = computed(
  () => !!restore.value?.stageId && applyStageInput.value.trim() === restore.value.stageId
)
const restoreForOtherBackup = computed(
  () =>
    !!restore.value &&
    !!restoreBackup.value &&
    restore.value.backupId !== restoreBackup.value.id &&
    RESTORE_RESUMABLE_STATUSES.has(restore.value.status)
)
const restorePolling = computed(
  () => !!restore.value && RESTORE_POLL_STATUSES.has(restore.value.status)
)
useVisiblePolling(() => void refreshRestore(), 1500, restorePolling)

function closeRestore() {
  if (action.pending.value) return
  ++restoreSeq
  ++restoreFetchSeq
  restoreBackup.value = null
  restore.value = null
  restoreLoading.value = false
  restoreError.value = null
  restoreRecipient.value = ''
  applyStageInput.value = ''
}

function resetRestoreForm() {
  restore.value = null
  restoreError.value = null
  restoreRecipient.value = ''
  applyStageInput.value = ''
}

async function openRestore(b: VolumeBackup) {
  const seq = ++restoreSeq
  restoreBackup.value = b
  resetRestoreForm()
  restoreLoading.value = true
  try {
    const res = await consoleApi<{ restores: VolumeRestore[] }>(
      `${restoreVolumePath(b.volumeId)}/restores`
    )
    if (seq !== restoreSeq || restoreBackup.value?.id !== b.id) return
    const swapRestores = res.restores.filter((entry) => entry.applyMode === 'swap-existing')
    restore.value =
      swapRestores.find((entry) => RESTORE_RESUMABLE_STATUSES.has(entry.status)) ??
      swapRestores.find((entry) => entry.backupId === b.id) ??
      null
  } catch (e) {
    if (seq === restoreSeq && restoreBackup.value?.id === b.id)
      restoreError.value = restoreErrorMessage(e)
  } finally {
    if (seq === restoreSeq) restoreLoading.value = false
  }
}

async function refreshRestore() {
  const backup = restoreBackup.value
  const current = restore.value
  if (!backup || !current) return
  const seq = restoreSeq
  const fetchSeq = ++restoreFetchSeq
  try {
    const res = await consoleApi<{ restore: VolumeRestore }>(
      `${restoreVolumePath(backup.volumeId)}/restores/${encodeURIComponent(current.id)}`
    )
    if (fetchSeq === restoreFetchSeq && seq === restoreSeq && restore.value?.id === current.id) {
      restore.value = res.restore
      restoreError.value = null
    }
  } catch (e) {
    if (fetchSeq === restoreFetchSeq && seq === restoreSeq && restore.value?.id === current.id)
      restoreError.value = restoreErrorMessage(e)
  }
}

async function prepareRestore() {
  const backup = restoreBackup.value
  if (!backup || action.pending.value) return
  restoreError.value = null
  const done = await action.run(
    () =>
      consoleApi<{ restore: VolumeRestore }>(
        `${restoreVolumePath(backup.volumeId)}/backups/${encodeURIComponent(backup.id)}/restore`,
        {
          method: 'POST',
          body: JSON.stringify({ recipientPublicKey: restoreRecipient.value.trim() }),
        }
      ),
    { success: t('volumeRestore.prepareStarted') }
  )
  if (done === undefined) {
    restoreError.value = action.error.value
    return
  }
  restore.value = done.restore
  applyStageInput.value = ''
  void refreshRestore()
}

async function applyRestore() {
  const backup = restoreBackup.value
  const current = restore.value
  if (!backup || !current?.stageId || !restoreStageMatches.value || action.pending.value) return
  restoreError.value = null
  const done = await action.run(
    () =>
      consoleApi<{ restore: VolumeRestore }>(
        `${restoreVolumePath(backup.volumeId)}/restores/${encodeURIComponent(current.id)}/apply`,
        {
          method: 'POST',
          body: JSON.stringify({ confirm: true, stageId: current.stageId }),
        }
      ),
    { success: t('volumeRestore.applyStarted') }
  )
  if (done === undefined) {
    restoreError.value = action.error.value
    return
  }
  restore.value = done.restore
  applyStageInput.value = ''
  void refreshRestore()
}
</script>

<template>
  <UiBanner
    v-if="readiness && !readiness.encryption"
    tone="err"
    icon="lock"
    data-not-ready="encryption"
  >
    Volume backups are off: no age recipients are configured. Set
    <span class="mono">OPENFLARE_BACKUP_AGE_RECIPIENTS</span> to your public key (<span class="mono"
      >age1…</span
    >) and restart the plane — cells encrypt every archive to it, and the private key stays offline.
  </UiBanner>
  <UiBanner
    v-if="readiness && readiness.destinations.length === 0"
    tone="warn"
    icon="warn"
    data-not-ready="destination"
  >
    Volume backups need an S3 destination — cells upload archives straight to it. Add one under
    <NuxtLink :to="{ query: { tab: 'destinations' } }">Destinations</NuxtLink>.
  </UiBanner>
  <UiBanner v-if="runError" tone="err" icon="warn">{{ runError }}</UiBanner>

  <section class="card" style="padding: 0">
    <div class="vb-head">
      <div>
        <span class="sec-t" style="font-size: 14px">Container volumes</span>
        <span class="muted" style="font-size: 12px; margin-left: 8px"
          >archived on the cell (tar → zstd → age) and uploaded to S3</span
        >
      </div>
      <UiButton
        variant="primary"
        size="sm"
        :disabled="selected.length === 0 || !ready"
        :title="ready ? undefined : 'Configure encryption and an S3 destination first'"
        @click="openPolicy"
        >Set backup policy{{ selected.length ? ` (${selected.length})` : '' }}</UiButton
      >
    </div>
    <div style="overflow-x: auto">
      <table class="tbl vb-tbl">
        <thead>
          <tr>
            <th style="width: 32px">
              <input
                type="checkbox"
                aria-label="Select all volumes"
                :checked="allSelected"
                :disabled="selectableIds.length === 0"
                @change="toggleAll(($event.target as HTMLInputElement).checked)"
              />
            </th>
            <th>Team</th><th>Container</th><th>Volume</th><th>Mount path</th
            ><th title="Allocated quota">Capacity</th
            ><th title="On-disk usage last reported by the cell">Used</th><th>Cell</th
            ><th>Capability</th><th>Policy</th><th>Last backup</th
            ><th style="text-align: right"></th>
          </tr>
        </thead>
        <tbody>
          <UiSkeletonRows v-if="pending && !data" :cols="11" />
          <tr v-else-if="error">
            <td colspan="12" style="padding: 18px; color: var(--err)"
              ><span role="alert">{{ error.message }}</span
              ><UiButton
                variant="secondary"
                size="sm"
                style="margin-left: 10px"
                :disabled="pending"
                @click="refresh()"
                >Retry</UiButton
              ></td
            >
          </tr>
          <tr v-else-if="volumes.length === 0">
            <td colspan="12" class="muted" style="padding: 18px">
              No container volumes. Volumes are declared when a container is created.
            </td>
          </tr>
          <tr v-for="v in volumes" v-else :key="v.volumeId" :data-volume="v.volumeId">
            <td>
              <input
                type="checkbox"
                :aria-label="`Select ${v.containerName}/${v.name}`"
                :checked="selected.includes(v.volumeId)"
                :disabled="!selectable(v)"
                @change="toggle(v.volumeId, ($event.target as HTMLInputElement).checked)"
              />
            </td>
            <td class="sm mono">{{ v.teamId }}</td>
            <td
              ><span class="nm">{{ v.containerName }}</span></td
            >
            <td class="mono">
              {{ v.name }}
              <span v-if="v.deleted" class="st err vb-deleted" style="font-size: 11.5px"
                ><i></i>Volume deleted</span
              >
            </td>
            <td class="sm mono">{{ v.mountPath ?? '—' }}</td>
            <td class="num" :title="v.sizeGb ? `${v.sizeGb} GB allocated` : undefined">{{
              v.sizeGb ? `${v.sizeGb} GB` : '—'
            }}</td>
            <td
              class="num"
              data-used
              :title="
                v.usedBytesAt
                  ? `Reported ${new Date(v.usedBytesAt).toLocaleString()}`
                  : 'Not reported yet'
              "
            >
              {{ fmtUsed(v) }}
            </td>
            <td class="sm mono">{{ v.cellId }}</td>
            <td class="sm">
              <span v-if="v.capability" style="color: var(--ok)">supported</span>
              <span
                v-else
                class="muted"
                title="The cell has not enabled volume backups (cell-init sets [standalone] volume_backup = true)"
                >unsupported</span
              >
            </td>
            <td class="sm" data-policy>{{ policySummary(v.policy) }}</td>
            <td class="sm" data-last>
              <template v-if="v.lastBackup">
                <span
                  class="st"
                  :class="backupStatusTone(v.lastBackup.status)"
                  style="font-size: 12px"
                  ><i></i>{{ v.lastBackup.status.toLowerCase() }}</span
                >
                <div class="muted">{{
                  fmtDate(v.lastBackup.finishedAt ?? v.lastBackup.createdAt)
                }}</div>
                <div v-if="v.lastBackup.bytes != null" class="muted" data-last-bytes>
                  archive <UiNum :value="v.lastBackup.bytes" kind="bytes" />
                </div>
                <div
                  v-if="backupFailure(v.lastBackup)"
                  class="vb-err"
                  :title="v.lastBackup.error ?? ''"
                >
                  <span v-if="v.lastBackup.errorCode" class="mono">{{
                    v.lastBackup.errorCode
                  }}</span>
                  {{ backupFailure(v.lastBackup)!.message }}
                </div>
              </template>
              <span v-else class="muted">never</span>
            </td>
            <td style="text-align: right; white-space: nowrap">
              <UiButton
                size="sm"
                :disabled="!!unavailableReason(v, readiness) || v.active || action.pending.value"
                :title="
                  unavailableReason(v, readiness) ??
                  (v.active ? 'A backup is running' : 'Back up now')
                "
                @click="runNow(v)"
                >{{ v.active ? 'Running…' : 'Run now' }}</UiButton
              >
              <UiButton size="sm" variant="secondary" @click="openHistory(v)">History</UiButton>
            </td>
          </tr>
        </tbody>
      </table>
    </div>
  </section>

  <UiDialog
    :open="policyOpen"
    label="Set backup policy"
    width="min(560px, 100%)"
    :static="action.pending.value"
    @close="closePolicy"
  >
    <template #title
      >Backup policy · {{ selected.length }} volume{{ selected.length === 1 ? '' : 's' }}</template
    >
    <form
      ref="policyFormEl"
      class="dlg-body"
      data-policy-form
      novalidate
      @submit.prevent="savePolicy"
    >
      <label class="chk-inline">
        <input v-model="form.enabled" type="checkbox" aria-label="Scheduled backups enabled" />
        <span>Scheduled backups enabled</span>
      </label>
      <div class="dlg-row">
        <label class="dlg-field"
          >Schedule
          <UiSelect
            v-model="form.cadence"
            aria-label="Schedule kind"
            @update:model-value="clearCadenceErrors"
          >
            <option value="interval">Every N hours</option>
            <option value="daily">Daily at (UTC)</option>
          </UiSelect>
        </label>
        <label v-if="form.cadence === 'interval'" class="dlg-field"
          >Hours
          <input
            v-model.number="form.intervalHours"
            class="inp mono"
            type="number"
            min="1"
            max="720"
            aria-label="Interval hours"
            :aria-invalid="!!policyFieldErrors.intervalHours"
            :aria-describedby="
              policyFieldErrors.intervalHours ? 'volume-policy-interval-error' : undefined
            "
            @input="policyFieldErrors.intervalHours = ''"
          />
          <span
            v-if="policyFieldErrors.intervalHours"
            id="volume-policy-interval-error"
            class="vb-field-error"
            role="alert"
            >{{ policyFieldErrors.intervalHours }}</span
          >
        </label>
        <label v-else class="dlg-field"
          >Hour (UTC)
          <input
            v-model.number="form.dailyAtUtc"
            class="inp mono"
            type="number"
            min="0"
            max="23"
            aria-label="Daily hour UTC"
            :aria-invalid="!!policyFieldErrors.dailyAtUtc"
            :aria-describedby="
              policyFieldErrors.dailyAtUtc ? 'volume-policy-daily-error' : undefined
            "
            @input="policyFieldErrors.dailyAtUtc = ''"
          />
          <span
            v-if="policyFieldErrors.dailyAtUtc"
            id="volume-policy-daily-error"
            class="vb-field-error"
            role="alert"
            >{{ policyFieldErrors.dailyAtUtc }}</span
          >
        </label>
      </div>
      <label class="chk-inline">
        <input
          v-model="form.stopContainer"
          type="checkbox"
          aria-label="Stop the container during backup"
        />
        <span>Stop the container during the backup</span>
      </label>
      <p class="dlg-hint" style="margin: 0">
        A running database writes while its files are copied, so the archive may not be consistent.
        Stopping gives a clean copy at the cost of a short outage — on by default for Postgres and
        Redis. Leave it off for files that are only appended or rarely change.
      </p>
      <label class="chk-inline">
        <input v-model="form.beforeDeploy" type="checkbox" aria-label="Back up before deploys" />
        <span>Back up before a deploy and make the deploy wait for it</span>
      </label>
      <label v-if="form.beforeDeploy" class="dlg-field">
        When
        <UiSelect
          v-model="form.beforeDeployMode"
          aria-label="Pre-deploy backup mode"
          :aria-invalid="!!policyFieldErrors.beforeDeployMode"
          :aria-describedby="
            policyFieldErrors.beforeDeployMode ? 'volume-policy-deploy-mode-error' : undefined
          "
          @update:model-value="policyFieldErrors.beforeDeployMode = ''"
        >
          <option value="always">Every deploy</option>
          <option value="image-major">Only when the image major version changes</option>
        </UiSelect>
        <span
          v-if="policyFieldErrors.beforeDeployMode"
          id="volume-policy-deploy-mode-error"
          class="vb-field-error"
          role="alert"
          >{{ policyFieldErrors.beforeDeployMode }}</span
        >
      </label>
      <p class="dlg-hint" style="margin: 0">
        A failed or timed-out pre-deploy backup blocks the deploy instead of starting it on an
        unprotected volume. The deploy history records the backups it waited for.
      </p>
      <div class="dlg-row">
        <label class="dlg-field"
          >Keep at most (backups)
          <input
            v-model.number="form.retentionCount"
            class="inp mono"
            type="number"
            min="1"
            max="1000"
            aria-label="Keep count"
            :aria-invalid="!!policyFieldErrors.retentionCount"
            :aria-describedby="
              policyFieldErrors.retentionCount ? 'volume-policy-retention-count-error' : undefined
            "
            @input="policyFieldErrors.retentionCount = ''"
          />
          <span
            v-if="policyFieldErrors.retentionCount"
            id="volume-policy-retention-count-error"
            class="vb-field-error"
            role="alert"
            >{{ policyFieldErrors.retentionCount }}</span
          >
        </label>
        <label class="dlg-field"
          >Keep for (days, 0 = no limit)
          <input
            v-model.number="form.retentionDays"
            class="inp mono"
            type="number"
            min="0"
            max="3650"
            aria-label="Keep days"
            :aria-invalid="!!policyFieldErrors.retentionDays"
            :aria-describedby="
              policyFieldErrors.retentionDays ? 'volume-policy-retention-days-error' : undefined
            "
            @input="policyFieldErrors.retentionDays = ''"
          />
          <span
            v-if="policyFieldErrors.retentionDays"
            id="volume-policy-retention-days-error"
            class="vb-field-error"
            role="alert"
            >{{ policyFieldErrors.retentionDays }}</span
          >
        </label>
      </div>
      <p class="dlg-hint" style="margin: 0">
        Either rule deletes old archives; the newest successful backup is always kept. Manual
        backups of a volume without a policy are never pruned automatically.
      </p>
      <label class="dlg-field"
        >Destination
        <UiSelect v-model="form.destinationId" aria-label="Destination">
          <option value="">First enabled destination</option>
          <option v-for="d in readiness?.destinations ?? []" :key="d.id" :value="d.id">{{
            d.name
          }}</option>
        </UiSelect>
      </label>
      <ul v-if="policyErrors.length" role="alert" class="vb-errors">
        <li v-for="e in policyErrors" :key="e">{{ e }}</li>
      </ul>
      <div
        v-if="confirmRemovePolicy"
        class="pnl-note"
        role="alertdialog"
        aria-label="Confirm remove backup policy"
      >
        Remove the backup policy from {{ selected.length }} volume{{
          selected.length === 1 ? '' : 's'
        }}? Scheduled backups stop for them; existing backups are kept.
        <UiButton
          size="sm"
          type="button"
          class="danger"
          :disabled="action.pending.value"
          @click="removePolicy"
          >Confirm remove policy</UiButton
        >
        <UiButton
          size="sm"
          variant="secondary"
          type="button"
          :disabled="action.pending.value"
          @click="confirmRemovePolicy = false"
          >Cancel</UiButton
        >
      </div>
      <div class="dlg-acts">
        <UiButton
          v-if="selectedVolumes.some((v) => v.policy) && !confirmRemovePolicy"
          type="button"
          class="danger"
          style="margin-right: auto"
          :disabled="action.pending.value"
          @click="confirmRemovePolicy = true"
          >Remove policy</UiButton
        >
        <UiButton
          variant="secondary"
          type="button"
          :disabled="action.pending.value"
          @click="closePolicy"
          >Cancel</UiButton
        >
        <UiButton variant="primary" type="submit" :disabled="action.pending.value">Save</UiButton>
      </div>
    </form>
  </UiDialog>

  <UiDialog
    :open="historyFor"
    label="Backup history"
    width="min(820px, 100%)"
    :static="action.pending.value"
    @close="closeHistory"
  >
    <template #title>History · {{ historyFor?.containerName }}/{{ historyFor?.name }}</template>
    <div class="dlg-body vb-history" data-history>
      <div class="vb-history-bar">
        <label class="vb-history-filter"
          >Show
          <UiSelect
            :model-value="historyFilter"
            aria-label="Filter backup history"
            @update:model-value="changeHistoryFilter"
          >
            <option value="all">All attempts</option>
            <option value="recoverable">Recoverable only</option>
            <option value="protected">Protected only</option>
          </UiSelect>
        </label>
      </div>
      <p v-if="historyError" role="alert" style="color: var(--err); margin: 0">{{
        historyError
      }}</p>
      <p v-if="protectError" role="alert" style="color: var(--err); margin: 0">{{
        protectError
      }}</p>
      <p v-if="!history && !historyError" class="muted" style="margin: 0">Loading…</p>
      <p v-else-if="history && history.length === 0" class="muted" style="margin: 0">{{
        historyFilter === 'all' ? 'No backups yet.' : 'No backups match this filter.'
      }}</p>
      <div v-for="b in history ?? []" :key="b.id" class="vb-entry" :data-backup="b.id">
        <div class="vb-entry-h">
          <span class="st" :class="backupStatusTone(b.status)" style="font-size: 12.5px"
            ><i></i>{{ b.status.toLowerCase() }}</span
          >
          <span class="sm">{{ fmtDate(b.createdAt) }}</span>
          <span class="sm muted">{{ b.kind }}</span>
          <span class="sm mono">{{ fmtBytes(b.bytes) }}</span>
          <span v-if="b.stoppedContainer" class="sm muted">container stopped</span>
          <span v-if="b.protected" class="st ok" style="font-size: 12px" data-protected
            ><i></i>protected</span
          >
          <span v-if="b.deletedAt" class="sm muted">pruned {{ fmtDate(b.deletedAt) }}</span>
        </div>
        <div v-if="backupFailure(b)" class="vb-err">
          <span v-if="b.errorCode" class="mono">{{ b.errorCode }}</span>
          {{ backupFailure(b)!.message }}
        </div>
        <dl v-if="b.objectKey || b.sha256 || b.protectedBy" class="vb-kv">
          <template v-if="b.objectKey"
            ><dt>S3 key</dt><dd class="mono">{{ b.objectKey }}</dd></template
          >
          <template v-if="b.sha256"
            ><dt>sha256</dt><dd class="mono">{{ b.sha256 }}</dd></template
          >
          <template v-if="b.protectedBy"
            ><dt>protected by</dt><dd class="mono">{{ b.protectedBy }}</dd></template
          >
        </dl>
        <div v-if="b.status === 'DONE' && !b.deletedAt" class="vb-protect">
          <UiButton
            v-if="restorableBackup(b)"
            size="sm"
            variant="primary"
            type="button"
            :disabled="action.pending.value"
            :data-restore-open="b.id"
            @click="openRestore(b)"
            >{{ t('volumeRestore.open') }}</UiButton
          >
          <UiButton
            size="sm"
            variant="secondary"
            type="button"
            :disabled="action.pending.value"
            @click="toggleProtected(b)"
            >{{ b.protected ? 'Unprotect' : 'Protect from retention' }}</UiButton
          >
        </div>
        <div v-if="restoreCommand(b)" class="vb-restore">
          <strong class="sm">1. Prepare (safe: writes only a staging volume)</strong>
          <pre class="mono">{{ restoreCommand(b) }}</pre>
          <UiButton size="sm" variant="secondary" type="button" @click="copy(restoreCommand(b)!)"
            ><UiIcon name="copy" :size="12" />Copy prepare command</UiButton
          >
          <strong class="sm" style="margin-top: 8px"
            >2. Apply (stop the container first; explicit confirmation)</strong
          >
          <pre class="mono">{{ restoreApplyCommand(b) }}</pre>
          <UiButton
            size="sm"
            variant="secondary"
            type="button"
            @click="copy(restoreApplyCommand(b))"
            ><UiIcon name="copy" :size="12" />Copy apply command</UiButton
          >
        </div>
      </div>
      <div v-if="history && historyNextCursor" class="vb-history-pager">
        <UiButton
          size="sm"
          variant="secondary"
          type="button"
          :disabled="historyLoadingMore"
          @click="loadMoreHistory"
          >{{ historyLoadingMore ? 'Loading older backups…' : 'Load older backups' }}</UiButton
        >
      </div>
      <p
        v-if="history && history.some((b) => restoreCommand(b))"
        class="dlg-hint"
        style="margin: 0"
      >
        Offline/disaster-recovery fallback: run both commands on the cell host that owns the volume.
        Prepare leaves the live volume untouched; apply requires the container to be stopped, keeps
        the old volume as an automatic pre-restore backup, and rolls back if the swap fails. Each
        loaded page carries its own download links, which expire after an hour; reload or reopen
        this history for fresh ones.
      </p>
    </div>
  </UiDialog>

  <UiDialog
    :open="restoreBackup"
    width="min(620px, 100%)"
    :static="action.pending.value"
    @close="closeRestore"
  >
    <template #title>{{
      t('volumeRestore.title', {
        container: restoreBackup?.containerName ?? '',
        volume: restoreBackup?.volumeName ?? '',
      })
    }}</template>
    <div class="vb-restore-dialog" data-restore-dialog>
      <p v-if="restoreLoading" class="dlg-body muted" style="margin: 0; padding-bottom: 18px">{{
        t('common.loading')
      }}</p>
      <p
        v-if="restoreError"
        class="dlg-body"
        role="alert"
        data-restore-error
        style="color: var(--err); font-size: 12.5px; margin: 0"
        >{{ restoreError }}</p
      >

      <template v-if="!restoreLoading && restore">
        <div class="dlg-body">
          <div class="vb-restore-status" :data-restore-status="restore.status">
            <span class="st" :class="backupStatusTone(restore.status)" style="font-size: 12.5px"
              ><i></i>{{ restore.status.toLowerCase().replaceAll('_', ' ') }}</span
            >
            <span class="sm mono muted">{{ restore.id }}</span>
            <span class="sm muted"
              >{{ t('volumeRestore.backup') }}
              <span class="mono">{{ restore.backupId }}</span></span
            >
            <span class="sm muted"
              >{{ t('common.cell') }} <span class="mono">{{ restore.targetCellId }}</span></span
            >
          </div>
          <p v-if="restoreForOtherBackup" class="dlg-hint" data-restore-other-backup>
            {{ t('volumeRestore.otherBackup', { backup: restore.backupId }) }}
          </p>
        </div>

        <template v-if="restore.status === 'READY'">
          <div class="dlg-body">
            <dl class="vb-kv" data-restore-evidence>
              <template v-if="restore.stageId"
                ><dt>{{ t('volumeRestore.stageId') }}</dt
                ><dd class="mono" data-restore-stage-id>{{ restore.stageId }}</dd></template
              >
              <template v-if="restoreEvidence(restore.prepareResult).fileCount != null"
                ><dt>{{ t('volumeRestore.files') }}</dt
                ><dd data-restore-prepare-file-count>{{
                  restoreEvidence(restore.prepareResult).fileCount
                }}</dd></template
              >
              <template v-if="restoreEvidence(restore.prepareResult).bytes != null"
                ><dt>{{ t('volumeRestore.bytes') }}</dt
                ><dd
                  ><UiNum
                    :value="restoreEvidence(restore.prepareResult).bytes!"
                    kind="bytes"
                    data-restore-prepare-bytes /></dd
              ></template>
            </dl>
            <p class="muted" style="font-size: 13px; margin: 0" data-restore-ready-copy>
              {{ t('volumeRestore.readyCopy') }}
            </p>
          </div>
          <form class="dlg-body" data-restore-apply-form @submit.prevent="applyRestore">
            <label class="dlg-field"
              >{{ t('volumeRestore.confirmStage') }}
              <input
                v-model="applyStageInput"
                class="inp mono"
                type="text"
                autocomplete="off"
                spellcheck="false"
                required
                autofocus
                data-restore-stage-input
              />
            </label>
            <div class="dlg-acts">
              <UiButton
                variant="secondary"
                type="button"
                :disabled="action.pending.value"
                @click="closeRestore"
                >{{ t('common.cancel') }}</UiButton
              >
              <UiButton
                variant="primary"
                type="submit"
                :disabled="action.pending.value || !restoreStageMatches"
                data-restore-apply-submit
                >{{ t('volumeRestore.apply') }}</UiButton
              >
            </div>
          </form>
        </template>

        <p
          v-else-if="restore.status === 'PREPARE_PENDING' || restore.status === 'PREPARING'"
          class="dlg-body muted"
          style="margin: 0; padding-bottom: 18px"
          data-restore-progress
          >{{ t('volumeRestore.preparing') }}</p
        >
        <p
          v-else-if="restore.status === 'APPLY_PENDING' || restore.status === 'APPLYING'"
          class="dlg-body muted"
          style="margin: 0; padding-bottom: 18px"
          data-restore-progress
          >{{ t('volumeRestore.applying') }}</p
        >

        <div v-else-if="restore.status === 'DONE'" class="dlg-body">
          <p style="margin: 0" data-restore-done
            ><strong>{{ t('volumeRestore.done') }}</strong></p
          >
          <dl class="vb-kv" data-restore-apply-evidence>
            <template v-if="restoreEvidence(restore.applyResult).fileCount != null"
              ><dt>{{ t('volumeRestore.files') }}</dt
              ><dd data-restore-file-count>{{
                restoreEvidence(restore.applyResult).fileCount
              }}</dd></template
            >
            <template v-if="restoreEvidence(restore.applyResult).bytes != null"
              ><dt>{{ t('volumeRestore.bytes') }}</dt
              ><dd
                ><UiNum
                  :value="restoreEvidence(restore.applyResult).bytes!"
                  kind="bytes"
                  data-restore-bytes /></dd
            ></template>
            <template v-if="restoreEvidence(restore.applyResult).preRestoreVolume"
              ><dt>{{ t('volumeRestore.preRestoreVolume') }}</dt
              ><dd class="mono" data-restore-prerestore-volume>{{
                restoreEvidence(restore.applyResult).preRestoreVolume
              }}</dd></template
            >
          </dl>
          <div class="dlg-acts">
            <UiButton variant="secondary" type="button" @click="resetRestoreForm">{{
              t('volumeRestore.prepareAnother')
            }}</UiButton>
            <UiButton variant="primary" type="button" @click="closeRestore">{{
              t('common.close')
            }}</UiButton>
          </div>
        </div>

        <div v-else class="dlg-body">
          <p style="margin: 0; color: var(--err)" data-restore-failed>{{
            restore.error ?? t('volumeRestore.endedWithoutResult')
          }}</p>
          <div class="dlg-acts">
            <UiButton variant="secondary" type="button" @click="resetRestoreForm">{{
              t('volumeRestore.prepareAnother')
            }}</UiButton>
            <UiButton variant="primary" type="button" @click="closeRestore">{{
              t('common.close')
            }}</UiButton>
          </div>
        </div>
      </template>

      <form
        v-if="!restoreLoading && !restore"
        class="dlg-body"
        data-restore-prepare-form
        @submit.prevent="prepareRestore"
      >
        <p class="muted" style="font-size: 13px; margin: 0">
          {{ t('volumeRestore.prepareIntro') }}
        </p>
        <label class="dlg-field"
          >{{ t('volumeRestore.recipientKey') }}
          <input
            v-model="restoreRecipient"
            class="inp mono"
            type="text"
            autocomplete="off"
            spellcheck="false"
            required
            autofocus
            data-restore-recipient
          />
        </label>
        <p class="dlg-hint" style="margin: 0">{{ t('volumeRestore.recipientHint') }}</p>
        <div class="dlg-acts">
          <UiButton
            variant="secondary"
            type="button"
            :disabled="action.pending.value"
            @click="closeRestore"
            >{{ t('common.cancel') }}</UiButton
          >
          <UiButton
            variant="primary"
            type="submit"
            :disabled="action.pending.value || !restoreRecipient.trim()"
            data-restore-prepare-submit
            >{{ t('volumeRestore.prepare') }}</UiButton
          >
        </div>
      </form>
    </div>
  </UiDialog>
</template>

<style scoped>
.vb-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 12px 16px;
  border-bottom: 1px solid var(--b1);
}
.vb-deleted {
  margin-left: 6px;
}
.vb-err {
  display: -webkit-box;
  -webkit-box-orient: vertical;
  -webkit-line-clamp: 3;
  overflow: hidden;
  color: var(--err);
  font-size: 12px;
  max-width: 280px;
  white-space: normal;
  overflow-wrap: anywhere;
}
.vb-errors {
  margin: 0;
  padding-left: 18px;
  color: var(--err);
  font-size: 12.5px;
}
.vb-field-error {
  color: var(--err);
  font-size: 12px;
}
.vb-history {
  max-height: 70vh;
  overflow-y: auto;
}
.vb-history-bar {
  display: flex;
  align-items: center;
  justify-content: flex-end;
  gap: 10px;
}
.vb-history-filter {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  color: var(--t3);
  font-size: 12px;
}
.vb-history-pager {
  display: flex;
  justify-content: center;
  padding-top: 2px;
}
.vb-entry {
  border: 1px solid var(--b1);
  border-radius: 8px;
  padding: 10px 12px;
  display: grid;
  gap: 6px;
}
.vb-entry-h {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 10px;
}
.vb-kv {
  display: grid;
  grid-template-columns: auto 1fr;
  gap: 2px 10px;
  margin: 0;
  font-size: 12px;
}
.vb-kv dt {
  color: var(--t3);
}
.vb-kv dd {
  margin: 0;
  word-break: break-all;
}
.vb-restore-status {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px 10px;
}
.vb-restore pre {
  margin: 0 0 6px;
  padding: 8px 10px;
  background: var(--s2);
  border-radius: 6px;
  font-size: 11.5px;
  white-space: pre-wrap;
  word-break: break-all;
}
</style>
