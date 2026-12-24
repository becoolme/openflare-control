<script setup lang="ts">
import { useI18n } from '~/composables/useI18n'
import { focusControlById, isFieldValidationStatus } from '~/utils/formValidation'
import { paramText } from '~/utils/routeParam'
import { workerPath } from '~/utils/workerPath'
import { statusLabel } from '~/utils/statusLabel'
import {
  DNS_LABEL,
  isInternal,
  projectsApiPath,
  standalonePath,
  type EnvironmentGraph,
  type ProjectInfo,
} from '~/utils/standaloneContainers'
/** One project: environment switcher plus the Workers and containers that
 *  belong to the selected environment. */
const { t } = useI18n()
definePageMeta({
  nav: 'Projects',
  crumbs: (r) => [{ label: 'projects', to: '/projects' }, { label: paramText(r.params.project), dynamic: true }],
})
const route = useRoute()
const router = useRouter()
const { activeTeam, teams, resolving: teamResolving } = useTeamSelection()
const action = useAction()
const projectName = computed(() => String((route.params as { project?: string }).project ?? ''))
const team = computed(() => (typeof route.query.team === 'string' && route.query.team) || activeTeam.value)
const teamLabel = computed(() => {
  if (!team.value) return '—'
  return teams?.value?.find((item) => item.teamId === team.value)?.name ?? team.value
})

const { data: project, pending: projectPending, error, refresh } = useLazyAsyncData(
  () => `project:${team.value}:${projectName.value}`,
  async () => {
    if (!team.value || !projectName.value) return null
    const res = await consoleApi<ProjectInfo | { project: ProjectInfo }>(projectsApiPath(team.value, projectName.value))
    return 'project' in res ? res.project : res
  },
  { watch: [team, projectName] }
)
const environments = computed(() => project.value?.environments ?? [])
const env = computed(() => {
  const q = typeof route.query.env === 'string' ? route.query.env : ''
  return environments.value.some((e) => e.name === q) ? q : (environments.value[0]?.name ?? '')
})
function selectEnv(name: string) {
  void router.replace({ query: { ...route.query, env: name } })
}
function clearEnvQuery() {
  if (!('env' in route.query)) return
  const query = { ...route.query }
  delete query.env
  void router.replace({ query })
}

const { data: graph, pending: graphPending, error: graphError, refresh: refreshGraph } = useLazyAsyncData(
  () => `project-graph:${team.value}:${projectName.value}:${env.value}`,
  () =>
    env.value
      ? consoleApi<EnvironmentGraph>(`${projectsApiPath(team.value, projectName.value)}/environments/${encodeURIComponent(env.value)}/graph`)
      : Promise.resolve(null),
  { watch: [env] }
)
const projectLoading = computed(() => !project.value && (projectPending.value || (!team.value && Boolean(teamResolving?.value))))
const graphLoading = computed(() => graphPending.value && !graph.value)
const workers = computed(() => (graph.value?.nodes ?? []).filter((n) => n.kind === 'worker'))
const containers = computed(() => (graph.value?.nodes ?? []).filter((n) => n.kind !== 'worker'))

type StackNode = (typeof containers.value)[number]
interface StackGroup {
  id: string
  source: string
  sourceKind: string
  members: StackNode[]
  status: string | null
}

function sortStackMembers(members: StackNode[]): StackNode[] {
  const byService = new Map(members.map((member) => [member.stack?.serviceKey ?? '', member]))
  const state = new Map<string, 'visiting' | 'done'>()
  const ordered: StackNode[] = []
  const visit = (member: StackNode) => {
    const key = member.stack?.serviceKey ?? member.name
    if (state.get(key) === 'done') return
    if (state.get(key) === 'visiting') return
    state.set(key, 'visiting')
    for (const dependency of [...(member.stack?.dependsOn ?? [])].sort()) {
      const upstream = byService.get(dependency)
      if (upstream) visit(upstream)
    }
    state.set(key, 'done')
    ordered.push(member)
  }
  for (const member of [...members].sort((a, b) => a.name.localeCompare(b.name))) visit(member)
  return ordered
}

function aggregateStackStatus(members: StackNode[]): string | null {
  const statuses = members.map((member) => member.status).filter((status): status is string => !!status)
  if (!statuses.length) return null
  for (const status of ['ERROR', 'BUILDING', 'STOPPED', 'ACTIVE'])
    if (statuses.includes(status)) return status
  return statuses[0] ?? null
}

