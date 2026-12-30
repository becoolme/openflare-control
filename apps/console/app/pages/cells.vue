<script setup lang="ts">
import AddNodeDialog from '~/components/AddNodeDialog.vue'
import ConfirmDeleteDialog from '~/components/ConfirmDeleteDialog.vue'
import { formatDate } from '~/utils/format'
import { useDirtyGuard } from '~/composables/useDirtyGuard'
import { useI18n } from '~/composables/useI18n'
import type { CellInfo } from '~/composables/cellApiTypes'
import { sameVersionValue } from '~/utils/versionDiff'
import {
  validateCellEndpointLines,
  type CellEndpointValidationError,
} from '~/utils/cellEndpoints'

type NodeCellInfo = CellInfo & {
  trainVersion?: string | null
  placementGate?: { allowed: boolean; reason: string | null }
  placementBlockedReason?: string | null
  upgradeTargetVersion?: string | null
  canUpgrade?: boolean
  lastUpgrade?: {
    id: string
    status: string
    result: unknown
    error: string | null
    version: string | null
    createdAt?: string | null
    finishedAt?: string | null
  } | null
}

definePageMeta({
  nav: 'Cells',
  crumbs: () => [{ label: 'cells' }],
})

const action = useAction()
const { t } = useI18n()
const { refresh: refreshCellSelection } = useCellSelection()

const { data, pending, error, refresh } = useLazyAsyncData('cells', () =>
  consoleApi<{ planeVersion?: string; cells: NodeCellInfo[] }>('/api/v1/cells')
)
const cells = computed(() => data.value?.cells ?? [])
const planeVersion = computed(() => data.value?.planeVersion ?? null)
function cellUpgradeTarget(cell: NodeCellInfo) {
  return cell.upgradeTargetVersion ?? planeVersion.value
}

const fmtDate = (iso: string | null | undefined) =>
  iso ? formatDate(iso) : '—'

const addCellDocsUrl =
  'https://github.com/becoolme/openflare-control/blob/main/docs/cells.md#add-a-cell'
const removeCellDocsUrl =
  'https://github.com/becoolme/openflare-control/blob/main/docs/cells.md#remove-a-cell'

function lifecycleTone(cell: CellInfo) {
  if (cell.status === 'LOST') return 'err'
  if (cell.status === 'DRAINING') return 'warn'
  if (cell.status === 'ACTIVE') return 'ok'
  return 'neu'
}
function lifecycleLabel(cell: CellInfo) {
  if (cell.status === 'LOST') return t('cellsPage.status.lost')
  if (cell.status === 'DRAINING') return t('cellsPage.status.draining')
  if (cell.status === 'ACTIVE') return t('cellsPage.status.active')
  return t('cellsPage.status.unknown')
}
function lifecycleTitle(cell: CellInfo) {
  if (cell.status === 'LOST') return t('cellsPage.lostTitle')
  if (cell.status === 'DRAINING') return t('cellsPage.drainingTitle')
  if (cell.status === 'ACTIVE') return t('cellsPage.activeTitle')
  return t('cellsPage.unknownStatusTitle')
}
function lifecycleActivation(cell: CellInfo) {
  return cell.status === 'DRAINING' || cell.status === 'LOST'
}
function healthTone(cell: CellInfo) {
  if (cell.health === 'healthy') return 'ok'
  if (cell.health === 'stale') return 'warn'
  if (cell.health === 'silent') return 'err'
  return 'neu'
}
function healthLabel(cell: CellInfo) {
  return cell.health ? t(`cellsPage.health.${cell.health}`) : t('cellsPage.health.unknown')
}
function healthTitle(cell: CellInfo) {
  return cell.health
    ? t(`cellsPage.healthTitle.${cell.health}`)
    : t('cellsPage.healthTitle.unknown')
}
function heartbeatText(cell: CellInfo) {
  if (cell.lastHeartbeatAt === null) return t('cellsPage.lastHeartbeatNever')
  return fmtDate(cell.lastHeartbeatAt)
}

/* ---------- add a cell ---------- */
const addOpen = ref(false)
async function onAddChanged() {
  await refresh()
  await refreshCellSelection()
}

/* ---------- endpoint editing ---------- */
const endpointDialog = ref(false)
const endpointCell = ref<CellInfo | null>(null)
const endpointText = ref('')
const endpointBaseline = ref<string[]>([])
const endpointError = ref<string | null>(null)
const endpointValidationError = ref<string | null>(null)
function endpointLines(text: string) {
  return text
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
}

