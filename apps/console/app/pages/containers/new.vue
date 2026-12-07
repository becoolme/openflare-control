<script setup lang="ts">
import { UNSUPPORTED_CODE } from '~/composables/useStandaloneContainer'
import {
  autoDomainPreview,
  createErrors,
  createPayload,
  emptyCreateDraft,
  projectsApiPath,
  standaloneApiPath,
  standalonePath,
  type ProjectInfo,
  type StandaloneContainer,
} from '~/utils/standaloneContainers'
definePageMeta({
  nav: 'Containers',
  crumbs: () => [{ label: 'containers', to: '/containers' }, { label: 'new' }],
})

const router = useRouter()
const { activeCell } = useCellSelection()
const { has } = useCellCapabilities()
const { activeTeam, teams, refresh: refreshTeams } = useTeamSelection()
const action = useAction()

const team = ref(activeTeam.value)
watch(activeTeam, (t) => {
  if (!team.value) team.value = t
})
onMounted(() => {
  if (!teams.value.length) void refreshTeams().catch(() => undefined)
})

const draft = reactive(emptyCreateDraft())
const submitted = ref(false)
const serverError = ref<string | null>(null)
const unsupported = ref(false)
const errors = computed(() => createErrors(draft))

/* ---------- project / environment ---------- */
const { data: projectData } = useLazyAsyncData(
  () => `projects:${team.value}`,
  async () => {
    if (!team.value) return [] as ProjectInfo[]
    try {
      return (await consoleApi<{ projects: ProjectInfo[] }>(projectsApiPath(team.value))).projects ?? []
    } catch {
      return [] as ProjectInfo[]
    }
  },
  { watch: [team] }
)
const projectList = computed(() => projectData.value ?? [])
const projectMode = ref<'auto' | 'existing' | 'new'>('auto')
const existingProject = computed(() => projectList.value.find((p) => p.name === draft.project) ?? null)
const environmentOptions = computed(() => existingProject.value?.environments?.map((e) => e.name) ?? [])
watch(projectMode, (mode) => {
  draft.project = mode === 'existing' ? (projectList.value[0]?.name ?? '') : ''
  draft.environment = ''
})
watch(
  () => draft.project,
  () => {
    if (projectMode.value === 'existing') draft.environment = environmentOptions.value[0] ?? ''
  }
)

/* ---------- domains ---------- */
const domainPreview = computed(() => autoDomainPreview(draft.name, team.value))
function addDomain() {
  draft.domains.push({ hostname: '', portName: draft.ports[0]?.name ?? 'http' })
}

/* ---------- env ---------- */
function addEnv(secret: boolean) {
  draft.env.push({ name: '', value: '', secret, asFile: false })
}

/* ---------- volumes ---------- */
function addVolume() {
  draft.volumes.push({ name: `data${draft.volumes.length || ''}`, mountPath: '/data', sizeGb: 1, readOnly: false })
}

async function submit() {
  submitted.value = true
  serverError.value = null
  if (errors.value.length || !activeCell.value || !team.value) return
  const cell = activeCell.value
  const teamId = team.value
  const body = createPayload(draft)
  const res = await action.run(
    () => consoleApi<{ container: StandaloneContainer }>(standaloneApiPath(cell, teamId), { method: 'POST', body }),
    { success: `container ${draft.name} created` }
  )
  if (res === undefined) {
    serverError.value = action.error.value ?? 'Create failed'
    unsupported.value = action.errorDetail.value?.code === UNSUPPORTED_CODE
    return
  }
  void router.push(standalonePath({ name: res.container?.name ?? draft.name, teamId: res.container?.teamId ?? teamId }))
}
</script>