const containerStacks = computed<StackGroup[]>(() => {
  const grouped = new Map<string, Omit<StackGroup, 'status'>>()
  for (const container of containers.value) {
    const stack = container.stack
    if (!stack?.id) continue
    const existing = grouped.get(stack.id) ?? {
      id: stack.id,
      source: stack.source,
      sourceKind: stack.sourceKind,
      members: [],
    }
    existing.members.push(container)
    grouped.set(stack.id, existing)
  }
  return [...grouped.values()]
    .map((group) => ({
      ...group,
      members: sortStackMembers(group.members),
      status: aggregateStackStatus(group.members),
    }))
    .sort((a, b) => a.source.localeCompare(b.source) || a.id.localeCompare(b.id))
})
const ungroupedContainers = computed(() => containers.value.filter((container) => !container.stack?.id))

const envOpen = ref(false)
const envName = ref('')
const envEgress = ref<'internet' | 'none'>('internet')
const envError = ref<string | null>(null)
const envFieldError = ref('')
async function createEnv() {
  envError.value = null
  envFieldError.value = ''
  const name = envName.value.trim()
  if (!DNS_LABEL.test(name)) {
    envFieldError.value = t('projects.error.dnsLabel')
    await focusControlById('project-environment-name')
    return
  }
  const done = await action.run(
    () => consoleApi(`${projectsApiPath(team.value, projectName.value)}/environments`, { method: 'POST', body: { name, egressMode: envEgress.value } }),
    { success: t('projects.toast.envCreated', { name }) }
  )
  if (done === undefined) {
    if (isFieldValidationStatus(action.errorDetail.value?.status)) {
      envFieldError.value = action.error.value ?? ''
      await focusControlById('project-environment-name')
    } else envError.value = action.error.value
    return
  }
  envOpen.value = false
  envName.value = ''
  await refresh()
  selectEnv(name)
}

type RenameKind = 'project' | 'environment'
const renameOpen = ref(false)
const renameKind = ref<RenameKind>('project')
const renameFrom = ref('')
const renameName = ref('')
const renameError = ref<string | null>(null)
const renameFieldError = ref('')
const renameAction = useAction()
const renameTitle = computed(() =>
  renameKind.value === 'project'
    ? t('projects.renameTitle', { name: renameFrom.value })
    : t('projects.renameEnvTitle', { name: renameFrom.value })
)
function openRename(kind: RenameKind, name: string) {
  renameKind.value = kind
  renameFrom.value = name
  renameName.value = name
  renameError.value = null
  renameFieldError.value = ''
  renameAction.error.value = null
  renameAction.errorDetail.value = null
  renameOpen.value = true
}
function closeRename() {
  if (!renameAction.pending.value) renameOpen.value = false
}
async function submitRename() {
  renameError.value = null
  renameFieldError.value = ''
  const next = renameName.value.trim()
  if (!DNS_LABEL.test(next)) {
    renameFieldError.value = t('projects.error.dnsLabel')
    await focusControlById('project-rename-name')
    return
  }
  if (next === renameFrom.value) return
  const kind = renameKind.value
  const from = renameFrom.value
  const path =
    kind === 'project'
      ? projectsApiPath(team.value, from)
      : `${projectsApiPath(team.value, projectName.value)}/environments/${encodeURIComponent(from)}`
  const done = await renameAction.run(
    () => consoleApi(path, { method: 'PATCH', body: { name: next } }),
    {
      success: t(kind === 'project' ? 'projects.toast.renamed' : 'projects.toast.envRenamed', {
        name: next,
      }),
    }
  )
  if (done === undefined) {
    if (isFieldValidationStatus(renameAction.errorDetail.value?.status)) {
      renameFieldError.value = renameAction.error.value ?? ''
      await focusControlById('project-rename-name')
    } else renameError.value = renameAction.error.value
    return
  }
  renameOpen.value = false
  if (kind === 'project') {
    await router.replace({
      path: `/projects/${encodeURIComponent(next)}`,
      query: { ...route.query, team: team.value },
    })
  } else {
    await refresh()
    selectEnv(next)
  }
}

