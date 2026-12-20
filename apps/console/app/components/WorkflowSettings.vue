<script setup lang="ts">
import { useI18n } from '~/composables/useI18n'
import { ConsoleApiError, type ServiceCatalog, type WorkerInfo } from '~/composables/useConsoleApi'
import { useDirtyGuard } from '~/composables/useDirtyGuard'
const props = defineProps<{ cell: string; workflow: ServiceCatalog['workflows'][number] | null }>()
const emit = defineEmits<{ close: []; saved: [number | null] }>()
const existing = props.workflow
/** Mutable copy of the workflow's config etag: refreshed in place after a
 *  412 so the typed edits survive for a reviewed re-save. `editingExisting`
 *  starts as "editing a workflow from props" and flips if a create collides
 *  with a workflow that appeared in the meantime; the identity fields lock
 *  as soon as it flips, because the plane keys the etag check by name. */
const configEtag = ref(existing?.configEtag ?? '')
const editingExisting = ref(!!existing)
const workflowGone = ref(false)
const title = computed(() => (editingExisting.value ? 'Edit workflow' : 'Create workflow'))
const name = ref(existing?.name ?? '')
const className = ref(existing?.className ?? '')
const owner = ref(existing?.workerId ?? '')
const target = ref(existing?.serviceWorkerId ?? '')
const bindingEdit = ref<string | null>(existing?.bindingName ?? null)
const binding = computed({
  get: () =>
    bindingEdit.value ??
    name.value
      .replace(/-/g, '_')
      .replace(/^(?=[0-9])/, '_')
      .slice(0, 64),
  set: (v) => {
    bindingEdit.value = v
  },
})
const steps = ref(existing?.limitsSteps?.toString() ?? '')
const concurrency = ref(existing?.concurrencyLimit?.toString() ?? '')
const admissionMode = ref<'reject' | 'queue' | ''>(existing?.admissionMode ?? '')
const queueDepth = ref(existing?.queueDepthLimit?.toString() ?? '')
const duration = (value: number | null | undefined) => (value == null ? '' : value + 'ms')
const success = ref(duration(existing?.successRetentionMs))
const failure = ref(duration(existing?.errorRetentionMs))
const initialWorkflowDraft = {
  name: name.value,
  className: className.value,
  owner: owner.value,
  target: target.value,
  bindingEdit: bindingEdit.value,
  steps: steps.value,
  concurrency: concurrency.value,
  admissionMode: admissionMode.value,
  queueDepth: queueDepth.value,
  success: success.value,
  failure: failure.value,
}
const workflowDirty = computed(
  () =>
    name.value !== initialWorkflowDraft.name ||
    className.value !== initialWorkflowDraft.className ||
    owner.value !== initialWorkflowDraft.owner ||
    target.value !== initialWorkflowDraft.target ||
    bindingEdit.value !== initialWorkflowDraft.bindingEdit ||
    steps.value !== initialWorkflowDraft.steps ||
    concurrency.value !== initialWorkflowDraft.concurrency ||
    admissionMode.value !== initialWorkflowDraft.admissionMode ||
    queueDepth.value !== initialWorkflowDraft.queueDepth ||
    success.value !== initialWorkflowDraft.success ||
    failure.value !== initialWorkflowDraft.failure
)
useDirtyGuard(workflowDirty)
const { t } = useI18n()
const loading = ref(true)
const busy = ref(false)
const error = ref('')
const conflict = ref('')
const workersError = ref('')
const workers = ref<WorkerInfo[]>([])
const selected = computed(() => workers.value.find((w) => w.workerId === owner.value))
const targets = computed(() =>
  workers.value.filter(
    (w) =>
      w.workerId !== owner.value &&
      w.teamId === selected.value?.teamId &&
      w.activeVersionId &&
      w.status === 'ACTIVE'
  )
)
watch(owner, () => {
  target.value = ''
})
async function loadWorkers() {
  loading.value = true
  workersError.value = ''
  try {
    const data = await consoleApi<{ workers: WorkerInfo[] }>(
      '/api/v1/cells/' + encodeURIComponent(props.cell) + '/workers'
    )
    workers.value = data.workers
  } catch (e) {
    workersError.value =
      'Could not load workers — use Retry to load the list again. ' +
      (e instanceof Error ? e.message : String(e))
  } finally {
    loading.value = false
  }
}
onMounted(() => void loadWorkers())
/** After a 412, reload the workflow's current etag from the service catalog
 *  (matched by workflow id when editing, by worker + name when creating)
 *  without touching the typed fields, so a reviewed re-save uses the fresh
 *  token instead of dead-looping on the stale one. */
