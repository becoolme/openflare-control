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
  </div>
</template>