interface LinkedResource {
  kind: 'worker' | 'app'
  name: string
  environment: string
}
const deleteProjectOpen = ref(false)
const linkedResources = ref<LinkedResource[] | null>(null)
const linkedResourcesPending = ref(false)
const linkedResourcesError = ref<string | null>(null)
let linkedResourcesSeq = 0
const deleteAction = useAction()
const linkedWorkers = computed(
  () => (linkedResources.value ?? []).filter((resource) => resource.kind === 'worker')
)
const linkedApps = computed(
  () => (linkedResources.value ?? []).filter((resource) => resource.kind === 'app')
)
const deleteProjectBlocked = computed(
  () =>
    linkedResourcesPending.value ||
    Boolean(linkedResourcesError.value) ||
    !linkedResources.value ||
    linkedResources.value.length > 0
)
async function loadProjectResources() {
  const seq = ++linkedResourcesSeq
  linkedResourcesPending.value = true
  linkedResourcesError.value = null
  linkedResources.value = null
  const currentTeam = team.value
  const currentProject = projectName.value
  try {
    const graphs = await Promise.all(
      environments.value.map(async (entry) => ({
        environment: entry.name,
        graph: await consoleApi<EnvironmentGraph>(
          `${projectsApiPath(currentTeam, currentProject)}/environments/${encodeURIComponent(entry.name)}/graph`
        ),
      }))
    )
    if (seq !== linkedResourcesSeq) return
    linkedResources.value = graphs.flatMap(({ environment, graph }) =>
      (graph.nodes ?? []).map((node) => ({
        kind: node.kind === 'worker' ? ('worker' as const) : ('app' as const),
        name: node.name,
        environment,
      }))
    )
  } catch (loadError) {
    if (seq !== linkedResourcesSeq) return
    linkedResourcesError.value = loadError instanceof Error ? loadError.message : String(loadError)
  } finally {
    if (seq === linkedResourcesSeq) linkedResourcesPending.value = false
  }
}
function openDeleteProject() {
  deleteAction.error.value = null
  deleteAction.errorDetail.value = null
  linkedResourcesError.value = null
  linkedResources.value = null
  deleteProjectOpen.value = true
  void loadProjectResources()
}
function closeDeleteProject() {
  if (deleteAction.pending.value) return
  deleteProjectOpen.value = false
  linkedResourcesSeq++
  linkedResourcesPending.value = false
}
watch(projectName, () => {
  if (deleteProjectOpen.value) closeDeleteProject()
})
async function submitDeleteProject() {
  if (deleteProjectBlocked.value) return
  const target = projectName.value
  const done = await deleteAction.run(
    () => consoleApi(projectsApiPath(team.value, target), { method: 'DELETE' }),
    { success: t('projects.toast.deleted', { name: target }) }
  )
  if (done === undefined) {
    if (deleteAction.errorDetail.value?.status === 409) void loadProjectResources()
    return
  }
  deleteProjectOpen.value = false
  await router.replace('/projects')
}

const deleteEnvOpen = ref(false)
const deleteEnvName = ref('')
const deleteEnvAction = useAction()
const deleteEnvBlocked = computed(
  () =>
    graphPending.value ||
    Boolean(graphError.value) ||
    !graph.value ||
    workers.value.length > 0 ||
    containers.value.length > 0
)
function openDeleteEnv() {
  deleteEnvAction.error.value = null
  deleteEnvAction.errorDetail.value = null
  deleteEnvName.value = env.value
  deleteEnvOpen.value = true
}
function closeDeleteEnv() {
  if (!deleteEnvAction.pending.value) deleteEnvOpen.value = false
}
watch(env, (next) => {
  if (deleteEnvOpen.value && next !== deleteEnvName.value) deleteEnvOpen.value = false
})
async function retryEnvDeleteGraph() {
  deleteEnvAction.error.value = null
  deleteEnvAction.errorDetail.value = null
  await refreshGraph()
}
async function submitDeleteEnv() {
  if (!deleteEnvName.value || deleteEnvBlocked.value) return
  const target = deleteEnvName.value
  const done = await deleteEnvAction.run(
    () =>
      consoleApi(
        `${projectsApiPath(team.value, projectName.value)}/environments/${encodeURIComponent(target)}`,
        { method: 'DELETE' }
      ),
    { success: t('projects.toast.envDeleted', { name: target }) }
  )
  if (done === undefined) {
    if (deleteEnvAction.errorDetail.value?.status === 409) void refreshGraph()
    return
  }
  deleteEnvOpen.value = false
  await refresh()
  const next = environments.value.map((entry) => entry.name).find((name) => name !== target)
  if (next) selectEnv(next)
  else clearEnvQuery()
}
</script>

