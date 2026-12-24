<script setup lang="ts">
/** Active pre-deploy snapshots for one declared Durable Object class.
 *
 *  Every answer comes from a cell op: the table is never a guessed local
 *  view, an estimate is the first restore op's DONE result, and only the
 *  second confirmed op's DONE result is rendered as a restore. */
import { computed, onBeforeUnmount, ref, watch } from 'vue'
import { useI18n } from '~/composables/useI18n'
import { formatDuration } from '~/utils/format'
import { formatLocalMs, formatUtcMs } from '~/utils/d1TimeTravel'
import { errorMessage } from '~/utils/durableObjects'
import {
  confirmationAsOfMs,
  parseDoPreDeployListResult,
  parseDoPreDeployRestored,
  parseDoPreDeployRestoreConfirmation,
  type DoPreDeployRestored,
  type DoPreDeployRestoreConfirmation,
  type DoPreDeploySnapshot,
} from '~/utils/doPreDeploy'

const props = defineProps<{
  cell: string
  team: string
  worker: string
  className: string
  /** null: the cell list/capability bits have not answered yet. */
  supported: boolean | null
}>()
const emit = defineEmits<{ restored: [] }>()
const { t, locale, plural } = useI18n()

const base = computed(
  () =>
    `/api/v1/cells/${encodeURIComponent(props.cell)}/teams/${encodeURIComponent(props.team)}/workers/${encodeURIComponent(props.worker)}/durable-object-classes/${encodeURIComponent(props.className)}`
)

/* ---------- snapshot list ---------- */
const snapshots = ref<DoPreDeploySnapshot[] | null>(null)
const listError = ref('')
const listLoading = ref(false)
let listGeneration = 0

function opError(op: { status: string; error?: string | null }): string {
  if (op.status === 'PENDING') return t('doPreDeploy.opQueued')
  return op.error || t('doPreDeploy.opFailed', { status: op.status })
}

async function refreshSnapshots() {
  if (props.supported !== true || listLoading.value) return
  const generation = ++listGeneration
  listLoading.value = true
  listError.value = ''
  try {
    const submitted = await consoleApi<{ opId: string }>(`${base.value}/pre-deploy-snapshots`, {
      method: 'POST',
      body: {},
    })
    const op = await waitForOp(props.cell, submitted.opId, 20_000)
    if (generation !== listGeneration) return
    if (op.status !== 'DONE') {
      listError.value = opError(op)
      return
    }
    const parsed = parseDoPreDeployListResult(op.result)
    if (!parsed) {
      listError.value = t('doPreDeploy.listMalformed')
      return
    }
    snapshots.value = [...parsed].sort((a, b) => b.snapshotAtMs - a.snapshotAtMs)
  } catch (error) {
    if (generation === listGeneration) listError.value = errorMessage(error)
  } finally {
    if (generation === listGeneration) listLoading.value = false
  }
}

const firstListLoading = computed(() => listLoading.value && snapshots.value === null)
const unsupported = computed(() => props.supported === false)

/* ---------- two-step restore ---------- */
const dialogOpen = ref(false)
const target = ref<DoPreDeploySnapshot | null>(null)
const estimate = ref<DoPreDeployRestoreConfirmation | null>(null)
const estimateLoading = ref(false)
const confirmLoading = ref(false)
const restoreError = ref('')
const confirmName = ref('')
const completed = ref<DoPreDeployRestored | null>(null)
const uncertainConfirm = ref<{
  opId: string
  epoch: number
  seq: number
  generation: number
} | null>(null)
const statusChecking = ref(false)
/* Restore operations keep running after the user navigates to another class
 * or cell. A receipt is rendered only while the same restore generation is
 * still current; otherwise a success for the old target would be attributed
 * to whatever class now uses this component instance. */
let restoreGeneration = 0
let activeRestoreGeneration = 0
let disposed = false

const restoreCurrent = (generation: number, snapshot?: DoPreDeploySnapshot): boolean =>
  !disposed &&
  generation === restoreGeneration &&
  generation === activeRestoreGeneration &&
  (!snapshot || target.value === snapshot)

const confirmationMatchesSnapshot = (
  parsed: DoPreDeployRestoreConfirmation | null,
  snapshot: DoPreDeploySnapshot
): parsed is DoPreDeployRestoreConfirmation =>
  parsed !== null &&
  parsed.snapshotAtMs === snapshot.snapshotAtMs &&
  parsed.replacedVersion === snapshot.replacedVersion &&
  parsed.version === snapshot.version

