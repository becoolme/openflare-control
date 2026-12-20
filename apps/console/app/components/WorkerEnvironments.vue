<script setup lang="ts">
import { useI18n } from '~/composables/useI18n'
import { useDirtyGuard } from '~/composables/useDirtyGuard'
import { workerPath } from '~/utils/workerPath'
import { DNS_LABEL, projectsApiPath, type ProjectInfo } from '~/utils/standaloneContainers'

const props = defineProps<{ cell: string; team: string; worker: string }>()
const { t } = useI18n()
interface Member {
  cellId: string
  name: string
  environment: string
  activeVersionId: string | null
  bindings: { name: string; type: string; resourceId?: string }[]
  vars: Record<string, string>
  jsonVars: Record<string, unknown> | null
  secretKeys: string[]
  hostnames: string[]
}
const url = computed(
  () =>
    '/api/v1/cells/' +
    encodeURIComponent(props.cell) +
    '/teams/' +
    encodeURIComponent(props.team) +
    '/workers/' +
    encodeURIComponent(props.worker) +
    '/environment'
)
const { data, pending, error, refresh } = useAsyncData(
  () => url.value,
  () =>
    consoleApi<{ project: string | null; environment: string | null; members: Member[] }>(url.value)
)

const CREATE_NEW = '__create_new__'
const projects = ref<ProjectInfo[]>([])
const projectsError = ref<string | null>(null)
const projectsPending = ref(false)
async function loadProjects() {
  projectsPending.value = true
  projectsError.value = null
  try {
    const result = await consoleApi<{ projects?: ProjectInfo[] }>(projectsApiPath(props.team))
    projects.value = result.projects ?? []
    return true
  } catch (loadError) {
    projectsError.value = loadError instanceof Error ? loadError.message : String(loadError)
    return false
  } finally {
    projectsPending.value = false
  }
}

const projectChoice = ref(CREATE_NEW)
const environmentChoice = ref(CREATE_NEW)
/** Custom names are meaningful only after the explicit create-new choices. */
const project = ref('')
const environment = ref('')
const editing = ref(false)
const creatingProject = computed(() => projectChoice.value === CREATE_NEW)
const selectedProject = computed(() =>
  creatingProject.value
    ? null
    : (projects.value.find((entry) => entry.name === projectChoice.value) ?? null)
)
const targetProject = computed(() =>
  creatingProject.value ? project.value.trim() : projectChoice.value
)
const targetEnvironment = computed(() =>
  environmentChoice.value === CREATE_NEW ? environment.value.trim() : environmentChoice.value
)
const creatingTarget = computed(
  () => creatingProject.value || environmentChoice.value === CREATE_NEW
)
const targetValid = computed(
  () => DNS_LABEL.test(targetProject.value) && DNS_LABEL.test(targetEnvironment.value)
)
/** Dirty means the target differs from the snapshot taken when the form
 * opened, not from the current assignment: an unassigned worker's form opens
 * with the first project preselected, and that untouched default must not
 * arm the navigation guard. */
const initialTarget = ref({ project: '', environment: '' })
const environmentDirty = computed(
  () =>
    editing.value &&
    (targetProject.value !== initialTarget.value.project ||
      targetEnvironment.value !== initialTarget.value.environment)
)
useDirtyGuard(environmentDirty)
const action = useAction()
const { cellId } = useCellSelection()
const router = useRouter()
const confirmUnlink = ref(false)
const confirmCreateOpen = ref(false)

