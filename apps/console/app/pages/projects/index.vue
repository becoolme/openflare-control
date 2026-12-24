<script setup lang="ts">
import { formatDateOnly } from '~/utils/format'
import { useI18n } from '~/composables/useI18n'
import { focusControlById, isFieldValidationStatus } from '~/utils/formValidation'
import { DNS_LABEL, projectsApiPath, type ProjectInfo } from '~/utils/standaloneContainers'
/** Projects group a team's Workers and standalone containers into
 *  environments; each environment is its own private network. */
const { t } = useI18n()
definePageMeta({
  nav: 'Projects',
  crumbs: () => [{ label: 'projects' }],
})
const { activeTeam, teams, error: teamsError, resolving: teamResolving, refresh: refreshTeams } = useTeamSelection()
const action = useAction()
onMounted(() => { if (teams.value.length === 0) void refreshTeams().catch(() => undefined) })

const { data, pending, error, refresh } = useLazyAsyncData(
  () => `projects:${activeTeam.value}`,
  () => (activeTeam.value ? consoleApi<{ projects: ProjectInfo[] }>(projectsApiPath(activeTeam.value)) : Promise.resolve(null)),
  { watch: [activeTeam] }
)
const projects = computed(() => data.value?.projects ?? [])
const teamLabel = computed(
  () => teams?.value?.find((team) => team.teamId === activeTeam.value)?.name ?? activeTeam.value
)
const projectPath = (p: ProjectInfo) => `/projects/${encodeURIComponent(p.name)}?team=${encodeURIComponent(p.teamId ?? activeTeam.value)}`

const createOpen = ref(false)
const createName = ref('')
const createError = ref<string | null>(null)
const createFieldError = ref('')
async function submitCreate() {
  createError.value = null
  createFieldError.value = ''
  const name = createName.value.trim()
  if (!DNS_LABEL.test(name)) {
    createFieldError.value = t('projects.error.dnsLabel')
    await focusControlById('project-create-name')
    return
  }
  const team = activeTeam.value
  const done = await action.run(() => consoleApi(projectsApiPath(team), { method: 'POST', body: { name } }), { success: t('projects.toast.created', { name }) })
  if (done === undefined) {
    if (isFieldValidationStatus(action.errorDetail.value?.status)) {
      createFieldError.value = action.error.value ?? ''
      await focusControlById('project-create-name')
    } else createError.value = action.error.value
    return
  }
  createOpen.value = false
  createName.value = ''
  await refresh()
}
</script>

<template>
  <div class="wrap" style="display: flex; flex-direction: column; gap: 18px">
    <div style="display: flex; align-items: flex-end; justify-content: space-between; gap: 16px">
      <div>
        <div class="gl" style="margin-bottom: 6px">{{ t('projects.teamEyebrow', { team: activeTeam ? teamLabel : '—' }) }}</div>
        <h1 style="margin: 0; font-size: 26px; font-weight: 600; letter-spacing: -0.03em">{{ t('nav.Projects') }}</h1>
        <p class="muted" style="margin: 6px 0 0; font-size: 13.5px">{{ t('projects.subtitle') }}</p>
      </div>
      <UiButton variant="primary" @click="createOpen = true; createError = null; createFieldError = ''"><UiIcon name="plus" :size="13" />{{ t('projects.new') }}</UiButton>
    </div>

    <section class="card" style="padding: 0">
      <table class="tbl">
        <thead><tr><th>{{ t('projects.col.project') }}</th><th>{{ t('projects.col.environments') }}</th><th>{{ t('common.created') }}</th></tr></thead>
        <tbody>
          <UiSkeletonRows v-if="(pending && !data) || (!activeTeam && teamResolving)" :cols="3" />
          <tr v-else-if="!activeTeam && teamsError"><td colspan="3" role="alert" style="padding: 14px 16px; color: var(--err)">{{ t('projects.teamsFailed', { error: teamsError }) }}<UiButton variant="secondary" size="sm" style="margin-left: 10px" @click="refreshTeams().catch(() => undefined)">{{ t('common.retry') }}</UiButton></td></tr>
          <tr v-else-if="error"><td colspan="3" role="alert" style="padding: 14px 16px; color: var(--err)">{{ error.message }}<UiButton variant="secondary" size="sm" style="margin-left: 10px" :disabled="pending" @click="refresh()">{{ t('common.retry') }}</UiButton></td></tr>
          <tr v-else-if="!projects.length"><td colspan="3" class="muted" style="padding: 14px 16px">{{ t('projects.empty') }}</td></tr>
          <tr v-for="p in projects" :key="p.name" :data-project="p.name">
            <td><NuxtLink :to="projectPath(p)" class="mono" style="color: inherit; font-weight: 500"><UiIcon name="folder" :size="13" /> {{ p.name }}</NuxtLink><div v-if="p.description" class="muted sm">{{ p.description }}</div></td>
            <td><span v-for="e in p.environments ?? []" :key="e.name" style="margin-right: 6px"><UiBadge tone="neu">{{ e.name }}</UiBadge></span><span v-if="!p.environments?.length" class="dim">—</span></td>
            <td class="sm">{{ p.createdAt ? formatDateOnly(p.createdAt) : '—' }}</td>
          </tr>
        </tbody>
      </table>
    </section>

    <UiDialog :open="createOpen" :label="t('projects.new')" width="420px" @close="createOpen = false">
      <template #title>{{ t('projects.new') }}</template>
      <form class="dlg-body" @submit.prevent="submitCreate">
        <label class="dlg-field">{{ t('common.name') }}<input id="project-create-name" v-model="createName" class="inp mono" placeholder="my-app" :aria-label="t('projects.nameAria')" :aria-invalid="createFieldError ? 'true' : undefined" :aria-describedby="createFieldError ? 'project-create-name-error' : undefined" autofocus @input="createFieldError = ''" /></label>
        <p class="dlg-hint"><I18nText keypath="projects.createHint"><template #env><span class="mono">production</span></template></I18nText></p>
        <p v-if="createFieldError" id="project-create-name-error" role="alert" style="color: var(--err); font-size: 12.5px; margin: 0">{{ createFieldError }}</p>
        <p v-else-if="createError" role="alert" style="color: var(--err); font-size: 12.5px; margin: 0">{{ createError }}</p>
        <div class="dlg-acts">
          <UiButton variant="secondary" type="button" @click="createOpen = false">{{ t('common.cancel') }}</UiButton>
          <UiButton variant="primary" type="submit" :disabled="action.pending.value">{{ t('common.create') }}</UiButton>
        </div>
      </form>
    </UiDialog>
  </div>
</template>