const restoredMatchesSnapshot = (
  parsed: DoPreDeployRestored | null,
  snapshot: DoPreDeploySnapshot
): parsed is DoPreDeployRestored =>
  parsed !== null &&
  parsed.epoch === snapshot.epoch &&
  parsed.seq === snapshot.seq &&
  parsed.manifest === snapshot.manifest &&
  parsed.replacedVersion === snapshot.replacedVersion &&
  parsed.version === snapshot.version

const restoreBusy = computed(
  () =>
    estimateLoading.value ||
    confirmLoading.value ||
    statusChecking.value ||
    uncertainConfirm.value !== null
)
const estimateAsOfMs = computed(() => (estimate.value ? confirmationAsOfMs(estimate.value) : null))
const confirmArmed = computed(
  () =>
    estimate.value !== null &&
    confirmName.value === props.className &&
    !confirmLoading.value &&
    uncertainConfirm.value === null
)

type RestoreOpResult =
  | { ok: true; value: DoPreDeployRestoreConfirmation | DoPreDeployRestored }
  | { ok: false; error: string; uncertain?: boolean }

async function runRestoreOp(
  snapshot: DoPreDeploySnapshot,
  confirm: boolean,
  onSubmitted?: (opId: string) => void
): Promise<RestoreOpResult> {
  const submitted = await consoleApi<{ opId: string }>(`${base.value}/pre-deploy-restore`, {
    method: 'POST',
    body: confirm
      ? { epoch: snapshot.epoch, seq: snapshot.seq, confirm: true }
      : { epoch: snapshot.epoch, seq: snapshot.seq },
  })
  if (confirm) onSubmitted?.(submitted.opId)
  const op = await waitForOp(props.cell, submitted.opId, confirm ? 60_000 : 20_000)
  if (op.status !== 'DONE') {
    const uncertain = confirm && op.status === 'PENDING'
    const failure = uncertain ? t('doPreDeploy.restoreStillPending') : opError(op)
    return {
      ok: false,
      error: confirm ? `${failure} ${t('doPreDeploy.restoreMayHaveRun')}` : failure,
      uncertain,
    }
  }
  if (!confirm) {
    const parsed = parseDoPreDeployRestoreConfirmation(op.result)
    return confirmationMatchesSnapshot(parsed, snapshot)
      ? { ok: true, value: parsed }
      : { ok: false, error: t('doPreDeploy.estimateMalformed') }
  }
  const parsed = parseDoPreDeployRestored(op.result)
  if (!restoredMatchesSnapshot(parsed, snapshot)) {
    return { ok: false, error: t('doPreDeploy.restoreMalformed'), uncertain: true }
  }
  return { ok: true, value: parsed }
}

async function openRestore(snapshot: DoPreDeploySnapshot) {
  if (restoreBusy.value) return
  activeRestoreGeneration = ++restoreGeneration
  target.value = snapshot
  estimate.value = null
  restoreError.value = ''
  confirmName.value = ''
  dialogOpen.value = true
  await runEstimate()
}

async function runEstimate() {
  const snapshot = target.value
  if (!snapshot || estimateLoading.value) return
  const generation = activeRestoreGeneration
  estimateLoading.value = true
  restoreError.value = ''
  try {
    const run = await runRestoreOp(snapshot, false)
    if (!restoreCurrent(generation, snapshot)) return
    if (run.ok) estimate.value = run.value as DoPreDeployRestoreConfirmation
    else restoreError.value = run.error
  } catch (error) {
    if (restoreCurrent(generation, snapshot)) restoreError.value = errorMessage(error)
  } finally {
    if (restoreCurrent(generation, snapshot)) estimateLoading.value = false
  }
}

function finishRestore(result: DoPreDeployRestored) {
  uncertainConfirm.value = null
  completed.value = result
  dialogOpen.value = false
  useToasts().ok(t('doPreDeploy.restoreDoneToast'))
  emit('restored')
  void refreshSnapshots()
}

async function confirmRestore() {
  const snapshot = target.value
  if (!snapshot || !confirmArmed.value) return
  const generation = activeRestoreGeneration
  confirmLoading.value = true
  restoreError.value = ''
  try {
    const run = await runRestoreOp(snapshot, true, (opId) => {
      if (restoreCurrent(generation, snapshot))
        uncertainConfirm.value = { opId, epoch: snapshot.epoch, seq: snapshot.seq, generation }
    })
    if (!restoreCurrent(generation, snapshot)) return
    if (!run.ok) {
      if (!run.uncertain) uncertainConfirm.value = null
      restoreError.value = run.error
      return
    }
    finishRestore(run.value as DoPreDeployRestored)
  } catch (error) {
    if (!restoreCurrent(generation, snapshot)) return
    restoreError.value = uncertainConfirm.value
      ? t('doPreDeploy.restoreOutcomeUnknown', { error: errorMessage(error) })
      : errorMessage(error)
  } finally {
    if (restoreCurrent(generation, snapshot)) confirmLoading.value = false
  }
}

