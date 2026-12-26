<script setup lang="ts">
import { formatBytes, formatDate, formatDuration } from '~/utils/format'
import { useI18n } from '~/composables/useI18n'
import { paramText } from '~/utils/routeParam'
import type { StandaloneVolume } from '~/utils/standaloneContainers'
import {
  backupStatusTone,
  policySummary,
  volumeBackupStatusLabel,
  type BackupableVolume,
} from '~/utils/volumeBackups'
definePageMeta({
  nav: 'Apps',
  crumbs: (r) => [
    { label: 'apps', to: '/apps' },
    {
      label: paramText(r.params.name),
      dynamic: true,
      to: `/apps/${encodeURIComponent(String(r.params.name))}?team=${encodeURIComponent(String(r.query.team ?? ''))}`,
    },
    { label: 'volumes' },
  ],
})
const route = useRoute()
const { t } = useI18n()
const action = useAction()
const name = computed(() => String((route.params as { name?: string }).name))
const cellSelection = useCellSelection()
const { apiPath, detail } = useStandaloneContainer(name)
const volumes = ref<StandaloneVolume[]>([])
const loaded = ref(false)
const loadError = ref<string | null>(null)
const loadedPath = ref('')
async function load() {
  const path = apiPath.value
  if (!path) return
  // A different app must not keep showing the previous app's volumes.
  if (path !== loadedPath.value) volumes.value = []
  loaded.value = false
  loadError.value = null
  try {
    const res = await consoleApi<{ volumes: StandaloneVolume[] }>(`${path}/volumes`)
    if (path === apiPath.value) volumes.value = res.volumes ?? []
  } catch (e) {
    if (path === apiPath.value) loadError.value = e instanceof Error ? e.message : String(e)
  } finally {
    if (path === apiPath.value) {
      loaded.value = true
      loadedPath.value = path
    }
  }
}
watch(apiPath, () => void load(), { immediate: true })
// Backup policy and last backup per volume (Backups → Apps). Best-effort:
// an API key without backups:read just hides the columns' data.
const backups = ref<Map<string, BackupableVolume>>(new Map())
const backupsLoaded = ref(false)
const backupsError = ref<string | null>(null)
const backupsPending = ref(false)
let backupsSeq = 0
const BACKUP_LOOKUP_BATCH_SIZE = 200
watch(
  volumes,
  async (list) => {
    const ids = [...new Set(list.flatMap((v) => (v.volumeId ? [v.volumeId] : [])))]
    if (ids.length === 0) return
    const seq = ++backupsSeq
    backupsLoaded.value = false
    backupsError.value = null
    backupsPending.value = true
    try {
      // The global inventory is capped; ask for exactly the volumes this app
      // shows so a live volume beyond that cap still keeps its real state.
      // The endpoint accepts at most 200 ids per lookup, so batch larger apps.
      const batches = Array.from({ length: Math.ceil(ids.length / BACKUP_LOOKUP_BATCH_SIZE) }, (_, i) =>
        ids.slice(i * BACKUP_LOOKUP_BATCH_SIZE, (i + 1) * BACKUP_LOOKUP_BATCH_SIZE)
      )
      const responses = await Promise.all(
        batches.map((batch) =>
          consoleApi<{ volumes: BackupableVolume[] }>(
            `/api/v1/backups/volumes?volumeIds=${batch.map(encodeURIComponent).join(',')}`
          )
        )
      )
      if (seq !== backupsSeq) return
      backups.value = new Map(
        responses.flatMap((res) => res.volumes ?? []).map((b) => [b.volumeId, b])
      )
      backupsLoaded.value = true
    } catch (e) {
      if (seq !== backupsSeq) return
      backups.value = new Map()
      backupsLoaded.value = false
      backupsError.value = e instanceof Error ? e.message : String(e)
    } finally {
      if (seq === backupsSeq) backupsPending.value = false
    }
  },
  { immediate: true }
)
const backupOf = (v: StandaloneVolume) => (v.volumeId ? backups.value.get(v.volumeId) : undefined)
const fmtDate = (iso: string | null | undefined) =>
  iso ? formatDate(iso) : '—'

/* Lost-cell disaster restore. This page is deliberately the only place that
 * offers the action: it can show the exact per-volume backup evidence next to
 * the volume list, and nothing runs unless the operator submits the dialog. */