function endpointValidationMessage(error: CellEndpointValidationError) {
  if (error.kind === 'tooMany') return t('cellsPage.endpointsTooMany', { count: error.count })
  if (error.kind === 'duplicate') return t('cellsPage.endpointsDuplicate', { line: error.line })
  return t('cellsPage.endpointsInvalidLine', { line: error.line })
}
const endpointDirty = computed(
  () => endpointDialog.value && !sameVersionValue(endpointLines(endpointText.value), endpointBaseline.value)
)
useDirtyGuard(endpointDirty, { contextSensitive: false })

const confirmClearEndpoints = ref(false)
/* Covers the whole submit, including the freshness refresh before a clear:
 * action.pending only turns true once the PUT/DELETE itself starts. */
const endpointSubmitting = ref(false)
function onEndpointInput() {
  confirmClearEndpoints.value = false
  endpointValidationError.value = null
}
function closeEndpoints() {
  if (action.pending.value || endpointSubmitting.value) return
  endpointDialog.value = false
  confirmClearEndpoints.value = false
}
function openEndpoints(cell: CellInfo) {
  endpointCell.value = cell
  endpointText.value = (cell.endpoints ?? []).join('\n')
  endpointBaseline.value = [...(cell.endpoints ?? [])]
  endpointError.value = null
  endpointValidationError.value = null
  confirmClearEndpoints.value = false
  endpointDialog.value = true
}

async function submitEndpoints() {
  const cell = endpointCell.value
  if (!cell || endpointSubmitting.value) return
  endpointSubmitting.value = true
  try {
    await submitEndpointsInner(cell)
  } finally {
    endpointSubmitting.value = false
  }
}
async function submitEndpointsInner(cell: CellInfo) {
  endpointError.value = null
  const endpoints = endpointLines(endpointText.value)
  const validation = validateCellEndpointLines(endpointText.value.split('\n'))
  if (validation) {
    endpointValidationError.value = endpointValidationMessage(validation)
    return
  }
  if (endpoints.length === 0) {
    // Clearing a cell that had endpoints unwires it from the edge, so it
    // needs an explicit second confirmation before the DELETE goes out.
    // Decide from the freshest list we can get: the dialog's snapshot may be
    // stale if another operator wired endpoints after this page loaded.
    let hadEndpoints = (cell.endpoints ?? []).length > 0
    try {
      await refresh()
    } catch (refreshFailure) {
      endpointError.value =
        refreshFailure instanceof Error ? refreshFailure.message : String(refreshFailure)
      return
    }
    if (error.value) {
      endpointError.value = error.value.message || String(error.value)
      return
    }
    const fresh = cells.value.find((c) => c.cellId === cell.cellId)
    if ((fresh?.endpoints ?? []).length > 0) hadEndpoints = true
    if (hadEndpoints && !confirmClearEndpoints.value) {
      confirmClearEndpoints.value = true
      return
    }
    // Clearing is a deliberate act: DELETE removes the registry row, which
    // takes the cell out of the edge (the router answers 503-unwired for
    // its workers) without touching placement or state.
    const done = await action.run(
      () =>
        consoleApi(`/api/v1/cells/${encodeURIComponent(cell.cellId)}/endpoint`, {
          method: 'DELETE',
        }),
      { success: t('cellsPage.toast.endpointsCleared', { cell: cell.cellId }) }
    )
    if (done !== undefined) {
      confirmClearEndpoints.value = false
      endpointDialog.value = false
      await refresh()
      await refreshCellSelection()
    } else {
      endpointError.value = action.error.value
    }
    return
  }
  const done = await action.run(
    () =>
      consoleApi(`/api/v1/cells/${encodeURIComponent(cell.cellId)}/endpoint`, {
        method: 'PUT',
        body: JSON.stringify({ endpoints }),
      }),
    { success: t('cellsPage.toast.endpointsUpdated', { cell: cell.cellId }) }
  )
  if (done !== undefined) {
    endpointDialog.value = false
    await refresh()
    await refreshCellSelection()
  } else {
    endpointError.value = action.error.value
  }
}

/* ---------- declare lost ---------- */
const NEVER_POLLED_FENCE = '1970-01-01T00:00:00.000Z'
// Matches the operator procedure in docs/cells.md: watch a supposedly dead
// cell for at least half a minute before declaring loss. This is only a
// console affordance; the plane's freshness fence remains the enforcement.
const POLL_QUIET_BEFORE_LOST_MS = 30_000
const lostTarget = ref<CellInfo | null>(null)
const lostDialog = ref(false)
const lostReason = ref('')
const lostError = ref<string | null>(null)
const lostFence = computed(() => lostTarget.value?.lastPollAt ?? NEVER_POLLED_FENCE)