async function checkUncertainRestore() {
  const pending = uncertainConfirm.value
  if (!pending || statusChecking.value) return
  const generation = pending.generation
  statusChecking.value = true
  restoreError.value = ''
  try {
    const op = await waitForOp(props.cell, pending.opId, 15_000)
    if (!restoreCurrent(generation)) return
    if (op.status === 'PENDING') {
      restoreError.value = t('doPreDeploy.restoreStillPending')
      return
    }
    if (op.status !== 'DONE') {
      uncertainConfirm.value = null
      restoreError.value = `${opError(op)} ${t('doPreDeploy.restoreMayHaveRun')}`
      return
    }
    const parsed = parseDoPreDeployRestored(op.result)
    const snapshot = target.value
    if (
      !parsed ||
      parsed.epoch !== pending.epoch ||
      parsed.seq !== pending.seq ||
      snapshot === null ||
      !restoredMatchesSnapshot(parsed, snapshot)
    ) {
      restoreError.value = t('doPreDeploy.restoreMalformed')
      return
    }
    finishRestore(parsed)
  } catch (error) {
    if (restoreCurrent(generation))
      restoreError.value = t('doPreDeploy.restoreOutcomeUnknown', { error: errorMessage(error) })
  } finally {
    if (restoreCurrent(generation)) statusChecking.value = false
  }
}

function closeRestore() {
  if (restoreBusy.value) return
  dialogOpen.value = false
}

/* Reset all asynchronous state when the class or cell target changes. */
watch(
  () => [props.cell, props.team, props.worker, props.className, props.supported] as const,
  () => {
    listGeneration++
    restoreGeneration++
    activeRestoreGeneration = 0
    snapshots.value = null
    listError.value = ''
    listLoading.value = false
    dialogOpen.value = false
    target.value = null
    estimate.value = null
    estimateLoading.value = false
    confirmLoading.value = false
    restoreError.value = ''
    confirmName.value = ''
    completed.value = null
    uncertainConfirm.value = null
    statusChecking.value = false
    if (props.supported === true) void refreshSnapshots()
  },
  { immediate: true }
)

onBeforeUnmount(() => {
  disposed = true
  listGeneration++
  restoreGeneration++
  activeRestoreGeneration = 0
})

const localTitle = (ms: number) => `${formatLocalMs(ms, locale.value)} · ${ms}`
const displayVersion = (value: string) => value || '—'
</script>