function resetTarget() {
  const currentProject = data.value?.project ?? ''
  const currentEnvironment = data.value?.environment ?? ''
  const existing = projects.value.find((entry) => entry.name === currentProject)
  project.value = ''
  environment.value = ''
  if (currentProject && existing) {
    projectChoice.value = currentProject
    const names = (existing.environments ?? []).map((entry) => entry.name)
    if (names.includes(currentEnvironment)) {
      environmentChoice.value = currentEnvironment
    } else {
      environmentChoice.value = CREATE_NEW
      environment.value = currentEnvironment || 'production'
    }
    return
  }
  if (currentProject) {
    // A partial project-list response must not lose the current assignment;
    // it is still editable only through the explicit create-new branch.
    projectChoice.value = CREATE_NEW
    project.value = currentProject
    environmentChoice.value = CREATE_NEW
    environment.value = currentEnvironment || 'production'
    return
  }
  const first = projects.value[0]
  if (first) {
    projectChoice.value = first.name
    const firstEnvironment = first.environments?.[0]?.name
    environmentChoice.value = firstEnvironment ?? CREATE_NEW
    if (!firstEnvironment) environment.value = 'production'
    return
  }
  projectChoice.value = CREATE_NEW
  environmentChoice.value = CREATE_NEW
  environment.value = 'production'
}

function projectChanged() {
  if (creatingProject.value) {
    environmentChoice.value = CREATE_NEW
    if (!environment.value) environment.value = 'production'
    return
  }
  const names = (selectedProject.value?.environments ?? []).map((entry) => entry.name)
  const currentEnvironment = data.value?.environment ?? ''
  const keepCurrent =
    data.value?.project === projectChoice.value && names.includes(currentEnvironment)
  environmentChoice.value = keepCurrent ? currentEnvironment : (names[0] ?? CREATE_NEW)
  environment.value = environmentChoice.value === CREATE_NEW ? 'production' : ''
}

