<script setup lang="ts">
/**
 * Cross-cell migration flow for one standalone app. The plane is the only
 * authority: this panel never infers completion from a button click; it reads
 * the persisted migration row and step evidence, binds cutover confirmation to
 * the endpoint-diff digest, and keeps rollback explicitly pre-cutover.
 */
import {
  canRollbackContainerMigration,
  containerMigrationTimeline,
  cutoverEndpointChanges,
  isTerminalContainerMigration,
  migrationConflictRows,
  migrationEndpointAckRequired,
  migrationEndpointText,
  migrationEvidenceText,
  migrationPlanningAckRequired,
  migrationPlanningEndpoints,
  migrationStateLabel,
  migrationStateTone,
  migrationStepErrorDetails,
  migrationStepStatusTone,
  migrationStepWaiting,
  orderedMigrationSteps,
  plannedMigrationEndpoints,
} from '~/utils/containerMigration'
import type { ContainerMigration, ContainerMigrationStep } from '~/types/generated/plane-openapi.v1'
import { standaloneApiPath, type StandaloneContainer } from '~/utils/standaloneContainers'

interface MigrationDetail {
  migration: ContainerMigration
  steps: ContainerMigrationStep[]
}

interface MigrationMutationResult {
  migration: ContainerMigration
  resumed?: boolean
}

const props = defineProps<{
  apiPath: string
  cell: string
  container: StandaloneContainer
}>()

const route = useRoute()
const router = useRouter()
const action = useAction()
const { cells, cellId: selectedCellId } = useCellSelection()

const queryMigrationId = () =>
  typeof route.query.migration === 'string' ? route.query.migration : ''
const memoryStorage = new Map<string, string>()
const storageKey = () => `of-container-migration:${props.container.containerId}`

function readStoredMigrationId(): string {
  try {
    return window.sessionStorage.getItem(storageKey()) ?? ''
  } catch {
    return memoryStorage.get(storageKey()) ?? ''
  }
}
function writeStoredMigrationId(id: string) {
  memoryStorage.set(storageKey(), id)
  try {
    if (id) window.sessionStorage.setItem(storageKey(), id)
    else window.sessionStorage.removeItem(storageKey())
  } catch {
    /* session storage can be disabled; the migration id in the URL still works */
  }
}

const selectedMigrationId = ref(queryMigrationId() || readStoredMigrationId())
const lookupId = ref(selectedMigrationId.value)
const detail = shallowRef<MigrationDetail | null>(null)
const readPending = ref(false)
const readError = ref<string | null>(null)
const readNotFound = ref(false)
let readSeq = 0

const migration = computed(() => detail.value?.migration ?? null)
const steps = computed(() => orderedMigrationSteps(detail.value?.steps ?? []))
const activeMigration = computed(
  () => migration.value !== null && !isTerminalContainerMigration(migration.value.state)
)
const timeline = computed(() =>
  migration.value
    ? containerMigrationTimeline(migration.value.state, migration.value.rollbackOriginState)
    : []
)
const plannedEndpoints = computed(() =>
  migration.value ? plannedMigrationEndpoints(migration.value.publicTcpPlan) : []
)
const endpointAckNeeded = computed(() =>
  migration.value ? migrationEndpointAckRequired(migration.value.publicTcpPlan) : false
)
const recordedEndpointChanges = computed(() =>
  cutoverEndpointChanges(steps.value, migration.value?.publicTcpPlan ?? null)
)
const conflictRows = computed(() =>
  migration.value?.conflict ? migrationConflictRows(migration.value.conflict) : []
)
const movedToTarget = computed(
  () => migration.value !== null && props.cell === migration.value.targetCellId
)
/** A terminal `done` migration means the canonical container now lives on the
 * target. Do not offer a new plan from stale source-cell detail state; after a
 * rollback (or after switching to the target) planning is valid again. */
const canPlanMigration = computed(() => {
  if (activeMigration.value) return false
  const current = migration.value
  if (!current) return true
  return current.state !== 'done' || movedToTarget.value
})

function statusMessage(e: unknown): string {
  return e instanceof Error ? e.message : String(e)
}
function statusCode(e: unknown): number | null {
  const status = (e as { status?: unknown })?.status
  return typeof status === 'number' ? status : null
}
function errorCode(e: unknown): string | null {
  const code = (e as { code?: unknown })?.code
  return typeof code === 'string' && code ? code : null
}
function errorText(e: unknown): string {
  const message = statusMessage(e)
  const code = errorCode(e)
  return code && !message.includes(code) ? `${code}: ${message}` : message
}
function mutationErrorText(): string | null {
  const detail = action.errorDetail.value
  if (detail?.code && !detail.message.includes(detail.code)) {
    const errorId = detail.errorId ? ` (errorId: ${detail.errorId})` : ''
    return `${detail.code}: ${detail.message}${errorId}`
  }
  return action.error.value
}