<template>
  <div class="wrap pg-containers-new" style="display: flex; flex-direction: column; gap: 18px; max-width: 880px">
    <div>
      <div class="gl" style="margin-bottom: 6px">Containers</div>
      <h1 style="margin: 0; font-size: 26px; font-weight: 600; letter-spacing: -0.03em">New container</h1>
      <p class="muted" style="margin: 6px 0 0; font-size: 13.5px">Run an image as a long-lived service. Worker containers are declared in wrangler config instead.</p>
    </div>

    <UiBanner v-if="!has('standaloneContainers') || unsupported" tone="warn" icon="warn" role="status">
      Cell <span class="mono">{{ activeCell || '—' }}</span> does not report support for standalone containers. Creating one will be refused until the cell is upgraded.
    </UiBanner>

    <form style="display: flex; flex-direction: column; gap: 14px" novalidate @submit.prevent="submit">
      <section class="card csf-sec">
        <div class="ch-h"><span class="t">Basics</span></div>
        <div class="csf-row csf-row-top">
          <label class="csf-f"><span class="csf-l">Name</span>
            <input v-model="draft.name" class="inp mono" placeholder="api" aria-label="Name" autofocus spellcheck="false" />
            <span class="csf-hint">Lowercase DNS label; also the container's hostname inside its environment.</span>
          </label>
          <label class="csf-f"><span class="csf-l">Team</span>
            <UiSelect v-model="team" aria-label="Team">
              <option v-if="!teams.length && team" :value="team">{{ team }}</option>
              <option v-for="t in teams" :key="t.teamId" :value="t.teamId">{{ t.name || t.teamId }}</option>
            </UiSelect>
          </label>
        </div>
        <div class="csf-row">
          <label class="csf-f">Project
            <UiSelect v-model="projectMode" aria-label="Project mode">
              <option value="auto">Create automatically</option>
              <option v-if="projectList.length" value="existing">Existing project</option>
              <option value="new">New project…</option>
            </UiSelect>
          </label>
          <label v-if="projectMode === 'existing'" class="csf-f">Project name
            <UiSelect v-model="draft.project" aria-label="Project name">
              <option v-for="p in projectList" :key="p.name" :value="p.name">{{ p.name }}</option>
            </UiSelect>
          </label>
          <label v-else-if="projectMode === 'new'" class="csf-f">Project name<input v-model="draft.project" class="inp mono" placeholder="my-app" aria-label="Project name" /></label>
          <label v-if="projectMode !== 'auto'" class="csf-f">Environment
            <UiSelect v-if="projectMode === 'existing' && environmentOptions.length" v-model="draft.environment" aria-label="Environment">
              <option v-for="e in environmentOptions" :key="e" :value="e">{{ e }}</option>
            </UiSelect>
            <input v-else v-model="draft.environment" class="inp mono" placeholder="production" aria-label="Environment" />
          </label>
        </div>
        <p v-if="projectMode === 'auto'" class="csf-hint">A project and a <span class="mono">production</span> environment named after the container are created for it.</p>
      </section>

      <ContainerSpecForm v-model="draft" :volume-count="draft.volumes.length" :team-id="team" />

      <section class="card csf-sec">
        <div class="ch-h"><span class="t">Domains</span></div>
        <UiSelect v-model="draft.domainMode" aria-label="Domain mode">
          <option value="auto">Automatic subdomain</option>
          <option value="custom">Custom domains</option>
          <option value="none">None — internal only</option>
        </UiSelect>
        <p v-if="draft.domainMode === 'auto'" class="csf-hint">Served at <span class="mono" data-domain-preview>{{ domainPreview }}</span> on the first port.</p>
        <p v-else-if="draft.domainMode === 'none'" class="csf-hint">Reachable only from Workers and containers in the same environment (labelled <b>Internal</b>).</p>
        <template v-else>
          <div v-for="(d, i) in draft.domains" :key="i" class="csf-row">
            <label class="csf-f">Hostname<input v-model="d.hostname" class="inp mono" placeholder="api.example.com" :aria-label="`Domain ${i + 1}`" /></label>
            <label class="csf-f">Port
              <UiSelect v-model="d.portName" :aria-label="`Domain ${i + 1} port`">
                <option v-for="p in draft.ports" :key="p.name" :value="p.name">{{ p.name }}</option>
              </UiSelect>
            </label>
            <UiButton variant="secondary" size="sm" type="button" @click="draft.domains.splice(i, 1)">Remove</UiButton>
          </div>
          <div><UiButton variant="secondary" size="sm" type="button" @click="addDomain"><UiIcon name="plus" :size="12" />Add domain</UiButton></div>
        </template>
      </section>

      <section class="card csf-sec">
        <div class="ch-h"><span class="t">Environment variables &amp; secrets</span></div>
        <p v-if="!draft.env.length" class="csf-hint">No variables. Secrets are write-only and can be mounted as files under <span class="mono">/run/secrets</span>.</p>
        <div v-for="(e, i) in draft.env" :key="i" class="csf-row" :data-env-row="e.secret ? 'secret' : 'var'">
          <label class="csf-f">{{ e.secret ? 'Secret' : 'Variable' }}<input v-model="e.name" class="inp mono" placeholder="KEY" :aria-label="`${e.secret ? 'Secret' : 'Variable'} ${i + 1} name`" /></label>
          <label class="csf-f">Value<input v-model="e.value" class="inp mono" :type="e.secret ? 'password' : 'text'" autocomplete="off" :aria-label="`${e.secret ? 'Secret' : 'Variable'} ${i + 1} value`" /></label>
          <label v-if="e.secret" class="csf-check" style="padding-bottom: 8px"><input v-model="e.asFile" type="checkbox" :aria-label="`Mount ${e.name || 'secret'} as file`" /> as file</label>
          <UiButton variant="secondary" size="sm" type="button" @click="draft.env.splice(i, 1)">Remove</UiButton>
        </div>
        <div style="display: flex; gap: 8px">
          <UiButton variant="secondary" size="sm" type="button" @click="addEnv(false)"><UiIcon name="plus" :size="12" />Add variable</UiButton>
          <UiButton variant="secondary" size="sm" type="button" @click="addEnv(true)"><UiIcon name="lock" :size="12" />Add secret</UiButton>
        </div>
      </section>

      <section class="card csf-sec">
        <div class="ch-h"><span class="t">Volumes</span><span class="muted" style="font-size: 12px">retained when the container is deleted, unless purged</span></div>
        <div v-for="(v, i) in draft.volumes" :key="i" class="csf-row" data-volume-row>
          <label class="csf-f">Name<input v-model="v.name" class="inp mono" :aria-label="`Volume ${i + 1} name`" /></label>
          <label class="csf-f">Mount path<input v-model="v.mountPath" class="inp mono" :aria-label="`Volume ${i + 1} mount path`" /></label>
          <label class="csf-f" style="max-width: 110px">Size (GB)<input v-model.number="v.sizeGb" class="inp mono" type="number" min="1" :aria-label="`Volume ${i + 1} size`" /></label>
          <label class="csf-check" style="padding-bottom: 8px"><input v-model="v.readOnly" type="checkbox" :aria-label="`Volume ${i + 1} read-only`" /> read-only</label>
          <UiButton variant="secondary" size="sm" type="button" @click="draft.volumes.splice(i, 1)">Remove</UiButton>
        </div>
        <div><UiButton variant="secondary" size="sm" type="button" @click="addVolume"><UiIcon name="plus" :size="12" />Add volume</UiButton></div>
      </section>

      <ul v-if="submitted && errors.length" role="alert" class="nc-errs">
        <li v-for="e in errors" :key="e">{{ e }}</li>
      </ul>
      <p v-if="serverError" role="alert" style="color: var(--err); font-size: 13px; margin: 0">{{ serverError }}</p>
      <div style="display: flex; gap: 8px; justify-content: flex-end">
        <UiButton variant="secondary" type="button" to="/containers">Cancel</UiButton>
        <UiButton variant="primary" type="submit" :disabled="action.pending.value">{{ action.pending.value ? 'Creating…' : 'Create container' }}</UiButton>
      </div>
    </form>
  </div>
</template>

