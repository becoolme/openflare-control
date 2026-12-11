<script setup lang="ts">
import { UNSUPPORTED_CODE } from '~/composables/useStandaloneContainer'
import type { BuildContextFileInput, DataTransferItemLike } from '~/utils/buildContext'
import {
  APPS_PAGE,
  IMAGE_BUILD_SETTINGS_PATH,
  NEW_APP_PAGE,
  appUploadCommand,
  autoDomainPreview,
  createErrors,
  createPayload,
  emptyCreateDraft,
  projectsApiPath,
  standaloneApiPath,
  standalonePath,
  templateDraftFor,
  templateErrors,
  templatePayload,
  templatesApiPath,
  type ContainerTemplateInfo,
  type ImageBuildSettings,
  type ProjectInfo,
  type StandaloneContainer,
  type TemplateConnection,
  type TemplateDraft,
} from '~/utils/standaloneContainers'
definePageMeta({
  nav: 'Apps',
  crumbs: () => [{ label: 'apps', to: '/apps' }, { label: 'new' }],
})

const route = useRoute()
const router = useRouter()
const { activeCell } = useCellSelection()

/* ---------- source ----------
 * The chooser comes first. GitHub is the recommended source because the plane
 * tracks the repository binding; image and compose imports remain available
 * for registries and existing compose files. */
const SOURCES = [
  {
    id: 'github',
    title: 'Import from GitHub',
    description: 'Pick a repository, branch and root directory. The plane detects the Dockerfile or framework, builds the image and deploys it.',
    icon: 'github',
  },
  {
    id: 'image',
    title: 'Deploy an image',
    description: 'Run an official template or any OCI image from a registry as a long-lived service.',
    icon: 'layers',
  },
  {
    id: 'compose',
    title: 'Import compose',
    description: 'Bring a docker-compose.yml over as apps. Review normalization, blocking issues and a per-service diff first.',
    icon: 'file',
  },
] as const
type SourceId = (typeof SOURCES)[number]['id']
const source = computed<SourceId | null>(() =>
  SOURCES.some((s) => s.id === route.query.source) ? (route.query.source as SourceId) : null
)
const sourceLink = (id: SourceId) => ({ path: NEW_APP_PAGE, query: { ...route.query, source: id } })
const { has } = useCellCapabilities()
const { activeTeam, teams, refresh: refreshTeams } = useTeamSelection()
const action = useAction()

/* ---------- image builds ----------
 * The plane is the only authority on whether uploads are open. Read the
 * plane-wide flag once instead of guessing from the cell capabilities: the
 * build pipeline is a plane feature, not something a cell reports.
 */
const { data: buildSettings } = useLazyAsyncData(
  () => 'image-build-settings',
  async () => {
    try {
      return await consoleApi<ImageBuildSettings>(IMAGE_BUILD_SETTINGS_PATH)
    } catch {
      return null
    }
  }
)
const buildsEnabled = computed(() => buildSettings.value?.enabled === true)
const buildsKnown = computed(() => buildSettings.value !== undefined)

/* ---------- browser upload ----------
 * The Upload card accepts a drop directly. Opening the panel on the same page
 * keeps the packed bytes (and later the build logs) in memory: navigating to
 * `?source=upload` from a drop would lose them. The query form still works as
 * a direct entry point and simply starts with an empty drop zone. */
const uploadOpen = ref(route.query.source === 'upload')
const uploadItems = ref<readonly DataTransferItemLike[] | null>(null)
const uploadFiles = ref<readonly BuildContextFileInput[] | null>(null)

function openUpload() {
  if (!buildsEnabled.value) return
  uploadOpen.value = true
}

function droppedItems(items: DataTransferItemLike[]) {
  if (!buildsEnabled.value) return
  uploadItems.value = items
  uploadFiles.value = null
  uploadOpen.value = true
}

function pickedFiles(files: BuildContextFileInput[]) {
  if (!buildsEnabled.value) return
  uploadFiles.value = files
  uploadItems.value = null
  uploadOpen.value = true
}

function closeUpload() {
  uploadOpen.value = false
  uploadItems.value = null
  uploadFiles.value = null
  if (route.query.source === 'upload') {
    const { source: _source, ...query } = route.query
    void router.replace({ path: NEW_APP_PAGE, query })
  }
}