async function refreshMigration(force = false) {
  const id = selectedMigrationId.value.trim()
  if (!id || !props.apiPath) {
    detail.value = null
    readError.value = null
    readNotFound.value = false
    return
  }
  if (readPending.value && !force) return
  const seq = ++readSeq
  readPending.value = true
  readError.value = null
  readNotFound.value = false
  try {
    let found: MigrationDetail
    try {
      found = await consoleApi<MigrationDetail>(
        `${props.apiPath}/migrations/${encodeURIComponent(id)}`
      )
    } catch (sourceError) {
      const current = detail.value?.migration
      if (statusCode(sourceError) !== 404 || !current || current.targetCellId === props.cell)
        throw sourceError
      // Cutover moves the canonical container row to the target cell. Follow the
      // same container-scoped migration there so monitoring does not stop at the
      // exact moment the operator is waiting for cutover evidence.
      found = await consoleApi<MigrationDetail>(
        `${standaloneApiPath(current.targetCellId, current.teamId, current.containerName)}/migrations/${encodeURIComponent(id)}`
      )
    }
    if (seq !== readSeq) return
    detail.value = { migration: found.migration, steps: found.steps ?? [] }
  } catch (e) {
    if (seq !== readSeq) return
    // During cutover the canonical container row moves to the target cell. Keep
    // the last good evidence visible and explain the cell switch instead of
    // blanking the operator's only copy of the migration state.
    readNotFound.value = statusCode(e) === 404
    readError.value = errorText(e)
  } finally {
    if (seq === readSeq) readPending.value = false
  }
}

watch(
  [selectedMigrationId, () => props.apiPath],
  () => {
    void refreshMigration(true)
  },
  { immediate: true }
)
watch(
  () => route.query.migration,
  (value) => {
    const id = typeof value === 'string' ? value : ''
    if (id && id !== selectedMigrationId.value) {
      selectedMigrationId.value = id
      lookupId.value = id
    }
  }
)

const polling = computed(
  () =>
    activeMigration.value ||
    // A transient failed first read must not permanently silence the monitor.
    // A plain 404 is different: the id/container path itself is wrong (or the
    // canonical row moved before any successful read), so retrying the same
    // source-cell URL forever would only hide that operator action is needed.
    (!!selectedMigrationId.value && readError.value !== null && !readNotFound.value)
)
useVisiblePolling(() => refreshMigration(), 4000, polling)

function replaceMigrationQuery(id: string | null) {
  const query = { ...route.query }
  if (id) query.migration = id
  else delete query.migration
  void router.replace({ query }).catch(() => undefined)
}

function followMigration(id: string) {
  selectedMigrationId.value = id
  lookupId.value = id
  writeStoredMigrationId(id)
  replaceMigrationQuery(id)
}

function stopFollowing() {
  selectedMigrationId.value = ''
  lookupId.value = ''
  detail.value = null
  readError.value = null
  readNotFound.value = false
  writeStoredMigrationId('')
  replaceMigrationQuery(null)
}

const lookupError = ref<string | null>(null)
function openLookup() {
  lookupError.value = null
  const id = lookupId.value.trim()
  if (!id) {
    lookupError.value = 'Enter a migration id.'
    return
  }
  if (/\s/.test(id) || id.length > 255) {
    lookupError.value = 'Migration ids cannot contain whitespace and are at most 255 characters.'
    return
  }
  followMigration(id)
}

function switchToTargetCell() {
  if (!migration.value) return
  selectedCellId.value = migration.value.targetCellId
}

/* ---------------- plan ---------------- */
const targetCellId = ref('')
const cutoverMode = ref<'manual' | 'automatic'>('manual')
const sourceRetentionHours = ref(24)
const acknowledgeAutomaticEndpointChange = ref(false)
const planError = ref<string | null>(null)

const targetCells = computed(() =>
  cells.value.filter((cell) => cell.cellId !== props.cell && cell.status !== 'DRAINING')
)
watch(
  targetCells,
  (list) => {
    // A migration moves secrets and causes downtime, so the target is never
    // pre-selected: require the operator to make that choice explicitly.
    if (targetCellId.value && !list.some((cell) => cell.cellId === targetCellId.value)) {
      targetCellId.value = ''
    }
  },
  { immediate: true }
)

