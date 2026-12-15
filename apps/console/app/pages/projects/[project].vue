<script setup lang="ts">
import { focusControlById, isFieldValidationStatus } from '~/utils/formValidation'
import { paramText } from '~/utils/routeParam'
import { workerPath } from '~/utils/workerPath'
import {
  DNS_LABEL,
  containerStatusTone,
  isInternal,
  projectsApiPath,
  standalonePath,
  type EnvironmentGraph,
  type ProjectInfo,
} from '~/utils/standaloneContainers'
/** One project: environment switcher plus the Workers and containers that
 *  belong to the selected environment. */
definePageMeta({
  nav: 'Projects',
  crumbs: (r) => [{ label: 'projects', to: '/projects' }, { label: paramText(r.params.project), dynamic: true }],
})
const route = useRoute()
const router = useRouter()
const { activeTeam } = useTeamSelection()
const action = useAction()
const projectName = computed(() => String((route.params as { project?: string }).project ?? ''))
const team = computed(() => (typeof route.query.team === 'string' && route.query.team) || activeTeam.value)

const { data: project, error, refresh } = useLazyAsyncData(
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
      : Promise.resolve({ nodes: [] } as EnvironmentGraph),
  { watch: [env] }
)
const workers = computed(() => (graph.value?.nodes ?? []).filter((n) => n.kind === 'worker'))
const containers = computed(() => (graph.value?.nodes ?? []).filter((n) => n.kind !== 'worker'))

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
    envFieldError.value = 'Lowercase letters, digits and hyphens (a DNS label).'
    await focusControlById('project-environment-name')
    return
  }
  const done = await action.run(
    () => consoleApi(`${projectsApiPath(team.value, projectName.value)}/environments`, { method: 'POST', body: { name, egressMode: envEgress.value } }),
    { success: `environment ${name} created` }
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
        <div class="gl" style="margin-bottom: 6px">Project</div>
        <h1 style="margin: 0; font-size: 26px; font-weight: 600; letter-spacing: -0.03em">{{ projectName }}</h1>
        <p v-if="project?.description" class="muted" style="margin: 6px 0 0; font-size: 13.5px">{{ project.description }}</p>
      </div>
      <UiButton variant="secondary" @click="envOpen = true; envError = null; envFieldError = ''"><UiIcon name="plus" :size="13" />New environment</UiButton>
    </div>
    <p v-if="error" role="alert" style="color: var(--err); font-size: 13px; margin: 0">{{ error.message }}<UiButton variant="secondary" size="sm" style="margin-left: 10px" @click="refresh()">Retry</UiButton></p>

    <UiSegmented v-if="environments.length" aria-label="Environment">
      <UiSegment v-for="e in environments" :key="e.name" :pressed="e.name === env" @click="selectEnv(e.name)">{{ e.name }}<span v-if="e.egressMode === 'none'" class="dim" style="margin-left: 6px">no egress</span></UiSegment>
    </UiSegmented>

    <p v-if="graphError" role="alert" style="color: var(--err); font-size: 13px; margin: 0">{{ graphError.message }}<UiButton variant="secondary" size="sm" style="margin-left: 10px" @click="refreshGraph()">Retry</UiButton></p>
    <div v-if="env" style="display: grid; grid-template-columns: minmax(0, 1fr) minmax(0, 1fr); gap: 12px">
      <section class="card" style="padding: 16px" data-env-workers>
        <div class="ch-h"><span class="t">Workers</span><span class="mono dim" style="font-size: 12px">{{ workers.length }}</span></div>
        <p v-if="!graphPending && !graphError && !workers.length" class="muted" style="font-size: 13px; margin: 0">No Workers in {{ env }}.</p>
        <div v-for="w in workers" :key="w.name" style="display: flex; justify-content: space-between; gap: 8px; padding: 4px 0; font-size: 13px">
          <NuxtLink :to="workerPath({ name: w.name, teamId: team })" class="mono" style="color: inherit; min-width: 0; overflow-wrap: anywhere"><UiIcon name="zap" :size="12" /> {{ w.name }}</NuxtLink>
          <UiBadge v-if="w.status" :tone="containerStatusTone(w.status)" dot>{{ w.status }}</UiBadge>
        </div>
      </section>
      <section class="card" style="padding: 16px" data-env-containers>
        <div class="ch-h"><span class="t">Apps</span><span class="mono dim" style="font-size: 12px">{{ containers.length }}</span></div>
        <p v-if="!graphPending && !graphError && !containers.length" class="muted" style="font-size: 13px; margin: 0">No apps in {{ env }}. <NuxtLink class="lnk" to="/apps/new">New app</NuxtLink></p>
        <div v-for="c in containers" :key="c.name" style="display: flex; justify-content: space-between; gap: 8px; padding: 4px 0; font-size: 13px">
          <NuxtLink :to="standalonePath({ name: c.name, teamId: team })" class="mono" style="color: inherit; min-width: 0; overflow-wrap: anywhere"><UiIcon name="layers" :size="12" /> {{ c.name }}</NuxtLink>
          <span style="display: flex; gap: 6px; flex: none"><UiBadge v-if="isInternal(c.hostnames)" tone="neu">Internal</UiBadge><UiBadge v-if="c.status" :tone="containerStatusTone(c.status)" dot>{{ c.status }}</UiBadge></span>
        </div>
      </section>
    </div>

    <UiDialog :open="envOpen" label="New environment" width="420px" @close="envOpen = false">
      <template #title>New environment</template>
      <form class="dlg-body" @submit.prevent="createEnv">
        <label class="dlg-field">Name<input id="project-environment-name" v-model="envName" class="inp mono" placeholder="staging" aria-label="Environment name" :aria-invalid="envFieldError ? 'true' : undefined" :aria-describedby="envFieldError ? 'project-environment-name-error' : undefined" @input="envFieldError = ''" /></label>
        <label class="dlg-field">Outbound internet
          <UiSelect v-model="envEgress" aria-label="Egress mode">
            <option value="internet">Allowed</option>
            <option value="none">Blocked</option>
          </UiSelect>
        </label>
        <p v-if="envFieldError" id="project-environment-name-error" role="alert" style="color: var(--err); font-size: 12.5px; margin: 0">{{ envFieldError }}</p>
        <p v-else-if="envError" role="alert" style="color: var(--err); font-size: 12.5px; margin: 0">{{ envError }}</p>
        <div class="dlg-acts">
          <UiButton variant="secondary" type="button" @click="envOpen = false">Cancel</UiButton>
          <UiButton variant="primary" type="submit" :disabled="action.pending.value">Create</UiButton>
        </div>
      </form>
    </UiDialog>
  </div>
</template>
