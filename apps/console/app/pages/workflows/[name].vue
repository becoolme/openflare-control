<script setup lang="ts">
import { paramText } from '~/utils/routeParam'
import { workerPath } from "~/utils/workerPath"
import { useI18n } from '~/composables/useI18n'
/** Real workflow detail: instances are created/inspected/driven through
 *  workflow ops (WF_CREATE/WF_GET/WF_ACTION/WF_DELETE). The engine runs
 *  on the cell; ops without a connected cell stay PENDING and the page
 *  shows that truthfully. */
definePageMeta({
  key: (route) => route.fullPath,
  nav: 'Workflows',
  crumbs: (r) => [{ label: 'workers', to: '/workers' }, { label: 'workflows', to: '/workflows' }, { label: paramText(r.params.name), dynamic: true }],
})
const { t } = useI18n()
const route = useRoute()
const wfName = computed(() => String((route.params as { name?: string }).name))
const { activeCell } = useCellSelection()
const action = useAction()

/* resolve workflow row through the services catalog */
interface WfRow {
  workflowId: string
  workerId: string
  name: string
  className: string
  teamId: string
}
const wf = ref<WfRow | null>(null)
const notFound = ref(false)
const loadError = ref<string | null>(null)
const workerRef = computed(() => {
  if (!wf.value) return null
  const [teamId, ...parts] = wf.value.workerId.split(':')
  return { teamId: teamId ?? '', name: parts.join(':') }
})
let lookup = 0
async function resolveWf() {
  const request = ++lookup
  wf.value = null
  notFound.value = false
  loadError.value = null
  if (!activeCell.value) {
    loadError.value = t('workflowDetail.noCell')
    return
  }
  try {
    const data = await consoleApi<{ workflows: WfRow[] }>(
      `/api/v1/cells/${encodeURIComponent(activeCell.value)}/services`
    )
    if (request !== lookup) return
    const matches = data.workflows.filter((w) => w.name === wfName.value && (!route.query.workerId || w.workerId === route.query.workerId))
    wf.value = matches.length === 1 ? matches[0]! : null
    notFound.value = !wf.value
  } catch (e) {
    if (request !== lookup) return
    wf.value = null
    notFound.value = false
    loadError.value = e instanceof Error ? e.message : String(e)
  }
}
watch(activeCell, () => { void resolveWf() }, { immediate: true })

const wfBase = computed(() => {
  const w = workerRef.value
  if (!w || !wf.value) return ''
  return `/api/v1/cells/${encodeURIComponent(activeCell.value)}/teams/${encodeURIComponent(w.teamId)}/workers/${encodeURIComponent(w.name)}/workflows/${encodeURIComponent(wf.value.name)}`
})

async function runOp(kind: string, extra: Record<string, unknown> = {}) {
  return action.run(
    async () => {
      const cell = activeCell.value
      const submitted = await consoleApi<{ opId: string }>(wfBase.value + '/ops', {
        method: 'POST',
        body: { kind, ...extra },
      })
      return waitForOp(cell, submitted.opId, 15_000)
    },
    { silent: true }
  )
}

/** Display label for an engine-reported status; statuses outside the
 *  known set are shown verbatim instead of a missing catalog key. */
function statusLabel(status: string): string {
  const key = `workflowDetail.status.${status}`
  const translated = t(key)
  return translated === key ? status : translated
}

/** Display label for an engine action verb; unknown verbs stay verbatim.
 *  The verb sent to the plane remains the raw engine value. */
function verbLabel(verb: string): string {
  const key = `workflowDetail.verb.${verb}`
  const translated = t(key)
  return translated === key ? verb : translated
}

const failedWord = () => t('workflowDetail.failedWord')