const activeCellInfo = computed(
  () =>
    (cellSelection.cells?.value ?? []).find((cell) => cell.cellId === cellSelection.activeCell.value) ??
    null
)
const sourceIsLost = computed(() => activeCellInfo.value?.status === 'LOST')
const targetCells = computed(() =>
  (cellSelection.cells?.value ?? []).filter(
    (cell) => cell.cellId !== cellSelection.activeCell.value && cell.status === 'ACTIVE'
  )
)
const restoreEvidence = computed(() => {
  if (volumes.value.length === 0) return null
  const entries = volumes.value.map((volume) => {
    const backup = backupOf(volume)?.lastSuccessBackup ?? null
    const recoveryPoint = backup?.recoveryPoint ?? null
    return {
      volume,
      backup,
      backupAt: recoveryPoint,
      recoveryPoint,
      uncertain: backup?.recoveryPointUncertain === true,
      bound:
        !!volume.volumeId &&
        !!backup?.id &&
        !!backup?.sha256 &&
        recoveryPoint !== null,
    }
  })
  const times = entries
    .map((entry) => (entry.recoveryPoint ? new Date(entry.recoveryPoint).getTime() : Number.NaN))
    .filter((time) => Number.isFinite(time))
  const deploymentId = detail?.value?.container.activeDeploymentId ?? null
  const recoveryPoint =
    entries.length > 0 &&
    times.length === entries.length &&
    entries.every((entry) => entry.bound)
      ? new Date(Math.min(...times)).toISOString()
      : null
  return {
    entries,
    recoveryPoint,
    uncertain: entries.some((entry) => entry.uncertain),
    deploymentId,
    confirmable: recoveryPoint !== null && deploymentId !== null,
  }
})
const restoreDialog = ref(false)
const restoreTargetCell = ref('')
const restoreConfirm = ref('')
const restoreError = ref<string | null>(null)
function backupAge(iso: string) {
  return formatDuration(Math.max(0, Date.now() - new Date(iso).getTime()))
}
function openRestoreElsewhere() {
  restoreTargetCell.value = targetCells.value[0]?.cellId ?? ''
  restoreConfirm.value = ''
  restoreError.value = null
  restoreDialog.value = true
}
function closeRestoreElsewhere() {
  if (!action.pending.value) restoreDialog.value = false
}
const canSubmitRestore = computed(
  () =>
    restoreEvidence.value?.confirmable === true &&
    restoreEvidence.value?.recoveryPoint != null &&
    restoreTargetCell.value.length > 0 &&
    restoreConfirm.value === restoreEvidence.value.recoveryPoint
)
async function submitRestoreElsewhere() {
  const path = apiPath.value
  const evidence = restoreEvidence.value
  const recoveryPoint = evidence?.recoveryPoint
  if (!path || !evidence?.confirmable || !recoveryPoint || !canSubmitRestore.value) return
  const deploymentId = evidence.deploymentId
  if (!deploymentId) return
  const backups = evidence.entries.map((entry) => ({
    volumeId: entry.volume!.volumeId!,
    backupId: entry.backup!.id,
    sha256: entry.backup!.sha256!,
  }))
  restoreError.value = null
  const done = await action.run(
    () =>
      consoleApi(`${path}/restore-elsewhere`, {
        method: 'POST',
        body: JSON.stringify({
          targetCellId: restoreTargetCell.value,
          deploymentId,
          confirmDataLossSince: recoveryPoint,
          backups,
        }),
      }),
    { success: t('appVolumes.lostRestore.toast', { name: name.value }) }
  )
  if (done !== undefined) {
    restoreDialog.value = false
    await load()
  } else {
    restoreError.value = action.error.value
  }
}
</script>