const team = ref(activeTeam.value)
watch(activeTeam, (t) => {
  if (!team.value) team.value = t
})
// Derived from the same cell/team selection the rest of the wizard submits.
const uploadCommand = computed(() => appUploadCommand(activeCell.value, team.value ?? ''))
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

/* ---------- templates ---------- */
const mode = ref<'template' | 'custom'>('template')
const { data: templateData, pending: templatesPending } = useLazyAsyncData(
  () => `container-templates:${activeCell.value}:${team.value}`,
  async () => {
    if (!activeCell.value || !team.value) return null
    try {
      return await consoleApi<{ templates: ContainerTemplateInfo[]; publicTcp: boolean }>(
        templatesApiPath(activeCell.value, team.value)
      )
    } catch {
      return null
    }
  },
  { watch: [activeCell, team] }
)
const templates = computed(() => templateData.value?.templates ?? [])
// Older planes serve no catalog: fall back to the custom-image form.
watch(
  [templateData, templatesPending],
  ([d, p]) => {
    if (!p && d === null && mode.value === 'template') mode.value = 'custom'
  },
  { immediate: true }
)
const tdraft = reactive<TemplateDraft>({
  name: '',
  project: '',
  environment: '',
  templateId: '',
  major: '',
  database: '',
  volumeGb: 1,
  persistence: true,
})
const selectedTemplate = computed(() => templates.value.find((t) => t.id === tdraft.templateId) ?? null)
const selectedVersion = computed(() => selectedTemplate.value?.versions.find((v) => v.major === tdraft.major) ?? null)
function pickTemplate(t: ContainerTemplateInfo) {
  if (!t.available) return
  const keepName = tdraft.name && tdraft.name !== tdraft.templateId ? tdraft.name : ''
  Object.assign(tdraft, templateDraftFor(t, { name: keepName, project: tdraft.project, environment: tdraft.environment }))
}
watch(
  templates,
  (list) => {
    if (!tdraft.templateId) {
      const first = list.find((t) => t.available)
      if (first) pickTemplate(first)
    }
  },
  { immediate: true }
)
const templateErrs = computed(() => (selectedTemplate.value ? templateErrors(tdraft) : ['Choose a template.']))
// Project selection is shared by both modes.
watch(
  () => [draft.project, draft.environment] as const,
  ([p, e]) => {
    tdraft.project = p
    tdraft.environment = e
  },
  { immediate: true }
)

interface TemplateCreated {
  container: StandaloneContainer & { name: string; teamId: string }
  generatedSecrets?: { name: string; value: string }[]
  connection?: TemplateConnection | null
}
const created = ref<TemplateCreated | null>(null)
const { copy } = useCopy()

async function submitTemplate() {
  submitted.value = true
  serverError.value = null
  if (templateErrs.value.length || !activeCell.value || !team.value) return
  const cell = activeCell.value
  const teamId = team.value
  const res = await action.run(
    () => consoleApi<TemplateCreated>(standaloneApiPath(cell, teamId), { method: 'POST', body: templatePayload(tdraft) }),
    { success: `app ${tdraft.name} created` }
  )
  if (res === undefined) {
    serverError.value = action.error.value ?? 'Create failed'
    unsupported.value = action.errorDetail.value?.code === UNSUPPORTED_CODE
    return
  }
  // The password is shown once: stay on this page until the user leaves.
  created.value = { ...res, container: { ...res.container, name: res.container?.name ?? tdraft.name, teamId: res.container?.teamId ?? teamId } }
}