function stoppedPolling(cell: CellInfo) {
  if (!cell.lastPollAt) return true
  const polledAt = Date.parse(cell.lastPollAt)
  if (!Number.isFinite(polledAt)) return true
  return Date.now() - polledAt >= POLL_QUIET_BEFORE_LOST_MS
}
function lifecycleCanBeLost(cell: CellInfo) {
  return (cell.status === 'ACTIVE' || cell.status === 'DRAINING') && stoppedPolling(cell)
}
function askMarkLost(cell: CellInfo) {
  lostTarget.value = cell
  lostReason.value = ''
  lostError.value = null
  lostDialog.value = true
}
function closeMarkLost() {
  if (!action.pending.value) lostDialog.value = false
}
async function submitMarkLost() {
  const cell = lostTarget.value
  if (!cell) return
  const reason = lostReason.value.trim()
  if (!reason) return
  lostError.value = null
  const done = await action.run(
    () =>
      consoleApi(`/api/v1/cells/${encodeURIComponent(cell.cellId)}/declare-lost`, {
        method: 'POST',
        body: JSON.stringify({ expectLastPollBefore: lostFence.value, reason }),
      }),
    { success: t('cellsPage.toast.lost', { cell: cell.cellId }) }
  )
  if (done !== undefined) {
    lostDialog.value = false
    await refresh()
    await refreshCellSelection()
  } else {
    lostError.value = action.error.value
  }
}

/* ---------- drain / activate ---------- */
const drainTarget = ref<CellInfo | null>(null)
const drainDialog = ref(false)

function askToggleDrain(cell: CellInfo) {
  drainTarget.value = cell
  drainDialog.value = true
}
function closeDrain() {
  if (!action.pending.value) drainDialog.value = false
}

async function submitToggleDrain() {
  const cell = drainTarget.value
  if (!cell) return
  const next = lifecycleActivation(cell) ? 'ACTIVE' : 'DRAINING'
  const done = await action.run(
    () =>
      consoleApi(`/api/v1/cells/${encodeURIComponent(cell.cellId)}/status`, {
        method: 'PUT',
        body: JSON.stringify({ status: next }),
      }),
    {
      success:
        next === 'DRAINING'
          ? t('cellsPage.toast.draining', { cell: cell.cellId })
          : t('cellsPage.toast.active', { cell: cell.cellId }),
    }
  )
  if (done !== undefined) {
    drainDialog.value = false
    await refresh()
    await refreshCellSelection()
  }
}

/* ---------- node upgrade ---------- */
const upgradeTarget = ref<NodeCellInfo | null>(null)
const upgradeDialog = ref(false)

function upgradePending(cell: NodeCellInfo) {
  return cell.lastUpgrade?.status === 'PENDING'
}
function showUpgradeAction(cell: NodeCellInfo) {
  const target = cellUpgradeTarget(cell)
  const canUpgrade =
    cell.canUpgrade === true ||
    (cell.canUpgrade !== false && cell.capabilities?.nodeUpdater === true)
  return canUpgrade && Boolean(target) && cell.trainVersion !== target
}
function lastUpgradeSummary(cell: NodeCellInfo) {
  const last = cell.lastUpgrade
  if (!last) return null
  const version = last.version || '—'
  const status = String(last.status).toLowerCase()
  if (last.status === 'FAILED' && last.error) {
    return t('cellsPage.lastUpgradeFailed', { version, status, error: last.error })
  }
  return t('cellsPage.lastUpgradeResult', { version, status })
}
function askUpgrade(cell: NodeCellInfo) {
  upgradeTarget.value = cell
  upgradeDialog.value = true
}
function closeUpgrade() {
  if (!action.pending.value) upgradeDialog.value = false
}
async function submitUpgrade() {
  const cell = upgradeTarget.value
  const version = cell ? cellUpgradeTarget(cell) : null
  if (!cell || !version) return
  const done = await action.run(
    () =>
      consoleApi(`/api/v1/cells/${encodeURIComponent(cell.cellId)}/upgrade`, {
        method: 'POST',
        body: JSON.stringify({ version }),
      }),
    { success: t('cellsPage.toast.upgradeStarted', { cell: cell.cellId, version }) }
  )
  if (done !== undefined) {
    upgradeDialog.value = false
    await refresh()
  }
}
</script>