<template>
  <section class="card" style="padding: 0">
    <div style="padding: 12px 16px; border-bottom: 1px solid var(--b1)">
      <span class="sec-t" style="font-size: 14px">{{ t('appVolumes.title') }}</span
      ><span class="muted" style="font-size: 12px; margin-left: 8px">{{
        t('appVolumes.retainedHint')
      }}</span
      ><span class="muted" style="font-size: 12px; margin-left: 8px">{{
        t('appVolumes.readOnlyHint')
      }}</span
      ><NuxtLink to="/backups?tab=apps" class="sm" style="float: right" data-backups-link>{{
        t('appVolumes.manageBackups')
      }}</NuxtLink>
    </div>
    <div
      v-if="sourceIsLost && loaded && volumes.length > 0"
      data-lost-restore
      style="padding: 12px 16px; border-bottom: 1px solid var(--b1); display: flex; flex-direction: column; gap: 10px"
    >
      <div>
        <h2 style="margin: 0; font-size: 15px; font-weight: 600">{{ t('appVolumes.lostRestore.title') }}</h2>
        <p class="muted" style="margin: 4px 0 0; font-size: 13px; max-width: 760px">
          {{ t('appVolumes.lostRestore.body') }}
        </p>
      </div>
      <UiSkeleton v-if="backupsPending && !backupsLoaded" :lines="2" :label="t('appVolumes.lostRestore.loading')" />
      <p v-else-if="backupsError" class="muted" role="alert" style="margin: 0; font-size: 13px">
        {{ t('appVolumes.lostRestore.backupsUnavailable', { error: backupsError }) }}
      </p>
      <template v-else-if="restoreEvidence">
        <ul style="margin: 0; padding-left: 18px; font-size: 13px">
          <li v-for="entry in restoreEvidence.entries" :key="entry.volume.volumeId ?? entry.volume.name">
            <span class="mono">{{ entry.volume.name }}</span>
            <span v-if="entry.backupAt">
              —
              {{
                t('appVolumes.lostRestore.backupAge', {
                  time: fmtDate(entry.backupAt),
                  age: backupAge(entry.backupAt),
                })
              }}</span
            >
            <span v-else style="color: var(--err)"> — {{ t('appVolumes.lostRestore.noBackup') }}</span>
            <span v-if="entry.uncertain" class="muted" data-restore-entry-uncertain>
              — {{ t('appVolumes.lostRestore.uncertain') }}</span
            >
          </li>
        </ul>
        <p v-if="restoreEvidence.recoveryPoint" style="margin: 0; font-size: 13px">
          {{ t('appVolumes.lostRestore.recoveryPoint') }}
          <time class="mono" data-restore-recovery-point>{{ restoreEvidence.recoveryPoint }}</time>
        </p>
        <p v-else style="margin: 0; font-size: 13px; color: var(--err)" data-restore-unavailable>
          {{ t('appVolumes.lostRestore.unavailable') }}
        </p>
        <p
          v-if="restoreEvidence.recoveryPoint && restoreEvidence.uncertain"
          class="muted"
          data-restore-uncertain-note
          style="margin: 0; font-size: 12.5px"
        >
          {{ t('appVolumes.lostRestore.uncertainNote') }}
        </p>
        <div>
          <UiButton
            variant="danger"
            size="sm"
            data-restore-elsewhere-open
            :disabled="!restoreEvidence.confirmable"
            @click="openRestoreElsewhere"
            >{{ t('appVolumes.lostRestore.open') }}</UiButton
          >
        </div>
      </template>
    </div>
    <p
      v-if="loadError"
      role="alert"
      style="color: var(--err); font-size: 13px; padding: 12px 16px; margin: 0"
    >
      {{ loadError }}
      <UiButton
        variant="secondary"
        size="sm"
        style="margin-left: 10px"
        :disabled="!loaded"
        @click="load()"
        >{{ t('common.retry') }}</UiButton
      >
    </p>
    <table class="tbl">
      <thead>
        <tr>
          <th>{{ t('appVolumes.col.name') }}</th>
          <th>{{ t('appVolumes.col.mountPath') }}</th>
          <th>{{ t('appVolumes.col.size') }}</th>
          <th>{{ t('appVolumes.col.used') }}</th>
          <th>{{ t('appVolumes.col.mode') }}</th>
          <th>{{ t('appVolumes.col.backupPolicy') }}</th>
          <th>{{ t('appVolumes.col.lastBackup') }}</th>
        </tr>
      </thead>
      <tbody>
        <tr v-if="!loaded && !loadError">
          <td colspan="7" class="muted" style="padding: 14px 16px">
            <UiSkeleton :lines="1" :label="t('appVolumes.loading')" />
          </td>
        </tr>
        <tr v-else-if="loaded && !volumes.length && !loadError">
          <td colspan="7" class="muted" style="padding: 14px 16px">{{ t('appVolumes.empty') }}</td>
        </tr>
        <tr v-for="v in volumes" :key="v.volumeId ?? v.name" :data-volume="v.name">
          <td class="mono">{{ v.name }}</td>
          <td class="mono">{{ v.mountPath }}</td>
          <td class="num">{{ t('appVolumes.sizeGb', { size: v.sizeGb }) }}</td>
          <td class="num">{{ formatBytes(v.usedBytes) }}</td>
          <td>{{ v.readOnly ? t('appVolumes.mode.readOnly') : t('appVolumes.mode.readWrite') }}</td>
          <td class="sm" data-backup-policy :title="backupsError ?? undefined">
            <UiSkeleton v-if="backupsPending && v.volumeId && !backupOf(v)" width="90px" />
            <template v-else>{{
              backupOf(v)
                ? policySummary(backupOf(v)!.policy, t)
                : backupsLoaded
                  ? '—'
                  : t('appVolumes.unavailable')
            }}</template>
          </td>
          <td class="sm" data-backup-last>
            <template v-if="backupOf(v)?.lastBackup">
              <span
                class="st"
                :class="backupStatusTone(backupOf(v)!.lastBackup!.status)"
                style="font-size: 12px"
                ><i></i>{{ volumeBackupStatusLabel(backupOf(v)!.lastBackup!.status, t) }}</span
              >
              <span class="muted">
                {{ fmtDate(backupOf(v)!.lastBackup!.finishedAt ?? backupOf(v)!.lastBackup!.createdAt) }}</span
              >
              <div
                v-if="backupOf(v)!.lastBackup!.errorCode"
                class="mono"
                style="color: var(--err); font-size: 11.5px"
              >
                {{ backupOf(v)!.lastBackup!.errorCode }}
              </div>
            </template>
            <UiSkeleton v-else-if="backupsPending && v.volumeId && !backupOf(v)" width="90px" />
            <span v-else-if="!backupsLoaded" class="muted" :title="backupsError ?? undefined">{{
              t('appVolumes.unavailable')
            }}</span>
            <span v-else class="muted">{{ t('appVolumes.never') }}</span>
          </td>
        </tr>
      </tbody>
    </table>
    <UiDialog
      :open="restoreDialog"
      alert
      :static="action.pending.value"
      width="min(540px, 100%)"
      @close="closeRestoreElsewhere"
    >
      <template #title>{{ t('appVolumes.lostRestore.dialogTitle', { name }) }}</template>
      <form class="dlg-body" style="display: flex; flex-direction: column; gap: 12px" @submit.prevent="submitRestoreElsewhere">
        <p class="muted" style="margin: 0; font-size: 13px">{{ t('appVolumes.lostRestore.dialogBody') }}</p>
        <ul v-if="restoreEvidence" style="margin: 0; padding-left: 18px; font-size: 13px">
          <li v-for="entry in restoreEvidence.entries" :key="`dialog-${entry.volume.volumeId ?? entry.volume.name}`">
            <span class="mono">{{ entry.volume.name }}</span>
            <span v-if="entry.backupAt">
              —
              {{
                t('appVolumes.lostRestore.backupAge', {
                  time: fmtDate(entry.backupAt),
                  age: backupAge(entry.backupAt),
                })
              }}</span
            >
            <span v-else style="color: var(--err)"> — {{ t('appVolumes.lostRestore.noBackup') }}</span>
            <span v-if="entry.uncertain" class="muted">
              — {{ t('appVolumes.lostRestore.uncertain') }}</span
            >
          </li>
        </ul>
        <p
          v-if="restoreEvidence?.uncertain"
          class="muted"
          data-restore-dialog-uncertain
          style="margin: 0; font-size: 12.5px"
        >
          {{ t('appVolumes.lostRestore.uncertainNote') }}
        </p>
        <label style="display: flex; flex-direction: column; gap: 5px; font-size: 13px">
          <span>{{ t('appVolumes.lostRestore.targetCell') }}</span>
          <select v-model="restoreTargetCell" class="inp" data-restore-target-cell :disabled="action.pending.value || targetCells.length === 0">
            <option v-if="targetCells.length === 0" value="">{{ t('appVolumes.lostRestore.noTargetCells') }}</option>
            <option v-for="cell in targetCells" :key="cell.cellId" :value="cell.cellId">{{ cell.cellId }}</option>
          </select>
        </label>
        <label style="display: flex; flex-direction: column; gap: 5px; font-size: 13px">
          <span>
            {{ t('appVolumes.lostRestore.confirmLabel') }}
            <time class="mono">{{ restoreEvidence?.recoveryPoint }}</time>
          </span>
          <input
            v-model="restoreConfirm"
            class="inp mono"
            autocomplete="off"
            spellcheck="false"
            autofocus
            data-restore-confirm-input
            :disabled="action.pending.value"
            :aria-label="t('appVolumes.lostRestore.confirmAria')"
          />
        </label>
        <p v-if="restoreError" role="alert" style="margin: 0; color: var(--err); font-size: 12.5px">{{ restoreError }}</p>
        <div class="dlg-acts">
          <UiButton variant="secondary" type="button" :disabled="action.pending.value" @click="closeRestoreElsewhere">{{ t('common.cancel') }}</UiButton>
          <UiButton variant="danger" type="submit" data-restore-submit :disabled="!canSubmitRestore || action.pending.value" :loading="action.pending.value">
            {{ action.pending.value ? t('appVolumes.lostRestore.starting') : t('appVolumes.lostRestore.submit') }}
          </UiButton>
        </div>
      </form>
    </UiDialog>
  </section>
</template>
