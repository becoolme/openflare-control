<script setup lang="ts">
import { formatBytes } from '~/utils/format'
import OperatorSetup from '~/components/OperatorSetup.vue'
import { nextTick, useTemplateRef } from 'vue'
import { onBeforeRouteLeave, onBeforeRouteUpdate } from 'vue-router'
import { useI18n } from '~/composables/useI18n'
import { useDirtyGuard } from '~/composables/useDirtyGuard'
import { sameVersionValue } from '~/utils/versionDiff'
import { createRowKeyer } from '~/utils/rowKeys'
import { isMissingCellCapability } from '~/composables/useStandaloneContainer'
import { OPERATOR_DOCS } from '~/utils/operatorDocs'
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
  createErrorDetails,
  createPayload,
  emptyCreateDraft,
  hostnameText,
  isReservedAppName,
  mountPathErrorDetail,
  projectsApiPath,
  standaloneApiPath,
  standalonePath,
  appCatalogApiPath,
  catalogDraftErrorDetails,
  catalogContainerNames,
  catalogDomainRequests,
  catalogDraftFor,
  catalogIsStack,
  catalogRecipeGroups,
  catalogPayload,
  emptyCatalogDraft,
  splitCatalogSettings,
  templateDraftFor,
  templateErrorDetails,
  templatePayload,
  templatesApiPath,
  validHostnameText,
  volumeSizeErrorDetail,
  type AppCatalogResponse,
  type CatalogDraft,
  type CatalogTemplateDetail,
  type CatalogTemplateStatus,
  type CatalogTemplateSummary,
  type ContainerTemplateInfo,
  containerValidationMessage,
  type ContainerValidationError,
  type CreateDraft,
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
const { activeCell, resolving: cellResolving } = useCellSelection()
const { t, t: tr, plural } = useI18n()
const rowKey = createRowKeyer()

/* ---------- source ----------
 * The chooser comes first. GitHub is recommended only when the plane reports
 * image builds as enabled; otherwise the source remains visible as an
 * unavailable operator-gated path rather than a dead-end recommendation. */
const SOURCE_DEFS = [
  { id: 'github', icon: 'github' },
  { id: 'image', icon: 'layers' },
  { id: 'compose', icon: 'file' },
] as const
type SourceId = (typeof SOURCE_DEFS)[number]['id']
const SOURCES = computed(() =>
  SOURCE_DEFS.map((sourceDef) => ({
    ...sourceDef,
    title: tr(`appsNew.source.${sourceDef.id}.title`),
    description: tr(`appsNew.source.${sourceDef.id}.description`),
  }))
)
const source = computed<SourceId | null>(() =>
  SOURCE_DEFS.some((s) => s.id === route.query.source) ? (route.query.source as SourceId) : null
)
const sourceLink = (id: SourceId) => ({ path: NEW_APP_PAGE, query: { ...route.query, source: id } })
const { has, resolving: capsResolving } = useCellCapabilities()
const {
  activeTeam,
  teams,
  pending: teamsPending,
  error: teamsError,
  resolving: teamResolving,
  refresh: refreshTeams,
} = useTeamSelection()
const action = useAction()

function localizedValidationError(error: ContainerValidationError): string {
  return containerValidationMessage(error, tr)
}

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
    ? requestErrorMessage(buildSettingsError.value, tr('appsNew.requestFailed'))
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
const uploadDirty = computed(
  () => uploadOpen.value && uploadPackedContext.value && !uploadBusy.value
)
useDirtyGuard(uploadDirty, { querySensitive: false })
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
  return true
}
onBeforeRouteLeave(leaveCreateFlow)
onBeforeRouteUpdate(leaveCreateFlow)
// In-page source and query moves keep every wizard draft and the packed
// upload alive in this reused component, so they are not treated as exits
// and nothing is reset when they complete.

const team = ref(activeTeam.value)
watch(activeTeam, (t) => {
  if (!team.value) team.value = t
})
// Derived from the same cell/team selection the rest of the wizard submits.
const uploadCommand = computed(() => appUploadCommand(activeCell.value, team.value ?? ''))
onMounted(() => {
  if (!teams.value.length) void refreshTeams().catch(() => undefined)
})

function draftSnapshot<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T
}
function draftDirty<T>(current: T, pristine: T, submitted: T | null): boolean {
  if (sameVersionValue(current, pristine)) return false
  if (submitted !== null && sameVersionValue(current, submitted)) return false
  return true
}

const draft = reactive(emptyCreateDraft())
const customSubmittedDraft = ref<CreateDraft | null>(null)
const submitted = ref(false)
const serverError = ref<string | null>(null)
const unsupported = ref(false)
/** The shell is still resolving the cell or team: not yet a reason to ask for one. */
const scopeResolving = computed(
  () =>
    (!activeCell.value && Boolean(cellResolving?.value)) ||
    (!team.value && Boolean(teamResolving?.value))
)
const errors = computed(() => createErrorDetails(draft).map(localizedValidationError))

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
    return (
      (await consoleApi<{ projects: ProjectInfo[] }>(projectsApiPath(team.value))).projects ?? []
    )
  },
  { watch: [team] }
)
const projectList = computed(() => projectData.value ?? [])
const projectsErrorMessage = computed(() =>
  projectsError.value ? requestErrorMessage(projectsError.value, tr('appsNew.requestFailed')) : null
)
const projectMode = ref<'auto' | 'existing' | 'new'>('auto')
const existingProject = computed(
  () => projectList.value.find((p) => p.name === draft.project) ?? null
)
const environmentOptions = computed(
  () => existingProject.value?.environments?.map((e) => e.name) ?? []
)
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
  draft.volumes.push({
    name: `data${draft.volumes.length || ''}`,
    mountPath: '/data',
    sizeGb: 1,
    readOnly: false,
  })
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
  templatesError.value
    ? requestErrorMessage(templatesError.value, tr('appsNew.requestFailed'))
    : null
)
function emptyTemplateDraft(): TemplateDraft {
  return {
    name: '',
    project: '',
    environment: '',
    templateId: '',
    major: '',
    database: '',
    volumeGb: 1,
    persistence: true,
  }
}
const tdraft = reactive<TemplateDraft>(emptyTemplateDraft())
const templateBaseline = ref<TemplateDraft>(emptyTemplateDraft())
const templateSubmittedDraft = ref<TemplateDraft | null>(null)
const selectedTemplate = computed(
  () => templates.value.find((t) => t.id === tdraft.templateId) ?? null
)
const selectedVersion = computed(
  () => selectedTemplate.value?.versions.find((v) => v.major === tdraft.major) ?? null
)
function pickTemplate(t: ContainerTemplateInfo) {
  if (!t.available) return
  const keepName = tdraft.name && tdraft.name !== tdraft.templateId ? tdraft.name : ''
  Object.assign(
    tdraft,
    templateDraftFor(t, {
      name: keepName,
      project: tdraft.project,
      environment: tdraft.environment,
    })
  )
  // Compare against the untouched defaults of the newly selected template.
  // A custom name/project carried into it remains user-authored dirty state.
  templateBaseline.value = templateDraftFor(t)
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
const templateErrs = computed(() =>
  selectedTemplate.value
    ? templateErrorDetails(tdraft).map(localizedValidationError)
    : [tr('appsNew.chooseTemplate')]
)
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
      return await consoleApi<AppCatalogResponse>(appCatalogApiPath(activeCell.value, team.value))
    } catch (error) {
      if ((error as { status?: number }).status === 404) {
        appCatalogUnsupported.value = true
      } else {
        appCatalogError.value =
          error instanceof Error ? error.message : tr('appsNew.catalogLoadFailed')
      }
      return null
    }
  },
  { watch: [activeCell, team] }
)
watch(
  [templateData, templatesPending, templatesError, appCatalogData, appCatalogPending],
  ([official, officialPending, officialError, catalog, catalogPending]) => {
    // Without a cell and team nothing was fetched: "no templates" is not known yet.
    if (!activeCell.value || !team.value) return
    if (officialPending || officialError || catalogPending || mode.value !== 'template') return
    if (official === null && catalog && catalog.templates.length > 0) mode.value = 'catalog'
    else if (official === null && (catalog?.templates?.length ?? 0) === 0) mode.value = 'custom'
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
    .sort((a, b) => Number(b.available) - Number(a.available) || a.name.localeCompare(b.name))
})
const catalogVisible = computed(() => catalogFiltered.value.slice(0, catalogLimit.value))
const catalogDeployableCount = computed(
  () => catalogTemplates.value.filter((template) => template.available).length
)

function catalogStatusMeta(template: CatalogTemplateSummary): {
  label: string
  tone: 'ok' | 'warn' | 'err' | 'info' | 'neu'
} {
  if (template.available) return { label: tr('appsNew.status.deployable'), tone: 'ok' }
  if (template.status === 'compatible-current')
    return { label: tr('appsNew.status.cellGap'), tone: 'warn' }
  if (template.status === 'blocked-platform')
    return { label: tr('appsNew.status.platformGap'), tone: 'info' }
  if (template.status === 'unsupported-network')
    return { label: tr('appsNew.status.networkUnsupported'), tone: 'warn' }
  if (template.status === 'unsupported-by-design')
    return { label: tr('appsNew.status.hostAccessRequired'), tone: 'err' }
  return { label: tr('appsNew.status.invalidUpstream'), tone: 'err' }
}