async function submit() {
  if (mode.value === 'template') return submitTemplate()
  submitted.value = true
  serverError.value = null
  if (errors.value.length || !activeCell.value || !team.value) return
  const cell = activeCell.value
  const teamId = team.value
  const body = createPayload(draft)
  const res = await action.run(
    () => consoleApi<{ container: StandaloneContainer }>(standaloneApiPath(cell, teamId), { method: 'POST', body }),
    { success: `app ${draft.name} created` }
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
  <div class="wrap pg-containers-new pg-apps-new" style="display: flex; flex-direction: column; gap: 18px; max-width: 880px">
    <div>
      <div class="gl" style="margin-bottom: 6px">Apps</div>
      <h1 style="margin: 0; font-size: 26px; font-weight: 600; letter-spacing: -0.03em">New app</h1>
      <p class="muted" style="margin: 6px 0 0; font-size: 13.5px">
        <template v-if="source === 'compose'">Review a compose file before deploying its services. <NuxtLink :to="NEW_APP_PAGE" data-change-source>Change source</NuxtLink></template>
        <template v-else-if="source === 'github'">Import a repository, review the build detection and deploy the selected branch. <NuxtLink :to="NEW_APP_PAGE" data-change-source>Change source</NuxtLink></template>
        <template v-else-if="source">Run an image as a long-lived service. <NuxtLink :to="NEW_APP_PAGE" data-change-source>Change source</NuxtLink></template>
        <template v-else>Choose where the app comes from. Worker containers are declared in wrangler config instead.</template>
      </p>
    </div>

    <UiBanner v-if="!has('standaloneContainers') || unsupported" tone="warn" icon="warn" role="status">
      Cell <span class="mono">{{ activeCell || '—' }}</span> does not report support for apps. Creating one will be refused until the cell is upgraded.
    </UiBanner>

    <section v-if="uploadOpen" class="card csf-sec" data-upload-page>
      <div class="ch-h">
        <span class="t">Upload a project</span>
        <UiBadge v-if="buildsEnabled" tone="ok" dot>builds available</UiBadge>
      </div>
      <p class="csf-hint" style="margin-top: 0">
        The browser packs the project, applies its <span class="mono">.dockerignore</span>, uploads it,
        and the control plane builds the image before the app starts.
      </p>
      <UiBanner v-if="!activeCell || !team" tone="warn" icon="warn" role="status">
        Select a cell and team before uploading a project.
      </UiBanner>
      <AppUploadPanel
        v-else-if="buildsEnabled"
        :cell="activeCell"
        :team-id="team"
        mode="create"
        :max-upload-bytes="buildSettings?.maxUploadBytes"
        :initial-items="uploadItems"
        :initial-files="uploadFiles"
      />
      <p v-else-if="!buildsKnown" class="csf-hint" data-upload-checking>Checking image build availability…</p>
      <UiBanner v-else tone="warn" icon="warn" role="status" data-upload-disabled>
        Image builds are disabled on this control plane (<span class="mono">OF_IMAGE_BUILDS_DISABLED</span>).
        Use <span class="mono" data-upload-command>{{ uploadCommand }}</span> once an operator enables builds.
      </UiBanner>
      <div style="display: flex; justify-content: flex-start">
        <UiButton variant="secondary" type="button" data-upload-back @click="closeUpload">Back</UiButton>
      </div>
    </section>

    <section v-else-if="source === 'github'" class="card csf-sec" data-github-page>
      <div class="ch-h">
        <span class="t">Import from GitHub</span>
        <UiBadge tone="ok" dot>recommended</UiBadge>
        <UiBadge v-if="buildsEnabled" tone="ok" dot>builds available</UiBadge>
      </div>
      <UiBanner v-if="!activeCell || !team" tone="warn" icon="warn" role="status">
        Select a cell and team before importing a repository.
      </UiBanner>
      <AppGitImport
        v-else-if="buildsEnabled"
        :cell="activeCell"
        :team-id="team"
      />
      <p v-else-if="!buildsKnown" class="csf-hint" data-git-build-checking>Checking image build availability…</p>
      <UiBanner v-else tone="warn" icon="warn" role="status" data-git-build-disabled>
        Image builds are disabled on this control plane (<span class="mono">OF_IMAGE_BUILDS_DISABLED</span>).
        GitHub imports are refused until an operator enables builds.
      </UiBanner>
      <div style="display: flex; justify-content: flex-start">
        <UiButton variant="secondary" type="button" :to="NEW_APP_PAGE">Back</UiButton>
      </div>
    </section>

    <section v-else-if="!source" class="nc-src-grid" aria-label="App source" data-source-chooser>
      <NuxtLink v-for="s in SOURCES" :key="s.id" :to="sourceLink(s.id)" class="card nc-src" :data-source="s.id">
        <UiIcon :name="s.icon" />
        <span style="display: flex; align-items: center; gap: 8px; font-weight: 600">
          {{ s.title }}
          <UiBadge v-if="s.id === 'github'" tone="ok" dot>recommended</UiBadge>
        </span>
        <span class="muted" style="font-size: 12.5px">{{ s.description }}</span>
      </NuxtLink>
      <article
        class="card nc-src nc-upload"
        :data-builds="buildsKnown ? (buildsEnabled ? 'enabled' : 'disabled') : 'loading'"
        data-upload-card
      >
        <div class="nc-upload-top">
          <UiIcon name="upload" />
          <span style="font-weight: 600">Upload a project</span>
          <UiBadge v-if="buildsKnown" :tone="buildsEnabled ? 'ok' : 'warn'" dot>
            {{ buildsEnabled ? 'available' : 'disabled' }}
          </UiBadge>
        </div>
        <span class="muted" style="font-size: 12.5px">
          Drop a project folder, a <span class="mono">.zip</span> or a <span class="mono">.tar.gz</span>:
          the console packs the build context, uploads it with progress and shows the build logs.
          Larger projects can use the CLI command below.
        </span>
        <AppUploadDropZone
          compact
          :disabled="!buildsEnabled"
          @items="droppedItems"
          @files="pickedFiles"
        />
        <div class="nc-cmd">
          <code class="mono" data-upload-command>{{ uploadCommand }}</code>
          <UiButton variant="secondary" size="sm" type="button" :disabled="!buildsEnabled" @click="copy(uploadCommand)">Copy</UiButton>
        </div>
        <p v-if="!buildsKnown" class="csf-hint" data-upload-checking>Checking image build availability…</p>
        <p v-else-if="!buildsEnabled" class="csf-hint" data-upload-disabled>
          Image builds are disabled on this control plane (<span class="mono">OF_IMAGE_BUILDS_DISABLED</span>). The command is shown for reference but will be refused until an operator enables builds.
        </p>
        <p v-else class="csf-hint">
          Runs against cell <span class="mono">{{ activeCell || '—' }}</span> and team <span class="mono">{{ team || '—' }}</span>.
        </p>
        <div v-if="buildsEnabled" style="display: flex; justify-content: flex-start">
          <UiButton variant="secondary" size="sm" type="button" data-upload-open-panel @click="openUpload">
            Open the upload panel
          </UiButton>
        </div>
      </article>
    </section>

    <section v-else-if="source === 'compose'" style="display: flex; flex-direction: column; gap: 14px" data-compose-source>
      <UiBanner v-if="!activeCell || !team" tone="warn" icon="warn" role="status">
        Select a cell and team before reviewing a compose file.
      </UiBanner>
      <ComposeImportReview v-else :cell="activeCell" :team="team" />
      <div style="display: flex; justify-content: flex-start">
        <UiButton variant="secondary" type="button" :to="NEW_APP_PAGE">Back</UiButton>
      </div>
    </section>

    <section v-else-if="created" class="card csf-sec" data-template-created>
      <div class="ch-h"><span class="t">{{ created.container.name }} created</span><UiBadge tone="ok" dot>deploying</UiBadge></div>
      <UiBanner tone="warn" icon="lock" role="status">Store this password somewhere safe. Users with write access can reveal it again later from the app overview after a second-factor confirmation.</UiBanner>
      <div class="nc-kv">
        <div v-for="sec in created.generatedSecrets ?? []" :key="sec.name" data-generated-secret>
          <span class="muted mono">{{ sec.name }}</span>
          <span style="display: flex; gap: 8px; align-items: center"><span class="mono" style="word-break: break-all">{{ sec.value }}</span><UiButton variant="secondary" size="sm" type="button" @click="copy(sec.value)">Copy</UiButton></span>
        </div>
        <template v-if="created.connection">
          <div data-connection="internal">
            <span class="muted">Internal URL</span>
            <span style="display: flex; gap: 8px; align-items: center"><span class="mono" style="word-break: break-all">{{ created.connection.internal }}</span><UiButton variant="secondary" size="sm" type="button" @click="copy(created.connection.internal)">Copy</UiButton></span>
          </div>
          <div data-connection="cli">
            <span class="muted">CLI</span>
            <span style="display: flex; gap: 8px; align-items: center"><span class="mono" style="word-break: break-all">{{ created.connection.cli }}</span><UiButton variant="secondary" size="sm" type="button" @click="copy(created.connection.cli)">Copy</UiButton></span>
          </div>
        </template>
      </div>
      <p class="csf-hint">Reachable from Workers and containers in the same environment. To connect from outside, expose the port publicly on the app's Overview tab.</p>
      <div style="display: flex; justify-content: flex-end"><UiButton variant="primary" type="button" @click="router.push(standalonePath(created.container))">I've saved it — open app</UiButton></div>
    </section>

    <form v-else style="display: flex; flex-direction: column; gap: 14px" novalidate @submit.prevent="submit">
      <UiSegmented v-if="templateData" role="group" aria-label="Create from">
        <UiSegment :pressed="mode === 'template'" @click="mode = 'template'">From template</UiSegment>
        <UiSegment :pressed="mode === 'custom'" @click="mode = 'custom'">Custom image</UiSegment>
      </UiSegmented>
      <section class="card csf-sec">
        <div class="ch-h"><span class="t">Basics</span></div>
        <div class="csf-row csf-row-top">
          <label v-if="mode === 'custom'" class="csf-f"><span class="csf-l">Name</span>
            <input v-model="draft.name" class="inp mono" placeholder="api" aria-label="Name" autofocus spellcheck="false" />
            <span class="csf-hint">Lowercase DNS label; also the app's hostname inside its environment.</span>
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
        <p v-if="projectMode === 'auto'" class="csf-hint">A project and a <span class="mono">production</span> environment named after the app are created for it.</p>
      </section>

      <template v-if="mode === 'template'">
        <section class="card csf-sec">
          <div class="ch-h"><span class="t">Template</span><span class="muted" style="font-size: 12px">official images · pinned to a major version, resolved to a digest at deploy</span></div>
          <div class="nc-tpl-grid">
            <button
              v-for="t in templates"
              :key="t.id"
              type="button"
              class="card nc-tpl"
              :class="{ on: tdraft.templateId === t.id }"
              :disabled="!t.available"
              :aria-pressed="tdraft.templateId === t.id"
              :data-template="t.id"
              @click="pickTemplate(t)"
            >
              <span style="font-weight: 600">{{ t.name }}</span>
              <span class="muted" style="font-size: 12.5px">{{ t.description }}</span>
              <span class="dim mono" style="font-size: 11.5px">{{ t.license }} · port {{ t.port.containerPort }}</span>
              <span v-if="!t.available" class="dim" style="font-size: 12px">This cell does not support TCP ports yet.</span>
            </button>
          </div>
        </section>
        <section v-if="selectedTemplate" class="card csf-sec">
          <div class="ch-h"><span class="t">{{ selectedTemplate.name }} settings</span></div>
          <div class="csf-row csf-row-top">
            <label class="csf-f"><span class="csf-l">Name</span>
              <input v-model="tdraft.name" class="inp mono" :placeholder="selectedTemplate.id" aria-label="Template app name" spellcheck="false" />
              <span class="csf-hint">Other services connect to <span class="mono">{{ tdraft.name || selectedTemplate.id }}.internal:{{ selectedTemplate.port.containerPort }}</span>.</span>
            </label>
            <label class="csf-f" style="max-width: 160px"><span class="csf-l">Version</span>
              <UiSelect v-model="tdraft.major" aria-label="Version">
                <option v-for="v in selectedTemplate.versions" :key="v.major" :value="v.major">{{ v.major }}{{ v.default ? ' (default)' : '' }}</option>
              </UiSelect>
            </label>
          </div>
          <p v-if="selectedVersion?.note" class="csf-hint" data-version-note>{{ selectedVersion.note }}</p>
          <p class="csf-hint">Image <span class="mono">{{ selectedVersion?.image }}</span> — the latest {{ tdraft.major }}.x at deploy time. Minor updates stay within {{ tdraft.major }}; a new major needs a new app and a dump/restore.</p>
          <div class="csf-row">
            <label v-if="selectedTemplate.id !== 'redis'" class="csf-f">Database<input v-model="tdraft.database" class="inp mono" aria-label="Database" spellcheck="false" /></label>
            <label v-if="selectedTemplate.id === 'redis'" class="csf-check" style="padding-bottom: 8px"><input v-model="tdraft.persistence" type="checkbox" aria-label="Persistence" /> persist to disk (AOF)</label>
            <label v-if="selectedTemplate.id !== 'redis' || tdraft.persistence" class="csf-f" style="max-width: 140px">Volume (GB)<input v-model.number="tdraft.volumeGb" class="inp mono" type="number" min="1" max="100" aria-label="Volume size" /></label>
          </div>
          <p class="csf-hint">A strong password is generated and shown once after creation. Internal only by default.</p>
        </section>
      </template>

      <template v-else>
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
        <div class="ch-h"><span class="t">Volumes</span><span class="muted" style="font-size: 12px">retained when the app is deleted, unless purged</span></div>
        <div v-for="(v, i) in draft.volumes" :key="i" class="csf-row" data-volume-row>
          <label class="csf-f">Name<input v-model="v.name" class="inp mono" :aria-label="`Volume ${i + 1} name`" /></label>
          <label class="csf-f">Mount path<input v-model="v.mountPath" class="inp mono" :aria-label="`Volume ${i + 1} mount path`" /></label>
          <label class="csf-f" style="max-width: 110px">Size (GB)<input v-model.number="v.sizeGb" class="inp mono" type="number" min="1" :aria-label="`Volume ${i + 1} size`" /></label>
          <label class="csf-check" style="padding-bottom: 8px"><input v-model="v.readOnly" type="checkbox" :aria-label="`Volume ${i + 1} read-only`" /> read-only</label>
          <UiButton variant="secondary" size="sm" type="button" @click="draft.volumes.splice(i, 1)">Remove</UiButton>
        </div>
        <div><UiButton variant="secondary" size="sm" type="button" @click="addVolume"><UiIcon name="plus" :size="12" />Add volume</UiButton></div>
      </section>

      </template>

      <ul v-if="submitted && (mode === 'template' ? templateErrs : errors).length" role="alert" class="nc-errs">
        <li v-for="e in mode === 'template' ? templateErrs : errors" :key="e">{{ e }}</li>
      </ul>
      <p v-if="serverError" role="alert" style="color: var(--err); font-size: 13px; margin: 0">{{ serverError }}</p>
      <div style="display: flex; gap: 8px; justify-content: flex-end">
        <UiButton variant="secondary" type="button" :to="APPS_PAGE">Cancel</UiButton>
        <UiButton variant="primary" type="submit" :disabled="action.pending.value">{{ action.pending.value ? 'Creating…' : 'Create app' }}</UiButton>
      </div>
    </form>
  </div>
</template>


<style>
.nc-kv {
  display: flex;
  flex-direction: column;
  gap: 8px;
  font-size: 13px;
}
.nc-kv > div {
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 16px;
}
.nc-src-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(260px, 1fr));
  gap: 12px;
}
.nc-src {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 16px 18px;
  color: inherit;
  text-decoration: none;
}
.nc-src:hover,
.nc-src:focus-visible {
  border-color: var(--accent);
}
.nc-upload {
  grid-column: 1 / -1;
}
.nc-upload-top,
.nc-cmd {
  display: flex;
  align-items: center;
  gap: 8px;
}
.nc-upload-top {
  flex-wrap: wrap;
}
.nc-cmd {
  justify-content: space-between;
  background: var(--bg);
  border: 1px solid var(--b1);
  border-radius: 6px;
  padding: 8px 10px;
}
.nc-cmd code {
  flex: 1;
  min-width: 0;
  white-space: pre-wrap;
  word-break: break-all;
}
.nc-tpl-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(220px, 1fr));
  gap: 10px;
}
.nc-tpl {
  display: flex;
  flex-direction: column;
  gap: 4px;
  padding: 12px 14px;
  text-align: left;
  cursor: pointer;
  font: inherit;
  color: inherit;
}
.nc-tpl.on {
  border-color: var(--accent);
  box-shadow: 0 0 0 1px var(--accent);
}
.nc-tpl:disabled {
  cursor: not-allowed;
  opacity: 0.55;
}
</style>