const sourceCell = computed(() => cells.value.find((cell) => cell.cellId === props.cell))
const selectedTargetCell = computed(() =>
  cells.value.find((cell) => cell.cellId === targetCellId.value)
)
const planningEndpoints = computed(() =>
  targetCellId.value
    ? migrationPlanningEndpoints(
        props.container.publicPorts ?? [],
        sourceCell.value?.capabilities ?? null,
        selectedTargetCell.value?.capabilities ?? null
      )
    : []
)
const planningAckNeeded = computed(() => migrationPlanningAckRequired(planningEndpoints.value))
const targetPublicTcpMissing = computed(
  () =>
    planningEndpoints.value.length > 0 &&
    planningEndpoints.value.some((row) => row.targetAddress === null)
)
const automaticAckMissing = computed(
  () =>
    cutoverMode.value === 'automatic' &&
    planningAckNeeded.value &&
    !acknowledgeAutomaticEndpointChange.value
)
const planningEndpointFingerprint = computed(() =>
  JSON.stringify(
    planningEndpoints.value.map((row) => [
      row.portName,
      row.sourceHostPort,
      row.sourceAddress,
      row.targetAddress,
    ])
  )
)
// The acknowledgement is for the exact previewed endpoint diff, not for
// automatic cutover in general: changing the target or the diff requires a
// fresh deliberate check.
watch([targetCellId, planningEndpointFingerprint], () => {
  acknowledgeAutomaticEndpointChange.value = false
})

const callerKeyMemory = new Map<string, string>()
function attemptId(): string {
  const cryptoApi = globalThis.crypto
  if (cryptoApi?.randomUUID) return cryptoApi.randomUUID()
  return `${Date.now().toString(16)}${Math.random().toString(16).slice(2, 18)}`
}
function migrationDraftKey() {
  return JSON.stringify([
    'container-migration',
    props.container.containerId,
    targetCellId.value,
    cutoverMode.value,
    sourceRetentionHours.value,
  ])
}
function callerKeyForDraft(): { key: string; draftKey: string } {
  const draftKey = migrationDraftKey()
  const memory = callerKeyMemory.get(draftKey)
  try {
    const stored = window.sessionStorage.getItem(draftKey)
    if (stored) return { key: stored, draftKey }
  } catch {
    if (memory) return { key: memory, draftKey }
  }
  const key = `console-${attemptId()}`.slice(0, 255)
  callerKeyMemory.set(draftKey, key)
  try {
    window.sessionStorage.setItem(draftKey, key)
  } catch {
    /* the in-memory key still makes retries inside this page idempotent */
  }
  return { key, draftKey }
}
function clearCallerKey(draftKey: string) {
  callerKeyMemory.delete(draftKey)
  try {
    window.sessionStorage.removeItem(draftKey)
  } catch {
    /* best-effort cleanup only */
  }
}

const canSubmitPlan = computed(
  () =>
    !!targetCellId.value &&
    Number.isInteger(sourceRetentionHours.value) &&
    sourceRetentionHours.value >= 1 &&
    sourceRetentionHours.value <= 168 &&
    !automaticAckMissing.value &&
    !action.pending.value
)

async function submitPlan() {
  planError.value = null
  if (!canSubmitPlan.value) {
    planError.value = automaticAckMissing.value
      ? 'Acknowledge the public TCP endpoint change before arming automatic cutover.'
      : 'Choose a target cell and a source retention window from 1 to 168 hours.'
    return
  }
  const attempt = callerKeyForDraft()
  const body: Record<string, unknown> = {
    targetCellId: targetCellId.value,
    callerKey: attempt.key,
    cutoverMode: cutoverMode.value,
    sourceRetentionHours: sourceRetentionHours.value,
  }
  if (cutoverMode.value === 'automatic' && acknowledgeAutomaticEndpointChange.value) {
    body.acknowledgeEndpointChange = true
  }
  const created = await action.run(
    () =>
      consoleApi<MigrationMutationResult>(`${props.apiPath}/migrations`, {
        method: 'POST',
        body,
      }),
    {
      success: (result) =>
        result.resumed ? 'existing migration resumed' : 'migration planned — monitoring started',
    }
  )
  if (created === undefined) {
    planError.value = mutationErrorText()
    return
  }
  clearCallerKey(attempt.draftKey)
  detail.value = { migration: created.migration, steps: [] }
  followMigration(created.migration.migrationId)
  await refreshMigration(true)
}

/* ---------------- rollback ---------------- */
const rollbackOpen = ref(false)
const rollbackReason = ref('')
const rollbackError = ref<string | null>(null)
const rollbackAvailable = computed(
  () => migration.value !== null && canRollbackContainerMigration(migration.value.state)
)
function openRollback() {
  rollbackReason.value = ''
  rollbackError.value = null
  rollbackOpen.value = true
}
function closeRollback() {
  if (!action.pending.value) rollbackOpen.value = false
}
async function submitRollback() {
  const current = migration.value
  if (!current || !rollbackAvailable.value) return
  rollbackError.value = null
  const body = rollbackReason.value.trim() ? { reason: rollbackReason.value.trim() } : {}
  const done = await action.run(
    () =>
      consoleApi<MigrationMutationResult>(
        `${props.apiPath}/migrations/${encodeURIComponent(current.migrationId)}/rollback`,
        { method: 'POST', body }
      ),
    { success: 'migration rollback requested' }
  )
  if (done === undefined) {
    rollbackError.value = mutationErrorText()
    return
  }
  rollbackOpen.value = false
  detail.value = { migration: done.migration, steps: steps.value }
  await refreshMigration(true)
}