const eventType = ref('')
const eventPayload = ref('{}')
const eventPayloadError = ref('')
const observedStatus = ref('')
const {
  data: recent,
  pending: instancesPending,
  error: instancesError,
  refresh: refreshInstances,
} = useLazyAsyncData(
  () => `wf-instances:${wfBase.value}:${observedStatus.value}`,
  () => wfBase.value ? consoleApi<{ instances: { id: string; status: string | null; lastSeen: string }[] }>(
    wfBase.value + '/instances' + (observedStatus.value ? '?status=' + encodeURIComponent(observedStatus.value) : '')
  ) : Promise.resolve({ instances: [] })
)
async function sendEvent() {
  const id = inspecting.value?.id
  if (!id || !eventType.value.trim()) return
  let payload: unknown
  try {
    payload = JSON.parse(eventPayload.value)
    eventPayloadError.value = ''
  } catch {
    eventPayloadError.value = t('workflowDetail.error.invalidEventJson')
    return
  }
  const result = await runOp('WF_EVENT', { instanceId: id, eventType: eventType.value, payload })
  if (result?.status !== 'DONE') { if (result) useToasts().err(result.error ?? result.status); return }
  useToasts().ok(t('workflowDetail.eventSent'))
  await submitInspect()
}
/* create instance */
const createOpen = ref(false)
function closeCreate() {
  if (!action.pending.value) createOpen.value = false
}
const instanceParams = ref('{}')
const instanceParamsError = ref('')
const lastCreated = ref<string | null>(null)
async function submitCreate() {
  let params: unknown = {}
  try {
    params = instanceParams.value.trim() ? JSON.parse(instanceParams.value) : {}
  } catch {
    instanceParamsError.value = t('workflowDetail.error.paramsInvalidJson')
    return
  }
  instanceParamsError.value = ''

  const op = await runOp('WF_CREATE', { params })
  // Undefined means the pending guard blocked a duplicate submit (a real
  // failure already surfaced its own toast) — not an engine failure.
  if (!op) return
  if (op.status === 'DONE') {
    const result = op.result as { instanceId?: string; id?: string }
    lastCreated.value = result?.instanceId ?? result?.id ?? null
    useToasts().ok(t('workflowDetail.instanceCreated', { detail: lastCreated.value ? `: ${lastCreated.value}` : '' }))
    createOpen.value = false
    if (lastCreated.value) inspectId.value = lastCreated.value
    await refreshInstances()
    instanceParams.value = '{}'
    instanceParamsError.value = ''
  } else {
    useToasts().err(t('workflowDetail.createFailed', { status: op.status ?? failedWord(), error: op.error ?? t('workflowDetail.opDidNotCompleteNoCell') }))
  }
}

/* inspect instance */
const inspectId = ref('')
const inspecting = ref<{ id: string; body: string } | null>(null)
async function submitInspect() {
  const id = inspectId.value.trim()
  if (!id || action.pending.value) return
  const op = await runOp('WF_GET', { instanceId: id })
  if (id !== inspectId.value.trim()) return
  // Undefined means the pending guard blocked a duplicate submit (a real
  // failure already surfaced its own toast) — not an engine failure.
  if (!op) return
  if (op.status === 'DONE') {
    inspecting.value = { id, body: JSON.stringify(op.result, null, 2) }
    await refreshInstances()
  } else {
    useToasts().err(t('workflowDetail.getFailed', { status: op.status ?? failedWord(), error: op.error ?? t('workflowDetail.opDidNotComplete') }))
  }
}

watch(inspectId, () => { inspecting.value = null })

/* instance action (pause/resume/terminate/restart — engine-defined verbs) */
const terminateOpen = ref(false)
async function sendAction(verb: string) {
  const id = inspectId.value.trim()
  if (!id || action.pending.value) return
  const op = await runOp('WF_ACTION', { instanceId: id, action: verb })
  // runOp returns undefined when the pending guard blocks a duplicate submit
  // (useAction already reported any real failure) — not an engine failure.
  if (!op) return
  if (op.status === 'DONE') {
    useToasts().ok(t('workflowDetail.actionSent', { verb: verbLabel(verb), id }))
    await submitInspect()
  } else {
    useToasts().err(t('workflowDetail.actionFailed', { verb: verbLabel(verb), status: op.status ?? failedWord(), error: op.error ?? t('workflowDetail.opDidNotComplete') }))
  }
}
async function confirmTerminate() {
  terminateOpen.value = false
  await sendAction('terminate')
}
</script>