<template>
  <div class="wrap pg-cells" style="display: flex; flex-direction: column; gap: 20px">
    <div class="cells-head">
      <div>
        <div class="gl" style="margin-bottom: 6px">{{ t('cellsPage.eyebrow') }}</div>
        <h1 style="margin: 0; font-size: 26px; font-weight: 600; letter-spacing: -0.03em">{{ t('nav.Cells') }}</h1>
        <p class="muted" style="margin: 6px 0 0; font-size: 13.5px; max-width: 720px">
          <I18nText keypath="cellsPage.subtitle">
            <template #add><a :href="addCellDocsUrl" target="_blank" rel="noopener">{{ t('cellsPage.addGuide') }}</a></template>
            <template #remove><a :href="removeCellDocsUrl" target="_blank" rel="noopener">{{ t('cellsPage.removeGuide') }}</a></template>
          </I18nText>
        </p>
      </div>
      <UiButton variant="primary" data-test="add-node-open" @click="addOpen = true"
        ><UiIcon name="plus" :size="12" />{{ t('addNode.open') }}</UiButton
      >
    </div>

    <section v-if="!pending && !error && cells.length === 1" class="card cells-solo" data-test="add-node-solo">
      <div>
        <div class="cells-solo-t">{{ t('addNode.soloTitle') }}</div>
        <p class="muted cells-solo-b">{{ t('addNode.soloBody') }}</p>
      </div>
      <UiButton variant="secondary" size="sm" @click="addOpen = true">{{ t('addNode.open') }}</UiButton>
    </section>

    <section class="card" style="padding: 0">
      <table class="tbl">
        <thead>
          <tr>
            <th>{{ t('common.cell') }}</th>
            <th>{{ t('common.status') }}</th>
            <th>{{ t('cellsPage.version') }}</th>
            <th>{{ t('cellsPage.health') }}</th>
            <th>{{ t('cellsPage.edgeEndpoints') }}</th>
            <th>{{ t('nav.Workers') }}</th>
            <th>{{ t('cellsPage.revision') }}</th>
            <th>{{ t('cellsPage.lastUpgrade') }}</th>
            <th style="text-align: right"></th>
          </tr>
        </thead>
        <tbody>
          <UiSkeletonRows v-if="pending && !data" :cols="9" />
          <tr v-else-if="error">
            <td colspan="9" style="padding: 18px; color: var(--err)"><span role="alert">{{ error.message }}</span><UiButton variant="secondary" size="sm" style="margin-left: 10px" :disabled="pending" @click="refresh()">{{ t('common.retry') }}</UiButton></td>
          </tr>
          <tr v-else-if="cells.length === 0">
            <td colspan="9" class="muted" style="padding: 18px">{{ t('cellsPage.empty') }}<UiButton variant="secondary" size="sm" style="margin-left: 10px" @click="addOpen = true">{{ t('addNode.open') }}</UiButton></td>
          </tr>
          <tr v-for="cell in cells" v-else :key="cell.cellId">
            <td>
              <div class="nm">{{ cell.cellId }}</div>
              <div v-if="cell.endpointsUpdatedAt" class="sm">{{ t('cellsPage.endpointsSet', { time: fmtDate(cell.endpointsUpdatedAt) }) }}</div>
            </td>
            <td>
              <span
                class="st"
                :class="lifecycleTone(cell)"
                style="font-size: 12.5px"
                :title="lifecycleTitle(cell)"
                ><i></i>{{ lifecycleLabel(cell) }}</span
              >
              <div v-if="cell.status === 'LOST' && cell.lostReason" class="sm" style="max-width: 280px">{{ cell.lostReason }}</div>
              <div v-if="cell.status === 'LOST' && cell.lostDeclaredAt" class="sm">
                {{ t('cellsPage.lostDeclared', { time: fmtDate(cell.lostDeclaredAt), actor: cell.lostDeclaredBy ?? '—' }) }}
              </div>
            </td>
            <td>
              <div class="mono" style="font-size: 12.5px">{{ cell.trainVersion || t('cellsPage.versionUnknown') }}</div>
              <div
                v-if="cell.placementBlockedReason || cell.placementGate?.allowed === false"
                class="sm"
                role="status"
                style="color: var(--err); max-width: 260px"
                >{{ cell.placementBlockedReason || cell.placementGate?.reason }}</div
              >
            </td>
            <td>
              <div>
                <span
                  class="st"
                  :class="healthTone(cell)"
                  style="font-size: 12.5px"
                  :title="healthTitle(cell)"
                  ><i></i>{{ healthLabel(cell) }}</span
                >
              </div>
              <div class="sm">{{ t('cellsPage.lastHeartbeat', { time: heartbeatText(cell) }) }}</div>
            </td>
            <td>
              <div v-if="cell.endpoints && cell.endpoints.length > 0" class="mono" style="font-size: 12.5px">
                <div v-for="ep in cell.endpoints" :key="ep">{{ ep }}</div>
              </div>
              <span v-else class="muted" style="font-size: 12.5px" :title="t('cellsPage.notRegisteredTitle')">{{ t('cellsPage.notRegistered') }}</span>
            </td>
            <td class="sm">{{ cell.workerCount ?? 0 }}</td>
            <td class="sm mono">{{ cell.revision }}</td>
            <td class="sm">
              <span v-if="lastUpgradeSummary(cell)">{{ lastUpgradeSummary(cell) }}</span>
              <span v-else class="muted">{{ t('cellsPage.noUpgradeYet') }}</span>
            </td>
            <td><div class="tbl-acts">
              <UiButton
                v-if="showUpgradeAction(cell)"
                variant="primary"
                size="sm"
                :disabled="upgradePending(cell) || action.pending.value"
                @click="askUpgrade(cell)"
                >{{ t('cellsPage.upgradeTo', { version: cellUpgradeTarget(cell) ?? '' }) }}</UiButton
              >
              <UiButton variant="secondary" size="sm" @click="openEndpoints(cell)">{{ t('cellsPage.endpoints') }}</UiButton>
              <UiButton variant="secondary" size="sm" @click="askToggleDrain(cell)">{{
                lifecycleActivation(cell) ? t('cellsPage.activate') : t('cellsPage.drain')
              }}</UiButton>
              <UiButton
                v-if="lifecycleCanBeLost(cell)"
                variant="danger"
                size="sm"
                :disabled="action.pending.value"
                @click="askMarkLost(cell)"
                >{{ t('cellsPage.markLost') }}</UiButton
              >
            </div></td>
          </tr>
        </tbody>
      </table>
    </section>

    <AddNodeDialog :open="addOpen" @close="addOpen = false" @changed="onAddChanged" />

    <UiDialog :open="endpointDialog" width="460px" :static="action.pending.value || endpointSubmitting" @close="closeEndpoints">
      <div class="dlg-h">
            {{ t('cellsPage.endpointsTitle', { cell: endpointCell?.cellId ?? '' }) }}
          </div>
          <form class="dlg-body"
            @submit.prevent="submitEndpoints"
          >
            <p class="dlg-hint">
              <I18nText keypath="cellsPage.endpointsHint"
                ><template #format><span class="mono">host:port</span></template></I18nText
              >
            </p>
            <UiField
              :label="t('cellsPage.edgeEndpoints')"
              hide-label
              :error="endpointValidationError ?? ''"
            >
              <textarea
                v-model="endpointText"
                rows="4"
                placeholder="10.8.0.12:8080"
                autofocus
                class="inp mono"
                @input="onEndpointInput"
              />
            </UiField>
            <div
              v-if="confirmClearEndpoints"
              role="alertdialog"
              :aria-label="t('cellsPage.confirmClearAria')"
              style="font-size: 12.5px"
            >
              {{ t('cellsPage.confirmClearBody', { cell: endpointCell?.cellId ?? '' }) }}
              <UiButton
                variant="secondary"
                type="button"
                :disabled="action.pending.value || endpointSubmitting"
                @click="confirmClearEndpoints = false"
                >{{ t('cellsPage.keepEndpoints') }}</UiButton
              >
            </div>
            <UiErrorInline v-if="!endpointValidationError && endpointError" :error="endpointError" />
            <div class="dlg-acts">
              <UiButton variant="secondary" type="button" :disabled="action.pending.value || endpointSubmitting" @click="closeEndpoints">{{ t('common.cancel') }}</UiButton>
              <UiButton
                :variant="confirmClearEndpoints ? 'danger' : 'primary'"
                type="submit"
                :disabled="action.pending.value || endpointSubmitting"
                >{{ confirmClearEndpoints ? t('cellsPage.confirmClear') : t('common.save') }}</UiButton
              >
            </div>
          </form>
    </UiDialog>

    <ConfirmDeleteDialog
      :open="lostDialog"
      :name="lostTarget?.cellId ?? ''"
      :title="t('cellsPage.markLostTitle', { cell: lostTarget?.cellId ?? '' })"
      :body="t('cellsPage.markLostBody')"
      :confirm-label="t('cellsPage.markLostConfirm')"
      :deleting-label="t('cellsPage.markLostWorking')"
      :pending="action.pending.value"
      :error="lostError"
      :confirm-disabled="lostReason.trim().length === 0"
      :input-aria-label="t('cellsPage.markLostInputAria', { cell: lostTarget?.cellId ?? '' })"
      width="500px"
      @close="closeMarkLost"
      @confirm="submitMarkLost"
    >
      <p v-if="lostTarget?.lastPollAt" class="muted" style="font-size: 12.5px; margin: 0">
        {{ t('cellsPage.markLostFenceKnown', { fence: lostTarget.lastPollAt }) }}
      </p>
      <p v-else class="muted" style="font-size: 12.5px; margin: 0">
        {{ t('cellsPage.markLostFenceNever') }}
      </p>
      <UiField :label="t('cellsPage.markLostReasonLabel')">
        <textarea
          v-model="lostReason"
          class="inp"
          rows="3"
          maxlength="1024"
          :disabled="action.pending.value"
          :aria-label="t('cellsPage.markLostReasonAria')"
        />
      </UiField>
    </ConfirmDeleteDialog>

    <UiDialog :open="drainDialog" width="420px" alert :static="action.pending.value" @close="closeDrain">
      <div class="dlg-h">
            {{
              drainTarget && lifecycleActivation(drainTarget)
                ? t('cellsPage.activateTitle', { cell: drainTarget?.cellId ?? '' })
                : t('cellsPage.drainTitle', { cell: drainTarget?.cellId ?? '' })
            }}
          </div>
          <div class="dlg-body">
            <p class="muted" style="font-size: 13px; margin: 0">
              <template v-if="drainTarget?.status === 'LOST'">
                {{ t('cellsPage.activateLostBody') }}
              </template>
              <template v-else-if="drainTarget && lifecycleActivation(drainTarget)">
                {{ t('cellsPage.activateBody') }}
              </template>
              <template v-else>
                <I18nText keypath="cellsPage.drainBody"
                  ><template #new
                    ><em>{{ t('cellsPage.drainBodyNew') }}</em></template
                  ></I18nText
                >
              </template>
            </p>
            <div class="dlg-acts">
              <UiButton variant="secondary" :disabled="action.pending.value" @click="closeDrain">{{ t('common.cancel') }}</UiButton>
              <UiButton variant="primary" :disabled="action.pending.value" @click="submitToggleDrain">
                {{ drainTarget && lifecycleActivation(drainTarget) ? t('cellsPage.activate') : t('cellsPage.drain') }}
              </UiButton>
            </div>
          </div>
    </UiDialog>

    <UiDialog :open="upgradeDialog" width="420px" alert :static="action.pending.value" @close="closeUpgrade">
      <div class="dlg-h">
        {{ t('cellsPage.upgradeTitle', { cell: upgradeTarget?.cellId ?? '' }) }}
      </div>
      <div class="dlg-body">
        <p class="muted" style="font-size: 13px; margin: 0">
          {{ t('cellsPage.upgradeBody', { from: upgradeTarget?.trainVersion || t('cellsPage.versionUnknown'), to: upgradeTarget ? cellUpgradeTarget(upgradeTarget) ?? '' : '' }) }}
        </p>
        <div class="dlg-acts">
          <UiButton variant="secondary" :disabled="action.pending.value" @click="closeUpgrade">{{ t('common.cancel') }}</UiButton>
          <UiButton variant="primary" :disabled="action.pending.value" @click="submitUpgrade">
            {{ t('cellsPage.upgradeTo', { version: upgradeTarget ? cellUpgradeTarget(upgradeTarget) ?? '' : '' }) }}
          </UiButton>
        </div>
      </div>
    </UiDialog>
  </div>
</template>

<style scoped>
.cells-head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 16px;
  flex-wrap: wrap;
}
.cells-head > div {
  flex: 1 1 320px;
  min-width: 0;
}
.cells-solo {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 16px;
  padding: 14px 18px;
}
.cells-solo-t {
  font-size: 13.5px;
  font-weight: 600;
}
.cells-solo-b {
  margin: 4px 0 0;
  font-size: 12.5px;
}
</style>