/* ---------------- cutover confirmation ---------------- */
const cutoverOpen = ref(false)
const acknowledgeCutoverEndpointChange = ref(false)
const cutoverError = ref<string | null>(null)
const cutoverAvailable = computed(
  () =>
    migration.value !== null &&
    migration.value.state === 'awaiting-cutover' &&
    migration.value.cutoverMode === 'manual'
)
function openCutover() {
  acknowledgeCutoverEndpointChange.value = false
  cutoverError.value = null
  cutoverOpen.value = true
}
function closeCutover() {
  if (!action.pending.value) cutoverOpen.value = false
}
async function submitCutover() {
  const current = migration.value
  if (!current || !cutoverAvailable.value) return
  if (endpointAckNeeded.value && !acknowledgeCutoverEndpointChange.value) return
  cutoverError.value = null
  const body: Record<string, unknown> = {
    endpointDiffDigest: current.endpointDiffDigest,
  }
  if (endpointAckNeeded.value) body.acknowledgeEndpointChange = true
  const done = await action.run(
    () =>
      consoleApi<MigrationMutationResult>(
        `${props.apiPath}/migrations/${encodeURIComponent(current.migrationId)}/confirm-cutover`,
        { method: 'POST', body }
      ),
    { success: 'cutover confirmed — point of no return reached' }
  )
  if (done === undefined) {
    cutoverError.value = mutationErrorText()
    return
  }
  cutoverOpen.value = false
  detail.value = { migration: done.migration, steps: steps.value }
  await refreshMigration(true)
}

const fmtDate = (iso: string | null | undefined) => (iso ? new Date(iso).toLocaleString() : '—')
</script>