<template><div class="wrap pg-workflow" style="display: flex; flex-direction: column; gap: 18px">
    <div v-if="notFound" style="padding: 30px 0">
      <h1 style="font-size: 20px; margin: 0 0 8px">{{ t('workflowDetail.notFoundTitle') }}</h1>
      <p class="muted" style="font-size: 13.5px">{{ t('workflowDetail.notFoundBodyBefore') }} <span class="mono">{{ wfName }}</span> {{ t('workflowDetail.notFoundBodyAfter') }}</p>
      <NuxtLink class="lnk" to="/workflows" style="font-size: 13.5px">{{ t('workflowDetail.back') }}</NuxtLink>
    </div>
    <div v-else-if="loadError" style="padding: 30px 0">
      <h1 style="font-size: 20px; margin: 0 0 8px">{{ t('workflowDetail.loadFailed') }}</h1>
      <p role="alert" class="muted" style="font-size: 13.5px; color: var(--err)">{{ loadError }}</p>
      <UiButton variant="secondary" size="sm" @click="resolveWf()">{{ t('common.retry') }}</UiButton>
      <NuxtLink class="lnk" to="/workflows" style="font-size: 13.5px; margin-left: 12px">← Back to workflows</NuxtLink>
    </div>
    <template v-else-if="wf">
    <div style="display: flex; align-items: flex-end; justify-content: space-between; flex-wrap: wrap; gap: 16px">
      <div style="min-width: 0; overflow-wrap: anywhere">
        <div class="gl" style="margin-bottom: 6px">{{ t('workflowDetail.eyebrow') }}</div>
        <h1 style="margin: 0; font-size: 26px; font-weight: 600; letter-spacing: -0.03em; font-family: 'Geist Mono', monospace">{{ wf.name }}</h1>
        <p class="muted" style="margin: 6px 0 0; font-size: 13.5px">{{ t('workflowDetail.classWord') }} <span class="mono" style="color: var(--t2)">{{ wf.className }}</span> · {{ t('workflowDetail.workerWord') }} <NuxtLink v-if="workerRef" :to="workerPath(workerRef)" class="lnk mono">{{ workerRef?.name }}</NuxtLink></p>
      </div>
      <UiButton variant="primary" @click="createOpen = true"><UiIcon name="plus" />{{ t('workflowDetail.newInstance') }}</UiButton>
    </div>

    <ResourceMetricHistory v-if="wfBase" kind="workflow" :path="wfBase + '/stats'" />
    <section class="card" style="padding: 0">
      <div class="card-h">
        <span class="sec-t">{{ t('workflowDetail.recentlyObserved') }}</span>
        <span class="mono dim" style="font-size: 12px">{{ recent?.instances?.length ?? 0 }}</span>
        <div class="card-h-acts">
          <UiSelect v-model="observedStatus" :aria-label="t('workflowDetail.statusAria')" style="width: 150px"><option value="">{{ t('workflowDetail.allStatuses') }}</option><option v-for="status in ['queued','running','waiting','paused','errored','terminated','complete']" :key="status" :value="status">{{ t(`workflowDetail.status.${status}`) }}</option></UiSelect>
          <UiButton variant="secondary" size="sm" @click="refreshInstances()"><UiIcon name="redo" :size="12" />{{ t('common.refresh') }}</UiButton>
        </div>
      </div>
      <div v-if="instancesError" role="alert" style="padding: 14px 16px; color: var(--err); font-size: 13px">
        {{ t('workflowDetail.instancesLoadFailed', { message: instancesError.message }) }}
        <UiButton variant="secondary" size="sm" style="margin-left: 10px" :disabled="instancesPending" @click="refreshInstances()">{{ t('common.retry') }}</UiButton>
      </div>
      <table v-if="recent?.instances?.length" class="tbl">
        <thead><tr><th>{{ t('workflowDetail.instance') }}</th><th style="width: 140px">{{ t('common.status') }}</th><th style="width: 200px">{{ t('workflowDetail.lastSeen') }}</th></tr></thead>
        <tbody><tr v-for="instance in recent.instances" :key="instance.id">
          <td><button type="button" class="row-link wf-inst" :disabled="action.pending.value" :title="t('workflowDetail.inspectTitle', { id: instance.id })" @click="inspectId = instance.id; submitInspect()">{{ instance.id }}</button></td>
          <td class="sm">{{ instance.status ? statusLabel(instance.status) : t('workflowDetail.unknownStatus') }}</td><td class="sm">{{ new Date(instance.lastSeen).toLocaleString() }}</td>
        </tr></tbody>
      </table>
      <p v-else-if="instancesPending" class="pnl-empty" style="padding: 18px 16px">{{ t('workflowDetail.loadingInstances') }}</p>
      <p v-else-if="!instancesError" class="pnl-empty" style="padding: 18px 16px">{{ observedStatus ? t('workflowDetail.noInstancesFiltered', { status: statusLabel(observedStatus) }) : t('workflowDetail.noInstances') }}</p>
    </section>
    <section class="card" style="padding: 0">
      <div class="card-h"><span class="sec-t">{{ t('workflowDetail.inspectSection') }}</span></div>
      <div class="card-b" style="display: flex; flex-wrap: wrap; gap: 8px; align-items: center">
        <input v-model="inspectId" :placeholder="t('workflowDetail.instanceIdPlaceholder')" :aria-label="t('workflowDetail.instanceIdAria')" class="mono" style="flex: 1 1 260px; max-width: 420px" :disabled="action.pending.value" @keydown.enter="submitInspect" />
        <UiButton variant="primary" size="sm" :disabled="action.pending.value" @click="submitInspect">{{ action.pending.value ? t('workflowDetail.working') : t('workflowDetail.inspect') }}</UiButton>
        <div v-if="inspecting" class="card-h-acts">
          <UiButton variant="secondary" size="sm" :disabled="action.pending.value" @click="sendAction('pause')">{{ t('workflowDetail.pause') }}</UiButton>
          <UiButton variant="secondary" size="sm" :disabled="action.pending.value" @click="sendAction('resume')">{{ t('workflowDetail.resume') }}</UiButton>
          <UiButton variant="secondary" size="sm" :disabled="action.pending.value" @click="sendAction('restart')">{{ t('workflowDetail.restart') }}</UiButton>
          <UiButton variant="secondary" size="sm" class="danger" :disabled="action.pending.value" @click="terminateOpen = true">{{ t('workflowDetail.terminate') }}</UiButton>
        </div>
      </div>
      <div v-if="inspecting" class="card-b" style="display: grid; gap: 12px; padding-top: 0">
        <pre class="dlg-pre mono">{{ inspecting.body }}</pre>
        <form class="pnl-form wf-event" @submit.prevent="sendEvent">
          <label class="control-field">{{ t('workflowDetail.eventType') }}<input v-model="eventType" :aria-label="t('workflowDetail.eventType')" placeholder="approval" pattern="[a-zA-Z0-9_.\-]+" maxlength="128" required></label>
          <label class="control-field">{{ t('workflowDetail.payload') }}<textarea
              v-model="eventPayload"
              :aria-label="t('workflowDetail.payloadAria')"
              class="mono"
              rows="2"
              required
              :aria-invalid="!!eventPayloadError"
              :aria-describedby="eventPayloadError ? 'workflow-event-payload-error' : undefined"
              @input="eventPayloadError = ''"
            />
            <span
              v-if="eventPayloadError"
              id="workflow-event-payload-error"
              class="wf-error"
              role="alert"
              >{{ eventPayloadError }}</span
            >
          </label>
          <UiButton type="submit" size="sm" :disabled="action.pending.value">{{ t('workflowDetail.sendEvent') }}</UiButton>
        </form>
      </div>
    </section>

    <UiDialog :open="terminateOpen" :label="t('workflowDetail.terminateDialogLabel')" width="440px" alert @close="terminateOpen = false">
      <template #title>{{ t('workflowDetail.terminateTitle', { id: inspecting?.id ?? inspectId }) }}</template>
      <div class="dlg-body">
        <p class="muted" style="font-size: 13px; margin: 0">
          {{ t('workflowDetail.terminateBody') }}
        </p>
        <div class="dlg-acts">
          <UiButton variant="secondary" @click="terminateOpen = false">{{ t('common.cancel') }}</UiButton>
          <UiButton variant="primary" style="background: var(--err)" :disabled="action.pending.value" @click="confirmTerminate">{{ action.pending.value ? t('workflowDetail.terminating') : t('workflowDetail.terminateConfirm') }}</UiButton>
        </div>
      </div>
    </UiDialog>

    <UiDialog :open="createOpen" width="460px" @close="closeCreate">
      <template #title>{{ t('workflowDetail.createTitle', { name: wf.name }) }}</template>
      <form class="dlg-body" @submit.prevent="submitCreate">
            <label>
              <span class="muted">{{ t('workflowDetail.params') }}</span>
              <textarea
                v-model="instanceParams"
                rows="6"
                class="mono"
                spellcheck="false"
                :aria-invalid="!!instanceParamsError"
                :aria-describedby="instanceParamsError ? 'workflow-instance-params-error' : undefined"
                @input="instanceParamsError = ''"
              />
              <span
                v-if="instanceParamsError"
                id="workflow-instance-params-error"
                class="wf-error"
                role="alert"
                >{{ instanceParamsError }}</span
              >
            </label>
            <div class="dlg-acts">
              <UiButton variant="secondary" type="button" :disabled="action.pending.value" @click="closeCreate">{{ t('common.cancel') }}</UiButton>
              <UiButton variant="primary" type="submit" :disabled="action.pending.value">{{ t('workflowDetail.startInstance') }}</UiButton>
            </div>
          </form>
    </UiDialog>
    </template>
    <UiSkeletonPage v-else :tiles="2" />
  </div></template>

<style scoped>
.wf-error {
  display: block;
  margin-top: 4px;
  color: var(--err);
  font-size: 12px;
}
.wf-event { display: grid; grid-template-columns: minmax(160px, 220px) minmax(0, 1fr) auto; align-items: end; gap: 10px; }
.wf-event textarea { width: 100%; }
.wf-inst { padding: 0; border: 0; background: none; cursor: pointer; }
@media (max-width: 640px) { .wf-event { grid-template-columns: minmax(0, 1fr); } }
</style>