function cancelEditing() {
  editing.value = false
  confirmUnlink.value = false
  confirmCreateOpen.value = false
}
async function edit() {
  // Re-clicking Edit while the form is open must not discard typed edits.
  if (editing.value) return
  confirmUnlink.value = false
  confirmCreateOpen.value = false
  if (!(await loadProjects())) return
  resetTarget()
  initialTarget.value = { project: targetProject.value, environment: targetEnvironment.value }
  editing.value = true
}
async function submitSave(remove = false) {
  const result = await action.run(() =>
    consoleApi(
      url.value,
      remove
        ? { method: 'DELETE' }
        : {
            method: 'PUT',
            body: { project: targetProject.value, environment: targetEnvironment.value },
          }
    )
  )
  if (result !== undefined) {
    editing.value = false
    confirmCreateOpen.value = false
    await refresh()
  }
}
async function save(remove = false) {
  if (remove) confirmUnlink.value = false
  if (!remove && creatingTarget.value) {
    confirmCreateOpen.value = true
    return
  }
  await submitSave(remove)
}
async function openMember(member: Member) {
  cellId.value = member.cellId
  await router.push(workerPath({ name: member.name, teamId: props.team }, '/settings'))
}
const other = ref('')
const current = computed(() =>
  data.value?.members.find((m) => m.name === props.worker && m.cellId === props.cell)
)
const peers = computed(
  () => data.value?.members.filter((m) => m.environment !== current.value?.environment) ?? []
)
const comparison = computed(
  () => peers.value.find((m) => m.environment === other.value) ?? peers.value[0]
)
function settings(member: Member) {
  const values = new Map<string, string>()
  for (const b of member.bindings)
    values.set(t('workerEnvironments.bindingRow', { name: b.name }), JSON.stringify(b))
  for (const [k, v] of Object.entries({ ...member.vars, ...member.jsonVars }))
    values.set(t('workerEnvironments.variableRow', { name: k }), JSON.stringify(v))
  for (const key of member.secretKeys)
    values.set(t('workerEnvironments.secretRow', { name: key }), t('workerEnvironments.configured'))
  values.set(t('workerEnvironments.hostnames'), member.hostnames.join(', '))
  return values
}
const diff = computed(() => {
  if (!current.value || !comparison.value) return []
  const a = settings(current.value),
    b = settings(comparison.value)
  return [...new Set([...a.keys(), ...b.keys()])]
    .sort()
    .filter((k) => a.get(k) !== b.get(k))
    .map((key) => ({ key, here: a.get(key) ?? '—', there: b.get(key) ?? '—' }))
})
</script>
<template>
  <section class="card pnl environments" :class="{ 'env-wait': !data }">
    <header class="pnl-h"
      ><h3 class="pnl-t">{{ t('workerEnvironments.title') }}</h3
      ><div class="pnl-acts"
        ><UiButton size="sm" :disabled="editing || !data" @click="edit">{{
          data?.project ? t('jsonEditor.edit') : t('workerEnvironments.assign')
        }}</UiButton></div
      ></header
    >
    <p v-if="error || action.error.value || projectsError" role="alert"
      >{{ error?.message || projectsError || action.error.value }}
      <UiButton
        v-if="error"
        variant="secondary"
        size="sm"
        style="margin-left: 10px"
        @click="refresh()"
        >{{ t('common.retry') }}</UiButton
      ></p
    >
    <form v-if="editing" class="pnl-form control-row" @submit.prevent="save()">
      <label class="control-field"
        >{{ t('workerEnvironments.project') }}
        <UiSelect
          v-model="projectChoice"
          :aria-label="t('workerEnvironments.project')"
          @change="projectChanged"
        >
          <option v-for="entry in projects" :key="entry.name" :value="entry.name">{{
            entry.name
          }}</option>
          <option :value="CREATE_NEW">{{ t('workerEnvironments.createNewProject') }}</option>
        </UiSelect>
        <input
          v-if="creatingProject"
          v-model.trim="project"
          required
          pattern="[a-z0-9][a-z0-9\-]{0,62}"
          placeholder="my-app"
          :aria-label="t('workerEnvironments.newProjectName')"
      /></label>
      <label class="control-field"
        >{{ t('workerEnvironments.environment') }}
        <UiSelect
          v-if="!creatingProject"
          v-model="environmentChoice"
          :aria-label="t('workerEnvironments.environment')"
        >
          <option
            v-for="entry in selectedProject?.environments ?? []"
            :key="entry.name"
            :value="entry.name"
            >{{ entry.name }}</option
          >
          <option :value="CREATE_NEW">{{ t('workerEnvironments.createNewEnvironment') }}</option>
        </UiSelect>
        <input
          v-if="creatingProject || environmentChoice === CREATE_NEW"
          v-model.trim="environment"
          required
          pattern="[a-z0-9][a-z0-9\-]{0,62}"
          placeholder="staging"
          :aria-label="t('workerEnvironments.newEnvironmentName')"
      /></label>
      <p class="pnl-note" style="flex-basis: 100%; margin: 0">
        {{
          creatingTarget
            ? t('workerEnvironments.createTargetHint')
            : t('workerEnvironments.moveHint')
        }}
      </p>
      <UiButton type="submit" variant="primary" :disabled="action.pending.value || !targetValid">{{
        creatingTarget ? t('workerEnvironments.saveCreate') : t('runtimeSettings.save')
      }}</UiButton><UiButton size="sm" :disabled="action.pending.value" @click="cancelEditing">{{
        t('common.cancel')
      }}</UiButton>
      <template v-if="data?.project && !confirmUnlink">
        <UiButton
          size="sm"
          class="danger env-unlink"
          :disabled="action.pending.value"
          @click="confirmUnlink = true"
          >{{ t('workerEnvironments.unlink') }}</UiButton
        >
      </template>
      <template v-else-if="data?.project">
        <span
          class="pnl-note"
          role="alertdialog"
          :aria-label="t('workerEnvironments.confirmUnlinkAria')"
        >
          {{
            t('workerEnvironments.confirmUnlinkPrompt', {
              project: data.project,
              environment: data.environment ?? '',
            })
          }}
          <UiButton size="sm" class="danger" :disabled="action.pending.value" @click="save(true)">{{
            t('workerEnvironments.confirmUnlink')
          }}</UiButton>
          <UiButton size="sm" :disabled="action.pending.value" @click="confirmUnlink = false">{{
            t('common.cancel')
          }}</UiButton>
        </span>
      </template>
    </form>
    <UiDialog
      :open="confirmCreateOpen"
      width="460px"
      alert
      :static="action.pending.value"
      @close="confirmCreateOpen = false"
    >
      <template #title>{{ t('workerEnvironments.createConfirmTitle') }}</template>
      <div class="dlg-body">
        <p class="muted" style="font-size: 13px; margin: 0">
          {{
            t('workerEnvironments.createConfirmBody', {
              project: targetProject,
              environment: targetEnvironment,
            })
          }}
        </p>
        <p
          v-if="action.error.value"
          role="alert"
          style="color: var(--err); font-size: 13px; margin: 0"
        >
          {{ action.error.value }}
        </p>
        <div class="dlg-acts">
          <UiButton
            variant="secondary"
            :disabled="action.pending.value"
            @click="confirmCreateOpen = false"
            >{{ t('common.cancel') }}</UiButton
          >
          <UiButton variant="primary" :disabled="action.pending.value" @click="submitSave(false)">{{
            action.pending.value ? t('common.saving') : t('workerEnvironments.createConfirm')
          }}</UiButton>
        </div>
      </div>
    </UiDialog>
    <UiSkeleton v-if="pending && !data" :lines="3" :label="t('workerEnvironments.loading')" />
    <template v-else-if="data?.project">
      <p class="pnl-note">{{ data.project }} / {{ data.environment }}</p>
      <table class="tbl"
        ><thead
          ><tr
            ><th>{{ t('workerEnvironments.environment') }}</th
            ><th>{{ t('secretReferences.worker') }}</th
            ><th>{{ t('common.cell') }}</th
            ><th>{{ t('workerEnvironments.activeVersion') }}</th></tr
          ></thead
        >
        <tbody
          ><tr v-for="m in data.members" :key="m.environment"
            ><td>{{ m.environment }}</td
            ><td
              ><UiButton size="sm" @click="openMember(m)">{{ m.name }}</UiButton></td
            ><td>{{ m.cellId }}</td
            ><td class="mono">{{ m.activeVersionId ?? '—' }}</td></tr
          ></tbody
        >
      </table>
      <details v-if="comparison" class="env-compare"
        ><summary>{{ t('workerEnvironments.compare') }}</summary>
        <div class="env-compare-body">
          <div class="control-row"
            ><label class="control-field"
              >{{ t('workerEnvironments.compareWith') }}
              <UiSelect
                :value="comparison.environment"
                @change="other = ($event.target as HTMLSelectElement).value"
                ><option v-for="m in peers" :key="m.environment">{{
                  m.environment
                }}</option></UiSelect
              ></label
            ></div
          >
          <p v-if="!diff.length" class="pnl-note">{{ t('workerEnvironments.match') }}</p>
          <table v-else class="tbl"
            ><thead
              ><tr
                ><th>{{ t('workerEnvironments.setting') }}</th
                ><th>{{ data.environment }}</th
                ><th>{{ comparison.environment }}</th></tr
              ></thead
            ><tbody
              ><tr v-for="row in diff" :key="row.key"
                ><th scope="row">{{ row.key }}</th
                ><td>{{ row.here }}</td
                ><td>{{ row.there }}</td></tr
              ></tbody
            ></table
          >
        </div>
      </details>
    </template>
  </section>
</template>
<style scoped>
.environments {
  overflow: auto;
}
.environments.env-wait {
  min-height: 96px;
}
.env-unlink {
  margin-left: auto;
}
.env-compare > summary {
  margin-bottom: 12px;
  font-size: 12.5px;
}
.env-compare-body {
  display: flex;
  flex-direction: column;
  gap: 12px;
}
.environments td {
  overflow-wrap: anywhere;
}
</style>