const selectedCatalogSummary = ref<CatalogTemplateSummary | null>(null)
const selectedCatalogTemplate = ref<CatalogTemplateDetail | null>(null)
const catalogDetailPending = ref(false)
const catalogDetailError = ref<string | null>(null)
const catalogDetailEl = useTemplateRef<HTMLElement>('catalogDetailEl')
const ddraft = reactive<CatalogDraft>(emptyCatalogDraft())
const catalogBaseline = ref<CatalogDraft>(emptyCatalogDraft())
const catalogSubmittedDraft = ref<CatalogDraft | null>(null)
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
    catalogBaseline.value = catalogDraftFor(response.template)
  } catch (error) {
    if (request !== catalogDetailRequest) return
    catalogDetailError.value =
      error instanceof Error ? error.message : tr('appsNew.templateDetailLoadFailed')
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

const catalogErrs = computed(() =>
  catalogDraftErrorDetails(ddraft, selectedCatalogTemplate.value).map(localizedValidationError)
)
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
      visibleSettings: catalogShowAdvanced.value
        ? [...split.primary, ...split.advanced]
        : split.primary,
      values: group.key ? (input?.values ?? {}) : ddraft.settings,
      sizes: group.key ? (input?.volumes ?? {}) : ddraft.volumes,
      domainRequests: catalogDomainRequests(selectedCatalogTemplate.value).filter(
        (request) => request.service === group.key
      ),
    }
  })
)
const catalogHasDomains = computed(
  () => catalogDomainRequests(selectedCatalogTemplate.value).length > 0
)
const catalogContainerNameList = computed(() =>
  catalogContainerNames(
    ddraft.name || selectedCatalogTemplate.value?.id || '',
    selectedCatalogTemplate.value
  )
)
const catalogOptionalDiagnostics = computed(() =>
  (selectedCatalogTemplate.value?.diagnostics ?? []).filter((reason) => reason.optional === true)
)
function catalogServiceCountLabel(count: number): string {
  return plural('appsNew.catalogService', count)
}
function envNameAria(secret: boolean, index: number): string {
  return tr(secret ? 'appsNew.secretNameAria' : 'appsNew.variableNameAria', { index })
}
function envValueAria(secret: boolean, index: number): string {
  return tr(secret ? 'appsNew.secretValueAria' : 'appsNew.variableValueAria', { index })
}
const customCreateDirty = computed(() =>
  draftDirty(draft, emptyCreateDraft(), customSubmittedDraft.value)
)
const templateCreateDirty = computed(() =>
  draftDirty(tdraft, templateBaseline.value, templateSubmittedDraft.value)
)
const catalogCreateDirty = computed(() =>
  draftDirty(ddraft, catalogBaseline.value, catalogSubmittedDraft.value)
)
// Source switching is a query-only move inside this reused page component;
// every draft lives in page-level state and survives it, so these moves are
// not exits. The git/compose import panels register their own state: they
// unmount with their source section and stay query-sensitive.
useDirtyGuard(
  computed(() => customCreateDirty.value || templateCreateDirty.value || catalogCreateDirty.value),
  { querySensitive: false }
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
      : tr('appsNew.catalogSetting.autoDomainMode')
  if (setting.generated) return tr('appsNew.catalogSetting.generated')
  if (setting.inputPlaceholder)
    return setting.required
      ? tr('appsNew.catalogSetting.required')
      : tr('appsNew.catalogSetting.blankUnlessConfigured')
  if (setting.defaultValue)
    return tr('appsNew.catalogSetting.default', { value: setting.defaultValue })
  if (setting.sensitive) return tr('appsNew.catalogSetting.recipeDefault')
  return tr('appsNew.catalogSetting.optional')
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
    serverError.value = tr('appsNew.selectCellTeamFirst')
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
    { success: tr('appsNew.createdToast', { name: ddraft.name }) }
  )
  if (res === undefined) {
    serverError.value = action.error.value ?? tr('appsNew.createFailed')
    unsupported.value = isMissingCellCapability(action.errorDetail.value, 'standaloneContainers')
    return
  }
  catalogSubmittedDraft.value = draftSnapshot(ddraft)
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
    serverError.value = tr('appsNew.selectCellTeamFirst')
    return
  }
  if (templateErrs.value.length) {
    void focusFirstInvalid()
    return
  }
  const cell = activeCell.value
  const teamId = team.value
  const res = await action.run(
    () =>
      consoleApi<TemplateCreated>(standaloneApiPath(cell, teamId), {
        method: 'POST',
        body: templatePayload(tdraft),
      }),
    { success: tr('appsNew.createdToast', { name: tdraft.name }) }
  )
  if (res === undefined) {
    serverError.value = action.error.value ?? tr('appsNew.createFailed')
    unsupported.value = isMissingCellCapability(action.errorDetail.value, 'standaloneContainers')
    return
  }
  // The password is shown once: stay on this page until the user leaves.
  templateSubmittedDraft.value = draftSnapshot(tdraft)
  created.value = {
    ...res,
    container: {
      ...res.container,
      name: res.container?.name ?? tdraft.name,
      teamId: res.container?.teamId ?? teamId,
    },
  }
}

async function submit() {
  if (mode.value === 'template') return submitTemplate()
  if (mode.value === 'catalog') return submitCatalog()
  submitted.value = true
  serverError.value = null
  if (!activeCell.value || !team.value) {
    serverError.value = tr('appsNew.selectCellTeamFirst')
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
    () =>
      consoleApi<{ container: StandaloneContainer }>(standaloneApiPath(cell, teamId), {
        method: 'POST',
        body,
      }),
    { success: tr('appsNew.createdToast', { name: draft.name }) }
  )
  if (res === undefined) {
    serverError.value = action.error.value ?? tr('appsNew.createFailed')
    unsupported.value = isMissingCellCapability(action.errorDetail.value, 'standaloneContainers')
    return
  }
  customSubmittedDraft.value = draftSnapshot(draft)
  void router.push(
    standalonePath({
      name: res.container?.name ?? draft.name,
      teamId: res.container?.teamId ?? teamId,
    })
  )
}

const activeErrors = computed(() =>
  mode.value === 'template'
    ? templateErrs.value
    : mode.value === 'catalog'
      ? catalogErrs.value
      : errors.value
)

/* ---------- field-level validation ---------- */
const createForm = useTemplateRef<HTMLFormElement>('createForm')
const validationTouched = reactive<Record<string, boolean>>({})
function shown(error: string, validationKey: string): string {
  return submitted.value || validationTouched[validationKey] ? error : ''
}
function markValidationTouched(event: FocusEvent) {
  const control = event.target instanceof HTMLElement ? event.target : null
  const validationKey = control?.dataset.validate
  if (validationKey) validationTouched[validationKey] = true
}
function dnsNameError(value: string): string {
  if (!DNS_LABEL.test(value)) return tr('appsNew.validation.dnsLabel')
  return isReservedAppName(value) ? tr('appsNew.validation.reservedName', { name: value }) : ''
}
const projectError = computed(() =>
  draft.project && !DNS_LABEL.test(draft.project) ? tr('appsNew.validation.projectDnsLabel') : ''
)
const environmentError = computed(() =>
  draft.environment && !DNS_LABEL.test(draft.environment)
    ? tr('appsNew.validation.environmentDnsLabel')
    : ''
)
const templateDatabaseError = computed(() =>
  tdraft.templateId !== 'redis' && !/^[a-z_][a-z0-9_]{0,62}$/.test(tdraft.database)
    ? tr('appsNew.validation.databaseName')
    : ''
)
const templateVolumeError = computed(() =>
  (tdraft.templateId !== 'redis' || tdraft.persistence) &&
  (!Number.isInteger(tdraft.volumeGb) || tdraft.volumeGb < 1 || tdraft.volumeGb > 100)
    ? tr('appsNew.validation.templateVolumeSize')
    : ''
)
function customDomainError(index: number): string {
  const domain = draft.domains[index]
  if (!domain) return ''
  const host = domain.hostname.trim().toLowerCase()
  if (!validHostnameText(host)) return tr('appsNew.validation.validHostname')
  if (
    draft.domains.some(
      (other, otherIndex) => otherIndex < index && other.hostname.trim().toLowerCase() === host
    )
  )
    return tr('appsNew.validation.domainDuplicate')
  return ''
}
function customDomainPortError(index: number): string {
  const domain = draft.domains[index]
  if (!domain) return ''
  const port = draft.ports.find((p) => p.name === domain.portName)
  if (!port) return tr('appsNew.validation.chooseExposedPort')
  if (port.protocol === 'tcp') return tr('appsNew.validation.chooseHttpPort')
  return ''
}
function envNameError(index: number): string {
  const entry = draft.env[index]
  if (!entry) return ''
  if (!ENV_KEY.test(entry.name)) return tr('appsNew.validation.envName')
  if (draft.env.some((other, otherIndex) => otherIndex < index && other.name === entry.name))
    return tr('appsNew.validation.envDuplicate')
  return ''
}
function envValueError(index: number): string {
  const entry = draft.env[index]
  return entry?.secret && !entry.value ? tr('appsNew.validation.secretValueRequired') : ''
}
function volumeNameError(index: number): string {
  const volume = draft.volumes[index]
  if (!volume) return ''
  if (!DNS_LABEL.test(volume.name)) return tr('appsNew.validation.lowercaseDnsLabel')
  if (draft.volumes.some((other, otherIndex) => otherIndex < index && other.name === volume.name))
    return tr('appsNew.validation.volumeDuplicate')
  return ''
}
function volumeMountError(index: number): string {
  const volume = draft.volumes[index]
  if (!volume) return ''
  const error = mountPathErrorDetail(volume.mountPath)
  if (error) return localizedValidationError(error)
  if (
    draft.volumes.some(
      (other, otherIndex) => otherIndex < index && other.mountPath === volume.mountPath
    )
  )
    return tr('appsNew.validation.mountDuplicate')
  return ''
}
function volumeSizeError(index: number): string {
  const error = volumeSizeErrorDetail(draft.volumes[index]?.sizeGb)
  return error ? localizedValidationError(error) : ''
}
/** DOM-id-safe suffix for catalog field errors; stack services prefix their key. */
function catalogDomId(...parts: Array<string | null | undefined>): string {
  return parts
    .filter(Boolean)
    .join('-')
    .replace(/[^A-Za-z0-9_-]/g, '-')
}
function catalogDomainError(draftKey: string): string {
  const host = (ddraft.domains[draftKey] ?? '').trim().toLowerCase()
  if (!validHostnameText(host)) return tr('appsNew.validation.validHostname')
  if (
    catalogDomainRequests(selectedCatalogTemplate.value).some(
      (request) =>
        request.draftKey !== draftKey &&
        (ddraft.domains[request.draftKey] ?? '').trim().toLowerCase() === host
    )
  )
    return tr('appsNew.validation.catalogHostnameDuplicate')
  return ''
}
function catalogVolumeError(group: { sizes: Record<string, number> }, name: string): string {
  const size = group.sizes[name]
  return typeof size !== 'number' || !Number.isInteger(size) || size < 1 || size > 100
    ? tr('appsNew.validation.volumeSize')
    : ''
}
function catalogSettingError(
  group: {
    values: Record<string, string>
    recipe: {
      settings: Array<{ key: string; required?: boolean; editable: boolean; generated?: boolean }>
    }
  },
  key: string
): string {
  const setting = group.recipe.settings.find((entry) => entry.key === key)
  return setting?.required &&
    setting.editable &&
    !setting.generated &&
    (group.values[key] ?? '') === ''
    ? tr('appsNew.validation.settingRequired')
    : ''
}
async function focusFirstInvalid() {
  await nextTick()
  createForm.value?.querySelector<HTMLElement>('[aria-invalid="true"]')?.focus()
}
</script>