<template>
  <div style="display: flex; flex-direction: column; gap: 16px" data-container-migration>
    <section class="card" style="padding: 16px">
      <div
        style="
          display: flex;
          justify-content: space-between;
          gap: 16px;
          align-items: flex-start;
          flex-wrap: wrap;
        "
      >
        <div>
          <div class="sec-t" style="font-size: 14px">Cross-cell migration</div>
          <p class="muted" style="font-size: 12.5px; margin: 5px 0 0; max-width: 760px">
            Move this app and its volumes to another cell with a planned downtime window. The
            migration freezes app mutations, quiesces the source before its final backup, verifies
            the target, and only then moves routes and public TCP endpoints. Selecting the target
            cell also trusts it with this app's secrets.
          </p>
        </div>
        <UiButton v-if="migration" variant="secondary" size="sm" @click="stopFollowing"
          >Stop following</UiButton
        >
      </div>
    </section>

    <UiBanner v-if="readError" tone="err" icon="warn" data-migration-read-error>
      <div>
        {{ readError }}
        <div
          v-if="readNotFound && migration"
          class="muted"
          style="font-size: 12px; margin-top: 4px"
        >
          The container is no longer readable on {{ props.cell }}. If cutover moved it, switch to
          <span class="mono">{{ migration.targetCellId }}</span> and open this page again.
        </div>
      </div>
    </UiBanner>

    <section
      v-if="migration"
      class="card"
      style="padding: 0"
      :data-migration-state="migration.state"
      data-migration-monitor
    >
      <div
        style="
          padding: 16px;
          border-bottom: 1px solid var(--b1);
          display: flex;
          justify-content: space-between;
          gap: 14px;
          flex-wrap: wrap;
        "
      >
        <div style="min-width: 0">
          <div style="display: flex; align-items: center; gap: 8px; flex-wrap: wrap">
            <span class="sec-t" style="font-size: 14px">Migration</span>
            <span class="mono" style="font-size: 12.5px" data-migration-id>{{
              migration.migrationId
            }}</span>
            <UiBadge :tone="migrationStateTone(migration.state)" dot data-state-badge>{{
              migrationStateLabel(migration.state)
            }}</UiBadge>
            <UiBadge tone="neu">{{ migration.cutoverMode }} cutover</UiBadge>
          </div>
          <div class="muted mono" style="font-size: 12.5px; margin-top: 7px" data-migration-cells>
            {{ migration.sourceCellId }} → {{ migration.targetCellId }}
          </div>
          <div class="muted" style="font-size: 12px; margin-top: 4px">
            created {{ fmtDate(migration.createdAt) }} · updated {{ fmtDate(migration.updatedAt) }}
            <template v-if="migration.terminalAt">
              · terminal {{ fmtDate(migration.terminalAt) }}</template
            >
          </div>
        </div>
        <div style="display: flex; gap: 8px; align-items: flex-start; flex-wrap: wrap">
          <UiButton
            v-if="migration.state === 'done' && !movedToTarget"
            variant="primary"
            size="sm"
            data-switch-target
            @click="switchToTargetCell"
            >Switch to {{ migration.targetCellId }}</UiButton
          >
          <UiButton
            v-if="cutoverAvailable"
            variant="primary"
            size="sm"
            data-open-cutover
            @click="openCutover"
            >Confirm cutover</UiButton
          >
          <UiButton
            v-if="rollbackAvailable"
            variant="secondary"
            size="sm"
            data-open-rollback
            :disabled="action.pending.value"
            @click="openRollback"
            >Roll back</UiButton
          >
        </div>
      </div>

      <div style="padding: 16px; display: flex; flex-direction: column; gap: 16px">
        <UiBanner v-if="migration.conflict" tone="err" icon="warn" data-migration-conflict>
          <div>
            <b>Conflict — automatic migration is stopped.</b>
            <span v-if="migration.errorCode" class="mono" style="margin-left: 6px">{{
              migration.errorCode
            }}</span>
            <div style="margin-top: 4px">{{ migration.errorMessage }}</div>
            <div class="muted" style="font-size: 12px; margin-top: 6px">
              Nothing is overwritten automatically. Inspect the target evidence before changing
              anything externally.
              <template v-if="rollbackAvailable"
                >Rollback remains available because cutover has not started.</template
              >
              <template v-else
                >Because cutover has started, rollback is closed; follow the operations
                runbook.</template
              >
            </div>
            <dl
              v-if="conflictRows.length"
              style="
                display: grid;
                grid-template-columns: max-content minmax(0, 1fr);
                gap: 5px 12px;
                margin: 10px 0 0;
                font-size: 12px;
              "
              data-conflict-details
            >
              <template v-for="row in conflictRows" :key="row.key">
                <dt class="mono muted">{{ row.key }}</dt>
                <dd class="mono" style="margin: 0; overflow-wrap: anywhere">{{ row.value }}</dd>
              </template>
            </dl>
          </div>
        </UiBanner>
        <UiBanner
          v-else-if="migration.errorCode || migration.errorMessage"
          tone="warn"
          icon="warn"
          data-migration-error
        >
          <span v-if="migration.errorCode" class="mono">{{ migration.errorCode }}</span>
          {{ migration.errorMessage }}
        </UiBanner>
        <UiBanner
          v-if="migration.state === 'awaiting-cutover' && migration.cutoverMode === 'automatic'"
          tone="info"
          icon="info"
          data-automatic-cutover
        >
          Automatic cutover is armed with the creation-time endpoint digest. The reconciler confirms
          it when this state is reached.
        </UiBanner>
        <UiBanner
          v-if="migration.state === 'done'"
          tone="info"
          icon="info"
          data-migration-done-note
        >
          The target applied the cutover publication. Source data remains retained until
          <span class="mono">{{ fmtDate(migration.sourceRetainUntil) }}</span>; use the target cell
          for the app's normal detail view.
        </UiBanner>
        <UiBanner
          v-if="migration.state === 'rolled-back'"
          tone="info"
          icon="info"
          data-migration-rolled-back-note
        >
          Rollback is terminal. Target volume data was retained rather than deleted; inspect the
          rollback step evidence before cleaning it externally.
        </UiBanner>

        <section aria-label="Migration progress">
          <div class="sec-t" style="font-size: 13px; margin-bottom: 8px">Progress</div>
          <ol
            style="
              list-style: none;
              padding: 0;
              margin: 0;
              display: flex;
              gap: 6px;
              flex-wrap: wrap;
            "
            data-migration-timeline
          >
            <li
              v-for="entry in timeline"
              :key="entry.state"
              :data-state="entry.state"
              :data-status="entry.status"
              class="mono"
              style="
                font-size: 11.5px;
                padding: 4px 7px;
                border-radius: 999px;
                border: 1px solid var(--b1);
              "
              :style="{
                color:
                  entry.status === 'pending'
                    ? 'var(--t3)'
                    : entry.status === 'interrupted'
                      ? 'var(--err)'
                      : 'var(--t1)',
                background: entry.status === 'current' ? 'var(--accent-soft)' : 'transparent',
                borderColor: entry.status === 'current' ? 'var(--accent)' : 'var(--b1)',
              }"
              >{{ entry.label }}</li
            >
          </ol>
        </section>

        <section aria-label="Public TCP endpoint handoff">
          <div class="sec-t" style="font-size: 13px; margin-bottom: 8px">Endpoint handoff</div>
          <p
            v-if="plannedEndpoints.length === 0"
            class="muted"
            style="font-size: 12.5px; margin: 0"
            data-no-public-tcp
          >
            No public TCP exposures move. HTTP hostnames stay attached to the app and follow its
            placement at cutover.
          </p>
          <table v-else class="tbl" data-endpoint-plan>
            <thead
              ><tr
                ><th>Port</th><th>Source endpoint</th><th>Target endpoint</th
                ><th>Allowed CIDRs</th></tr
              ></thead
            >
            <tbody>
              <tr
                v-for="row in plannedEndpoints"
                :key="row.portName"
                :data-endpoint-port="row.portName"
              >
                <td class="mono">{{ row.portName }}</td>
                <td class="mono">{{
                  migrationEndpointText(row.sourceAddress, row.sourceHostPort)
                }}</td>
                <td class="mono">
                  {{ migrationEndpointText(row.targetAddress, row.targetHostPort) }}
                  <span v-if="row.targetPortPending" class="muted">· port assigned at cutover</span>
                </td>
                <td class="mono sm">{{
                  row.allowCidrs.length ? row.allowCidrs.join(', ') : 'open'
                }}</td>
              </tr>
            </tbody>
          </table>
          <div
            class="muted mono"
            style="font-size: 11.5px; margin-top: 6px; overflow-wrap: anywhere"
            data-endpoint-digest
          >
            endpoint diff digest {{ migration.endpointDiffDigest }}
          </div>
          <div
            v-if="recordedEndpointChanges.length"
            style="margin-top: 10px"
            data-recorded-endpoint-changes
          >
            <div class="sec-t" style="font-size: 12.5px; margin-bottom: 5px"
              >Recorded cutover changes</div
            >
            <ul class="mono" style="margin: 0; padding-left: 18px; font-size: 12px">
              <li v-for="row in recordedEndpointChanges" :key="row.portName">
                {{ row.portName }}:
                {{ migrationEndpointText(row.sourceAddress, row.sourceHostPort) }} →
                {{ migrationEndpointText(row.targetAddress, row.targetHostPort) }}
              </li>
            </ul>
          </div>
        </section>

        <section aria-label="Migration steps">
          <div class="sec-t" style="font-size: 13px; margin-bottom: 8px">Step evidence</div>
          <table class="tbl" data-migration-steps>
            <thead
              ><tr
                ><th>Step</th><th>Attempt</th><th>Status</th><th>Evidence</th><th>Finished</th></tr
              ></thead
            >
            <tbody>
              <tr v-if="steps.length === 0">
                <td colspan="5" class="muted" style="padding: 14px"
                  >No step attempts recorded yet.</td
                >
              </tr>
              <tr
                v-for="step in steps"
                v-else
                :key="`${step.stepKey}:${step.attempt}`"
                :data-step="step.stepKey"
                :data-attempt="step.attempt"
              >
                <td class="mono">{{ step.stepKey }}</td>
                <td class="num">{{ step.attempt }}</td>
                <td
                  ><UiBadge :tone="migrationStepStatusTone(step.status)">{{
                    step.status
                  }}</UiBadge></td
                >
                <td class="sm" style="max-width: 520px">
                  <div v-if="migrationStepWaiting(step)" class="mono" data-step-waiting
                    >waiting: {{ migrationStepWaiting(step) }}</div
                  >
                  <div
                    v-if="step.error"
                    class="mono"
                    style="color: var(--err); overflow-wrap: anywhere"
                    data-step-error
                  >
                    {{ step.error.code }}: {{ step.error.message }}
                    <span v-if="step.error.retryable === false">(non-retryable)</span>
                  </div>
                  <details v-if="migrationStepErrorDetails(step)" style="margin-top: 4px">
                    <summary class="muted">error details</summary>
                    <pre
                      class="mono"
                      style="
                        white-space: pre-wrap;
                        overflow-wrap: anywhere;
                        margin: 5px 0 0;
                        font-size: 11.5px;
                      "
                      >{{ migrationStepErrorDetails(step) }}</pre>
                  </details>
                  <div v-if="step.cellOpId" class="muted mono"
                    >cell operation {{ step.cellOpId }}</div
                  >
                  <div v-if="step.publicationRevision != null" class="muted mono">
                    publication {{ step.publicationCellId }}#{{ step.publicationRevision }}
                  </div>
                  <details v-if="step.output" style="margin-top: 4px">
                    <summary class="muted">output</summary>
                    <pre
                      class="mono"
                      style="
                        white-space: pre-wrap;
                        overflow-wrap: anywhere;
                        margin: 5px 0 0;
                        font-size: 11.5px;
                      "
                      >{{ migrationEvidenceText(step.output) }}</pre>
                  </details>
                </td>
                <td class="sm">{{ fmtDate(step.finishedAt) }}</td>
              </tr>
            </tbody>
          </table>
        </section>
      </div>
    </section>

    <section v-else class="card" style="padding: 16px" data-migration-empty>
      <div class="sec-t" style="font-size: 14px">No migration is being followed</div>
      <p class="muted" style="font-size: 12.5px; margin: 6px 0 12px; max-width: 720px">
        The migration API is keyed by migration id and does not currently expose a container-scoped
        list. Start a plan here, or paste the id returned by the API or runbook. The id is kept in
        this page's URL while you follow it.
      </p>
      <form
        style="display: flex; gap: 8px; align-items: center; flex-wrap: wrap"
        data-migration-lookup
        @submit.prevent="openLookup"
      >
        <input
          v-model="lookupId"
          class="inp mono"
          style="width: min(360px, 100%)"
          aria-label="Migration id"
          placeholder="mig_…"
          autocomplete="off"
        />
        <UiButton variant="secondary" type="submit">Open migration</UiButton>
      </form>
      <p
        v-if="lookupError"
        role="alert"
        style="color: var(--err); font-size: 12.5px; margin: 7px 0 0"
        >{{ lookupError }}</p
      >
    </section>

    <section v-if="canPlanMigration" class="card" style="padding: 16px" data-migration-plan>
      <div class="sec-t" style="font-size: 14px">Plan a migration</div>
      <p class="muted" style="font-size: 12.5px; margin: 6px 0 12px; max-width: 760px">
        Planning validates the frozen deployment, target capabilities, service-binding conflicts,
        backup path and public TCP capacity. Creation is fail-closed on planes where the migration
        executors are not installed; the exact plane error is shown here instead of pretending that
        a migration started.
      </p>
      <form
        style="
          display: grid;
          grid-template-columns: repeat(auto-fit, minmax(190px, 1fr));
          gap: 12px;
          align-items: end;
        "
        data-plan-form
        @submit.prevent="submitPlan"
      >
        <label class="dlg-field"
          >Target cell
          <UiSelect v-model="targetCellId" aria-label="Target cell" data-target-cell>
            <option value="" disabled>Choose a cell</option>
            <option v-for="cell in targetCells" :key="cell.cellId" :value="cell.cellId">{{
              cell.cellId
            }}</option>
          </UiSelect>
        </label>
        <label class="dlg-field"
          >Cutover
          <UiSelect v-model="cutoverMode" aria-label="Cutover mode" data-cutover-mode>
            <option value="manual">manual confirmation</option>
            <option value="automatic">automatic when verified</option>
          </UiSelect>
        </label>
        <label class="dlg-field"
          >Source retention (hours)
          <input
            v-model.number="sourceRetentionHours"
            class="inp mono"
            type="number"
            min="1"
            max="168"
            aria-label="Source retention hours"
            data-retention
          />
        </label>
        <div v-if="planningEndpoints.length" style="grid-column: 1 / -1" data-plan-endpoint-preview>
          <div class="sec-t" style="font-size: 12.5px; margin-bottom: 5px">
            Public TCP endpoint preview
          </div>
          <table class="tbl">
            <thead
              ><tr><th>Port</th><th>Source endpoint</th><th>Target endpoint</th></tr></thead
            >
            <tbody>
              <tr v-for="row in planningEndpoints" :key="row.portName">
                <td class="mono">{{ row.portName }}</td>
                <td class="mono">{{
                  migrationEndpointText(row.sourceAddress, row.sourceHostPort)
                }}</td>
                <td class="mono">
                  {{ migrationEndpointText(row.targetAddress, row.targetHostPort) }}
                  <span class="muted">· port assigned at cutover</span>
                </td>
              </tr>
            </tbody>
          </table>
          <p
            v-if="targetPublicTcpMissing"
            style="color: var(--err); font-size: 12px; margin: 6px 0 0"
            data-target-public-tcp-missing
          >
            The selected target does not report a public TCP pool; the plane will refuse this plan
            until that capability exists.
          </p>
          <p
            v-else-if="planningAckNeeded"
            class="muted"
            style="font-size: 12px; margin: 6px 0 0"
            data-planning-endpoint-change
          >
            The public TCP edge address changes. Automatic cutover requires the acknowledgement
            below before it can be armed.
          </p>
        </div>
        <label v-if="cutoverMode === 'automatic'" class="chk-inline" style="align-self: center">
          <input
            v-model="acknowledgeAutomaticEndpointChange"
            type="checkbox"
            aria-label="Acknowledge automatic endpoint change"
            data-automatic-ack
          />
          <span>Acknowledge the endpoint change if the target public TCP address differs</span>
        </label>
        <div style="display: flex; justify-content: flex-end; gap: 8px; grid-column: 1 / -1">
          <UiButton variant="primary" type="submit" :disabled="!canSubmitPlan" data-plan-submit>
            {{ action.pending.value ? 'Planning…' : 'Plan migration' }}
          </UiButton>
        </div>
      </form>
      <p
        v-if="targetCells.length === 0"
        class="muted"
        style="font-size: 12.5px; margin: 8px 0 0"
        data-no-target-cells
      >
        No other ACTIVE cell is available as a target.
      </p>
      <p
        v-if="planError"
        role="alert"
        style="color: var(--err); font-size: 12.5px; margin: 8px 0 0"
        data-plan-error
        >{{ planError }}</p
      >
    </section>

    <UiDialog
      :open="rollbackOpen"
      label="Roll back migration"
      width="480px"
      alert
      :static="action.pending.value"
      @close="closeRollback"
    >
      <template #title>Roll back migration?</template>
      <form class="dlg-body" data-rollback-form @submit.prevent="submitRollback">
        <p class="muted" style="font-size: 13px; margin: 0">
          Rollback stops migration data work, removes the target shadow once it is proven gone,
          restarts the exact frozen deployment on the source, and keeps target volume data retained
          rather than deleting it. This is available only before cutover.
        </p>
        <label class="dlg-field"
          >Reason (optional)
          <input
            v-model="rollbackReason"
            class="inp"
            aria-label="Rollback reason"
            maxlength="1024"
            autocomplete="off"
          />
        </label>
        <p
          v-if="rollbackError"
          role="alert"
          style="color: var(--err); font-size: 12.5px; margin: 0"
          >{{ rollbackError }}</p
        >
        <div class="dlg-acts">
          <UiButton
            variant="secondary"
            type="button"
            :disabled="action.pending.value"
            @click="closeRollback"
            >Cancel</UiButton
          >
          <UiButton
            variant="primary"
            type="submit"
            :disabled="action.pending.value"
            data-rollback-submit
          >
            {{ action.pending.value ? 'Requesting…' : 'Request rollback' }}
          </UiButton>
        </div>
      </form>
    </UiDialog>

    <UiDialog
      :open="cutoverOpen"
      label="Confirm migration cutover"
      width="min(560px, 100%)"
      alert
      :static="action.pending.value"
      @close="closeCutover"
    >
      <template #title>Confirm cutover?</template>
      <form class="dlg-body" data-cutover-form @submit.prevent="submitCutover">
        <p class="muted" style="font-size: 13px; margin: 0">
          Cutover is the point of no return: placement, hostnames and public TCP move to
          <span class="mono">{{ migration?.targetCellId }}</span>, and rollback closes. The request
          is bound to digest
          <span class="mono" style="overflow-wrap: anywhere">{{
            migration?.endpointDiffDigest
          }}</span>; if the migration changed since this page read it, the plane refuses
          confirmation.
        </p>
        <table v-if="plannedEndpoints.length" class="tbl" data-cutover-endpoint-review>
          <thead
            ><tr><th>Port</th><th>Source</th><th>Target</th></tr></thead
          >
          <tbody>
            <tr v-for="row in plannedEndpoints" :key="row.portName">
              <td class="mono">{{ row.portName }}</td>
              <td class="mono">{{
                migrationEndpointText(row.sourceAddress, row.sourceHostPort)
              }}</td>
              <td class="mono">
                {{ migrationEndpointText(row.targetAddress, row.targetHostPort) }}
                <span v-if="row.targetPortPending" class="muted">· port assigned at cutover</span>
              </td>
            </tr>
          </tbody>
        </table>
        <label v-if="endpointAckNeeded" class="chk-inline">
          <input
            v-model="acknowledgeCutoverEndpointChange"
            type="checkbox"
            aria-label="Acknowledge endpoint change"
            data-cutover-ack
          />
          <span>
            I acknowledge that the public TCP edge address changes. The exact target host port is
            assigned during cutover and recorded in the migration evidence.
          </span>
        </label>
        <p
          v-if="cutoverError"
          role="alert"
          style="color: var(--err); font-size: 12.5px; margin: 0"
          >{{ cutoverError }}</p
        >
        <div class="dlg-acts">
          <UiButton
            variant="secondary"
            type="button"
            :disabled="action.pending.value"
            @click="closeCutover"
            >Cancel</UiButton
          >
          <UiButton
            variant="primary"
            type="submit"
            :disabled="
              action.pending.value || (endpointAckNeeded && !acknowledgeCutoverEndpointChange)
            "
            data-cutover-submit
            >{{ action.pending.value ? 'Confirming…' : 'Confirm cutover' }}</UiButton
          >
        </div>
      </form>
    </UiDialog>
  </div>
</template>