<template>
  <section class="card dop-card" :aria-label="t('doPreDeploy.title')" data-test="do-pre-deploy">
    <div class="dop-h">
      <span class="sec-t">{{ t('doPreDeploy.title') }}</span>
      <span class="muted">{{ t('doPreDeploy.subtitle') }}</span>
      <div style="flex: 1"></div>
      <UiButton
        v-if="supported"
        variant="secondary"
        size="sm"
        :loading="listLoading"
        @click="refreshSnapshots"
        ><UiIcon name="redo" :size="12" />{{ t('common.refresh') }}</UiButton
      >
    </div>

    <UiBanner
      v-if="supported === null"
      tone="info"
      icon="info"
      role="status"
      style="margin: 12px 14px"
    >
      <UiSkeleton width="220px" :label="t('doPreDeploy.capabilityLoading')" />
    </UiBanner>
    <UiBanner
      v-else-if="unsupported"
      tone="info"
      icon="info"
      role="status"
      style="margin: 12px 14px"
    >
      <div>
        <strong>{{ t('doPreDeploy.unsupportedTitle') }}</strong>
        <p class="muted" style="margin: 4px 0 0; font-size: 13px">
          {{ t('doPreDeploy.unsupportedBody', { capability: 'doPreDeployRestore' }) }}
        </p>
      </div>
    </UiBanner>

    <UiBanner
      v-if="completed"
      tone="info"
      icon="check"
      role="status"
      style="margin: 12px 14px 0"
      data-test="do-pre-deploy-restored"
    >
      <div>
        {{ t('doPreDeploy.restoredBody', { epoch: completed.epoch, seq: completed.seq }) }}
        <span class="muted">
          {{ t('doPreDeploy.restoredLoss', { duration: formatDuration(completed.writesLostMs) }) }}
        </span>
      </div>
    </UiBanner>

    <UiBanner
      v-if="completed?.resumedEpoch === null"
      tone="warn"
      icon="warn"
      role="alert"
      style="margin: 12px 14px 0"
      data-test="do-pre-deploy-not-resumed"
    >
      {{ t('doPreDeploy.restoreNotResumed') }}
    </UiBanner>

    <UiBanner
      v-if="completed?.backupKept === false"
      tone="warn"
      icon="warn"
      role="alert"
      style="margin: 12px 14px 0"
      data-test="do-pre-deploy-backup-not-kept"
    >
      {{ t('doPreDeploy.restoreBackupNotKept') }}
    </UiBanner>

    <div v-if="supported" class="dop-scroll">
      <table class="tbl" data-test="do-pre-deploy-table">
        <thead
          ><tr
            ><th>{{ t('doPreDeploy.snapshotTime') }}</th
            ><th>{{ t('doPreDeploy.epochSeq') }}</th
            ><th style="text-align: right">{{ t('doPreDeploy.size') }}</th
            ><th>{{ t('doPreDeploy.pinExpires') }}</th
            ><th>{{ t('doPreDeploy.versions') }}</th
            ><th>{{ t('doPreDeploy.writesLost') }}</th
            ><th style="text-align: right">{{ t('doPreDeploy.actions') }}</th></tr
          ></thead
        >
        <tbody>
          <UiSkeletonRows
            v-if="firstListLoading"
            :cols="7"
            :rows="2"
            :label="t('doPreDeploy.loading')"
          />
          <tr v-else-if="listError"
            ><td colspan="7" style="padding: 18px; color: var(--err)" role="alert">{{
              t('doPreDeploy.loadError', { error: listError })
            }}</td></tr
          >
          <tr v-else-if="!snapshots?.length"
            ><td colspan="7" class="muted" style="padding: 18px">{{
              t('doPreDeploy.empty')
            }}</td></tr
          >
          <tr v-for="snapshot in snapshots" :key="`${snapshot.epoch}:${snapshot.seq}`">
            <td class="sm mono" :title="localTitle(snapshot.snapshotAtMs)">{{
              formatUtcMs(snapshot.snapshotAtMs)
            }}</td>
            <td class="sm mono">{{ snapshot.epoch }} / {{ snapshot.seq }}</td>
            <td class="num sm" style="text-align: right"
              ><UiNum :value="snapshot.bytes" kind="bytes" />
              <span class="muted" style="font-size: 11.5px">
                · {{ plural('doPreDeploy.files', snapshot.files) }}</span
              ></td
            >
            <td class="sm mono" :title="localTitle(snapshot.expiresAtMs)">{{
              formatUtcMs(snapshot.expiresAtMs)
            }}</td>
            <td class="sm" style="max-width: 210px">
              <div class="dop-version-line">
                <span class="muted">{{ t('doPreDeploy.versionReplaced') }}</span>
                <span class="mono dop-version" :title="displayVersion(snapshot.replacedVersion)">{{
                  displayVersion(snapshot.replacedVersion)
                }}</span>
              </div>
              <div class="dop-version-line">
                <span class="muted">{{ t('doPreDeploy.versionNew') }}</span>
                <span class="mono dop-version" :title="displayVersion(snapshot.version)">{{
                  displayVersion(snapshot.version)
                }}</span>
              </div>
            </td>
            <td
              class="sm"
              :title="
                t('doPreDeploy.writesLostAsOf', { at: formatUtcMs(snapshot.writesLostMsAtMs) })
              "
            >
              {{ formatDuration(snapshot.writesLostMs) }}
            </td>
            <td style="text-align: right">
              <UiButton
                variant="secondary"
                size="sm"
                class="dop-danger"
                :disabled="restoreBusy"
                :aria-label="
                  t('doPreDeploy.restoreAria', { epoch: snapshot.epoch, seq: snapshot.seq })
                "
                :data-test="`do-pre-deploy-restore-${snapshot.epoch}-${snapshot.seq}`"
                @click="openRestore(snapshot)"
                >{{ t('doPreDeploy.restore') }}</UiButton
              >
            </td>
          </tr>
        </tbody>
      </table>
    </div>

    <UiDialog
      :open="dialogOpen"
      :label="t('doPreDeploy.dialogLabel')"
      width="520px"
      alert
      static
      @close="closeRestore"
    >
      <template #title>{{ t('doPreDeploy.dialogTitle', { className }) }}</template>
      <form class="dlg-body" data-test="do-pre-deploy-dialog" @submit.prevent="confirmRestore">
        <template v-if="target">
          <UiSkeleton v-if="estimateLoading" :lines="3" :label="t('doPreDeploy.estimating')" />
          <template v-else-if="estimate">
            <p class="muted" style="font-size: 13px; margin: 0">
              {{
                t('doPreDeploy.dialogBody', {
                  snapshotAt: formatUtcMs(estimate.snapshotAtMs),
                  duration: formatDuration(estimate.writesLostMs),
                })
              }}
            </p>
            <div class="dop-kv">
              <UiKeyValueRow :label="t('doPreDeploy.epochSeq')" value-class="mono">
                {{ target.epoch }} / {{ target.seq }}
              </UiKeyValueRow>
              <UiKeyValueRow :label="t('doPreDeploy.snapshotTime')" value-class="mono">
                {{ formatUtcMs(estimate.snapshotAtMs) }} ·
                {{ formatLocalMs(estimate.snapshotAtMs, locale) }}
              </UiKeyValueRow>
              <UiKeyValueRow :label="t('doPreDeploy.writesLost')" value-class="mono">
                {{ formatDuration(estimate.writesLostMs) }} ({{ estimate.writesLostMs }} ms)
              </UiKeyValueRow>
              <UiKeyValueRow :label="t('doPreDeploy.estimateAsOf')" value-class="mono">
                {{ estimateAsOfMs === null ? '—' : formatUtcMs(estimateAsOfMs) }}
              </UiKeyValueRow>
              <UiKeyValueRow :label="t('doPreDeploy.versions')" value-class="mono" value-wrap>
                {{ t('doPreDeploy.versionReplaced') }}:
                {{ displayVersion(estimate.replacedVersion) }} · {{ t('doPreDeploy.versionNew') }}:
                {{ displayVersion(estimate.version) }}
              </UiKeyValueRow>
            </div>
            <UiBanner tone="warn" icon="warn" role="status" style="margin-top: 10px">
              <div style="font-size: 13px">{{ t('doPreDeploy.dialogWarning') }}</div>
            </UiBanner>
            <label style="display: block; margin-top: 12px; font-size: 13px">
              <I18nText keypath="doPreDeploy.typeToConfirm" :params="{ className }">
                <template #className
                  ><span class="mono">{{ className }}</span></template
                >
              </I18nText>
              <input
                v-model="confirmName"
                class="inp mono"
                autocomplete="off"
                spellcheck="false"
                style="margin-top: 6px; width: 100%"
                data-test="do-pre-deploy-confirm-name"
              />
            </label>
          </template>
          <UiBanner
            v-if="restoreError"
            tone="err"
            icon="warn"
            role="alert"
            style="margin-top: 10px"
          >
            <div>{{ restoreError }}</div>
          </UiBanner>
        </template>
        <div class="dlg-acts">
          <UiButton
            v-if="uncertainConfirm"
            variant="secondary"
            type="button"
            :loading="statusChecking"
            data-test="do-pre-deploy-check-restore"
            @click="checkUncertainRestore"
            >{{ t('doPreDeploy.checkRestoreStatus') }}</UiButton
          >
          <UiButton variant="secondary" type="button" :disabled="restoreBusy" @click="closeRestore">
            {{ t('common.cancel') }}
          </UiButton>
          <UiButton
            v-if="!estimate && !estimateLoading"
            variant="secondary"
            type="button"
            :loading="estimateLoading"
            @click="runEstimate"
            >{{ t('doPreDeploy.retryEstimate') }}</UiButton
          >
          <UiButton
            variant="primary"
            type="submit"
            style="background: var(--err)"
            :disabled="!confirmArmed"
            :loading="confirmLoading"
            data-test="do-pre-deploy-confirm-submit"
            >{{
              confirmLoading ? t('doPreDeploy.restoring') : t('doPreDeploy.confirmRestore')
            }}</UiButton
          >
        </div>
      </form>
    </UiDialog>
  </section>
</template>

<style scoped>
.dop-card {
  padding: 0;
}
.dop-h {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 12px 14px;
  border-bottom: 1px solid var(--b1);
  font-size: 12px;
}
.dop-h .sec-t {
  font-size: 14px;
}
.dop-scroll {
  overflow-x: auto;
}
.dop-version-line {
  display: flex;
  gap: 6px;
  min-width: 0;
  font-size: 12px;
}
.dop-version {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: 12px;
}
.dop-danger {
  color: var(--err);
}
.dop-kv {
  margin-top: 12px;
  display: flex;
  flex-direction: column;
  gap: 7px;
}
</style>