<template>
  <div
    class="wrap pg-containers-new pg-apps-new"
    style="display: flex; flex-direction: column; gap: 18px; max-width: 880px"
  >
    <div>
      <div class="gl" style="margin-bottom: 6px">{{ tr('apps.title') }}</div>
      <h1 style="margin: 0; font-size: 26px; font-weight: 600; letter-spacing: -0.03em">{{
        tr('apps.newApp')
      }}</h1>
      <p class="muted" style="margin: 6px 0 0; font-size: 13.5px">
        <template v-if="source === 'compose'"
          >{{ tr('appsNew.composeSubtitle') }}
          <NuxtLink :to="NEW_APP_PAGE" data-change-source>{{
            tr('appsNew.changeSource')
          }}</NuxtLink></template
        >
        <template v-else-if="source === 'github'"
          >{{ tr('appsNew.githubSubtitle') }}
          <NuxtLink :to="NEW_APP_PAGE" data-change-source>{{
            tr('appsNew.changeSource')
          }}</NuxtLink></template
        >
        <template v-else-if="source"
          >{{ tr('appsNew.imageSubtitle') }}
          <NuxtLink :to="NEW_APP_PAGE" data-change-source>{{
            tr('appsNew.changeSource')
          }}</NuxtLink></template
        >
        <template v-else>{{ tr('appsNew.chooseSourceSubtitle') }}</template>
      </p>
    </div>

    <UiBanner
      v-if="(!has('standaloneContainers') && !capsResolving) || unsupported"
      tone="warn"
      icon="warn"
      role="status"
    >
      <I18nText keypath="appsNew.unsupportedCell" :params="{ cell: activeCell || '—' }">
        <template #cell
          ><span class="mono">{{ activeCell || '—' }}</span></template
        >
      </I18nText>
    </UiBanner>

    <section v-if="uploadOpen" class="card csf-sec" data-upload-page>
      <div class="ch-h">
        <span class="t">{{ tr('appsNew.uploadTitle') }}</span>
        <UiBadge v-if="buildsEnabled" tone="ok" dot>{{ tr('appsNew.buildsAvailable') }}</UiBadge>
      </div>
      <p class="csf-hint" style="margin-top: 0">
        <I18nText keypath="appsNew.uploadBrowserPacks" :params="{ dockerignore: '.dockerignore' }">
          <template #dockerignore><span class="mono">.dockerignore</span></template>
        </I18nText>
      </p>
      <p v-if="scopeResolving" class="csf-hint" role="status">{{ tr('common.loading') }}</p>
      <UiBanner v-else-if="!activeCell || !team" tone="warn" icon="warn" role="status">
        {{ tr('appsNew.selectCellTeamUpload') }}
      </UiBanner>
      <UiBanner
        v-else-if="buildSettingsErrorMessage"
        tone="err"
        icon="warn"
        role="alert"
        data-build-settings-error
      >
        {{ tr('appsNew.buildAvailabilityLoadFailed', { error: buildSettingsErrorMessage }) }}
        <UiButton
          variant="secondary"
          size="sm"
          type="button"
          style="margin-left: 8px"
          :disabled="buildSettingsPending"
          @click="retryKeepingFocus('data-build-settings-error', refreshBuildSettings)"
          >{{ tr('common.retry') }}</UiButton
        >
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
      <p v-else-if="!buildsKnown" class="csf-hint" role="status" aria-busy="true" data-upload-checking>{{
        tr('appsNew.checkingBuildAvailability')
      }}</p>
      <UiBanner v-else tone="warn" icon="warn" role="status" data-upload-disabled>
        <OperatorSetup :docs="OPERATOR_DOCS.imageBuilds">
          <p class="muted" style="margin: 0; font-size: 12.5px">
            {{ tr('operatorSetup.imageBuildsFlag') }}
          </p>
          <p class="muted" style="margin: 4px 0 0; font-size: 12.5px">
            {{ tr('common.operatorEnableCommand') }}
            <span class="mono">install.sh --reconfigure --enable-builds</span>
          </p>
        </OperatorSetup>
      </UiBanner>
      <div style="display: flex; justify-content: flex-start">
        <UiButton
          variant="secondary"
          type="button"
          data-upload-back
          :disabled="uploadBusy"
          @click="closeUpload"
          >{{ tr('common.back') }}</UiButton
        >
      </div>
    </section>

    <section v-else-if="source === 'github'" class="card csf-sec" data-github-page>
      <div class="ch-h">
        <span class="t">{{ tr('appsNew.source.github.title') }}</span>
        <UiBadge v-if="buildsEnabled" tone="ok" dot>{{ tr('appsNew.recommended') }}</UiBadge>
        <UiBadge v-if="buildsEnabled" tone="ok" dot>{{ tr('appsNew.buildsAvailable') }}</UiBadge>
      </div>
      <p v-if="scopeResolving" class="csf-hint" role="status">{{ tr('common.loading') }}</p>
      <UiBanner v-else-if="!activeCell || !team" tone="warn" icon="warn" role="status">
        {{ tr('appsNew.selectCellTeamImport') }}
      </UiBanner>
      <UiBanner
        v-else-if="buildSettingsErrorMessage"
        tone="err"
        icon="warn"
        role="alert"
        data-build-settings-error
      >
        {{ tr('appsNew.buildAvailabilityLoadFailed', { error: buildSettingsErrorMessage }) }}
        <UiButton
          variant="secondary"
          size="sm"
          type="button"
          style="margin-left: 8px"
          :disabled="buildSettingsPending"
          @click="retryKeepingFocus('data-build-settings-error', refreshBuildSettings)"
          >{{ tr('common.retry') }}</UiButton
        >
      </UiBanner>
      <AppGitImport
        v-else-if="buildsEnabled"
        :cell="activeCell"
        :team-id="team"
        @busy-change="gitImportBusy = $event"
      />
      <p v-else-if="!buildsKnown" class="csf-hint" role="status" aria-busy="true" data-git-build-checking>{{
        tr('appsNew.checkingBuildAvailability')
      }}</p>
      <UiBanner v-else tone="warn" icon="warn" role="status" data-git-build-disabled>
        <OperatorSetup :docs="OPERATOR_DOCS.imageBuilds">
          <p class="muted" style="margin: 0; font-size: 12.5px">
            {{ tr('appsNew.githubBuildsDisabled') }}
          </p>
          <p class="muted" style="margin: 4px 0 0; font-size: 12.5px">
            {{ tr('operatorSetup.imageBuildsFlag') }}
          </p>
          <p class="muted" style="margin: 4px 0 0; font-size: 12.5px">
            {{ tr('common.operatorEnableCommand') }}
            <span class="mono" data-enable-builds-command>install.sh --reconfigure --enable-builds</span>
          </p>
        </OperatorSetup>
      </UiBanner>
      <div style="display: flex; justify-content: flex-start">
        <UiButton variant="secondary" type="button" :to="NEW_APP_PAGE" :disabled="gitImportBusy">{{
          tr('common.back')
        }}</UiButton>
      </div>
    </section>

    <section
      v-else-if="!source"
      class="nc-src-grid"
      :aria-label="tr('appsNew.sourceChooserAria')"
      data-source-chooser
    >
      <NuxtLink
        v-for="s in SOURCES"
        :key="s.id"
        :to="sourceLink(s.id)"
        class="card nc-src"
        :data-source="s.id"
      >
        <UiIcon :name="s.icon" />
        <span style="display: flex; align-items: center; gap: 8px; font-weight: 600">
          {{ s.title }}
          <UiBadge
            v-if="s.id === 'github' && buildsKnown && !buildSettingsErrorMessage"
            :tone="buildsEnabled ? 'ok' : 'warn'"
            dot
          >
            {{ buildsEnabled ? tr('appsNew.recommended') : tr('appsNew.disabled') }}
          </UiBadge>
        </span>
        <span class="muted" style="font-size: 12.5px">{{ s.description }}</span>
      </NuxtLink>
      <article
        class="card nc-src nc-upload"
        :data-builds="
          buildSettingsErrorMessage
            ? 'error'
            : buildsKnown
              ? buildsEnabled
                ? 'enabled'
                : 'disabled'
              : 'loading'
        "
        data-upload-card
      >
        <div class="nc-upload-top">
          <UiIcon name="upload" />
          <span style="font-weight: 600">{{ tr('appsNew.uploadTitle') }}</span>
          <UiBadge
            v-if="buildsKnown && !buildSettingsErrorMessage"
            :tone="buildsEnabled ? 'ok' : 'warn'"
            dot
          >
            {{ buildsEnabled ? tr('appsNew.available') : tr('appsNew.disabled') }}
          </UiBadge>
        </div>
        <span class="muted" style="font-size: 12.5px">
          <I18nText keypath="appsNew.uploadDropHint" :params="{ zip: '.zip', tarGz: '.tar.gz' }">
            <template #zip><span class="mono">.zip</span></template>
            <template #tarGz><span class="mono">.tar.gz</span></template>
          </I18nText>
        </span>
        <UiBanner
          v-if="buildSettingsErrorMessage"
          tone="err"
          icon="warn"
          role="alert"
          data-build-settings-error
        >
          {{ tr('appsNew.buildAvailabilityLoadFailed', { error: buildSettingsErrorMessage }) }}
          <UiButton
            variant="secondary"
            size="sm"
            type="button"
            style="margin-left: 8px"
            :disabled="buildSettingsPending"
            @click="retryKeepingFocus('data-build-settings-error', refreshBuildSettings)"
            >{{ tr('common.retry') }}</UiButton
          >
        </UiBanner>
        <AppUploadDropZone
          v-if="!buildSettingsErrorMessage"
          compact
          :disabled="!buildsEnabled"
          @items="droppedItems"
          @files="pickedFiles"
        />
        <p v-if="buildSettingsErrorMessage" class="csf-hint">
          {{ tr('appsNew.uploadsClosedUntilKnown') }}
        </p>
        <p v-else-if="!buildsKnown" class="csf-hint" role="status" aria-busy="true" data-upload-checking>{{
          tr('appsNew.checkingBuildAvailability')
        }}</p>
        <div v-else-if="!buildsEnabled" class="csf-hint" data-upload-disabled>
          <OperatorSetup :docs="OPERATOR_DOCS.imageBuilds">
            <p class="muted" style="margin: 0; font-size: 12.5px">
              {{ tr('operatorSetup.imageBuildsFlag') }}
            </p>
            <p class="muted" style="margin: 4px 0 0; font-size: 12.5px">
              {{ tr('common.operatorEnableCommand') }}
              <span class="mono">install.sh --reconfigure --enable-builds</span>
            </p>
          </OperatorSetup>
        </div>
        <p v-else class="csf-hint">
          <I18nText
            keypath="appsNew.uploadRunsAgainst"
            :params="{ cell: activeCell || '—', team: team || '—' }"
          >
            <template #cell
              ><span class="mono">{{ activeCell || '—' }}</span></template
            >
            <template #team
              ><span class="mono">{{ team || '—' }}</span></template
            >
          </I18nText>
        </p>
        <div v-if="buildsEnabled" style="display: flex; justify-content: flex-start">
          <UiButton
            variant="secondary"
            size="sm"
            type="button"
            data-upload-open-panel
            @click="openUpload"
          >
            {{ tr('appsNew.openUploadPanel') }}
          </UiButton>
        </div>
      </article>
    </section>

    <section
      v-else-if="source === 'compose'"
      style="display: flex; flex-direction: column; gap: 14px"
      data-compose-source
    >
      <p v-if="scopeResolving" class="csf-hint" role="status">{{ tr('common.loading') }}</p>
      <UiBanner v-else-if="!activeCell || !team" tone="warn" icon="warn" role="status">
        {{ tr('appsNew.selectCellTeamCompose') }}
      </UiBanner>
      <ComposeImportReview
        v-else
        :cell="activeCell"
        :team="team"
        @busy-change="composeImportBusy = $event"
      />
      <div style="display: flex; justify-content: flex-start">
        <UiButton
          variant="secondary"
          type="button"
          :to="NEW_APP_PAGE"
          :disabled="composeImportBusy"
          >{{ tr('common.back') }}</UiButton
        >
      </div>
    </section>

    <section v-else-if="created" class="card csf-sec" data-template-created>
      <div class="ch-h"
        ><span class="t">{{ tr('appsNew.createdHeading', { name: created.container.name }) }}</span
        ><UiBadge tone="ok" dot>{{ tr('appsNew.deploying') }}</UiBadge></div
      >
      <UiBanner v-if="created.generatedSecrets?.length" tone="warn" icon="lock" role="status">
        <I18nText
          keypath="appsNew.generatedSecretsOnce"
          :params="{ once: tr('appsNew.generatedSecretsOnlyOnce') }"
        >
          <template #once
            ><b>{{ tr('appsNew.generatedSecretsOnlyOnce') }}</b></template
          >
        </I18nText>
      </UiBanner>
      <div v-if="created.services?.length" data-created-apps>
        <div class="ch-h"
          ><span class="t">{{ tr('apps.catalog.stack.createdApps') }}</span></div
        >
        <div class="nc-kv">
          <div v-for="svc in created.services" :key="svc.key" :data-created-app="svc.name">
            <span class="mono">{{ svc.name }}</span><span class="muted mono">{{ svc.key }}</span>
          </div>
        </div>
      </div>
      <div
        v-for="group in createdSecretGroups"
        :key="group.service"
        class="nc-secrets"
        :data-generated-service="group.service || undefined"
      >
        <strong v-if="group.service">{{ tr('apps.catalog.stack.generatedFor', { service: group.service }) }}</strong>
        <div v-for="sec in group.secrets" :key="sec.name" class="nc-secret" data-generated-secret>
          <span class="muted mono">{{ sec.name }}</span>
          <span class="mono">{{ sec.value }}</span>
          <UiButton variant="secondary" size="sm" type="button" @click="copy(sec.value)">{{
            tr('common.copy')
          }}</UiButton>
        </div>
      </div>
      <div v-if="created.connection || createdHostnames.length" class="nc-kv">
        <template v-if="created.connection">
          <div data-connection="internal">
            <span class="muted">{{ tr('appsNew.internalUrl') }}</span>
            <span style="display: flex; gap: 8px; align-items: center"
              ><span class="mono" style="word-break: break-all">{{
                created.connection.internal
              }}</span
              ><UiButton
                variant="secondary"
                size="sm"
                type="button"
                @click="copy(created.connection.internal)"
                >{{ tr('common.copy') }}</UiButton
              ></span
            >
          </div>
          <div data-connection="cli">
            <span class="muted">CLI</span>
            <span style="display: flex; gap: 8px; align-items: center"
              ><span class="mono" style="word-break: break-all">{{ created.connection.cli }}</span
              ><UiButton
                variant="secondary"
                size="sm"
                type="button"
                @click="copy(created.connection.cli)"
                >{{ tr('common.copy') }}</UiButton
              ></span
            >
          </div>
        </template>
        <div v-if="createdHostnames.length" data-created-hostnames>
          <span class="muted">{{ tr('appsNew.publicHostnames') }}</span>
          <span class="mono" style="word-break: break-all">{{ createdHostnames.join(', ') }}</span>
        </div>
      </div>
      <p v-if="createdHostnames.length" class="csf-hint">{{ tr('appsNew.managedRoutesHint') }}</p>
      <p v-else class="csf-hint">{{ tr('appsNew.internalOnlyCreatedHint') }}</p>
      <div style="display: flex; justify-content: flex-end"
        ><UiButton
          variant="primary"
          type="button"
          @click="router.push(standalonePath(created.container))"
          >{{
            created.generatedSecrets?.length ? tr('appsNew.savedOpenApp') : tr('appsNew.openApp')
          }}</UiButton
        ></div
      >
    </section>

    <form
      v-else
      ref="createForm"
      style="display: flex; flex-direction: column; gap: 14px"
      novalidate
      @focusout="markValidationTouched"
      @submit.prevent="submit"
    >
      <UiSegmented
        v-if="templateData || appCatalogData"
        role="group"
        :aria-label="tr('appsNew.createFromAria')"
      >
        <UiSegment :pressed="mode === 'template'" @click="mode = 'template'">{{
          tr('appsNew.modeTemplate')
        }}</UiSegment>
        <UiSegment
          v-if="appCatalogError || (appCatalogData?.templates?.length ?? 0) > 0"
          :pressed="mode === 'catalog'"
          @click="mode = 'catalog'"
          >{{ tr('appsNew.modeCatalog') }}</UiSegment
        >
        <UiSegment :pressed="mode === 'custom'" @click="mode = 'custom'">{{
          tr('appsNew.modeCustom')
        }}</UiSegment>
      </UiSegmented>
      <UiSkeleton
        v-else-if="templatesPending || appCatalogPending"
        width="260px"
        height="32px"
      />
      <section class="card csf-sec">
        <div class="ch-h"
          ><span class="t">{{ tr('appsNew.basics') }}</span></div
        >
        <div class="csf-row csf-row-top">
          <label v-if="mode === 'custom'" class="csf-f"
            ><span class="csf-l">{{ tr('common.name') }}</span>
            <input
              v-model="draft.name"
              class="inp mono"
              placeholder="api"
              :aria-label="tr('common.name')"
              autofocus
              spellcheck="false"
              data-validate="custom-name"
              :aria-invalid="!!shown(dnsNameError(draft.name), 'custom-name')"
              :aria-describedby="
                shown(dnsNameError(draft.name), 'custom-name') ? 'app-custom-name-error' : undefined
              "
            />
            <span
              v-if="shown(dnsNameError(draft.name), 'custom-name')"
              id="app-custom-name-error"
              class="csf-error"
              role="alert"
              >{{ shown(dnsNameError(draft.name), 'custom-name') }}</span
            >
            <span class="csf-hint">{{ tr('appsNew.nameHint') }}</span>
          </label>
          <label class="csf-f"
            ><span class="csf-l">{{ tr('common.team') }}</span>
            <UiSelect v-model="team" :aria-label="tr('common.team')">
              <option v-if="!teams.length && team" :value="team">{{ team }}</option>
              <option v-else-if="teamsPending && !teams.length" value="" disabled>{{
                tr('common.loading')
              }}</option>
              <option v-for="t in teams" :key="t.teamId" :value="t.teamId">{{
                t.name || t.teamId
              }}</option>
            </UiSelect>
            <span v-if="teamsError && !teams.length" class="csf-error" role="alert">{{
              teamsError
            }}</span>
          </label>
        </div>
        <div class="csf-row">
          <label class="csf-f"
            >{{ tr('apps.project') }}
            <UiSelect v-model="projectMode" :aria-label="tr('appsNew.projectModeAria')">
              <option value="auto">{{ tr('appsNew.projectAuto') }}</option>
              <option v-if="projectList.length" value="existing">{{
                tr('appsNew.projectExisting')
              }}</option>
              <option value="new">{{ tr('appsNew.projectNew') }}</option>
            </UiSelect>
          </label>
          <label v-if="projectMode === 'existing'" class="csf-f"
            >{{ tr('appsNew.projectName') }}
            <UiSelect v-model="draft.project" :aria-label="tr('appsNew.projectName')">
              <option v-for="p in projectList" :key="p.name" :value="p.name">{{ p.name }}</option>
            </UiSelect>
          </label>
          <label v-else-if="projectMode === 'new'" class="csf-f"
            >{{ tr('appsNew.projectName')
            }}<input
              v-model="draft.project"
              class="inp mono"
              placeholder="my-app"
              :aria-label="tr('appsNew.projectName')"
              data-validate="project"
              :aria-invalid="!!shown(projectError, 'project')"
              :aria-describedby="shown(projectError, 'project') ? 'app-project-error' : undefined"
            />
            <span
              v-if="shown(projectError, 'project')"
              id="app-project-error"
              class="csf-error"
              role="alert"
              >{{ shown(projectError, 'project') }}</span
            >
          </label>
          <label v-if="projectMode !== 'auto'" class="csf-f"
            >{{ tr('appsNew.environment') }}
            <UiSelect
              v-if="projectMode === 'existing' && environmentOptions.length"
              v-model="draft.environment"
              :aria-label="tr('appsNew.environment')"
            >
              <option v-for="e in environmentOptions" :key="e" :value="e">{{ e }}</option>
            </UiSelect>
            <input
              v-else
              v-model="draft.environment"
              class="inp mono"
              placeholder="production"
              :aria-label="tr('appsNew.environment')"
              data-validate="environment"
              :aria-invalid="!!shown(environmentError, 'environment')"
              :aria-describedby="shown(environmentError, 'environment') ? 'app-environment-error' : undefined"
            />
            <span
              v-if="shown(environmentError, 'environment')"
              id="app-environment-error"
              class="csf-error"
              role="alert"
              >{{ shown(environmentError, 'environment') }}</span
            >
          </label>
        </div>
        <UiBanner
          v-if="projectsErrorMessage"
          tone="err"
          icon="warn"
          role="alert"
          data-projects-error
        >
          {{ tr('appsNew.projectsLoadFailed', { error: projectsErrorMessage }) }}
          <UiButton
            variant="secondary"
            size="sm"
            type="button"
            style="margin-left: 8px"
            :disabled="projectsPending"
            @click="retryKeepingFocus('data-projects-error', refreshProjects)"
            >{{ tr('common.retry') }}</UiButton
          >
        </UiBanner>
        <p v-else-if="projectsPending" class="csf-hint">{{ tr('appsNew.loadingProjects') }}</p>
        <p v-if="projectMode === 'auto'" class="csf-hint">
          <I18nText keypath="appsNew.projectAutoHint" :params="{ environment: 'production' }">
            <template #environment><span class="mono">production</span></template>
          </I18nText>
        </p>
      </section>

      <template v-if="mode === 'template'">
        <section class="card csf-sec">
          <div class="ch-h"
            ><span class="t">{{ tr('appsNew.template') }}</span
            ><span class="muted" style="font-size: 12px">{{
              tr('appsNew.templateTagline')
            }}</span></div
          >
          <p v-if="templatesPending && !templateData" class="csf-hint">{{
            tr('appsNew.loadingTemplates')
          }}</p>
          <UiBanner
            v-if="templatesErrorMessage"
            tone="err"
            icon="warn"
            role="alert"
            data-templates-error
          >
            {{ tr('appsNew.templatesLoadFailed', { error: templatesErrorMessage }) }}
            <UiButton
              variant="secondary"
              size="sm"
              type="button"
              style="margin-left: 8px"
              :disabled="templatesPending"
              @click="retryKeepingFocus('data-templates-error', refreshTemplates)"
              >{{ tr('common.retry') }}</UiButton
            >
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
              <span class="dim mono" style="font-size: 11.5px">{{
                tr('appsNew.templateCardMeta', { license: t.license, port: t.port.containerPort })
              }}</span>
              <span v-if="!t.available" class="dim" style="font-size: 12px">{{
                tr('appsNew.tcpUnsupported')
              }}</span>
            </button>
          </div>
          <p
            v-else-if="!templatesPending && !templatesErrorMessage && activeCell && team"
            class="csf-hint"
            >{{
            tr('appsNew.noOfficialTemplates')
          }}</p>
        </section>
        <section v-if="selectedTemplate" class="card csf-sec">
          <div class="ch-h"
            ><span class="t">{{
              tr('appsNew.templateSettings', { name: selectedTemplate.name })
            }}</span></div
          >
          <div class="csf-row csf-row-top">
            <label class="csf-f"
              ><span class="csf-l">{{ tr('common.name') }}</span>
              <input
                v-model="tdraft.name"
                class="inp mono"
                :placeholder="selectedTemplate.id"
                :aria-label="tr('appsNew.templateAppNameAria')"
                spellcheck="false"
                data-validate="template-name"
                :aria-invalid="!!shown(dnsNameError(tdraft.name), 'template-name')"
                :aria-describedby="
                  shown(dnsNameError(tdraft.name), 'template-name') ? 'app-template-name-error' : undefined
                "
              />
              <span
                v-if="shown(dnsNameError(tdraft.name), 'template-name')"
                id="app-template-name-error"
                class="csf-error"
                role="alert"
                >{{ shown(dnsNameError(tdraft.name), 'template-name') }}</span
              >
              <span class="csf-hint">
                <I18nText
                  keypath="appsNew.internalConnectHint"
                  :params="{
                    address: `${tdraft.name || selectedTemplate.id}.internal:${selectedTemplate.port.containerPort}`,
                  }"
                >
                  <template #address
                    ><span class="mono"
                      >{{ tdraft.name || selectedTemplate.id }}.internal:{{
                        selectedTemplate.port.containerPort
                      }}</span
                    ></template
                  >
                </I18nText>
              </span>
            </label>
            <label class="csf-f" style="max-width: 160px"
              ><span class="csf-l">{{ tr('common.version') }}</span>
              <UiSelect v-model="tdraft.major" :aria-label="tr('common.version')">
                <option v-for="v in selectedTemplate.versions" :key="v.major" :value="v.major"
                  >{{
                    v.default ? tr('appsNew.versionDefault', { version: v.major }) : v.major
                  }}</option
                >
              </UiSelect>
            </label>
          </div>
          <p v-if="selectedVersion?.note" class="csf-hint" data-version-note>{{
            selectedVersion.note
          }}</p>
          <p class="csf-hint">
            <I18nText
              keypath="appsNew.imageVersionHint"
              :params="{ image: selectedVersion?.image ?? '', major: tdraft.major }"
            >
              <template #image
                ><span class="mono">{{ selectedVersion?.image }}</span></template
              >
              <template #major>{{ tdraft.major }}</template>
            </I18nText>
          </p>
          <div class="csf-row">
            <label v-if="selectedTemplate.id !== 'redis'" class="csf-f"
              >{{ tr('appsNew.database')
              }}<input
                v-model="tdraft.database"
                class="inp mono"
                :aria-label="tr('appsNew.database')"
                spellcheck="false"
                data-validate="template-database"
                :aria-invalid="!!shown(templateDatabaseError, 'template-database')"
                :aria-describedby="
                  shown(templateDatabaseError, 'template-database') ? 'app-template-database-error' : undefined
                "
              />
              <span
                v-if="shown(templateDatabaseError, 'template-database')"
                id="app-template-database-error"
                class="csf-error"
                role="alert"
                >{{ shown(templateDatabaseError, 'template-database') }}</span
              >
            </label>
            <label
              v-if="selectedTemplate.id === 'redis'"
              class="csf-check"
              style="padding-bottom: 8px"
              ><input
                v-model="tdraft.persistence"
                type="checkbox"
                :aria-label="tr('appsNew.persistenceAria')"
              />
              {{ tr('appsNew.persistToDisk') }}</label
            >
            <label
              v-if="selectedTemplate.id !== 'redis' || tdraft.persistence"
              class="csf-f"
              style="max-width: 140px"
              >{{ tr('appsNew.volumeGb')
              }}<input
                v-model.number="tdraft.volumeGb"
                class="inp mono"
                type="number"
                min="1"
                max="100"
                :aria-label="tr('appsNew.volumeSizeAria')"
                data-validate="template-volume"
                :aria-invalid="!!shown(templateVolumeError, 'template-volume')"
                :aria-describedby="
                  shown(templateVolumeError, 'template-volume') ? 'app-template-volume-error' : undefined
                "
              />
              <span
                v-if="shown(templateVolumeError, 'template-volume')"
                id="app-template-volume-error"
                class="csf-error"
                role="alert"
                >{{ shown(templateVolumeError, 'template-volume') }}</span
              >
            </label>
          </div>
          <p class="csf-hint">{{ tr('appsNew.templateSecurityHint') }}</p>
        </section>
      </template>

      <template v-else-if="mode === 'catalog'">
        <section class="card csf-sec" data-app-catalog>
          <div class="ch-h">
            <span class="t">{{ tr('appsNew.modeCatalog') }}</span>
            <span v-if="appCatalogData" class="muted" style="font-size: 12px">
              <I18nText
                keypath="appsNew.catalogRevision"
                :params="{
                  deployable: catalogDeployableCount,
                  total: catalogTemplates.length,
                  revision: appCatalogData?.source?.revision.slice(0, 12) ?? '—',
                }"
              >
                <template #revision
                  ><span class="mono">{{
                    appCatalogData?.source?.revision.slice(0, 12) ?? '—'
                  }}</span></template
                >
              </I18nText>
            </span>
          </div>
          <div class="csf-row">
            <label class="csf-f"
              ><span class="csf-l">{{ tr('common.search') }}</span>
              <input
                v-model="catalogQuery"
                class="inp"
                :placeholder="tr('appsNew.catalogSearchPlaceholder')"
                :aria-label="tr('appsNew.catalogSearchAria')"
                spellcheck="false"
              />
            </label>
            <label class="csf-f" style="max-width: 220px"
              ><span class="csf-l">{{ tr('common.status') }}</span>
              <UiSelect v-model="catalogStatus" :aria-label="tr('appsNew.catalogStatusFilterAria')">
                <option value="all">{{ tr('appsNew.allTemplates') }}</option>
                <option value="deployable">{{ tr('appsNew.status.deployable') }}</option>
                <option value="compatible-current">{{
                  tr('appsNew.statusFilter.compatibleCurrent')
                }}</option>
                <option value="blocked-platform">{{ tr('appsNew.status.platformGap') }}</option>
                <option value="unsupported-network">{{
                  tr('appsNew.status.networkUnsupported')
                }}</option>
                <option value="unsupported-by-design">{{
                  tr('appsNew.status.hostAccessRequired')
                }}</option>
                <option value="invalid-upstream">{{ tr('appsNew.status.invalidUpstream') }}</option>
              </UiSelect>
            </label>
          </div>
          <p v-if="appCatalogPending" class="csf-hint">{{ tr('appsNew.loadingCatalog') }}</p>
          <div
            v-else-if="!appCatalogData && appCatalogError"
            style="display: flex; gap: 10px; align-items: center; flex-wrap: wrap"
          >
            <p role="alert" style="color: var(--err); font-size: 13px; margin: 0">{{
              appCatalogError
            }}</p>
            <UiButton variant="secondary" size="sm" type="button" @click="refreshAppCatalog()">{{
              tr('common.retry')
            }}</UiButton>
          </div>
          <p v-else-if="!appCatalogData" class="csf-hint">
            {{
              appCatalogUnsupported
                ? tr('appsNew.catalogUnsupported')
                : tr('appsNew.catalogUnavailable')
            }}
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
                <span
                  style="
                    display: flex;
                    justify-content: space-between;
                    gap: 8px;
                    align-items: center;
                  "
                >
                  <span style="font-weight: 600; min-width: 0">{{ t.name }}</span>
                  <span style="display: flex; flex: none; gap: 6px; align-items: center">
                    <UiBadge v-if="t.multiService" tone="info" data-catalog-stack-badge>{{
                      tr('apps.catalog.stack.badge', { count: t.serviceCount })
                    }}</UiBadge>
                    <UiBadge :tone="catalogStatusMeta(t).tone">{{
                      catalogStatusMeta(t).label
                    }}</UiBadge>
                  </span>
                </span>
                <span class="muted" style="font-size: 12.5px">{{ t.description || t.id }}</span>
                <span class="dim mono" style="font-size: 11.5px">
                  {{ t.id }}<template v-if="t.version"> · {{ t.version }}</template
                  ><template v-if="!t.multiService">
                    · {{ catalogServiceCountLabel(t.serviceCount) }}</template
                  >
                  · {{ tr('appsNew.verificationLabel', { verification: t.verification }) }}
                </span>
                <span v-if="!t.available && t.reasons[0]" class="dim" style="font-size: 12px">{{
                  t.reasons[0].message
                }}</span>
              </button>
            </div>
            <p v-if="!catalogVisible.length" class="csf-hint">{{
              tr('appsNew.noCatalogMatches')
            }}</p>
            <div
              v-if="catalogFiltered.length > catalogVisible.length"
              style="display: flex; justify-content: center"
            >
              <UiButton variant="secondary" size="sm" type="button" @click="catalogLimit += 60">
                {{
                  tr('appsNew.showMore', {
                    count: Math.min(60, catalogFiltered.length - catalogVisible.length),
                    total: catalogFiltered.length - catalogVisible.length,
                  })
                }}
              </UiButton>
            </div>
          </template>
        </section>

        <section
          v-if="selectedCatalogSummary"
          ref="catalogDetailEl"
          class="card csf-sec"
          data-catalog-detail
        >
          <div class="ch-h">
            <span class="t">{{ selectedCatalogSummary.name }}</span>
            <UiBadge :tone="catalogStatusMeta(selectedCatalogSummary).tone">{{
              catalogStatusMeta(selectedCatalogSummary).label
            }}</UiBadge>
          </div>
          <p v-if="catalogDetailPending" class="csf-hint">{{
            tr('appsNew.loadingTemplateSettings')
          }}</p>
          <p
            v-else-if="catalogDetailError"
            role="alert"
            style="color: var(--err); font-size: 13px; margin: 0"
            >{{ catalogDetailError }}</p
          >
          <template v-else-if="selectedCatalogTemplate">
            <UiBanner
              v-if="selectedCatalogTemplate.verification === 'not-run'"
              tone="info"
              icon="info"
              role="status"
            >
              {{ tr('appsNew.compatibilityNotRun') }}
            </UiBanner>
            <UiBanner v-else tone="info" icon="check" role="status">
              {{ tr('appsNew.bootVerified') }}
            </UiBanner>
            <div class="nc-kv" style="margin-top: 10px">
              <div
                ><span class="muted">{{ tr('apps.image') }}</span
                ><span class="mono" style="word-break: break-all">{{
                  catalogGroups.find((group) => group.primary)?.recipe.image ?? '—'
                }}</span></div
              >
              <div
                ><span class="muted">{{ tr('appsNew.templateId') }}</span
                ><span class="mono">{{ selectedCatalogTemplate.id }}</span></div
              >
              <div
                ><span class="muted">{{ tr('appsNew.runtimeVerification') }}</span
                ><span class="mono">{{ selectedCatalogTemplate.verification }}</span></div
              >
            </div>
            <div
              v-if="catalogOptionalDiagnostics.length"
              style="margin-top: 10px"
              data-catalog-optional-diagnostics
            >
              <UiBanner tone="warn" icon="warn" role="status">
                {{ tr('appsNew.optionalProfiles') }} {{ catalogOptionalDiagnostics[0]?.message }}
              </UiBanner>
            </div>

            <section
              v-if="!catalogStack && selectedCatalogTemplate.recipe?.ports.length"
              class="csf-sub"
              data-catalog-ports
            >
              <div class="ch-h"
                ><span class="t">{{ tr('appsNew.ports') }}</span></div
              >
              <div class="nc-kv">
                <div v-for="port in selectedCatalogTemplate.recipe.ports" :key="port.name">
                  <span class="mono">{{ port.name }}</span>
                  <span class="muted mono"
                    >{{ port.containerPort }} · {{ port.protocol ?? 'http' }}</span
                  >
                </div>
              </div>
              <p
                v-if="selectedCatalogTemplate.recipe.ports.some((port) => port.protocol === 'tcp')"
                class="csf-hint"
              >
                {{ tr('appsNew.tcpPortsHint') }}
              </p>
            </section>

            <template v-if="!selectedCatalogTemplate.available || !catalogGroups.length">
              <h3 style="margin: 14px 0 6px; font-size: 14px">{{
                tr('appsNew.whyCannotCreate')
              }}</h3>
              <ul class="nc-cat-reasons" data-catalog-reasons>
                <li
                  v-for="reason in (
                    selectedCatalogTemplate.diagnostics ?? selectedCatalogTemplate.reasons
                  ).slice(0, 8)"
                  :key="`${reason.code}:${reason.service ?? ''}:${reason.directive ?? ''}`"
                >
                  <span class="mono">{{ reason.code }}</span> — {{ reason.message }}
                  <span v-if="reason.service" class="muted">{{
                    tr('appsNew.serviceLabel', { service: reason.service })
                  }}</span>
                  <span v-if="reason.optional" class="muted">{{
                    tr('appsNew.optionalProfileOnly')
                  }}</span>
                </li>
              </ul>
            </template>

            <template v-else>
              <div class="csf-row csf-row-top" style="margin-top: 14px">
                <label class="csf-f"
                  ><span class="csf-l">{{ tr('common.name') }}</span>
                  <input
                    v-model="ddraft.name"
                    class="inp mono"
                    :placeholder="selectedCatalogTemplate.id"
                    :aria-label="tr('appsNew.catalogAppNameAria')"
                    spellcheck="false"
                    data-validate="catalog-name"
                    :aria-invalid="!!shown(dnsNameError(ddraft.name), 'catalog-name')"
                    :aria-describedby="
                      shown(dnsNameError(ddraft.name), 'catalog-name') ? 'app-catalog-name-error' : undefined
                    "
                  />
                  <span
                    v-if="shown(dnsNameError(ddraft.name), 'catalog-name')"
                    id="app-catalog-name-error"
                    class="csf-error"
                    role="alert"
                    >{{ shown(dnsNameError(ddraft.name), 'catalog-name') }}</span
                  >
                  <span v-if="catalogStack" class="csf-hint" data-catalog-container-names>{{
                    tr('apps.catalog.stack.containerNames', {
                      count: catalogContainerNameList.length,
                      names: catalogContainerNameList.join(', '),
                    })
                  }}</span>
                  <span v-else class="csf-hint">
                    <I18nText
                      keypath="appsNew.internalConnectNoPortHint"
                      :params="{ address: `${ddraft.name || selectedCatalogTemplate.id}.internal` }"
                    >
                      <template #address
                        ><span class="mono"
                          >{{ ddraft.name || selectedCatalogTemplate.id }}.internal</span
                        ></template
                      >
                    </I18nText>
                  </span>
                </label>
                <label class="csf-f" style="max-width: 190px"
                  ><span class="csf-l">{{ tr('appsNew.instance') }}</span>
                  <UiSelect
                    v-model="ddraft.instancePreset"
                    :aria-label="tr('appsNew.catalogInstanceAria')"
                  >
                    <option value="template">{{ tr('appsNew.templateDefault') }}</option>
                    <option v-for="preset in INSTANCE_PRESETS" :key="preset.id" :value="preset.id"
                      >{{ preset.label }} · {{
                        formatBytes(preset.instance.memoryMib * 1024 * 1024)
                      }}</option
                    >
                  </UiSelect>
                  <span v-if="catalogStack" class="csf-hint" data-catalog-instance-hint>{{
                    tr('apps.catalog.stack.instanceHint')
                  }}</span>
                </label>
              </div>

              <section class="csf-sub" data-catalog-domains>
                <div class="ch-h"
                  ><span class="t">{{ tr('apps.domains') }}</span></div
                >
                <template v-if="catalogHasDomains">
                  <UiSelect
                    v-model="ddraft.domainMode"
                    :aria-label="tr('appsNew.catalogDomainModeAria')"
                  >
                    <option value="auto">{{ tr('appsNew.automaticManagedHostnames') }}</option>
                    <option value="custom">{{ tr('appsNew.customHostnames') }}</option>
                    <option value="internal">{{ tr('appsNew.noneInternalOnly') }}</option>
                  </UiSelect>
                  <p v-if="ddraft.domainMode === 'auto'" class="csf-hint">
                    {{ tr('appsNew.catalogAutoDomainHint') }}
                  </p>
                  <p v-else-if="ddraft.domainMode === 'internal'" class="csf-hint">
                    <I18nText
                      keypath="appsNew.catalogInternalDomainHint"
                      :params="{ address: `${ddraft.name || selectedCatalogTemplate.id}.internal` }"
                    >
                      <template #address
                        ><span class="mono"
                          >{{ ddraft.name || selectedCatalogTemplate.id }}.internal</span
                        ></template
                      >
                    </I18nText>
                  </p>
                  <div v-else-if="!catalogStack" class="csf-sub">
                    <div
                      v-for="request in catalogGroups[0]?.domainRequests ?? []"
                      :key="request.draftKey"
                      class="csf-row"
                      :data-catalog-domain="request.portName"
                    >
                      <label class="csf-f"
                        ><span class="csf-l">{{
                          tr('appsNew.hostnameFor', { port: request.portName })
                        }}</span>
                        <input
                          v-model="ddraft.domains[request.draftKey]"
                          class="inp mono"
                          placeholder="app.example.com"
                          :aria-label="tr('appsNew.hostnameForAria', { port: request.portName })"
                          spellcheck="false"
                          :data-validate="`catalog-domain-${catalogDomId(request.draftKey)}`"
                          :aria-invalid="!!shown(catalogDomainError(request.draftKey), `catalog-domain-${catalogDomId(request.draftKey)}`)"
                          :aria-describedby="
                            shown(catalogDomainError(request.draftKey), `catalog-domain-${catalogDomId(request.draftKey)}`)
                              ? `catalog-domain-${catalogDomId(request.draftKey)}-error`
                              : undefined
                          "
                        />
                        <span
                          v-if="shown(catalogDomainError(request.draftKey), `catalog-domain-${catalogDomId(request.draftKey)}`)"
                          :id="`catalog-domain-${catalogDomId(request.draftKey)}-error`"
                          class="csf-error"
                          role="alert"
                          >{{ shown(catalogDomainError(request.draftKey), `catalog-domain-${catalogDomId(request.draftKey)}`) }}</span
                        >
                        <span class="csf-hint">{{
                          tr('appsNew.routesToPort', {
                            port:
                              catalogGroups[0]?.portsByName.get(request.portName)?.containerPort ??
                              '—',
                          })
                        }}</span>
                      </label>
                    </div>
                  </div>
                </template>
                <p v-else class="csf-hint">{{ tr('appsNew.noPublicHttpDomain') }}</p>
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
                      <UiBadge v-if="group.primary" tone="info">{{
                        tr('apps.catalog.stack.primary')
                      }}</UiBadge>
                      <span v-if="group.dependsOn.length" class="muted" style="font-size: 12px">{{
                        tr('apps.catalog.stack.dependsOn', { services: group.dependsOn.join(', ') })
                      }}</span>
                    </span>
                  </div>
                  <div class="nc-kv">
                    <div
                      ><span class="muted">{{ tr('apps.image') }}</span
                      ><span class="mono" style="word-break: break-all">{{
                        group.recipe.image
                      }}</span></div
                    >
                    <div v-for="port in group.recipe.ports" :key="port.name">
                      <span class="mono">{{ port.name }}</span>
                      <span class="muted mono"
                        >{{ port.containerPort }} · {{ port.protocol ?? 'http' }}</span
                      >
                    </div>
                  </div>
                  <div v-if="ddraft.domainMode === 'custom'">
                    <div
                      v-for="request in group.domainRequests"
                      :key="request.draftKey"
                      class="csf-row"
                      :data-catalog-domain="request.draftKey"
                    >
                      <label class="csf-f"
                        ><span class="csf-l">{{
                          tr('appsNew.hostnameFor', { port: request.portName })
                        }}</span>
                        <input
                          v-model="ddraft.domains[request.draftKey]"
                          class="inp mono"
                          placeholder="app.example.com"
                          :aria-label="
                            tr('appsNew.hostnameForServiceAria', {
                              service: group.key,
                              port: request.portName,
                            })
                          "
                          spellcheck="false"
                          :data-validate="`catalog-domain-${catalogDomId(request.draftKey)}`"
                          :aria-invalid="!!shown(catalogDomainError(request.draftKey), `catalog-domain-${catalogDomId(request.draftKey)}`)"
                          :aria-describedby="
                            shown(catalogDomainError(request.draftKey), `catalog-domain-${catalogDomId(request.draftKey)}`)
                              ? `catalog-domain-${catalogDomId(request.draftKey)}-error`
                              : undefined
                          "
                        />
                        <span
                          v-if="shown(catalogDomainError(request.draftKey), `catalog-domain-${catalogDomId(request.draftKey)}`)"
                          :id="`catalog-domain-${catalogDomId(request.draftKey)}-error`"
                          class="csf-error"
                          role="alert"
                          >{{ shown(catalogDomainError(request.draftKey), `catalog-domain-${catalogDomId(request.draftKey)}`) }}</span
                        >
                        <span class="csf-hint">{{
                          tr('appsNew.routesToPort', {
                            port: group.portsByName.get(request.portName)?.containerPort ?? '—',
                          })
                        }}</span>
                      </label>
                    </div>
                  </div>
                </template>

                <section v-if="group.recipe.volumes.length" class="csf-sub" data-catalog-volumes>
                  <div class="ch-h"
                    ><span class="t">{{ tr('appsNew.volumes') }}</span></div
                  >
                  <div
                    v-for="volume in group.recipe.volumes"
                    :key="volume.name"
                    class="csf-row"
                    :data-catalog-volume="volume.name"
                  >
                    <div class="csf-f"
                      ><span class="csf-l">{{ volume.name }}</span
                      ><span class="muted mono" style="font-size: 12.5px"
                        >{{ volume.mountPath
                        }}<template v-if="volume.readOnly">
                          · {{ tr('appsNew.readOnly') }}</template
                        ></span
                      ></div
                    >
                    <label class="csf-f" style="max-width: 130px"
                      ><span class="csf-l">{{ tr('appsNew.sizeGb') }}</span>
                      <input
                        v-model.number="group.sizes[volume.name]"
                        class="inp mono"
                        type="number"
                        min="1"
                        max="100"
                        :aria-label="tr('appsNew.catalogVolumeSizeAria', { name: volume.name })"
                        :data-validate="`catalog-volume-${catalogDomId(group.key, volume.name)}`"
                        :aria-invalid="!!shown(catalogVolumeError(group, volume.name), `catalog-volume-${catalogDomId(group.key, volume.name)}`)"
                        :aria-describedby="
                          shown(catalogVolumeError(group, volume.name), `catalog-volume-${catalogDomId(group.key, volume.name)}`)
                            ? `catalog-volume-${catalogDomId(group.key, volume.name)}-error`
                            : undefined
                        "
                      />
                      <span
                        v-if="shown(catalogVolumeError(group, volume.name), `catalog-volume-${catalogDomId(group.key, volume.name)}`)"
                        :id="`catalog-volume-${catalogDomId(group.key, volume.name)}-error`"
                        class="csf-error"
                        role="alert"
                        >{{ shown(catalogVolumeError(group, volume.name), `catalog-volume-${catalogDomId(group.key, volume.name)}`) }}</span
                      >
                    </label>
                  </div>
                </section>

                <section class="csf-sub" data-catalog-settings>
                  <div class="ch-h"
                    ><span class="t">{{ tr('appsNew.settings') }}</span
                    ><span class="muted" style="font-size: 12px">{{
                      tr('appsNew.settingsBlankHint')
                    }}</span></div
                  >
                  <p v-if="!group.visibleSettings.length" class="csf-hint">{{
                    tr('appsNew.noEditableSettings')
                  }}</p>
                  <div
                    v-for="setting in group.visibleSettings"
                    :key="setting.key"
                    class="csf-row csf-row-top"
                    :data-catalog-setting="setting.key"
                  >
                    <label class="csf-f">
                      <span
                        class="csf-l"
                        style="display: flex; flex-wrap: wrap; gap: 6px; align-items: center"
                      >
                        <span class="mono" style="min-width: 0; overflow-wrap: anywhere">{{
                          setting.key
                        }}</span>
                        <UiBadge v-if="setting.sensitive" tone="warn">{{
                          tr('appsNew.secretBadge')
                        }}</UiBadge>
                        <UiBadge v-if="setting.generated" tone="info">{{
                          tr('appsNew.generatedBadge')
                        }}</UiBadge>
                        <UiBadge v-if="!setting.editable" tone="neu">{{
                          tr('appsNew.automaticBadge')
                        }}</UiBadge>
                        <UiBadge
                          v-if="setting.inputPlaceholder"
                          :tone="setting.required ? 'warn' : 'neu'"
                          >{{
                            setting.required
                              ? tr('appsNew.requiredBadge')
                              : tr('appsNew.blankDefaultBadge')
                          }}</UiBadge
                        >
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
                        :aria-label="tr('appsNew.settingAria', { key: setting.key })"
                        :data-validate="`catalog-setting-${catalogDomId(group.key, setting.key)}`"
                        :aria-invalid="!!shown(catalogSettingError(group, setting.key), `catalog-setting-${catalogDomId(group.key, setting.key)}`)"
                        :aria-describedby="
                          shown(catalogSettingError(group, setting.key), `catalog-setting-${catalogDomId(group.key, setting.key)}`)
                            ? `catalog-setting-${catalogDomId(group.key, setting.key)}-error`
                            : undefined
                        "
                      />
                      <span
                        v-if="shown(catalogSettingError(group, setting.key), `catalog-setting-${catalogDomId(group.key, setting.key)}`)"
                        :id="`catalog-setting-${catalogDomId(group.key, setting.key)}-error`"
                        class="csf-error"
                        role="alert"
                        >{{ shown(catalogSettingError(group, setting.key), `catalog-setting-${catalogDomId(group.key, setting.key)}`) }}</span
                      >
                    </label>
                  </div>
                  <div v-if="group.advancedSettings.length">
                    <UiButton
                      variant="secondary"
                      size="sm"
                      type="button"
                      @click="catalogShowAdvanced = !catalogShowAdvanced"
                    >
                      {{
                        tr(catalogShowAdvanced ? 'appsNew.hideAdvanced' : 'appsNew.showAdvanced', {
                          count: group.advancedSettings.length,
                        })
                      }}
                    </UiButton>
                  </div>
                </section>
              </section>
            </template>
          </template>
        </section>
      </template>

      <template v-else-if="mode === 'custom'">
        <ContainerSpecForm
          v-model="draft"
          :volume-count="draft.volumes.length"
          :team-id="team"
          :show-errors="submitted"
        />

        <section class="card csf-sec">
          <div class="ch-h"
            ><span class="t">{{ tr('apps.domains') }}</span></div
          >
          <UiSelect v-model="draft.domainMode" :aria-label="tr('appsNew.domainModeAria')">
            <option value="auto">{{ tr('appsNew.automaticSubdomain') }}</option>
            <option value="custom">{{ tr('appsNew.customDomains') }}</option>
            <option value="none">{{ tr('appsNew.noneInternalOnly') }}</option>
          </UiSelect>
          <p v-if="draft.domainMode === 'auto'" class="csf-hint">
            <I18nText keypath="appsNew.servedAtFirstPort" :params="{ hostname: domainPreview }">
              <template #hostname
                ><span class="mono" data-domain-preview>{{ domainPreview }}</span></template
              >
            </I18nText>
          </p>
          <p v-else-if="draft.domainMode === 'none'" class="csf-hint">
            <I18nText
              keypath="appsNew.internalOnlyCustomHint"
              :params="{ label: tr('apps.internal') }"
            >
              <template #label
                ><b>{{ tr('apps.internal') }}</b></template
              >
            </I18nText>
          </p>
          <template v-else>
            <p v-if="submitted && !draft.domains.length" class="csf-error" role="alert">
              {{ tr('appsNew.addDomainOrPick') }}
            </p>
            <div v-for="(d, i) in draft.domains" :key="rowKey(d)" class="csf-row">
              <label class="csf-f"
                >{{ tr('appsNew.hostname')
                }}<input
                  v-model="d.hostname"
                  class="inp mono"
                  placeholder="api.example.com"
                  :aria-label="tr('appsNew.domainAria', { index: i + 1 })"
                  :data-validate="`custom-domain-${rowKey(d)}`"
                  :aria-invalid="!!shown(customDomainError(i), `custom-domain-${rowKey(d)}`)"
                  :aria-describedby="
                    shown(customDomainError(i), `custom-domain-${rowKey(d)}`) ? `custom-domain-${rowKey(d)}-error` : undefined
                  "
                />
                <span
                  v-if="shown(customDomainError(i), `custom-domain-${rowKey(d)}`)"
                  :id="`custom-domain-${rowKey(d)}-error`"
                  class="csf-error"
                  role="alert"
                  >{{ shown(customDomainError(i), `custom-domain-${rowKey(d)}`) }}</span
                >
              </label>
              <label class="csf-f"
                >{{ tr('appsNew.port') }}
                <UiSelect
                  v-model="d.portName"
                  :aria-label="tr('appsNew.domainPortAria', { index: i + 1 })"
                  :data-validate="`custom-domain-${rowKey(d)}-port`"
                  :aria-invalid="!!shown(customDomainPortError(i), `custom-domain-${rowKey(d)}-port`)"
                  :aria-describedby="
                    shown(customDomainPortError(i), `custom-domain-${rowKey(d)}-port`) ? `custom-domain-${rowKey(d)}-port-error` : undefined
                  "
                >
                  <option v-for="p in draft.ports" :key="p.name" :value="p.name">{{
                    p.name
                  }}</option>
                </UiSelect>
                <span
                  v-if="shown(customDomainPortError(i), `custom-domain-${rowKey(d)}-port`)"
                  :id="`custom-domain-${rowKey(d)}-port-error`"
                  class="csf-error"
                  role="alert"
                  >{{ shown(customDomainPortError(i), `custom-domain-${rowKey(d)}-port`) }}</span
                >
              </label>
              <UiButton
                variant="secondary"
                size="sm"
                type="button"
                @click="draft.domains.splice(i, 1)"
                >{{ tr('appsNew.remove') }}</UiButton
              >
            </div>
            <div
              ><UiButton variant="secondary" size="sm" type="button" @click="addDomain"
                ><UiIcon name="plus" :size="12" />{{ tr('appsNew.addDomain') }}</UiButton
              ></div
            >
          </template>
        </section>

        <section class="card csf-sec">
          <div class="ch-h"
            ><span class="t">{{ tr('appsNew.envTitle') }}</span></div
          >
          <p v-if="!draft.env.length" class="csf-hint">
            <I18nText keypath="appsNew.envEmpty" :params="{ path: '/run/secrets' }">
              <template #path><span class="mono">/run/secrets</span></template>
            </I18nText>
          </p>
          <div
            v-for="(e, i) in draft.env"
            :key="rowKey(e)"
            class="csf-row"
            :data-env-row="e.secret ? 'secret' : 'var'"
          >
            <label class="csf-f"
              >{{ e.secret ? tr('appsNew.secret') : tr('appsNew.variable')
              }}<input
                v-model="e.name"
                class="inp mono"
                placeholder="KEY"
                :aria-label="envNameAria(e.secret, i + 1)"
                :data-validate="`env-${rowKey(e)}-name`"
                :aria-invalid="!!shown(envNameError(i), `env-${rowKey(e)}-name`)"
                :aria-describedby="shown(envNameError(i), `env-${rowKey(e)}-name`) ? `env-${rowKey(e)}-name-error` : undefined"
              />
              <span
                v-if="shown(envNameError(i), `env-${rowKey(e)}-name`)"
                :id="`env-${rowKey(e)}-name-error`"
                class="csf-error"
                role="alert"
                >{{ shown(envNameError(i), `env-${rowKey(e)}-name`) }}</span
              >
            </label>
            <label class="csf-f"
              >{{ tr('appsNew.value')
              }}<input
                v-model="e.value"
                class="inp mono"
                :type="e.secret ? 'password' : 'text'"
                autocomplete="off"
                :aria-label="envValueAria(e.secret, i + 1)"
                :data-validate="`env-${rowKey(e)}-value`"
                :aria-invalid="!!shown(envValueError(i), `env-${rowKey(e)}-value`)"
                :aria-describedby="shown(envValueError(i), `env-${rowKey(e)}-value`) ? `env-${rowKey(e)}-value-error` : undefined"
              />
              <span
                v-if="shown(envValueError(i), `env-${rowKey(e)}-value`)"
                :id="`env-${rowKey(e)}-value-error`"
                class="csf-error"
                role="alert"
                >{{ shown(envValueError(i), `env-${rowKey(e)}-value`) }}</span
              >
            </label>
            <label v-if="e.secret" class="csf-check" style="padding-bottom: 8px"
              ><input
                v-model="e.asFile"
                type="checkbox"
                :aria-label="
                  tr('appsNew.mountAsFileAria', { name: e.name || tr('appsNew.secretBadge') })
                "
              />
              {{ tr('appsNew.asFile') }}</label
            >
            <UiButton variant="secondary" size="sm" type="button" @click="draft.env.splice(i, 1)">{{
              tr('appsNew.remove')
            }}</UiButton>
          </div>
          <div style="display: flex; gap: 8px">
            <UiButton variant="secondary" size="sm" type="button" @click="addEnv(false)"
              ><UiIcon name="plus" :size="12" />{{ tr('appsNew.addVariable') }}</UiButton
            >
            <UiButton variant="secondary" size="sm" type="button" @click="addEnv(true)"
              ><UiIcon name="lock" :size="12" />{{ tr('appsNew.addSecret') }}</UiButton
            >
          </div>
        </section>

        <section class="card csf-sec">
          <div class="ch-h"
            ><span class="t">{{ tr('appsNew.volumes') }}</span
            ><span class="muted" style="font-size: 12px">{{
              tr('appsNew.volumesRetainedHint')
            }}</span></div
          >
          <div v-for="(v, i) in draft.volumes" :key="rowKey(v)" class="csf-row" data-volume-row>
            <label class="csf-f"
              >{{ tr('common.name')
              }}<input
                v-model="v.name"
                class="inp mono"
                :aria-label="tr('appsNew.volumeNameAria', { index: i + 1 })"
                :data-validate="`volume-${rowKey(v)}-name`"
                :aria-invalid="!!shown(volumeNameError(i), `volume-${rowKey(v)}-name`)"
                :aria-describedby="shown(volumeNameError(i), `volume-${rowKey(v)}-name`) ? `volume-${rowKey(v)}-name-error` : undefined"
              />
              <span
                v-if="shown(volumeNameError(i), `volume-${rowKey(v)}-name`)"
                :id="`volume-${rowKey(v)}-name-error`"
                class="csf-error"
                role="alert"
                >{{ shown(volumeNameError(i), `volume-${rowKey(v)}-name`) }}</span
              >
            </label>
            <label class="csf-f"
              >{{ tr('appsNew.mountPath')
              }}<input
                v-model="v.mountPath"
                class="inp mono"
                :aria-label="tr('appsNew.volumeMountPathAria', { index: i + 1 })"
                :data-validate="`volume-${rowKey(v)}-mount`"
                :aria-invalid="!!shown(volumeMountError(i), `volume-${rowKey(v)}-mount`)"
                :aria-describedby="
                  shown(volumeMountError(i), `volume-${rowKey(v)}-mount`) ? `volume-${rowKey(v)}-mount-error` : undefined
                "
              />
              <span
                v-if="shown(volumeMountError(i), `volume-${rowKey(v)}-mount`)"
                :id="`volume-${rowKey(v)}-mount-error`"
                class="csf-error"
                role="alert"
                >{{ shown(volumeMountError(i), `volume-${rowKey(v)}-mount`) }}</span
              >
            </label>
            <label class="csf-f" style="max-width: 110px"
              >{{ tr('appsNew.sizeGb')
              }}<input
                v-model.number="v.sizeGb"
                class="inp mono"
                type="number"
                min="1"
                :aria-label="tr('appsNew.volumeSizeIndexAria', { index: i + 1 })"
                :data-validate="`volume-${rowKey(v)}-size`"
                :aria-invalid="!!shown(volumeSizeError(i), `volume-${rowKey(v)}-size`)"
                :aria-describedby="shown(volumeSizeError(i), `volume-${rowKey(v)}-size`) ? `volume-${rowKey(v)}-size-error` : undefined"
              />
              <span
                v-if="shown(volumeSizeError(i), `volume-${rowKey(v)}-size`)"
                :id="`volume-${rowKey(v)}-size-error`"
                class="csf-error"
                role="alert"
                >{{ shown(volumeSizeError(i), `volume-${rowKey(v)}-size`) }}</span
              >
            </label>
            <label class="csf-check" style="padding-bottom: 8px"
              ><input
                v-model="v.readOnly"
                type="checkbox"
                :aria-label="tr('appsNew.volumeReadOnlyAria', { index: i + 1 })"
              />
              {{ tr('appsNew.readOnly') }}</label
            >
            <UiButton
              variant="secondary"
              size="sm"
              type="button"
              @click="draft.volumes.splice(i, 1)"
              >{{ tr('appsNew.remove') }}</UiButton
            >
          </div>
          <div
            ><UiButton variant="secondary" size="sm" type="button" @click="addVolume"
              ><UiIcon name="plus" :size="12" />{{ tr('appsNew.addVolume') }}</UiButton
            ></div
          >
        </section>
      </template>

      <ul v-if="submitted && activeErrors.length" role="alert" class="nc-errs">
        <li v-for="e in activeErrors" :key="e">{{ e }}</li>
      </ul>
      <p v-if="serverError" role="alert" style="color: var(--err); font-size: 13px; margin: 0">{{
        serverError
      }}</p>
      <div style="display: flex; gap: 8px; justify-content: flex-end; align-items: center">
        <span v-if="!activeCell || !team" id="app-create-disabled-reason" class="muted" role="status">{{
          scopeResolving ? tr('appsNew.resolvingCellTeam') : tr('appsNew.selectCellTeamFirst')
        }}</span>
        <UiButton
          variant="secondary"
          type="button"
          :to="APPS_PAGE"
          :disabled="action.pending.value"
          >{{ tr('common.cancel') }}</UiButton
        >
        <UiButton
          variant="primary"
          type="submit"
          :disabled="action.pending.value || !activeCell || !team"
          :aria-describedby="!activeCell || !team ? 'app-create-disabled-reason' : undefined"
          >{{ action.pending.value ? tr('common.creating') : tr('appsNew.createApp') }}</UiButton
        >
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
            variant="danger"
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
.nc-secrets {
  display: grid;
  gap: 8px;
  font-size: 13px;
  overflow-wrap: anywhere;
}
.nc-secret {
  display: grid;
  grid-template-columns: minmax(0, 1fr) auto;
  align-items: center;
  gap: 2px 12px;
}
.nc-secret > :first-child {
  grid-column: 1 / -1;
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
.nc-upload-top {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px;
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