<template>
  <div class="wrap" style="display: flex; flex-direction: column; gap: 18px">
    <div style="display: flex; align-items: flex-end; justify-content: space-between; flex-wrap: wrap; gap: 16px">
      <div style="min-width: 0; overflow-wrap: anywhere">
        <div class="gl" style="margin-bottom: 6px">{{ t('projects.teamEyebrow', { team: teamLabel }) }}</div>
        <h1 style="margin: 0; font-size: 26px; font-weight: 600; letter-spacing: -0.03em">{{ projectName }}</h1>
        <p v-if="project?.description" class="muted" style="margin: 6px 0 0; font-size: 13.5px">{{ project.description }}</p>
      </div>
      <UiButton variant="secondary" @click="envOpen = true; envError = null; envFieldError = ''"><UiIcon name="plus" :size="13" />{{ t('projects.newEnv') }}</UiButton>
    </div>
    <p v-if="error" role="alert" style="color: var(--err); font-size: 13px; margin: 0">{{ error.message }}<UiButton variant="secondary" size="sm" style="margin-left: 10px" @click="refresh()">{{ t('common.retry') }}</UiButton></p>

    <UiSkeletonPage v-if="projectLoading" :tiles="0" :cards="2" />
    <p v-else-if="!error && !environments.length" class="muted" style="font-size: 13px; margin: 0">{{ t('projects.noEnvironments') }}</p>
    <UiSegmented v-if="environments.length" :aria-label="t('projects.environment')">
      <UiSegment v-for="e in environments" :key="e.name" :pressed="e.name === env" @click="selectEnv(e.name)">{{ e.name }}<span v-if="e.egressMode === 'none'" class="dim" style="margin-left: 6px">{{ t('projects.noEgress') }}</span></UiSegment>
    </UiSegmented>

    <p v-if="graphError" role="alert" style="color: var(--err); font-size: 13px; margin: 0">{{ graphError.message }}<UiButton variant="secondary" size="sm" style="margin-left: 10px" @click="refreshGraph()">{{ t('common.retry') }}</UiButton></p>
    <div v-if="env" style="display: grid; grid-template-columns: minmax(0, 1fr) minmax(0, 1fr); gap: 12px">
      <section class="card" style="padding: 16px" data-env-workers>
        <div class="ch-h"><span class="t">{{ t('nav.Workers') }}</span><span v-if="graph" class="mono dim" style="font-size: 12px">{{ workers.length }}</span></div>
        <UiSkeleton v-if="graphLoading" :lines="3" />
        <p v-else-if="!graphPending && !graphError && !workers.length" class="muted" style="font-size: 13px; margin: 0">{{ t('projects.noWorkers', { env }) }}</p>
        <div v-for="w in workers" :key="w.name" style="display: flex; justify-content: space-between; gap: 8px; padding: 4px 0; font-size: 13px">
          <NuxtLink :to="workerPath({ name: w.name, teamId: team })" class="mono" style="color: inherit; min-width: 0; overflow-wrap: anywhere"><UiIcon name="zap" :size="12" /> {{ w.name }}</NuxtLink>
          <UiBadge v-if="w.status" :tone="statusLabel('app', w.status).tone" dot>{{ statusLabel('app', w.status).label }}</UiBadge>
        </div>
      </section>
      <section class="card" style="padding: 16px" data-env-containers>
        <div class="ch-h"><span class="t">{{ t('nav.Apps') }}</span><span v-if="graph" class="mono dim" style="font-size: 12px">{{ containers.length }}</span></div>
        <UiSkeleton v-if="graphLoading" :lines="3" />
        <p v-else-if="!graphPending && !graphError && !containers.length" class="muted" style="font-size: 13px; margin: 0">{{ t('projects.noApps', { env }) }} <NuxtLink class="lnk" to="/apps/new">{{ t('projects.newApp') }}</NuxtLink></p>
        <div v-for="stack in containerStacks" :key="stack.id" data-stack-group style="border: 1px solid var(--b1); border-radius: 8px; padding: 8px 10px; margin: 8px 0">
          <div style="display: flex; justify-content: space-between; align-items: center; gap: 8px; font-size: 13px; margin-bottom: 4px">
            <div style="min-width: 0; overflow-wrap: anywhere"><span style="font-weight: 600">{{ stack.source }}</span> <span class="dim" style="font-size: 12px">{{ t('projects.stackSummary', { kind: stack.sourceKind, count: stack.members.length }) }}</span></div>
            <UiBadge v-if="stack.status" :tone="statusLabel('app', stack.status).tone" dot>{{ statusLabel('app', stack.status).label }}</UiBadge>
          </div>
          <div v-for="c in stack.members" :key="c.name" data-stack-service style="display: flex; justify-content: space-between; gap: 8px; padding: 4px 0 4px 14px; font-size: 13px">
            <NuxtLink :to="standalonePath({ name: c.name, teamId: team })" class="mono" style="color: inherit; min-width: 0; overflow-wrap: anywhere"><UiIcon name="layers" :size="12" /> {{ c.name }} <span class="dim" style="font-size: 12px">{{ c.stack?.serviceKey }}{{ c.stack?.primary ? ` · ${t('projects.primary')}` : '' }}</span></NuxtLink>
            <span style="display: flex; gap: 6px; flex: none"><UiBadge v-if="isInternal(c.hostnames)" tone="neu">{{ t('projects.internal') }}</UiBadge><UiBadge v-if="c.status" :tone="statusLabel('app', c.status).tone" dot>{{ statusLabel('app', c.status).label }}</UiBadge></span>
          </div>
        </div>
        <div v-for="c in ungroupedContainers" :key="c.name" style="display: flex; justify-content: space-between; gap: 8px; padding: 4px 0; font-size: 13px">
          <NuxtLink :to="standalonePath({ name: c.name, teamId: team })" class="mono" style="color: inherit; min-width: 0; overflow-wrap: anywhere"><UiIcon name="layers" :size="12" /> {{ c.name }}</NuxtLink>
          <span style="display: flex; gap: 6px; flex: none"><UiBadge v-if="isInternal(c.hostnames)" tone="neu">{{ t('projects.internal') }}</UiBadge><UiBadge v-if="c.status" :tone="statusLabel('app', c.status).tone" dot>{{ statusLabel('app', c.status).label }}</UiBadge></span>
        </div>
      </section>
    </div>

    <div
      v-if="project && !error"
      style="display: grid; grid-template-columns: repeat(auto-fit, minmax(260px, 1fr)); gap: 12px"
      data-project-settings
    >
      <section class="card" style="padding: 16px" data-project-actions>
        <div class="ch-h">
          <span class="t">{{ t('projects.settings') }}</span>
        </div>
        <p class="muted" style="font-size: 13px; margin: 0 0 12px">
          {{ t('projects.settingsHint', { name: projectName }) }}
        </p>
        <div style="display: flex; gap: 8px; flex-wrap: wrap">
          <UiButton variant="secondary" @click="openRename('project', projectName)">{{
            t('projects.rename')
          }}</UiButton>
          <UiButton variant="secondary" class="danger" @click="openDeleteProject">{{
            t('projects.deleteProject')
          }}</UiButton>
        </div>
      </section>
      <section v-if="env" class="card" style="padding: 16px" data-environment-settings>
        <div class="ch-h">
          <span class="t">{{ t('projects.envSettings') }}</span>
        </div>
        <p class="muted" style="font-size: 13px; margin: 0 0 8px">
          {{ t('projects.envSettingsHint', { env }) }}
        </p>
        <p class="pnl-note" style="margin: 0 0 12px">{{ t('projects.envDeleteNote') }}</p>
        <div style="display: flex; gap: 8px; flex-wrap: wrap">
          <UiButton variant="secondary" @click="openRename('environment', env)">{{
            t('projects.renameEnv')
          }}</UiButton>
          <UiButton variant="secondary" class="danger" @click="openDeleteEnv">{{
            t('projects.deleteEnv')
          }}</UiButton>
        </div>
      </section>
    </div>

    <UiDialog :open="envOpen" :label="t('projects.newEnv')" width="420px" @close="envOpen = false">
      <template #title>{{ t('projects.newEnv') }}</template>
      <form class="dlg-body" @submit.prevent="createEnv">
        <label class="dlg-field">{{ t('common.name') }}<input id="project-environment-name" v-model="envName" class="inp mono" placeholder="staging" :aria-label="t('projects.envNameAria')" :aria-invalid="envFieldError ? 'true' : undefined" :aria-describedby="envFieldError ? 'project-environment-name-error' : undefined" @input="envFieldError = ''" /></label>
        <label class="dlg-field">{{ t('projects.outboundInternet') }}
          <UiSelect v-model="envEgress" :aria-label="t('projects.egressMode')">
            <option value="internet">{{ t('projects.egressAllowed') }}</option>
            <option value="none">{{ t('projects.egressBlocked') }}</option>
          </UiSelect>
        </label>
        <p v-if="envFieldError" id="project-environment-name-error" role="alert" style="color: var(--err); font-size: 12.5px; margin: 0">{{ envFieldError }}</p>
        <p v-else-if="envError" role="alert" style="color: var(--err); font-size: 12.5px; margin: 0">{{ envError }}</p>
        <div class="dlg-acts">
          <UiButton variant="secondary" type="button" @click="envOpen = false">{{ t('common.cancel') }}</UiButton>
          <UiButton variant="primary" type="submit" :disabled="action.pending.value">{{ t('common.create') }}</UiButton>
        </div>
      </form>
    </UiDialog>

    <UiDialog
      :open="renameOpen"
      :label="renameTitle"
      width="420px"
      :static="renameAction.pending.value"
      @close="closeRename"
    >
      <template #title>{{ renameTitle }}</template>
      <form class="dlg-body" @submit.prevent="submitRename">
        <label class="dlg-field">
          {{ renameKind === 'project' ? t('projects.renameLabel') : t('projects.renameEnvLabel') }}
          <input
            id="project-rename-name"
            v-model="renameName"
            class="inp mono"
            :aria-label="
              renameKind === 'project' ? t('projects.nameAria') : t('projects.envNameAria')
            "
            :aria-invalid="renameFieldError ? 'true' : undefined"
            :aria-describedby="renameFieldError ? 'project-rename-name-error' : undefined"
            autocomplete="off"
            spellcheck="false"
            autofocus
            @input="renameFieldError = ''"
          />
        </label>
        <p
          v-if="renameFieldError"
          id="project-rename-name-error"
          role="alert"
          style="color: var(--err); font-size: 12.5px; margin: 0"
        >
          {{ renameFieldError }}
        </p>
        <p v-else-if="renameError" role="alert" style="color: var(--err); font-size: 12.5px; margin: 0">
          {{ renameError }}
        </p>
        <div class="dlg-acts">
          <UiButton
            variant="secondary"
            type="button"
            :disabled="renameAction.pending.value"
            @click="closeRename"
            >{{ t('common.cancel') }}</UiButton
          >
          <UiButton
            variant="primary"
            type="submit"
            :disabled="renameAction.pending.value || renameName.trim() === renameFrom"
            >{{
              renameAction.pending.value ? t('common.saving') : t('projects.renameAction')
            }}</UiButton
          >
        </div>
      </form>
    </UiDialog>

    <TypeToConfirmDialog
      :open="deleteProjectOpen"
      :title="t('projects.deleteTitle', { name: projectName })"
      :name="projectName"
      :confirm-label="t('projects.deleteProject')"
      :pending="deleteAction.pending.value"
      :error="deleteAction.error.value"
      :disabled="deleteProjectBlocked"
      @close="closeDeleteProject"
      @confirm="submitDeleteProject"
    >
      <p class="muted" style="font-size: 13px; margin: 0">{{ t('projects.deleteBody') }}</p>
      <div data-project-linked-resources>
        <UiSkeleton v-if="linkedResourcesPending" :lines="2" :label="t('projects.linkedLoading')" />
        <p
          v-else-if="linkedResourcesError"
          role="alert"
          style="color: var(--err); font-size: 13px; margin: 0"
        >
          {{ t('projects.linkedFailed', { error: linkedResourcesError }) }}
          <UiButton variant="secondary" size="sm" style="margin-left: 8px" @click="loadProjectResources">{{
            t('common.retry')
          }}</UiButton>
        </p>
        <template v-else>
          <p v-if="!linkedResources?.length" class="muted" style="font-size: 13px; margin: 0">
            {{ t('projects.linkedEmpty') }}
          </p>
          <template v-else>
            <p class="pnl-note" style="margin: 0">{{ t('projects.linkedHint') }}</p>
            <div v-if="linkedWorkers.length" data-linked-workers>
              <div class="ch-h">
                <span class="t">{{ t('nav.Workers') }}</span>
                <span class="mono dim" style="font-size: 12px">{{ linkedWorkers.length }}</span>
              </div>
              <ul style="margin: 4px 0 0; padding-left: 18px; font-size: 13px">
                <li
                  v-for="resource in linkedWorkers"
                  :key="`${resource.environment}:${resource.name}`"
                  data-linked-worker
                >
                  <span class="mono">{{ resource.name }}</span>
                  <span class="dim"> · {{ resource.environment }}</span>
                </li>
              </ul>
            </div>
            <div v-if="linkedApps.length" data-linked-apps>
              <div class="ch-h">
                <span class="t">{{ t('nav.Apps') }}</span>
                <span class="mono dim" style="font-size: 12px">{{ linkedApps.length }}</span>
              </div>
              <ul style="margin: 4px 0 0; padding-left: 18px; font-size: 13px">
                <li
                  v-for="resource in linkedApps"
                  :key="`${resource.environment}:${resource.name}`"
                  data-linked-app
                >
                  <span class="mono">{{ resource.name }}</span>
                  <span class="dim"> · {{ resource.environment }}</span>
                </li>
              </ul>
            </div>
          </template>
        </template>
      </div>
    </TypeToConfirmDialog>

    <TypeToConfirmDialog
      :open="deleteEnvOpen"
      :title="t('projects.deleteEnvTitle', { name: deleteEnvName })"
      :name="deleteEnvName"
      :confirm-label="t('projects.deleteEnv')"
      :pending="deleteEnvAction.pending.value"
      :error="deleteEnvAction.error.value"
      :disabled="deleteEnvBlocked"
      @close="closeDeleteEnv"
      @confirm="submitDeleteEnv"
    >
      <p class="muted" style="font-size: 13px; margin: 0">
        {{ t('projects.deleteEnvBody') }}
      </p>
      <p class="pnl-note" style="margin: 0">{{ t('projects.deleteEnvWorkersNote') }}</p>
      <UiSkeleton v-if="graphPending" :lines="2" :label="t('projects.linkedLoading')" />
      <p
        v-else-if="graphError"
        role="alert"
        style="color: var(--err); font-size: 13px; margin: 0"
      >
        {{ t('projects.linkedFailed', { error: graphError.message }) }}
        <UiButton variant="secondary" size="sm" style="margin-left: 8px" @click="retryEnvDeleteGraph">{{
          t('common.retry')
        }}</UiButton>
      </p>
      <template v-else>
        <p v-if="!workers.length && !containers.length" class="muted" style="font-size: 13px; margin: 0">
          {{ t('projects.linkedEmptyEnv', { env: deleteEnvName }) }}
        </p>
        <template v-else>
          <div v-if="workers.length" data-linked-workers>
            <div class="ch-h">
              <span class="t">{{ t('nav.Workers') }}</span>
              <span class="mono dim" style="font-size: 12px">{{ workers.length }}</span>
            </div>
            <ul style="margin: 4px 0 0; padding-left: 18px; font-size: 13px">
              <li v-for="w in workers" :key="w.name" data-linked-worker>
                <span class="mono">{{ w.name }}</span>
              </li>
            </ul>
          </div>
          <div v-if="containers.length" data-linked-apps>
            <div class="ch-h">
              <span class="t">{{ t('nav.Apps') }}</span>
              <span class="mono dim" style="font-size: 12px">{{ containers.length }}</span>
            </div>
            <ul style="margin: 4px 0 0; padding-left: 18px; font-size: 13px">
              <li v-for="c in containers" :key="c.name" data-linked-app>
                <span class="mono">{{ c.name }}</span>
              </li>
            </ul>
          </div>
        </template>
      </template>
    </TypeToConfirmDialog>
  </div>
</template>
