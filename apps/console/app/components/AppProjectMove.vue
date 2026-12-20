<script setup lang="ts">
import { useI18n } from '~/composables/useI18n'
import { useDirtyGuard } from '~/composables/useDirtyGuard'
import { projectsApiPath, type ProjectInfo } from '~/utils/standaloneContainers'

const props = defineProps<{
  apiPath: string
  teamId: string
  name: string
  projectName: string | null
  environmentName: string | null
}>()
const emit = defineEmits<{ moved: [] }>()
const { t } = useI18n()
const action = useAction()

const projects = ref<ProjectInfo[]>([])
const projectsPending = ref(false)
const projectsError = ref<string | null>(null)
let projectsSeq = 0
async function loadProjects() {
  const seq = ++projectsSeq
  if (!props.teamId) {
    projects.value = []
    projectsPending.value = false
    projectsError.value = null
    return
  }
  projectsPending.value = true
  projectsError.value = null
  try {
    const result = await consoleApi<{ projects?: ProjectInfo[] }>(projectsApiPath(props.teamId))
    if (seq !== projectsSeq) return
    projects.value = result.projects ?? []
  } catch (error) {
    if (seq === projectsSeq)
      projectsError.value = error instanceof Error ? error.message : String(error)
  } finally {
    if (seq === projectsSeq) projectsPending.value = false
  }
}
watch(
  () => props.teamId,
  () => void loadProjects(),
  { immediate: true }
)

const project = ref('')
const environment = ref('')
const dirty = computed(
  () =>
    project.value !== (props.projectName ?? '') ||
    environment.value !== (props.environmentName ?? '')
)
useDirtyGuard(dirty)
let initialized = false
watch(
  () => [props.projectName, props.environmentName] as const,
  ([nextProject, nextEnvironment]) => {
    if (initialized && dirty.value) return
    initialized = true
    project.value = nextProject ?? ''
    environment.value = nextEnvironment ?? ''
  },
  { immediate: true }
)

/** The current project stays selectable even while the project list is still
 * loading or an older plane omits it from the list response. */
const projectOptions = computed<ProjectInfo[]>(() => {
  const list = [...projects.value]
  if (props.projectName && !list.some((entry) => entry.name === props.projectName))
    list.unshift({
      name: props.projectName,
      environments: props.environmentName ? [{ name: props.environmentName }] : [],
    })
  return list
})
const selectedProject = computed(
  () => projectOptions.value.find((entry) => entry.name === project.value) ?? null
)
const environmentOptions = computed(() => selectedProject.value?.environments ?? [])
function syncEnvironment() {
  const selected = selectedProject.value
  if (!selected) return
  const names = environmentOptions.value.map((entry) => entry.name)
  const currentPreferred =
    props.projectName === selected.name && props.environmentName ? props.environmentName : null
  if (!names.includes(environment.value))
    environment.value =
      currentPreferred && names.includes(currentPreferred) ? currentPreferred : (names[0] ?? '')
}
watch(project, syncEnvironment)
watch(projectOptions, syncEnvironment)

const canMove = computed(
  () =>
    dirty.value &&
    Boolean(selectedProject.value) &&
    environment.value !== '' &&
    !projectsPending.value
)
const confirmOpen = ref(false)
function clearActionError() {
  action.error.value = null
  action.errorDetail.value = null
}
function closeConfirm() {
  confirmOpen.value = false
  clearActionError()
}
function reset() {
  project.value = props.projectName ?? ''
  environment.value = props.environmentName ?? ''
  closeConfirm()
}
function requestMove() {
  if (!canMove.value) return
  clearActionError()
  confirmOpen.value = true
}
async function confirmMove() {
  const target = { project: project.value, environment: environment.value }
  const done = await action.run(
    () =>
      consoleApi(`${props.apiPath}/move`, {
        method: 'POST',
        body: target,
      }),
    { success: t('appMove.moved', target) }
  )
  if (done !== undefined) {
    closeConfirm()
    emit('moved')
  }
}
</script>

<template>
  <section class="card" style="padding: 16px" data-app-project-move>
    <div class="ch-h">
      <span class="t">{{ t('appMove.title') }}</span>
      <span class="muted" style="font-size: 12.5px"
        >{{ projectName ?? '—' }} / {{ environmentName ?? '—' }}</span
      >
      <span v-if="projectsPending" class="muted" role="status" style="font-size: 12.5px">{{
        t('common.loading')
      }}</span>
    </div>
    <p class="muted" style="font-size: 13px; margin: 0 0 12px">{{ t('appMove.description') }}</p>
    <p
      v-if="projectsError"
      role="alert"
      style="color: var(--err); font-size: 13px; margin: 0 0 12px"
    >
      {{ projectsError }}
      <UiButton
        size="sm"
        variant="secondary"
        style="margin-left: 8px"
        :disabled="projectsPending"
        @click="loadProjects"
        >{{ t('common.retry') }}</UiButton
      >
    </p>
    <form class="pnl-form control-row" style="align-items: end" @submit.prevent="requestMove">
      <label class="control-field">
        {{ t('appMove.project') }}
        <UiSelect v-model="project" :aria-label="t('appMove.project')" :disabled="projectsPending">
          <option v-for="entry in projectOptions" :key="entry.name" :value="entry.name">{{
            entry.name
          }}</option>
        </UiSelect>
      </label>
      <label class="control-field">
        {{ t('appMove.environment') }}
        <UiSelect
          v-model="environment"
          :aria-label="t('appMove.environment')"
          :disabled="projectsPending || environmentOptions.length === 0"
        >
          <option v-for="entry in environmentOptions" :key="entry.name" :value="entry.name">{{
            entry.name
          }}</option>
        </UiSelect>
      </label>
      <div style="display: flex; gap: 8px">
        <UiButton
          type="button"
          variant="secondary"
          :disabled="!dirty || action.pending.value"
          @click="reset"
          >{{ t('appMove.reset') }}</UiButton
        >
        <UiButton type="submit" variant="primary" :disabled="!canMove || action.pending.value">{{
          t('appMove.move')
        }}</UiButton>
      </div>
    </form>

    <UiDialog
      :open="confirmOpen"
      width="460px"
      alert
      :static="action.pending.value"
      @close="closeConfirm"
    >
      <template #title>{{ t('appMove.confirmTitle', { name }) }}</template>
      <div class="dlg-body">
        <p class="muted" style="font-size: 13px; margin: 0">
          {{ t('appMove.confirmBody', { project, environment }) }}
        </p>
        <p
          v-if="action.error.value"
          role="alert"
          style="color: var(--err); font-size: 13px; margin: 0"
          >{{ action.error.value }}</p
        >
        <div class="dlg-acts">
          <UiButton variant="secondary" :disabled="action.pending.value" @click="closeConfirm">{{
            t('common.cancel')
          }}</UiButton>
          <UiButton variant="primary" :disabled="action.pending.value" @click="confirmMove">
            {{ action.pending.value ? t('common.saving') : t('appMove.confirm') }}
          </UiButton>
        </div>
      </div>
    </UiDialog>
  </section>
</template>