async function refreshWorkflowEtag(message: string) {
  try {
    const catalog = await consoleApi<ServiceCatalog>(
      '/api/v1/cells/' + encodeURIComponent(props.cell) + '/services'
    )
    const latest = (catalog.workflows ?? []).find((w) =>
      existing
        ? w.workflowId === existing.workflowId
        : w.workerId === owner.value && w.name === name.value
    )
    if (!latest) {
      if (existing) {
        workflowGone.value = true
        conflict.value =
          message +
          ' That workflow no longer exists on the server. Your edits are kept here — close this dialog and create the workflow again if you still need it.'
      } else {
        conflict.value =
          message +
          ' The matching workflow could not be found on the server. Your edits are kept here — saving again retries loading it.'
      }
      return
    }
    configEtag.value = latest.configEtag
    const wasCreating = !existing
    editingExisting.value = true
    conflict.value =
      message +
      (wasCreating
        ? ' A workflow with this name already exists for this worker. Its latest version has been loaded and your edits were kept — review them, then save again to update that workflow with your edits.'
        : ' The latest version has been loaded and your edits were kept — review them, then save again to apply them on top of the latest version.')
  } catch {
    conflict.value =
      message +
      ' The latest version could not be loaded. Your edits are kept here — saving again retries loading it.'
  }
}
async function save() {
  const worker = selected.value
  if (!worker || busy.value) return
  if (!binding.value || !/^[A-Za-z_$][A-Za-z0-9_$]{0,63}$/.test(binding.value)) {
    error.value = 'Enter a valid binding name'
    return
  }
  error.value = ''
  conflict.value = ''
  busy.value = true
  try {
    const retention =
      !target.value && (success.value || failure.value)
        ? {
            ...(success.value ? { successRetention: success.value } : {}),
            ...(failure.value ? { errorRetention: failure.value } : {}),
          }
        : undefined
    const saved = await consoleApi<{ revision: number | null }>(
      '/api/v1/cells/' +
        encodeURIComponent(props.cell) +
        '/teams/' +
        encodeURIComponent(worker.teamId) +
        '/workers/' +
        encodeURIComponent(worker.name) +
        '/workflows',
      {
        method: 'POST',
        headers: editingExisting.value
          ? { 'if-match': '"' + configEtag.value + '"' }
          : { 'if-none-match': '*' },
        body: {
          name: name.value,
          className: className.value,
          binding: binding.value,
          ...(steps.value !== '' ? { limitsSteps: Number(steps.value) } : {}),
          ...(concurrency.value !== '' ? { concurrencyLimit: Number(concurrency.value) } : {}),
          ...(admissionMode.value !== '' ? { admissionMode: admissionMode.value } : {}),
          ...(admissionMode.value === 'queue' && queueDepth.value !== ''
            ? { queueDepthLimit: Number(queueDepth.value) }
            : {}),
          ...(target.value ? { scriptName: target.value.split(':')[1] } : {}),
          ...(retention ? { defaultRetention: retention } : {}),
        },
      }
    )
    emit('saved', saved.revision)
  } catch (e) {
    const message =
      e instanceof ConsoleApiError ? e.serverMessage : e instanceof Error ? e.message : String(e)
    if (e instanceof ConsoleApiError && e.status === 412) {
      await refreshWorkflowEtag(message)
    } else {
      error.value = message
    }
  } finally {
    busy.value = false
  }
}
</script>
<template>
  <UiDialog :open="true" :label="title" dlg-class="workflow-form" @close="!busy && emit('close')">
    <template #title>{{ title }}</template>
    <form class="dlg-body" @submit.prevent="save">
      <fieldset class="wf-fields" :disabled="loading || busy">
        <label class="control-field wf-wide"
          >Worker
          <input v-if="editingExisting" aria-label="Worker" :value="owner" readonly />
          <UiSelect v-else aria-label="Worker" v-model="owner" required
            ><option disabled value="">{{
              loading && !workers.length ? t('common.loading') : 'Select a worker'
            }}</option
            ><option v-for="w in workers" :key="w.workerId" :value="w.workerId"
              >{{ w.teamId }} / {{ w.name }}</option
            ></UiSelect
          ></label
        >
        <label class="control-field"
          >Workflow name
          <input
            v-model.trim="name"
            class="mono"
            required
            :disabled="editingExisting"
            maxlength="64"
            pattern="[A-Za-z0-9_\-]{1,64}"
            placeholder="order-pipeline"
        /></label>
        <label class="control-field"
          >Binding name <input v-model="binding" class="mono" required maxlength="64"
        /></label>
        <label class="control-field"
          >Class name
          <input
            v-model.trim="className"
            class="mono"
            required
            maxlength="64"
            pattern="[A-Za-z_$][A-Za-z0-9_$]{0,63}"
            placeholder="OrderPipeline"
        /></label>
        <label class="control-field"
          >Class exported by
          <UiSelect aria-label="Class exported by" v-model="target"
            ><option value="">This Worker</option
            ><option v-for="w in targets" :key="w.workerId" :value="w.workerId">{{
              w.name
            }}</option></UiSelect
          ></label
        >
        <details class="wf-more wf-wide"
          ><summary>Limits and retention</summary>
          <div class="wf-fields wf-more-body">
            <label class="control-field"
              >Step limit <input v-model="steps" type="number" min="1" max="100000"
            /></label>
            <label class="control-field"
              >Concurrency limit <input v-model="concurrency" type="number" min="1" max="4500"
            /></label>
            <label class="control-field"
              >{{ t('workflows.admissionModeLabel') }}
              <UiSelect :aria-label="t('workflows.admissionModeLabel')" v-model="admissionMode"
                ><option value="">{{ t('workflows.admissionDefault') }}</option
                ><option value="reject">{{ t('workflows.admissionReject') }}</option
                ><option value="queue">{{ t('workflows.admissionQueue') }}</option></UiSelect
              >
            </label>
            <label class="control-field"
              >{{ t('workflows.queueDepthLabel') }}
              <input
                v-model="queueDepth"
                type="number"
                min="1"
                max="100000"
                :aria-label="t('workflows.queueDepthLabel')"
                :disabled="admissionMode !== 'queue'"
            /></label>
            <label class="control-field"
              >Successful run retention
              <input v-model.trim="success" placeholder="7 days" :disabled="!!target"
            /></label>
            <label class="control-field"
              >Failed run retention
              <input v-model.trim="failure" placeholder="30 days" :disabled="!!target"
            /></label>
            <p v-if="target" class="wf-retention-note wf-wide" role="note">
              Retention applies only when the class is exported by this Worker.
            </p>
          </div>
        </details>
      </fieldset>
      <p v-if="workersError" role="alert" class="wf-err"
        >{{ workersError }}
        <UiButton size="sm" type="button" :disabled="loading || busy" @click="loadWorkers"
          >Retry</UiButton
        ></p
      >
      <p v-else-if="conflict" role="alert" class="wf-err" data-test="workflow-conflict">{{
        conflict
      }}</p>
      <p v-else-if="error" role="alert" class="wf-err">{{ error }}</p>
      <div class="dlg-acts"
        ><UiButton type="button" variant="secondary" :disabled="busy" @click="emit('close')"
          >Cancel</UiButton
        >
        <UiButton
          type="submit"
          variant="primary"
          :disabled="loading || busy || !selected || workflowGone"
          >{{ editingExisting ? 'Save' : 'Create' }}</UiButton
        ></div
      >
    </form>
  </UiDialog>
</template>
<style scoped>
.workflow-form {
  width: min(520px, 95vw);
}
.wf-err {
  margin: 0;
  color: var(--err);
  font-size: 12.5px;
}
.wf-fields {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 12px;
  min-width: 0;
  margin: 0;
  padding: 0;
  border: 0;
}
.wf-fields input,
.wf-fields select {
  width: 100%;
  box-sizing: border-box;
}
.wf-wide {
  grid-column: 1 / -1;
}
.wf-more > summary {
  margin-bottom: 12px;
  font-size: 12.5px;
}
.wf-more-body {
  padding: 12px 14px;
  border: 1px solid var(--b1);
  border-radius: 10px;
  background: var(--s2);
}
.wf-retention-note {
  margin: 0;
  color: var(--t3);
  font-size: 12.5px;
}
@media (max-width: 520px) {
  .wf-fields {
    grid-template-columns: minmax(0, 1fr);
  }
}
</style>
