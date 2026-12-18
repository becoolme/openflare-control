<script setup lang="ts">
import { nextTick, useTemplateRef } from 'vue'
import { onBeforeRouteLeave, onBeforeRouteUpdate } from 'vue-router'
import { useI18n } from '~/composables/useI18n'
import { UNSUPPORTED_CODE } from '~/composables/useStandaloneContainer'
import { retryKeepingFocus } from '~/utils/retryFocus'
import type { BuildContextFileInput, DataTransferItemLike } from '~/utils/buildContext'
import {
  APPS_PAGE,
  DNS_LABEL,
  ENV_KEY,
  IMAGE_BUILD_SETTINGS_PATH,
  NEW_APP_PAGE,
  appUploadCommand,
  autoDomainPreview,
  createErrors,
  createPayload,
  emptyCreateDraft,
  hostnameText,
  isReservedAppName,
  mountPathError,
  projectsApiPath,
  standaloneApiPath,
  standalonePath,
  appCatalogApiPath,
  catalogDraftErrors,
  catalogContainerNames,
  catalogDomainRequests,
  catalogDraftFor,
  catalogIsStack,
  catalogRecipeGroups,
  catalogPayload,
  emptyCatalogDraft,
  splitCatalogSettings,
  templateDraftFor,
  templateErrors,
  templatePayload,
  templatesApiPath,
  validHostnameText,
  volumeSizeError as volumeSizeProblem,
  type AppCatalogResponse,
  type CatalogDraft,
  type CatalogTemplateDetail,
  type CatalogTemplateStatus,
  type CatalogTemplateSummary,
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
const { t, t: tr } = useI18n()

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
const {
  data: buildSettings,
  pending: buildSettingsPending,
  error: buildSettingsError,
  refresh: refreshBuildSettings,
} = useLazyAsyncData(
  () => 'image-build-settings:new',
  () => consoleApi<ImageBuildSettings>(IMAGE_BUILD_SETTINGS_PATH)
)
const buildsEnabled = computed(() => buildSettings.value?.enabled === true)
const buildsKnown = computed(
  () => !buildSettingsPending.value && !buildSettingsError.value && buildSettings.value != null
)

function requestErrorMessage(error: unknown, fallback: string): string {
  if (typeof error === 'object' && error !== null && 'message' in error) {
    const message = String((error as { message: unknown }).message)
    if (message) return message
  }
  return fallback
}
const buildSettingsErrorMessage = computed(() =>
  buildSettingsError.value
    ? requestErrorMessage(buildSettingsError.value, 'request failed')
    : null
)

/* ---------- browser upload ----------
 * The Upload card accepts a drop directly. Opening the panel on the same page
 * keeps the packed bytes (and later the build logs) in memory: navigating to
 * `?source=upload` from a drop would lose them. The query form still works as
 * a direct entry point and simply starts with an empty drop zone. */
const uploadOpen = ref(route.query.source === 'upload')
const uploadItems = ref<readonly DataTransferItemLike[] | null>(null)
const uploadFiles = ref<readonly BuildContextFileInput[] | null>(null)
const uploadBusy = ref(false)
const uploadPackedContext = ref(false)
const gitImportBusy = ref(false)
const composeImportBusy = ref(false)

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

const discardUploadOpen = ref(false)
let discardUploadResolve: ((confirmed: boolean) => void) | null = null
function askDiscardUpload(): Promise<boolean> {
  return new Promise((resolve) => {
    discardUploadResolve?.(false)
    discardUploadResolve = resolve
    discardUploadOpen.value = true
  })
}
function answerDiscardUpload(confirmed: boolean) {
  discardUploadOpen.value = false
  const resolve = discardUploadResolve
  discardUploadResolve = null
  resolve?.(confirmed)
}
function resetUploadState() {
  uploadOpen.value = false
  uploadItems.value = null
  uploadFiles.value = null
  uploadPackedContext.value = false
}
async function closeUpload() {
  if (uploadBusy.value) return
  if (uploadPackedContext.value && !(await askDiscardUpload())) return
  if (uploadBusy.value) return
  resetUploadState()
  if (route.query.source === 'upload') {
    const { source: _source, ...query } = route.query
    void router.replace({ path: NEW_APP_PAGE, query })
  }
}

async function leaveCreateFlow() {
  if (uploadBusy.value || gitImportBusy.value || composeImportBusy.value || action.pending.value)
    return false
  if (uploadOpen.value && uploadPackedContext.value) {
    if (!(await askDiscardUpload())) return false
    if (uploadBusy.value || gitImportBusy.value || composeImportBusy.value || action.pending.value)
      return false
    resetUploadState()
  }
  return true
}
onBeforeRouteLeave(leaveCreateFlow)
onBeforeRouteUpdate(leaveCreateFlow)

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
const {
  data: projectData,
  pending: projectsPending,
  error: projectsError,
  refresh: refreshProjects,
} = useLazyAsyncData(
  () => `projects:${team.value}`,
  async () => {
    if (!team.value) return null
    return (await consoleApi<{ projects: ProjectInfo[] }>(projectsApiPath(team.value))).projects ?? []
  },
  { watch: [team] }
)
const projectList = computed(() => projectData.value ?? [])
const projectsErrorMessage = computed(() =>
  projectsError.value ? requestErrorMessage(projectsError.value, 'request failed') : null
)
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
const mode = ref<'template' | 'catalog' | 'custom'>('template')
const {
  data: templateData,
  pending: templatesPending,
  error: templatesError,
  refresh: refreshTemplates,
} = useLazyAsyncData(
  () => `container-templates:${activeCell.value}:${team.value}`,
  async () => {
    if (!activeCell.value || !team.value) return null
    return await consoleApi<{ templates: ContainerTemplateInfo[]; publicTcp: boolean }>(
      templatesApiPath(activeCell.value, team.value)
    )
  },
  { watch: [activeCell, team] }
)
const templates = computed(() => templateData.value?.templates ?? [])
const templatesErrorMessage = computed(() =>
  templatesError.value ? requestErrorMessage(templatesError.value, 'request failed') : null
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

/* ---------- application catalog ---------- */
const appCatalogError = ref<string | null>(null)
const appCatalogUnsupported = ref(false)
const {
  data: appCatalogData,
  pending: appCatalogPending,
  refresh: refreshAppCatalog,
} = useLazyAsyncData(
  () => `app-catalog:${activeCell.value}:${team.value}`,
  async () => {
    appCatalogError.value = null
    appCatalogUnsupported.value = false
    if (!activeCell.value || !team.value) return null
    try {
      return await consoleApi<AppCatalogResponse>(
        appCatalogApiPath(activeCell.value, team.value)
      )
    } catch (error) {
      if ((error as { status?: number }).status === 404) {
        appCatalogUnsupported.value = true
      } else {
        appCatalogError.value =
          error instanceof Error ? error.message : 'The app catalog failed to load'
      }
      return null
    }
  },
  { watch: [activeCell, team] }
)
watch(
  [templateData, templatesPending, templatesError, appCatalogData, appCatalogPending],
  ([official, officialPending, officialError, catalog, catalogPending]) => {
    if (officialPending || officialError || catalogPending || mode.value !== 'template') return
    if (official === null && catalog && catalog.templates.length > 0) mode.value = 'catalog'
    else if (official === null && (catalog?.templates?.length ?? 0) === 0)
      mode.value = 'custom'
  },
  { immediate: true }
)
const catalogTemplates = computed(() => appCatalogData.value?.templates ?? [])
const catalogQuery = ref('')
const catalogStatus = ref<'all' | 'deployable' | CatalogTemplateStatus>('all')
const catalogLimit = ref(60)
watch([catalogQuery, catalogStatus], () => {
  catalogLimit.value = 60
})
const catalogFiltered = computed(() => {
  const query = catalogQuery.value.trim().toLowerCase()
  return catalogTemplates.value
    .filter((template) => {
      if (catalogStatus.value === 'deployable' && !template.available) return false
      if (
        catalogStatus.value !== 'all' &&
        catalogStatus.value !== 'deployable' &&
        template.status !== catalogStatus.value
      )
        return false
      if (!query) return true
      return [template.id, template.name, template.description, ...template.tags]
        .join(' ')
        .toLowerCase()
        .includes(query)
    })
    .slice()
    .sort(
      (a, b) => Number(b.available) - Number(a.available) || a.name.localeCompare(b.name)
    )
})
const catalogVisible = computed(() => catalogFiltered.value.slice(0, catalogLimit.value))
const catalogDeployableCount = computed(
  () => catalogTemplates.value.filter((template) => template.available).length
)

function catalogStatusMeta(template: CatalogTemplateSummary): {
  label: string
  tone: 'ok' | 'warn' | 'err' | 'info' | 'neu'
} {
  if (template.available) return { label: 'Deployable', tone: 'ok' }
  if (template.status === 'compatible-current') return { label: 'Cell gap', tone: 'warn' }
  if (template.status === 'blocked-platform') return { label: 'Platform gap', tone: 'info' }
  if (template.status === 'unsupported-network') return { label: 'Network unsupported', tone: 'warn' }
  if (template.status === 'unsupported-by-design') return { label: 'Host access required', tone: 'err' }
  return { label: 'Invalid upstream', tone: 'err' }
}

const selectedCatalogSummary = ref<CatalogTemplateSummary | null>(null)
const selectedCatalogTemplate = ref<CatalogTemplateDetail | null>(null)
const catalogDetailPending = ref(false)
const catalogDetailError = ref<string | null>(null)
const catalogDetailEl = useTemplateRef<HTMLElement>('catalogDetailEl')
const ddraft = reactive<CatalogDraft>(emptyCatalogDraft())
let catalogDetailRequest = 0

async function pickCatalogTemplate(template: CatalogTemplateSummary) {
  if (!activeCell.value || !team.value) return
  mode.value = 'catalog'
  selectedCatalogSummary.value = template
  selectedCatalogTemplate.value = null
  catalogShowAdvanced.value = false
  catalogDetailError.value = null
  catalogDetailPending.value = true
  const request = ++catalogDetailRequest
  // The grid keeps up to 60 cards above the form, so a selection deep in the
  // list renders the detail entirely off-screen: reveal its nearest edge as
  // feedback without yanking browsing context when it is already visible.
  await nextTick()
  catalogDetailEl.value?.scrollIntoView({ block: 'nearest' })
  try {
    const response = await consoleApi<{ template: CatalogTemplateDetail }>(
      appCatalogApiPath(activeCell.value, team.value, template.id)
    )
    if (request !== catalogDetailRequest) return
    selectedCatalogTemplate.value = response.template
    const keepName = ddraft.name && ddraft.name !== ddraft.templateId ? ddraft.name : ''
    Object.assign(
      ddraft,
      catalogDraftFor(response.template, {
        name: keepName,
        project: draft.project,
        environment: draft.environment,
      })
    )
  } catch (error) {
    if (request !== catalogDetailRequest) return
    catalogDetailError.value = error instanceof Error ? error.message : 'Template detail failed to load'
  } finally {
    if (request === catalogDetailRequest) catalogDetailPending.value = false
  }
}

watch([activeCell, team], () => {
  selectedCatalogSummary.value = null
  selectedCatalogTemplate.value = null
  catalogShowAdvanced.value = false
  catalogDetailError.value = null
  catalogDetailPending.value = false
  unsupported.value = false
  catalogDetailRequest++
})
watch(
  () => [draft.project, draft.environment] as const,
  ([project, environment]) => {
    ddraft.project = project
    ddraft.environment = environment
  },
  { immediate: true }
)

const catalogErrs = computed(() => catalogDraftErrors(ddraft, selectedCatalogTemplate.value))
const catalogStack = computed(() => catalogIsStack(selectedCatalogTemplate.value))
const catalogShowAdvanced = ref(false)
/** One entry per service (a single null-key entry for ordinary templates) with
 * its settings split and the draft objects its inputs bind to. */
const catalogGroups = computed(() =>
  catalogRecipeGroups(selectedCatalogTemplate.value).map((group) => {
    const split = splitCatalogSettings(group.recipe.settings)
    const input = group.key ? ddraft.services[group.key] : undefined
    return {
      ...group,
      portsByName: new Map(group.recipe.ports.map((port) => [port.name, port])),
      advancedSettings: split.advanced,
      visibleSettings: catalogShowAdvanced.value ? [...split.primary, ...split.advanced] : split.primary,
      values: group.key ? (input?.values ?? {}) : ddraft.settings,
      sizes: group.key ? (input?.volumes ?? {}) : ddraft.volumes,
      domainRequests: catalogDomainRequests(selectedCatalogTemplate.value).filter(
        (request) => request.service === group.key
      ),
    }
  })
)
const catalogHasDomains = computed(() => catalogDomainRequests(selectedCatalogTemplate.value).length > 0)
const catalogContainerNameList = computed(() =>
  catalogContainerNames(ddraft.name || selectedCatalogTemplate.value?.id || '', selectedCatalogTemplate.value)
)
const catalogOptionalDiagnostics = computed(() =>
  (selectedCatalogTemplate.value?.diagnostics ?? []).filter((reason) => reason.optional === true)
)
function catalogSettingPlaceholder(setting: {
  generated: boolean
  sensitive: boolean
  required: boolean
  inputPlaceholder: boolean
  editable: boolean
  defaultValue: string | null
}): string {
  if (!setting.editable)
    return catalogStack.value
      ? tr('apps.catalog.stack.lockedPlaceholder')
      : 'Set automatically from the selected domain mode'
  if (setting.generated) return 'Generated automatically when blank'
  if (setting.inputPlaceholder) return setting.required ? 'Required' : 'Blank unless configured'
  if (setting.defaultValue) return `Default: ${setting.defaultValue}`
  if (setting.sensitive) return 'Uses the recipe default when blank'
  return 'Optional'
}

interface TemplateCreated {
  container: StandaloneContainer & { name: string; teamId: string }
  generatedSecrets?: { name: string; value: string; service?: string }[]
  /** Present for stack templates: every created service, primary included. */
  services?: { key: string; name: string }[]
  connection?: TemplateConnection | null
}
const created = ref<TemplateCreated | null>(null)
const { copy } = useCopy()

/** Generated secrets grouped by service; ordinary templates form one unnamed group. */
const createdSecretGroups = computed(() => {
  const groups = new Map<string, { name: string; value: string }[]>()
  for (const secret of created.value?.generatedSecrets ?? []) {
    const key = secret.service ?? ''
    groups.set(key, [...(groups.get(key) ?? []), secret])
  }
  return [...groups].map(([service, secrets]) => ({ service, secrets }))
})

const createdHostnames = computed(() =>
  (created.value?.container.hostnames ?? []).map((entry) => hostnameText(entry))
)

async function submitCatalog() {
  submitted.value = true
  serverError.value = null
  unsupported.value = false
  const detail = selectedCatalogTemplate.value
  if (!activeCell.value || !team.value) {
    serverError.value = 'Select a cell and team first, then create the app.'
    return
  }
  if (catalogErrs.value.length || !detail) {
    void focusFirstInvalid()
    return
  }
  const cell = activeCell.value
  const teamId = team.value
  const res = await action.run(
    () =>
      consoleApi<TemplateCreated>(standaloneApiPath(cell, teamId), {
        method: 'POST',
        body: catalogPayload(ddraft, detail),
      }),
    { success: `app ${ddraft.name} created` }
  )
  if (res === undefined) {
    serverError.value = action.error.value ?? 'Create failed'
    unsupported.value = action.errorDetail.value?.code === UNSUPPORTED_CODE
    return
  }
  created.value = {
    ...res,
    container: {
      ...res.container,
      name: res.container?.name ?? ddraft.name,
      teamId: res.container?.teamId ?? teamId,
    },
  }
}

async function submitTemplate() {
  submitted.value = true
  serverError.value = null
  if (!activeCell.value || !team.value) {
    serverError.value = 'Select a cell and team first, then create the app.'
    return
  }
  if (templateErrs.value.length) {
    void focusFirstInvalid()
    return
  }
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
  if (mode.value === 'catalog') return submitCatalog()
  submitted.value = true
  serverError.value = null
  if (!activeCell.value || !team.value) {
    serverError.value = 'Select a cell and team first, then create the app.'
    return
  }
  if (errors.value.length) {
    void focusFirstInvalid()
    return
  }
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

const activeErrors = computed(() =>
  mode.value === 'template' ? templateErrs.value : mode.value === 'catalog' ? catalogErrs.value : errors.value
)

/* ---------- field-level validation ---------- */
const createForm = useTemplateRef<HTMLFormElement>('createForm')
function shown(error: string): string {
  return submitted.value ? error : ''
}
function dnsNameError(value: string): string {
  if (!DNS_LABEL.test(value))
    return 'Name must be a lowercase DNS label (a–z, 0–9, "-", at most 63 characters).'
  return isReservedAppName(value) ? `"${value}" is reserved by the console; pick another name.` : ''
}
const projectError = computed(() =>
  draft.project && !DNS_LABEL.test(draft.project) ? 'Project name must be a lowercase DNS label.' : ''
)
const environmentError = computed(() =>
  draft.environment && !DNS_LABEL.test(draft.environment)
    ? 'Environment name must be a lowercase DNS label.'
    : ''
)
const templateDatabaseError = computed(() =>
  tdraft.templateId !== 'redis' && !/^[a-z_][a-z0-9_]{0,62}$/.test(tdraft.database)
    ? 'Database name must start with a letter or "_"; use lowercase letters, digits and "_".'
    : ''
)
const templateVolumeError = computed(() =>
  (tdraft.templateId !== 'redis' || tdraft.persistence) &&
  (!Number.isInteger(tdraft.volumeGb) || tdraft.volumeGb < 1 || tdraft.volumeGb > 100)
    ? 'Volume size must be between 1 and 100 GB.'
    : ''
)
function customDomainError(index: number): string {
  const domain = draft.domains[index]
  if (!domain) return ''
  const host = domain.hostname.trim().toLowerCase()
  if (!validHostnameText(host)) return 'Enter a valid fully qualified hostname.'
  if (draft.domains.some((other, otherIndex) => otherIndex < index && other.hostname.trim().toLowerCase() === host))
    return 'This domain is listed twice.'
  return ''
}
function customDomainPortError(index: number): string {
  const domain = draft.domains[index]
  if (!domain) return ''
  const port = draft.ports.find((p) => p.name === domain.portName)
  if (!port) return 'Choose an exposed port.'
  if (port.protocol === 'tcp') return 'Choose an HTTP port.'
  return ''
}
function envNameError(index: number): string {
  const entry = draft.env[index]
  if (!entry) return ''
  if (!ENV_KEY.test(entry.name))
    return 'Use a letter or underscore first, then letters, digits and underscores.'
  if (draft.env.some((other, otherIndex) => otherIndex < index && other.name === entry.name))
    return 'This variable is defined twice.'
  return ''
}
function envValueError(index: number): string {
  const entry = draft.env[index]
  return entry?.secret && !entry.value ? 'Enter a value for this secret.' : ''
}
function volumeNameError(index: number): string {
  const volume = draft.volumes[index]
  if (!volume) return ''
  if (!DNS_LABEL.test(volume.name)) return 'Use a lowercase DNS label.'
  if (draft.volumes.some((other, otherIndex) => otherIndex < index && other.name === volume.name))
    return 'This volume is defined twice.'
  return ''
}
function volumeMountError(index: number): string {
  const volume = draft.volumes[index]
  if (!volume) return ''
  const error = mountPathError(volume.mountPath)
  if (error) return error
  if (
    draft.volumes.some(
      (other, otherIndex) => otherIndex < index && other.mountPath === volume.mountPath
    )
  )
    return 'Another volume already mounts here.'
  return ''
}
function volumeSizeError(index: number): string {
  return volumeSizeProblem(draft.volumes[index]?.sizeGb) ?? ''
}
/** DOM-id-safe suffix for catalog field errors; stack services prefix their key. */
function catalogDomId(...parts: Array<string | null | undefined>): string {
  return parts.filter(Boolean).join('-').replace(/[^A-Za-z0-9_-]/g, '-')
}
function catalogDomainError(draftKey: string): string {
  const host = (ddraft.domains[draftKey] ?? '').trim().toLowerCase()
  if (!validHostnameText(host)) return 'Enter a valid fully qualified hostname.'
  if (
    catalogDomainRequests(selectedCatalogTemplate.value).some(
      (request) =>
        request.draftKey !== draftKey &&
        (ddraft.domains[request.draftKey] ?? '').trim().toLowerCase() === host
    )
  )
    return 'This hostname is used for another port.'
  return ''
}
function catalogVolumeError(group: { sizes: Record<string, number> }, name: string): string {
  const size = group.sizes[name]
  return typeof size !== 'number' || !Number.isInteger(size) || size < 1 || size > 100
    ? 'Enter a whole number from 1 to 100 GB.'
    : ''
}
function catalogSettingError(
  group: { values: Record<string, string>; recipe: { settings: Array<{ key: string; required?: boolean; editable: boolean; generated?: boolean }> } },
  key: string
): string {
  const setting = group.recipe.settings.find((entry) => entry.key === key)
  return setting?.required && setting.editable && !setting.generated && (group.values[key] ?? '') === ''
    ? 'This setting is required.'
    : ''
}
async function focusFirstInvalid() {
  await nextTick()
  createForm.value
    ?.querySelector<HTMLElement>('[aria-invalid="true"]')
    ?.focus()
}
</script>

<template>
  <div class="wrap pg-containers-new pg-apps-new" style="display: flex; flex-direction: column; gap: 18px; max-width: 880px">
    <div>
      <div class="gl" style="margin-bottom: 6px">Apps</div>
      <h1 style="margin: 0; font-size: 26px; font-weight: 600; letter-spacing: -0.03em">New app</h1>
      <p class="muted" style="margin: 6px 0 0; font-size: 13.5px">
        <template v-if="source === 'compose'">Review a compose file before deploying its services. <NuxtLink :to="NEW_APP_PAGE" data-change-source>Change source</NuxtLink></template>
        <template v-else-if="source === 'github'">Import a repository, preview detection when available, and deploy the selected branch. <NuxtLink :to="NEW_APP_PAGE" data-change-source>Change source</NuxtLink></template>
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
      <UiBanner v-else-if="buildSettingsErrorMessage" tone="err" icon="warn" role="alert" data-build-settings-error>
        Image build availability could not be loaded: {{ buildSettingsErrorMessage }}
        <UiButton variant="secondary" size="sm" type="button" style="margin-left: 8px" :disabled="buildSettingsPending" @click="retryKeepingFocus('data-build-settings-error', refreshBuildSettings)">Retry</UiButton>
      </UiBanner>
      <AppUploadPanel
        v-else-if="buildsEnabled"
        :cell="activeCell"
        :team-id="team"
        mode="create"
        :max-upload-bytes="buildSettings?.maxUploadBytes"
        :initial-items="uploadItems"
        :initial-files="uploadFiles"
        @busy-change="uploadBusy = $event"
        @packed-context-change="uploadPackedContext = $event"
      />
      <p v-else-if="!buildsKnown" class="csf-hint" data-upload-checking>Checking image build availability…</p>
      <UiBanner v-else tone="warn" icon="warn" role="status" data-upload-disabled>
        Image builds are disabled on this control plane (<span class="mono">OF_IMAGE_BUILDS_DISABLED</span>).
        Use <span class="mono" data-upload-command>{{ uploadCommand }}</span> once an operator enables builds.
      </UiBanner>
      <div style="display: flex; justify-content: flex-start">
        <UiButton variant="secondary" type="button" data-upload-back :disabled="uploadBusy" @click="closeUpload">Back</UiButton>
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
      <UiBanner v-else-if="buildSettingsErrorMessage" tone="err" icon="warn" role="alert" data-build-settings-error>
        Image build availability could not be loaded: {{ buildSettingsErrorMessage }}
        <UiButton variant="secondary" size="sm" type="button" style="margin-left: 8px" :disabled="buildSettingsPending" @click="retryKeepingFocus('data-build-settings-error', refreshBuildSettings)">Retry</UiButton>
      </UiBanner>
      <AppGitImport
        v-else-if="buildsEnabled"
        :cell="activeCell"
        :team-id="team"
        @busy-change="gitImportBusy = $event"
      />
      <p v-else-if="!buildsKnown" class="csf-hint" data-git-build-checking>Checking image build availability…</p>
      <UiBanner v-else tone="warn" icon="warn" role="status" data-git-build-disabled>
        Image builds are disabled on this control plane (<span class="mono">OF_IMAGE_BUILDS_DISABLED</span>).
        GitHub imports are refused until an operator enables builds.
      </UiBanner>
      <div style="display: flex; justify-content: flex-start">
        <UiButton variant="secondary" type="button" :to="NEW_APP_PAGE" :disabled="gitImportBusy">Back</UiButton>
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
        :data-builds="buildSettingsErrorMessage ? 'error' : buildsKnown ? (buildsEnabled ? 'enabled' : 'disabled') : 'loading'"
        data-upload-card
      >
        <div class="nc-upload-top">
          <UiIcon name="upload" />
          <span style="font-weight: 600">Upload a project</span>
          <UiBadge v-if="buildsKnown && !buildSettingsErrorMessage" :tone="buildsEnabled ? 'ok' : 'warn'" dot>
            {{ buildsEnabled ? 'available' : 'disabled' }}
          </UiBadge>
        </div>
        <span class="muted" style="font-size: 12.5px">
          Drop a project folder, a <span class="mono">.zip</span> or a <span class="mono">.tar.gz</span>:
          the console packs the build context, uploads it with progress and shows the build logs.
          Larger projects can use the CLI command below.
        </span>
        <UiBanner v-if="buildSettingsErrorMessage" tone="err" icon="warn" role="alert" data-build-settings-error>
          Image build availability could not be loaded: {{ buildSettingsErrorMessage }}
          <UiButton variant="secondary" size="sm" type="button" style="margin-left: 8px" :disabled="buildSettingsPending" @click="retryKeepingFocus('data-build-settings-error', refreshBuildSettings)">Retry</UiButton>
        </UiBanner>
        <AppUploadDropZone
          v-if="!buildSettingsErrorMessage"
          compact
          :disabled="!buildsEnabled"
          @items="droppedItems"
          @files="pickedFiles"
        />
        <div class="nc-cmd">
          <code class="mono" data-upload-command>{{ uploadCommand }}</code>
          <UiButton variant="secondary" size="sm" type="button" :disabled="!buildsEnabled" @click="copy(uploadCommand)">Copy</UiButton>
        </div>
        <p v-if="buildSettingsErrorMessage" class="csf-hint">
          Uploads stay closed until availability is known.
        </p>
        <p v-else-if="!buildsKnown" class="csf-hint" data-upload-checking>Checking image build availability…</p>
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
      <ComposeImportReview v-else :cell="activeCell" :team="team" @busy-change="composeImportBusy = $event" />
      <div style="display: flex; justify-content: flex-start">
        <UiButton variant="secondary" type="button" :to="NEW_APP_PAGE" :disabled="composeImportBusy">Back</UiButton>
      </div>
    </section>

    <section v-else-if="created" class="card csf-sec" data-template-created>
      <div class="ch-h"><span class="t">{{ created.container.name }} created</span><UiBadge tone="ok" dot>deploying</UiBadge></div>
      <UiBanner v-if="created.generatedSecrets?.length" tone="warn" icon="lock" role="status">Generated secrets are shown <b>only once</b>. Copy them now — afterwards they can only be replaced, not read.</UiBanner>
      <div v-if="created.services?.length" data-created-apps>
        <div class="ch-h"><span class="t">{{ tr('apps.catalog.stack.createdApps') }}</span></div>
        <div class="nc-kv">
          <div v-for="svc in created.services" :key="svc.key" :data-created-app="svc.name">
            <span class="mono">{{ svc.name }}</span><span class="muted mono">{{ svc.key }}</span>
          </div>
        </div>
      </div>
      <div class="nc-kv">
        <template v-for="group in createdSecretGroups" :key="group.service">
          <div v-if="group.service" class="muted" :data-generated-service="group.service" style="margin-top: 6px">
            {{ tr('apps.catalog.stack.generatedFor', { service: group.service }) }}
            <div v-for="sec in group.secrets" :key="sec.name" data-generated-secret>
              <span class="muted mono">{{ sec.name }}</span>
              <span style="display: flex; gap: 8px; align-items: center"><span class="mono" style="word-break: break-all">{{ sec.value }}</span><UiButton variant="secondary" size="sm" type="button" @click="copy(sec.value)">Copy</UiButton></span>
            </div>
          </div>
          <template v-else>
            <div v-for="sec in group.secrets" :key="sec.name" data-generated-secret>
              <span class="muted mono">{{ sec.name }}</span>
              <span style="display: flex; gap: 8px; align-items: center"><span class="mono" style="word-break: break-all">{{ sec.value }}</span><UiButton variant="secondary" size="sm" type="button" @click="copy(sec.value)">Copy</UiButton></span>
            </div>
          </template>
        </template>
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
        <div v-if="createdHostnames.length" data-created-hostnames>
          <span class="muted">Public hostnames</span>
          <span class="mono" style="word-break: break-all">{{ createdHostnames.join(', ') }}</span>
        </div>
      </div>
      <p v-if="createdHostnames.length" class="csf-hint">Managed routes are attached automatically; custom hostnames finish verification from the app's Overview tab.</p>
      <p v-else class="csf-hint">Reachable from Workers and containers in the same environment. To connect from outside, expose the port publicly on the app's Overview tab.</p>
      <div style="display: flex; justify-content: flex-end"><UiButton variant="primary" type="button" @click="router.push(standalonePath(created.container))">{{ created.generatedSecrets?.length ? "I've saved it — open app" : 'Open app' }}</UiButton></div>
    </section>

    <form v-else ref="createForm" style="display: flex; flex-direction: column; gap: 14px" novalidate @submit.prevent="submit">
      <UiSegmented v-if="templateData || appCatalogData" role="group" aria-label="Create from">
        <UiSegment :pressed="mode === 'template'" @click="mode = 'template'">From template</UiSegment>
        <UiSegment v-if="appCatalogError || (appCatalogData?.templates?.length ?? 0) > 0" :pressed="mode === 'catalog'" @click="mode = 'catalog'">App catalog</UiSegment>
        <UiSegment :pressed="mode === 'custom'" @click="mode = 'custom'">Custom image</UiSegment>
      </UiSegmented>
      <section class="card csf-sec">
        <div class="ch-h"><span class="t">Basics</span></div>
        <div class="csf-row csf-row-top">
          <label v-if="mode === 'custom'" class="csf-f"><span class="csf-l">Name</span>
            <input
              v-model="draft.name"
              class="inp mono"
              placeholder="api"
              aria-label="Name"
              autofocus
              spellcheck="false"
              :aria-invalid="!!shown(dnsNameError(draft.name))"
              :aria-describedby="shown(dnsNameError(draft.name)) ? 'app-custom-name-error' : undefined"
            />
            <span
              v-if="shown(dnsNameError(draft.name))"
              id="app-custom-name-error"
              class="csf-error"
              role="alert"
              >{{ shown(dnsNameError(draft.name)) }}</span
            >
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
          <label v-else-if="projectMode === 'new'" class="csf-f">Project name<input
              v-model="draft.project"
              class="inp mono"
              placeholder="my-app"
              aria-label="Project name"
              :aria-invalid="!!shown(projectError)"
              :aria-describedby="shown(projectError) ? 'app-project-error' : undefined"
            />
            <span v-if="shown(projectError)" id="app-project-error" class="csf-error" role="alert">{{ shown(projectError) }}</span>
          </label>
          <label v-if="projectMode !== 'auto'" class="csf-f">Environment
            <UiSelect v-if="projectMode === 'existing' && environmentOptions.length" v-model="draft.environment" aria-label="Environment">
              <option v-for="e in environmentOptions" :key="e" :value="e">{{ e }}</option>
            </UiSelect>
            <input
              v-else
              v-model="draft.environment"
              class="inp mono"
              placeholder="production"
              aria-label="Environment"
              :aria-invalid="!!shown(environmentError)"
              :aria-describedby="shown(environmentError) ? 'app-environment-error' : undefined"
            />
            <span v-if="shown(environmentError)" id="app-environment-error" class="csf-error" role="alert">{{ shown(environmentError) }}</span>
          </label>
        </div>
        <UiBanner v-if="projectsErrorMessage" tone="err" icon="warn" role="alert" data-projects-error>
          Projects could not be loaded: {{ projectsErrorMessage }}
          <UiButton variant="secondary" size="sm" type="button" style="margin-left: 8px" :disabled="projectsPending" @click="retryKeepingFocus('data-projects-error', refreshProjects)">Retry</UiButton>
        </UiBanner>
        <p v-else-if="projectsPending" class="csf-hint">Loading projects…</p>
        <p v-if="projectMode === 'auto'" class="csf-hint">A project and a <span class="mono">production</span> environment named after the app are created for it.</p>
      </section>

      <template v-if="mode === 'template'">
        <section class="card csf-sec">
          <div class="ch-h"><span class="t">Template</span><span class="muted" style="font-size: 12px">official images · pinned to a major version, resolved to a digest at deploy</span></div>
          <p v-if="templatesPending && !templateData" class="csf-hint">Loading templates…</p>
          <UiBanner v-if="templatesErrorMessage" tone="err" icon="warn" role="alert" data-templates-error>
            Templates could not be loaded: {{ templatesErrorMessage }}
            <UiButton variant="secondary" size="sm" type="button" style="margin-left: 8px" :disabled="templatesPending" @click="retryKeepingFocus('data-templates-error', refreshTemplates)">Retry</UiButton>
          </UiBanner>
          <div v-if="templates.length" class="nc-tpl-grid">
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
          <p v-else-if="!templatesPending && !templatesErrorMessage" class="csf-hint">No official templates are available for this cell.</p>
        </section>
        <section v-if="selectedTemplate" class="card csf-sec">
          <div class="ch-h"><span class="t">{{ selectedTemplate.name }} settings</span></div>
          <div class="csf-row csf-row-top">
            <label class="csf-f"><span class="csf-l">Name</span>
              <input
                v-model="tdraft.name"
                class="inp mono"
                :placeholder="selectedTemplate.id"
                aria-label="Template app name"
                spellcheck="false"
                :aria-invalid="!!shown(dnsNameError(tdraft.name))"
                :aria-describedby="shown(dnsNameError(tdraft.name)) ? 'app-template-name-error' : undefined"
              />
              <span v-if="shown(dnsNameError(tdraft.name))" id="app-template-name-error" class="csf-error" role="alert">{{ shown(dnsNameError(tdraft.name)) }}</span>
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
            <label v-if="selectedTemplate.id !== 'redis'" class="csf-f">Database<input
                v-model="tdraft.database"
                class="inp mono"
                aria-label="Database"
                spellcheck="false"
                :aria-invalid="!!shown(templateDatabaseError)"
                :aria-describedby="shown(templateDatabaseError) ? 'app-template-database-error' : undefined"
              />
              <span v-if="shown(templateDatabaseError)" id="app-template-database-error" class="csf-error" role="alert">{{ shown(templateDatabaseError) }}</span>
            </label>
            <label v-if="selectedTemplate.id === 'redis'" class="csf-check" style="padding-bottom: 8px"><input v-model="tdraft.persistence" type="checkbox" aria-label="Persistence" /> persist to disk (AOF)</label>
            <label v-if="selectedTemplate.id !== 'redis' || tdraft.persistence" class="csf-f" style="max-width: 140px">Volume (GB)<input
                v-model.number="tdraft.volumeGb"
                class="inp mono"
                type="number"
                min="1"
                max="100"
                aria-label="Volume size"
                :aria-invalid="!!shown(templateVolumeError)"
                :aria-describedby="shown(templateVolumeError) ? 'app-template-volume-error' : undefined"
              />
              <span v-if="shown(templateVolumeError)" id="app-template-volume-error" class="csf-error" role="alert">{{ shown(templateVolumeError) }}</span>
            </label>
          </div>
          <p class="csf-hint">A strong password is generated and shown once after creation. Internal only by default.</p>
        </section>
      </template>

      <template v-else-if="mode === 'catalog'">
        <section class="card csf-sec" data-app-catalog>
          <div class="ch-h">
            <span class="t">App catalog</span>
            <span class="muted" style="font-size: 12px">
              {{ catalogDeployableCount }}/{{ catalogTemplates.length }} deployable on this cell · revision
              <span class="mono">{{ appCatalogData?.source?.revision.slice(0, 12) }}</span>
            </span>
          </div>
          <div class="csf-row">
            <label class="csf-f"><span class="csf-l">Search</span>
              <input v-model="catalogQuery" class="inp" placeholder="database, monitoring, storage…" aria-label="Search app catalog" spellcheck="false" />
            </label>
            <label class="csf-f" style="max-width: 220px"><span class="csf-l">Status</span>
              <UiSelect v-model="catalogStatus" aria-label="Catalog status filter">
                <option value="all">All templates</option>
                <option value="deployable">Deployable</option>
                <option value="compatible-current">Compatible current</option>
                <option value="blocked-platform">Platform gap</option>
                <option value="unsupported-network">Network unsupported</option>
                <option value="unsupported-by-design">Host access required</option>
                <option value="invalid-upstream">Invalid upstream</option>
              </UiSelect>
            </label>
          </div>
          <p v-if="appCatalogPending" class="csf-hint">Loading catalog…</p>
          <div v-else-if="!appCatalogData && appCatalogError" style="display: flex; gap: 10px; align-items: center; flex-wrap: wrap">
            <p role="alert" style="color: var(--err); font-size: 13px; margin: 0">{{ appCatalogError }}</p>
            <UiButton variant="secondary" size="sm" type="button" @click="refreshAppCatalog()">Retry</UiButton>
          </div>
          <p v-else-if="!appCatalogData" class="csf-hint">
            {{ appCatalogUnsupported ? 'This plane does not serve an application catalog.' : 'The app catalog is unavailable.' }}
          </p>
          <template v-else>
            <div class="nc-tpl-grid nc-cat-grid" data-app-catalog-grid>
              <button
                v-for="t in catalogVisible"
                :key="t.id"
                type="button"
                class="card nc-tpl nc-cat"
                :class="{ on: selectedCatalogSummary?.id === t.id, unavailable: !t.available }"
                :aria-pressed="selectedCatalogSummary?.id === t.id"
                :data-catalog-template="t.id"
                :data-available="t.available ? 'true' : 'false'"
                @click="pickCatalogTemplate(t)"
              >
                <span style="display: flex; justify-content: space-between; gap: 8px; align-items: center">
                  <span style="font-weight: 600; min-width: 0">{{ t.name }}</span>
                  <span style="display: flex; flex: none; gap: 6px; align-items: center">
                    <UiBadge v-if="t.multiService" tone="info" data-catalog-stack-badge>{{ tr('apps.catalog.stack.badge', { count: t.serviceCount }) }}</UiBadge>
                    <UiBadge :tone="catalogStatusMeta(t).tone">{{ catalogStatusMeta(t).label }}</UiBadge>
                  </span>
                </span>
                <span class="muted" style="font-size: 12.5px">{{ t.description || t.id }}</span>
                <span class="dim mono" style="font-size: 11.5px">
                  {{ t.id }}<template v-if="t.version"> · {{ t.version }}</template><template v-if="!t.multiService"> · {{ t.serviceCount }} service{{ t.serviceCount === 1 ? '' : 's' }}</template> · verification {{ t.verification }}
                </span>
                <span v-if="!t.available && t.reasons[0]" class="dim" style="font-size: 12px">{{ t.reasons[0].message }}</span>
              </button>
            </div>
            <p v-if="!catalogVisible.length" class="csf-hint">No catalog templates match this filter.</p>
            <div v-if="catalogFiltered.length > catalogVisible.length" style="display: flex; justify-content: center">
              <UiButton variant="secondary" size="sm" type="button" @click="catalogLimit += 60">
                Show {{ Math.min(60, catalogFiltered.length - catalogVisible.length) }} more of {{ catalogFiltered.length - catalogVisible.length }}
              </UiButton>
            </div>
          </template>
        </section>

        <section v-if="selectedCatalogSummary" ref="catalogDetailEl" class="card csf-sec" data-catalog-detail>
          <div class="ch-h">
            <span class="t">{{ selectedCatalogSummary.name }}</span>
            <UiBadge :tone="catalogStatusMeta(selectedCatalogSummary).tone">{{ catalogStatusMeta(selectedCatalogSummary).label }}</UiBadge>
          </div>
          <p v-if="catalogDetailPending" class="csf-hint">Loading template settings…</p>
          <p v-else-if="catalogDetailError" role="alert" style="color: var(--err); font-size: 13px; margin: 0">{{ catalogDetailError }}</p>
          <template v-else-if="selectedCatalogTemplate">
            <UiBanner v-if="selectedCatalogTemplate.verification === 'not-run'" tone="info" icon="info" role="status">
              Compatibility is a static analysis of the catalog template. It has not been runtime-verified yet; unsupported templates are visible but cannot be created.
            </UiBanner>
            <UiBanner v-else tone="info" icon="check" role="status">
              Boot-verified: the pinned image was started, probed and restarted successfully in a real container environment. Unsupported templates are visible but cannot be created.
            </UiBanner>
            <div class="nc-kv" style="margin-top: 10px">
              <div><span class="muted">Image</span><span class="mono" style="word-break: break-all">{{ catalogGroups.find((group) => group.primary)?.recipe.image ?? '—' }}</span></div>
              <div><span class="muted">Template id</span><span class="mono">{{ selectedCatalogTemplate.id }}</span></div>
              <div><span class="muted">Runtime verification</span><span class="mono">{{ selectedCatalogTemplate.verification }}</span></div>
            </div>
            <div v-if="catalogOptionalDiagnostics.length" style="margin-top: 10px" data-catalog-optional-diagnostics>
              <UiBanner tone="warn" icon="warn" role="status">
                Optional template profiles are not deployed. {{ catalogOptionalDiagnostics[0]?.message }}
              </UiBanner>
            </div>

            <section v-if="!catalogStack && selectedCatalogTemplate.recipe?.ports.length" class="csf-sub" data-catalog-ports>
              <div class="ch-h"><span class="t">Ports</span></div>
              <div class="nc-kv">
                <div v-for="port in selectedCatalogTemplate.recipe.ports" :key="port.name">
                  <span class="mono">{{ port.name }}</span>
                  <span class="muted mono">{{ port.containerPort }} · {{ port.protocol ?? 'http' }}</span>
                </div>
              </div>
              <p v-if="selectedCatalogTemplate.recipe.ports.some((port) => port.protocol === 'tcp')" class="csf-hint">
                TCP ports are reachable inside the environment after creation; expose them publicly from the app's Overview tab when needed.
              </p>
            </section>

            <template v-if="!selectedCatalogTemplate.available || !catalogGroups.length">
              <h3 style="margin: 14px 0 6px; font-size: 14px">Why it cannot be created</h3>
              <ul class="nc-cat-reasons" data-catalog-reasons>
                <li v-for="reason in (selectedCatalogTemplate.diagnostics ?? selectedCatalogTemplate.reasons).slice(0, 8)" :key="`${reason.code}:${reason.service ?? ''}:${reason.directive ?? ''}`">
                  <span class="mono">{{ reason.code }}</span> — {{ reason.message }}
                  <span v-if="reason.service" class="muted">service {{ reason.service }}</span>
                  <span v-if="reason.optional" class="muted">optional profile only</span>
                </li>
              </ul>
            </template>

            <template v-else>
              <div class="csf-row csf-row-top" style="margin-top: 14px">
                <label class="csf-f"><span class="csf-l">Name</span>
                  <input
                    v-model="ddraft.name"
                    class="inp mono"
                    :placeholder="selectedCatalogTemplate.id"
                    aria-label="Catalog app name"
                    spellcheck="false"
                    :aria-invalid="!!shown(dnsNameError(ddraft.name))"
                    :aria-describedby="shown(dnsNameError(ddraft.name)) ? 'app-catalog-name-error' : undefined"
                  />
                  <span v-if="shown(dnsNameError(ddraft.name))" id="app-catalog-name-error" class="csf-error" role="alert">{{ shown(dnsNameError(ddraft.name)) }}</span>
                  <span v-if="catalogStack" class="csf-hint" data-catalog-container-names>{{ tr('apps.catalog.stack.containerNames', { count: catalogContainerNameList.length, names: catalogContainerNameList.join(', ') }) }}</span>
                  <span v-else class="csf-hint">Other services connect to <span class="mono">{{ ddraft.name || selectedCatalogTemplate.id }}.internal</span>.</span>
                </label>
                <label class="csf-f" style="max-width: 190px"><span class="csf-l">Instance</span>
                  <UiSelect v-model="ddraft.instancePreset" aria-label="Catalog instance size">
                    <option value="template">Template default</option>
                    <option v-for="preset in INSTANCE_PRESETS" :key="preset.id" :value="preset.id">{{ preset.label }} · {{ preset.instance.memoryMib }} MiB</option>
                  </UiSelect>
                  <span v-if="catalogStack" class="csf-hint" data-catalog-instance-hint>{{ tr('apps.catalog.stack.instanceHint') }}</span>
                </label>
              </div>

              <section class="csf-sub" data-catalog-domains>
                <div class="ch-h"><span class="t">Domains</span></div>
                <template v-if="catalogHasDomains">
                  <UiSelect v-model="ddraft.domainMode" aria-label="Catalog domain mode">
                    <option value="auto">Automatic managed hostnames</option>
                    <option value="custom">Custom hostnames</option>
                    <option value="internal">None — internal only</option>
                  </UiSelect>
                  <p v-if="ddraft.domainMode === 'auto'" class="csf-hint">
                    One managed hostname is assigned for each declared domain. Host-dependent settings are rendered with the final hostnames before the container starts.
                  </p>
                  <p v-else-if="ddraft.domainMode === 'internal'" class="csf-hint">
                    Reachable only inside its environment. Host-dependent settings use <span class="mono">{{ ddraft.name || selectedCatalogTemplate.id }}.internal</span>.
                  </p>
                  <div v-else-if="!catalogStack" class="csf-sub">
                    <div v-for="request in catalogGroups[0]?.domainRequests ?? []" :key="request.draftKey" class="csf-row" :data-catalog-domain="request.portName">
                      <label class="csf-f"><span class="csf-l">Hostname for {{ request.portName }}</span>
                        <input
                          v-model="ddraft.domains[request.draftKey]"
                          class="inp mono"
                          placeholder="app.example.com"
                          :aria-label="`Hostname for ${request.portName}`"
                          spellcheck="false"
                          :aria-invalid="!!shown(catalogDomainError(request.draftKey))"
                          :aria-describedby="shown(catalogDomainError(request.draftKey)) ? `catalog-domain-${catalogDomId(request.draftKey)}-error` : undefined"
                        />
                        <span
                          v-if="shown(catalogDomainError(request.draftKey))"
                          :id="`catalog-domain-${catalogDomId(request.draftKey)}-error`"
                          class="csf-error"
                          role="alert"
                        >{{ shown(catalogDomainError(request.draftKey)) }}</span>
                        <span class="csf-hint">Routes to container port {{ catalogGroups[0]?.portsByName.get(request.portName)?.containerPort ?? '—' }}.</span>
                      </label>
                    </div>
                  </div>
                </template>
                <p v-else class="csf-hint">This template does not declare a public HTTP domain.</p>
              </section>

              <section
                v-for="group in catalogGroups"
                :key="group.key ?? ''"
                :data-catalog-service="group.key ?? undefined"
                :class="group.key ? 'card csf-sec' : undefined"
                :style="group.key ? 'margin-top: 14px' : undefined"
              >
                <template v-if="group.key">
                  <div class="ch-h">
                    <span class="t mono">{{ group.key }}</span>
                    <span style="display: flex; gap: 6px; align-items: center">
                      <UiBadge v-if="group.primary" tone="info">{{ tr('apps.catalog.stack.primary') }}</UiBadge>
                      <span v-if="group.dependsOn.length" class="muted" style="font-size: 12px">{{ tr('apps.catalog.stack.dependsOn', { services: group.dependsOn.join(', ') }) }}</span>
                    </span>
                  </div>
                  <div class="nc-kv">
                    <div><span class="muted">Image</span><span class="mono" style="word-break: break-all">{{ group.recipe.image }}</span></div>
                    <div v-for="port in group.recipe.ports" :key="port.name">
                      <span class="mono">{{ port.name }}</span>
                      <span class="muted mono">{{ port.containerPort }} · {{ port.protocol ?? 'http' }}</span>
                    </div>
                  </div>
                  <div v-if="ddraft.domainMode === 'custom'">
                    <div v-for="request in group.domainRequests" :key="request.draftKey" class="csf-row" :data-catalog-domain="request.draftKey">
                      <label class="csf-f"><span class="csf-l">Hostname for {{ request.portName }}</span>
                        <input
                          v-model="ddraft.domains[request.draftKey]"
                          class="inp mono"
                          placeholder="app.example.com"
                          :aria-label="`Hostname for ${group.key} ${request.portName}`"
                          spellcheck="false"
                          :aria-invalid="!!shown(catalogDomainError(request.draftKey))"
                          :aria-describedby="shown(catalogDomainError(request.draftKey)) ? `catalog-domain-${catalogDomId(request.draftKey)}-error` : undefined"
                        />
                        <span
                          v-if="shown(catalogDomainError(request.draftKey))"
                          :id="`catalog-domain-${catalogDomId(request.draftKey)}-error`"
                          class="csf-error"
                          role="alert"
                        >{{ shown(catalogDomainError(request.draftKey)) }}</span>
                        <span class="csf-hint">Routes to container port {{ group.portsByName.get(request.portName)?.containerPort ?? '—' }}.</span>
                      </label>
                    </div>
                  </div>
                </template>

                <section v-if="group.recipe.volumes.length" class="csf-sub" data-catalog-volumes>
                  <div class="ch-h"><span class="t">Volumes</span></div>
                  <div v-for="volume in group.recipe.volumes" :key="volume.name" class="csf-row" :data-catalog-volume="volume.name">
                    <div class="csf-f"><span class="csf-l">{{ volume.name }}</span><span class="muted mono" style="font-size: 12.5px">{{ volume.mountPath }}<template v-if="volume.readOnly"> · read-only</template></span></div>
                    <label class="csf-f" style="max-width: 130px"><span class="csf-l">Size (GB)</span>
                      <input
                        v-model.number="group.sizes[volume.name]"
                        class="inp mono"
                        type="number"
                        min="1"
                        max="100"
                        :aria-label="`Volume ${volume.name} size`"
                        :aria-invalid="!!shown(catalogVolumeError(group, volume.name))"
                        :aria-describedby="shown(catalogVolumeError(group, volume.name)) ? `catalog-volume-${catalogDomId(group.key, volume.name)}-error` : undefined"
                      />
                      <span
                        v-if="shown(catalogVolumeError(group, volume.name))"
                        :id="`catalog-volume-${catalogDomId(group.key, volume.name)}-error`"
                        class="csf-error"
                        role="alert"
                      >{{ shown(catalogVolumeError(group, volume.name)) }}</span>
                    </label>
                  </div>
                </section>

                <section class="csf-sub" data-catalog-settings>
                  <div class="ch-h"><span class="t">Settings</span><span class="muted" style="font-size: 12px">blank keeps the template default or generated value</span></div>
                  <p v-if="!group.visibleSettings.length" class="csf-hint">This template has no editable environment settings.</p>
                  <div v-for="setting in group.visibleSettings" :key="setting.key" class="csf-row csf-row-top" :data-catalog-setting="setting.key">
                    <label class="csf-f">
                      <span class="csf-l" style="display: flex; flex-wrap: wrap; gap: 6px; align-items: center">
                        <span class="mono" style="min-width: 0; overflow-wrap: anywhere">{{ setting.key }}</span>
                        <UiBadge v-if="setting.sensitive" tone="warn">secret</UiBadge>
                        <UiBadge v-if="setting.generated" tone="info">generated</UiBadge>
                        <UiBadge v-if="!setting.editable" tone="neu">automatic</UiBadge>
                        <UiBadge v-if="setting.inputPlaceholder" :tone="setting.required ? 'warn' : 'neu'">{{ setting.required ? 'required' : 'blank default' }}</UiBadge>
                      </span>
                      <input
                        v-model="group.values[setting.key]"
                        class="inp mono"
                        :type="setting.sensitive ? 'password' : 'text'"
                        autocomplete="off"
                        spellcheck="false"
                        :placeholder="catalogSettingPlaceholder(setting)"
                        :disabled="!setting.editable"
                        :readonly="!setting.editable"
                        :aria-label="`Setting ${setting.key}`"
                        :aria-invalid="!!shown(catalogSettingError(group, setting.key))"
                        :aria-describedby="shown(catalogSettingError(group, setting.key)) ? `catalog-setting-${catalogDomId(group.key, setting.key)}-error` : undefined"
                      />
                      <span
                        v-if="shown(catalogSettingError(group, setting.key))"
                        :id="`catalog-setting-${catalogDomId(group.key, setting.key)}-error`"
                        class="csf-error"
                        role="alert"
                      >{{ shown(catalogSettingError(group, setting.key)) }}</span>
                    </label>
                  </div>
                  <div v-if="group.advancedSettings.length">
                    <UiButton variant="secondary" size="sm" type="button" @click="catalogShowAdvanced = !catalogShowAdvanced">
                      {{ catalogShowAdvanced ? 'Hide' : 'Show' }} advanced settings ({{ group.advancedSettings.length }})
                    </UiButton>
                  </div>
                </section>
              </section>
            </template>
          </template>
        </section>
      </template>

      <template v-else-if="mode === 'custom'">
      <ContainerSpecForm v-model="draft" :volume-count="draft.volumes.length" :team-id="team" :show-errors="submitted" />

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
          <p v-if="submitted && !draft.domains.length" class="csf-error" role="alert">
            Add a domain or pick another domain option.
          </p>
          <div v-for="(d, i) in draft.domains" :key="i" class="csf-row">
            <label class="csf-f">Hostname<input
                v-model="d.hostname"
                class="inp mono"
                placeholder="api.example.com"
                :aria-label="`Domain ${i + 1}`"
                :aria-invalid="!!shown(customDomainError(i))"
                :aria-describedby="shown(customDomainError(i)) ? `custom-domain-${i}-error` : undefined"
              />
              <span v-if="shown(customDomainError(i))" :id="`custom-domain-${i}-error`" class="csf-error" role="alert">{{ shown(customDomainError(i)) }}</span>
            </label>
            <label class="csf-f">Port
              <UiSelect
                v-model="d.portName"
                :aria-label="`Domain ${i + 1} port`"
                :aria-invalid="!!shown(customDomainPortError(i))"
                :aria-describedby="shown(customDomainPortError(i)) ? `custom-domain-${i}-port-error` : undefined"
              >
                <option v-for="p in draft.ports" :key="p.name" :value="p.name">{{ p.name }}</option>
              </UiSelect>
              <span v-if="shown(customDomainPortError(i))" :id="`custom-domain-${i}-port-error`" class="csf-error" role="alert">{{ shown(customDomainPortError(i)) }}</span>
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
          <label class="csf-f">{{ e.secret ? 'Secret' : 'Variable' }}<input
              v-model="e.name"
              class="inp mono"
              placeholder="KEY"
              :aria-label="`${e.secret ? 'Secret' : 'Variable'} ${i + 1} name`"
              :aria-invalid="!!shown(envNameError(i))"
              :aria-describedby="shown(envNameError(i)) ? `env-${i}-name-error` : undefined"
            />
            <span v-if="shown(envNameError(i))" :id="`env-${i}-name-error`" class="csf-error" role="alert">{{ shown(envNameError(i)) }}</span>
          </label>
          <label class="csf-f">Value<input
              v-model="e.value"
              class="inp mono"
              :type="e.secret ? 'password' : 'text'"
              autocomplete="off"
              :aria-label="`${e.secret ? 'Secret' : 'Variable'} ${i + 1} value`"
              :aria-invalid="!!shown(envValueError(i))"
              :aria-describedby="shown(envValueError(i)) ? `env-${i}-value-error` : undefined"
            />
            <span v-if="shown(envValueError(i))" :id="`env-${i}-value-error`" class="csf-error" role="alert">{{ shown(envValueError(i)) }}</span>
          </label>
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
          <label class="csf-f">Name<input
              v-model="v.name"
              class="inp mono"
              :aria-label="`Volume ${i + 1} name`"
              :aria-invalid="!!shown(volumeNameError(i))"
              :aria-describedby="shown(volumeNameError(i)) ? `volume-${i}-name-error` : undefined"
            />
            <span v-if="shown(volumeNameError(i))" :id="`volume-${i}-name-error`" class="csf-error" role="alert">{{ shown(volumeNameError(i)) }}</span>
          </label>
          <label class="csf-f">Mount path<input
              v-model="v.mountPath"
              class="inp mono"
              :aria-label="`Volume ${i + 1} mount path`"
              :aria-invalid="!!shown(volumeMountError(i))"
              :aria-describedby="shown(volumeMountError(i)) ? `volume-${i}-mount-error` : undefined"
            />
            <span v-if="shown(volumeMountError(i))" :id="`volume-${i}-mount-error`" class="csf-error" role="alert">{{ shown(volumeMountError(i)) }}</span>
          </label>
          <label class="csf-f" style="max-width: 110px">Size (GB)<input
              v-model.number="v.sizeGb"
              class="inp mono"
              type="number"
              min="1"
              :aria-label="`Volume ${i + 1} size`"
              :aria-invalid="!!shown(volumeSizeError(i))"
              :aria-describedby="shown(volumeSizeError(i)) ? `volume-${i}-size-error` : undefined"
            />
            <span v-if="shown(volumeSizeError(i))" :id="`volume-${i}-size-error`" class="csf-error" role="alert">{{ shown(volumeSizeError(i)) }}</span>
          </label>
          <label class="csf-check" style="padding-bottom: 8px"><input v-model="v.readOnly" type="checkbox" :aria-label="`Volume ${i + 1} read-only`" /> read-only</label>
          <UiButton variant="secondary" size="sm" type="button" @click="draft.volumes.splice(i, 1)">Remove</UiButton>
        </div>
        <div><UiButton variant="secondary" size="sm" type="button" @click="addVolume"><UiIcon name="plus" :size="12" />Add volume</UiButton></div>
      </section>

      </template>

      <ul v-if="submitted && activeErrors.length" role="alert" class="nc-errs">
        <li v-for="e in activeErrors" :key="e">{{ e }}</li>
      </ul>
      <p v-if="serverError" role="alert" style="color: var(--err); font-size: 13px; margin: 0">{{ serverError }}</p>
      <div style="display: flex; gap: 8px; justify-content: flex-end; align-items: center">
        <span v-if="!activeCell || !team" class="muted" role="status">Select a cell and team first</span>
        <UiButton variant="secondary" type="button" :to="APPS_PAGE" :disabled="action.pending.value">Cancel</UiButton>
        <UiButton variant="primary" type="submit" :disabled="action.pending.value || !activeCell || !team">{{ action.pending.value ? 'Creating…' : 'Create app' }}</UiButton>
      </div>
    </form>

    <UiDialog
      :open="discardUploadOpen"
      :title="t('common.discardUnsavedTitle')"
      width="440px"
      alert
      @close="answerDiscardUpload(false)"
    >
      <div class="dlg-body">
        <p class="muted" style="font-size: 13px; margin: 0">{{ t('apps.discardUploadBody') }}</p>
        <div class="dlg-acts">
          <UiButton variant="secondary" @click="answerDiscardUpload(false)">{{
            t('common.cancel')
          }}</UiButton>
          <UiButton
            variant="primary"
            style="background: var(--err)"
            @click="answerDiscardUpload(true)"
            >{{ t('apps.discardUploadAction') }}</UiButton
          >
        </div>
      </div>
    </UiDialog>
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
/* Values (image refs, template ids) can be long single tokens: let the value
   shrink and wrap instead of pushing past the card edge. */
.nc-kv > div > :first-child {
  flex: none;
}
.nc-kv > div > :last-child {
  min-width: 0;
  overflow-wrap: anywhere;
  text-align: right;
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
  /* Grid item: without min-width the card grows to its longest token, and
     catalog descriptions carry unbreakable URLs / connection strings. */
  min-width: 0;
  overflow-wrap: anywhere;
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
.nc-cat.unavailable {
  opacity: 0.72;
}
.nc-cat.unavailable:hover,
.nc-cat.unavailable:focus-visible {
  opacity: 1;
}
.nc-cat-reasons {
  margin: 0;
  padding-left: 18px;
  display: flex;
  flex-direction: column;
  gap: 5px;
  font-size: 12.5px;
}
</style>
