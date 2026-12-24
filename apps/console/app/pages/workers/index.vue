<script setup lang="ts">
import { formatDate, formatSampleInterval, formatTime } from '~/utils/format'
import OperatorSetup from '~/components/OperatorSetup.vue'
import { nextTick } from 'vue'
import type { OfFeatureId } from 'openflare-control/features'
import type { GitSource, GitInstallationInfo, GitBuildVariable } from '~/composables/useConsoleApi'
import { useI18n } from '~/composables/useI18n'
import { useDirtyGuard } from '~/composables/useDirtyGuard'
import { missingTemplateCapabilities } from '~/utils/workerTemplates'
import { OPERATOR_DOCS } from '~/utils/operatorDocs'
import { randomUuid } from '~/utils/randomUuid'
import { getSessionKey, removeSessionKey, setSessionKey } from '~/utils/sessionKey'
import { statusLabel } from '~/utils/statusLabel'
import { versionNameLabel } from '~/utils/versionLabel'
import { workerPath, WORKER_NAME_RE } from "~/utils/workerPath"
import { projectConsolePath } from '~/utils/projectConsolePath'
definePageMeta({
  nav: 'Workers',
  crumbs: () => [{ label: 'workers' }],
})

const { t, plural, locale } = useI18n()
const overlays = useOverlays(['create', 'createTeam', 'confirmDelete'] as const)
const { activeCell, cells, pending: cellsPending, resolving: cellResolving } = useCellSelection()
const {
  activeTeam,
  teams,
  teamId: selectedTeamId,
  pending: teamsPending,
  error: teamsError,
  loaded: teamsLoaded,
  resolving: teamResolving,
  refresh: refreshTeams,
} = useTeamSelection()
/** Placement lifecycle hint for the create dialog: the plane is the
 *  enforcement point (409 OF_CELL_DRAINING), this is only the early,
 *  honest version of that same answer. */
const activeCellDraining = computed(
  () => cells.value.find((c) => c.cellId === activeCell.value)?.status === 'DRAINING'
)
/** Work visible on the other cells when the active cell is empty, so the
 *  empty state does not imply the whole install has no workers. */
const otherCellsWorkerCount = computed(() => {
  if (!activeCell.value) return 0
  return cells.value.reduce(
    (total, cell) =>
      cell.cellId === activeCell.value ? total : total + Math.max(0, cell.workerCount ?? 0),
    0
  )
})
const action = useAction()
const teamAction = useAction()
const { copy } = useCopy()
const noTeams = computed(
  () => teamsLoaded.value && teams.value.length === 0 && !teamsPending.value && !teamsError.value
)

const { data, pending, error, refresh } = useLazyAsyncData(
  () => `workers:${activeCell.value}:${activeTeam.value}`,
  () => {
    if (!activeCell.value || !activeTeam.value) return Promise.resolve(null)
    const query = new URLSearchParams({ teamId: activeTeam.value })
    return consoleApi<{ workers: WorkerInfo[] }>(
      `/api/v1/cells/${encodeURIComponent(activeCell.value)}/workers?${query}`
    )
  },
  { watch: [activeCell, activeTeam] }
)
const workers = computed(() => data.value?.workers ?? [])

const { data: metrics, pending: metricsPending, error: metricsError, refresh: refreshMetrics } = useLazyAsyncData(
  () => `metrics:${activeCell.value}:${activeTeam.value}`,
  () => {
    if (!activeCell.value || !activeTeam.value) return Promise.resolve(null)
    const query = new URLSearchParams({ teamId: activeTeam.value })
    return consoleApi<MetricsInfo>(
      `/api/v1/cells/${encodeURIComponent(activeCell.value)}/metrics?${query}`
    )
  },
  { watch: [activeCell, activeTeam] }
)
const errorRate = computed(() => {
  const r = metrics.value?.requests ?? 0
  return r === 0 ? null : ((metrics.value?.errors ?? 0) / r) * 100
})
const activeTeamName = computed(
  () => teams.value.find((team) => team.teamId === activeTeam.value)?.name ?? activeTeam.value
)
const activeVersionName = (w: WorkerInfo) =>
  versionNameLabel(
    { versionId: w.activeVersionId ?? '', createdAt: w.deployedAt, isActive: true },
    t,
    locale.value
  )
const workerMetrics = computed<Record<string, WorkerMetricsInfo>>(() =>
  Object.fromEntries((metrics.value?.workers ?? []).map((w) => [w.workerId, w]))
)
const listLoading = computed(
  () =>
    (pending.value && !data.value) ||
    Boolean(cellResolving?.value) ||
    Boolean(teamResolving?.value)
)
const metricsLoading = computed(
  () => !metricsError.value && !metrics.value && (listLoading.value || metricsPending.value)
)
const metricsUnavailable = computed(() => Boolean(metricsError.value))
/** Freshness label for the runtime-source header values: they trail real
 *  time by one report interval, so a zero reads as "as of <sample>" rather
 *  than current traffic. */
const metricsFreshness = computed(() => {
  const m = metrics.value
  if (!m?.sampledAt) return null
  const time = formatTime(m.sampledAt)
  return m.sampleIntervalMs
    ? t('workers.foot.asOfEvery', { time, interval: formatSampleInterval(m.sampleIntervalMs) })
    : t('workers.foot.asOf', { time })
})
async function refreshWorkersPage() {
  await Promise.all([refresh(), refreshMetrics()])
}
const workerStatus = (status: string) => statusLabel('worker', status)

/* ---------- real search / status filter / sort / pagination ---------- */
const query = ref('')
const statusFilter = ref<'ALL' | 'ACTIVE' | 'FAILED' | 'OTHER'>('ALL')
const sortKey = ref<'deployed' | 'name' | 'requests' | 'errors' | 'p99'>('deployed')
const page = ref(0)
const pageSize = 20

const filtered = computed(() => {
  const q = query.value.trim().toLowerCase()
  let list = workers.value
  if (statusFilter.value !== 'ALL') {
    list = list.filter((w) =>
      statusFilter.value === 'OTHER'
        ? w.status !== 'ACTIVE' && w.status !== 'FAILED'
        : w.status === statusFilter.value
    )
  }
  if (q) {
    list = list.filter(
      (w) => w.name.toLowerCase().includes(q) || w.workerId.toLowerCase().includes(q)
    )
  }
  const sorted = [...list]
  const metric = (w: WorkerInfo) => workerMetrics.value[w.workerId]
  if (sortKey.value === 'deployed') {
    // Most recent deployment first; never-deployed workers last, ties by name.
    const at = (w: WorkerInfo) => (w.deployedAt ? Date.parse(w.deployedAt) || 0 : 0)
    sorted.sort((a, b) => at(b) - at(a) || a.name.localeCompare(b.name))
  }
  if (sortKey.value === 'name') sorted.sort((a, b) => a.name.localeCompare(b.name))
  if (sortKey.value === 'requests')
    sorted.sort((a, b) => (metric(b)?.requests ?? -1) - (metric(a)?.requests ?? -1))
  if (sortKey.value === 'errors')
    sorted.sort((a, b) => (metric(b)?.errors ?? -1) - (metric(a)?.errors ?? -1))
  if (sortKey.value === 'p99')
    sorted.sort(
      (a, b) => (metric(b)?.latency.p99 ?? -1) - (metric(a)?.latency.p99 ?? -1)
    )
  return sorted
})
const pageCount = computed(() => Math.max(1, Math.ceil(filtered.value.length / pageSize)))
const pageRows = computed(() =>
  filtered.value.slice(page.value * pageSize, (page.value + 1) * pageSize)
)
watch([query, statusFilter, sortKey], () => {
  page.value = 0
})
watch([activeCell, activeTeam], () => {
  page.value = 0
})
const statusCounts = computed(() => {
  const c = { ALL: workers.value.length, ACTIVE: 0, FAILED: 0, OTHER: 0 }
  for (const w of workers.value) {
    if (w.status === 'ACTIVE') c.ACTIVE++
    else if (w.status === 'FAILED') c.FAILED++
    else c.OTHER++
  }
  return c
})
const sortLabels = computed<Record<typeof sortKey.value, string>>(() => ({
  deployed: t('workers.sort.deployed'),
  name: t('workers.sort.name'),
  requests: t('workers.sort.requests'),
  errors: t('workers.sort.errors'),
  p99: t('workers.sort.p99'),
}))

/* ---------- templates: real, working worker sources ---------- */
interface WorkerTemplate {
  key: string
  titleKey: string
  blurbKey: string
  /** Worker-name length cap when the template derives a resource name
   *  from the Worker name (the plane enforces the same limit). */
  maxNameLength?: number
  /** Cell capabilities the template's first version needs. Mirrors
   * templateRequiredCapabilities in the plane, which refuses the create. */
  requires?: string[]
  /** Optional installation feature that must be on for this template. */
  feature?: OfFeatureId
  /** Hide the card while the active cell does not satisfy `requires`; most
   *  templates stay visible but disabled with the missing capabilities named. */
  hideUnlessRequirementsMet?: boolean
}
const allTemplates: WorkerTemplate[] = [
  {
    key: 'hello',
    titleKey: 'workers.template.hello.title',
    blurbKey: 'workers.template.hello.blurb',
  },
  {
    key: 'json-api',
    titleKey: 'workers.template.json.title',
    blurbKey: 'workers.template.json.blurb',
  },
  {
    key: 'redirect',
    titleKey: 'workers.template.redirect.title',
    blurbKey: 'workers.template.redirect.blurb',
  },
  {
    key: 'cron',
    titleKey: 'workers.template.cron.title',
    blurbKey: 'workers.template.cron.blurb',
    requires: ['cron'],
  },
  {
    key: 'durable-object',
    titleKey: 'workers.template.do.title',
    blurbKey: 'workers.template.do.blurb',
  },
  {
    key: 'container',
    titleKey: 'workers.template.container.title',
    blurbKey: 'workers.template.container.blurb',
    requires: ['containers'],
    feature: 'workerContainers',
    hideUnlessRequirementsMet: true,
  },
  {
    key: 'kv-d1',
    titleKey: 'workers.template.kvd1.title',
    blurbKey: 'workers.template.kvd1.blurb',
    maxNameLength: 60,
    requires: ['kv', 'd1'],
  },
  {
    key: 'analytics-engine',
    titleKey: 'workers.template.analytics.title',
    blurbKey: 'workers.template.analytics.blurb',
    requires: ['analyticsEngine'],
    feature: 'analytics',
  },
  {
    key: 'r2',
    titleKey: 'workers.template.r2.title',
    blurbKey: 'workers.template.r2.blurb',
    maxNameLength: 56,
    requires: ['r2'],
  },
  {
    key: 'workflow',
    titleKey: 'workers.template.workflow.title',
    blurbKey: 'workers.template.workflow.blurb',
    requires: ['workflows'],
  },
  {
    key: 'queue',
    titleKey: 'workers.template.queue.title',
    blurbKey: 'workers.template.queue.blurb',
    maxNameLength: 57,
    requires: ['d1', 'queue'],
  },
]

const features = useFeatures()
void features.resolve()

/** Capabilities the active cell lacks for a template. Unreported capabilities
 * fail closed like the plane; only the cells request still loading is exempt. */
const cellCapabilities = computed(
  () => cells.value.find((c) => c.cellId === activeCell.value)?.capabilities ?? null
)
function templateRequirementsMet(template: WorkerTemplate): boolean {
  return (template.requires ?? []).every((key) => cellCapabilities.value?.[key] === true)
}
const templates = computed(() =>
  allTemplates
    .filter((template) => !template.feature || features.on(template.feature))
    .filter(
      (template) => !template.hideUnlessRequirementsMet || templateRequirementsMet(template)
    )
    .map((template) => ({
      ...template,
      title: t(template.titleKey),
      blurb: t(template.blurbKey),
    }))
)

function templateMissing(t: WorkerTemplate): string[] {
  return missingTemplateCapabilities(t.requires, cellCapabilities.value, !cellsPending.value)
}
function templateUnavailable(template: WorkerTemplate): string | null {
  if (noTeams.value) return t('workers.teamRequired')
  return templateMissing(template).length ? t('workers.templateUnavailable') : null
}
const unavailableTemplates = computed(() =>
  noTeams.value
    ? []
    : templates.value
        .map((template) => ({ template, missing: templateMissing(template) }))
        .filter((entry) => entry.missing.length > 0)
)

const TEAM_ID_RE = /^[a-z0-9][a-z0-9-]{0,62}$/
const createTeamName = ref('')
const createTeamId = ref('')
const createTeamError = ref<string | null>(null)
const createTeamSubmitted = ref(false)
const createTeamNameError = computed(() =>
  createTeamSubmitted.value && !createTeamName.value.trim() ? t('workers.teamNameRequired') : ''
)
const createTeamIdError = computed(() =>
  createTeamSubmitted.value && !TEAM_ID_RE.test(createTeamId.value.trim())
    ? t('workers.teamIdInvalid')
    : ''
)
const createTeamDirty = computed(
  () => overlays.isOpen('createTeam') && (createTeamName.value !== '' || createTeamId.value !== '')
)
useDirtyGuard(createTeamDirty, { contextSensitive: false })

function openCreateTeam() {
  createTeamName.value = ''
  createTeamId.value = ''
  createTeamError.value = null
  createTeamSubmitted.value = false
  overlays.toggle('createTeam')
}
function closeCreateTeamDialog() {
  if (!teamAction.pending.value) overlays.close('createTeam')
}
async function submitCreateTeam() {
  createTeamError.value = null
  createTeamSubmitted.value = true
  const name = createTeamName.value.trim()
  const id = createTeamId.value.trim()
  if (!name || !TEAM_ID_RE.test(id)) {
    await nextTick()
    document
      .getElementById(!name ? 'team-create-name' : 'team-create-id')
      ?.focus()
    return
  }
  const created = await teamAction.run(() => apiCreateTeam(id, name), {
    success: t('workers.teamCreated', { name }),
  })
  if (!created) {
    createTeamError.value = teamAction.error.value ?? t('workers.teamCreateFailed')
    return
  }
  overlays.close('createTeam')
  await refreshTeams()
  selectedTeamId.value = created.team.teamId
}

/* ---------- create worker (real) ---------- */
const createName = ref('')
const createTemplate = ref<string>('hello')
const createTemplateBaseline = ref<string>('hello')
/** Switching to a cell without an opt-in feature drops its template. */
watch(templates, (list) => {
  if (createTemplate.value !== 'git' && !list.some((t) => t.key === createTemplate.value))
    createTemplate.value = 'hello'
})
const workerNameRe = WORKER_NAME_RE
const createError = ref<unknown>(null)
const createSubmitted = ref(false)
const createServerNameError = ref('')
const createNameError = computed(() =>
  createSubmitted.value && !workerNameRe.test(createName.value.trim()) ? t('workers.invalidName') : ''
)
const gitInstallations = ref<GitInstallationInfo[]>([])
const installId = ref('')
const gitSource = ref<GitSource | null>(null)
const gitDirectory = ref('.')
const gitInstallCommand = ref('')
const gitBuildCommand = ref('')
const gitBuildEnvironment = ref<GitBuildVariable[]>([])
const gitLoadError = ref<unknown>(null)
const gitLoading = ref(false)
watch(() => overlays.isOpen('create'), (open) => {
  if (!open) gitBuildEnvironment.value = []
})
async function loadInstallations() {
  gitLoadError.value = null
  gitLoading.value = true
  try {
    const { installations } = await apiGitInstallations()
    gitInstallations.value = installations.filter(i => i.status === 'ACTIVE')
    if (!gitInstallations.value.some(i => i.installationId === installId.value)) {
      installId.value = gitInstallations.value[0]?.installationId ?? ''
    }
  } catch (e) {
    gitLoadError.value = e
  } finally {
    gitLoading.value = false
  }
}
watch(createTemplate, (mode) => {
  gitSource.value = null
  if (mode === 'git') void loadInstallations()
})
function closeCreateDialog() {
  if (!action.pending.value) overlays.close('create')
}
function closeDeleteDialog() {
  if (!action.pending.value) overlays.close('confirmDelete')
}
function openCreate(templateKey?: string) {
  createName.value = ''
  gitDirectory.value = '.'
  gitBuildCommand.value = ''
  gitBuildEnvironment.value = []
  gitInstallCommand.value = ''
  gitSource.value = null
  createTemplate.value = templateKey ?? 'hello'
  createTemplateBaseline.value = createTemplate.value
  createError.value = null
  createSubmitted.value = false
  createServerNameError.value = ''
  overlays.toggle('create')
}

const createWorkerDirty = computed(
  () =>
    overlays.isOpen('create') &&
    (createName.value !== '' ||
      createTemplate.value !== createTemplateBaseline.value ||
      gitSource.value !== null ||
      gitDirectory.value !== '.' ||
      gitInstallCommand.value !== '' ||
      gitBuildCommand.value !== '' ||
      gitBuildEnvironment.value.some(
        (entry) => entry.name !== '' || entry.value !== '' || entry.secret
      ))
)
useDirtyGuard(createWorkerDirty)

async function submitCreate() {
  createError.value = null
  createServerNameError.value = ''
  createSubmitted.value = true
  const name = createName.value.trim()
  if (!workerNameRe.test(name)) {
    await nextTick()
    document.getElementById('worker-create-name')?.focus()
    return
  }
  if (!activeCell.value || !activeTeam.value) {
    createError.value = t('workers.noSelection')
    return
  }
  const tpl = templates.value.find((t) => t.key === createTemplate.value) ?? templates.value[0]!
  const unavailable = createTemplate.value === 'git' ? null : templateUnavailable(tpl)
  if (unavailable) { createError.value = unavailable; return }
  const cell = activeCell.value
  const team = activeTeam.value
  if (tpl.maxNameLength && name.length > tpl.maxNameLength) {
    createError.value = t('workers.tooLong', { max: tpl.maxNameLength, template: tpl.title })
    return
  }
  const importing = createTemplate.value === 'git'
  if (importing && !gitSource.value) {
    createError.value = t('workers.selectRepository')
    return
  }
  const source = importing ? gitSource.value : null
  const [repositoryOwner, repositoryName] = source?.repository.split('/') ?? []
  const git = source && repositoryOwner && repositoryName ? {
    repositoryOwner,
    repositoryName,
    branch: source.branch,
    commitSha: source.commitSha,
    installationId: installId.value,
    rootDirectory: gitDirectory.value.trim() || '.',
    installCommand: gitInstallCommand.value.trim() || undefined,
    buildCommand: gitBuildCommand.value.trim() || undefined,
  } : undefined
  const draftKey = JSON.stringify(['of-create', cell, team, name, git ?? tpl.key])
  const creationKey = getSessionKey(draftKey) ?? randomUuid()
  setSessionKey(draftKey, creationKey)
  const created = await action.run(
    () => apiCreateWorker(cell, team, name, creationKey, git ? {...git, buildEnvironment: gitBuildEnvironment.value} : undefined, importing ? undefined : tpl.key),
    { silent: true }
  )
  if (!created) {
    // The plane error is the honest cause — a taken name, a managed-hostname
    // conflict (OF_HOSTNAME_TAKEN) or a reserved label all land here.
    createError.value = action.errorDetail.value ?? action.error.value ?? t('workers.createFailed')
    if (['OF_WORKER_CONFLICT', 'OF_HOSTNAME_TAKEN'].includes(action.errorDetail.value?.code ?? '')) {
      createServerNameError.value = action.error.value ?? t('workers.createFailed')
      await nextTick()
      document.getElementById('worker-create-name')?.focus()
    }
    return
  }
  if (importing && created.gitDeploymentId) {
    gitBuildEnvironment.value = []
    removeSessionKey(draftKey)
    overlays.close('create')
    await navigateTo(workerPath(created.worker, '/settings'))
    return
  }
  if (importing) {
    createError.value = t('workers.planeNoBuild')
    return
  }
  if (created.worker.activeVersionId) {
    removeSessionKey(draftKey)
    overlays.close('create')
    await refresh()
    return
  }
  if (!created.worker.pendingTemplate) {
    createError.value = t('workers.templateMissing')
    return
  }
  const deployed = await finishTemplate(cell, created.worker)
  if (!deployed) {
    createError.value = action.errorDetail.value ?? action.error.value ?? t('workers.templateFailed')
    await refresh()
    return
  }
  removeSessionKey(draftKey)
  overlays.close('create')
  createName.value = ''
  await refresh()
}

const resumeError = ref<{workerId:string;error:unknown} | null>(null)
async function finishTemplate(cell:string, w:WorkerInfo) {
  const attempt = w.pendingTemplate
  if (!attempt) return
  return action.run(() => apiDeployTemplate(cell, w.teamId, w.name, attempt.attemptId),
    {success:t('worker.deployed', { name: w.name })})
}
async function resumeTemplate(w:WorkerInfo) {
  resumeError.value = null
  const deployed = await finishTemplate(activeCell.value, w)
  if (!deployed) resumeError.value = {workerId:w.workerId, error:action.errorDetail.value ?? action.error.value ?? t('workers.templateFailed')}
  await refresh()
}

/* ---------- row menu: click on "more" AND right-click anywhere on the row ---------- */
const rowMenu = reactive<{ open: boolean; x: number; y: number; worker: WorkerInfo | null }>({
  open: false,
  x: 0,
  y: 0,
  worker: null,
})
function openRowMenu(event: MouseEvent, worker: WorkerInfo) {
  event.preventDefault()
  event.stopPropagation()
  rowMenu.x = Math.min(event.clientX, window.innerWidth - 200)
  rowMenu.y = Math.min(event.clientY, window.innerHeight - 160)
  rowMenu.worker = worker
  rowMenu.open = true
}
const rowActions = computed(() => [
  { key: 'open', label: t('workers.openDetails'), icon: 'chev' },
  { key: 'copy-url', label: t('workers.copyUrl'), icon: 'copy' },
  { key: 'delete', label: t('workers.deleteWorker'), icon: 'trash', danger: true },
])
const router = useRouter()
async function pickRowAction(key: string) {
  const w = rowMenu.worker
  rowMenu.open = false
  if (!w) return
  if (key === 'open') {
    void router.push(workerPath(w))
  } else if (key === 'copy-url') {
    await copyIngress(w)
  } else if (key === 'delete') {
    deleteTarget.value = w
    overlays.toggle('confirmDelete')
  }
}

/* canonical hostname lookup for copy: hostnames live on the worker detail
 * aggregate — there is no standalone hostnames listing endpoint. */
async function copyIngress(w: WorkerInfo) {
  const detail = await action.run(
    () =>
      consoleApi<WorkerDetail>(
        `/api/v1/cells/${encodeURIComponent(activeCell.value)}/teams/${encodeURIComponent(w.teamId)}/workers/${encodeURIComponent(w.name)}`
      ),
    { silent: true }
  )
  if (detail === undefined) return
  const host = canonicalHostname(detail?.hostnames ?? [])?.hostname
  if (!host) {
    useToasts().err(t('workers.noHostname', { name: w.name }))
    return
  }
  await copy(workerUrl(host))
}

/* ---------- delete (real, confirmed) ---------- */
const deleteTarget = ref<WorkerInfo | null>(null)
async function submitDelete() {
  const w = deleteTarget.value
  if (!w) return
  const done = await action.run(
    () => apiDeleteWorker(activeCell.value, w.teamId, w.name),
    { success: t('workers.deleted', { name: w.name }) }
  )
  if (done !== undefined) {
    overlays.close('confirmDelete')
    deleteTarget.value = null
    await refresh()
  }
}

onMounted(() => {
  if (teams.value.length === 0) void refreshTeams()
})
</script>

<template><div class="wrap pg-workers" style="display: flex; flex-direction: column; gap: 20px">

    <div style="display: flex; align-items: flex-end; justify-content: space-between; gap: 16px">
      <div>
        <div class="gl" style="margin-bottom: 6px">{{ t('nav.group.compute') }}</div>
        <h1 style="margin: 0; font-size: 26px; font-weight: 600; letter-spacing: -0.03em">{{ t('workers.title') }}</h1>
        <p class="muted" style="margin: 6px 0 0; font-size: 13.5px">{{ t('workers.subtitle') }}</p>
      </div>
      <div style="display: flex; gap: 8px">
        <UiButton variant="secondary" :disabled="pending" @click="refreshWorkersPage"><UiIcon name="redo" :size="13" />{{ t('common.refresh') }}</UiButton>
        <UiButton v-if="noTeams" variant="primary" data-test="create-first-team" @click="openCreateTeam"><UiIcon name="plus" />{{ t('workers.createTeam') }}</UiButton>
        <UiButton v-else variant="primary" :disabled="!activeTeam" :title="!activeTeam ? t('workers.teamRequired') : undefined" @click="openCreate()"><UiIcon name="plus" />{{ t('workers.create') }}</UiButton>
      </div>
    </div>

    <div style="display: grid; grid-template-columns: repeat(5, minmax(0, 1fr)); gap: 12px">
      <UiMetricCard :label="t('workers.metric.workers')"><template #value><UiSkeleton v-if="listLoading" width="40px" height="22px" /><template v-else>{{ workers.length }}</template></template><UiMetricFoot>{{ activeCell || t('common.noCellSelected') }} · {{ activeTeam ? activeTeamName : t('common.noTeam') }}</UiMetricFoot></UiMetricCard>
      <UiMetricCard :label="t('workers.metric.requests')" :hint="t('workers.hint.24h')"><template #value><UiSkeleton v-if="metricsLoading" width="56px" height="22px" /><template v-else-if="metricsUnavailable">—</template><UiNum v-else :value="metrics?.requests" /></template><UiMetricFoot>{{ metricsLoading ? t('common.loading') : metricsUnavailable ? t('common.metricsUnavailable') : metrics ? metricsFreshness ? `${t('workers.foot.source', { source: metrics.source })} · ${metricsFreshness}` : t('workers.foot.source', { source: metrics.source }) : t('common.metricsUnavailable') }}</UiMetricFoot></UiMetricCard>
      <UiMetricCard :label="t('workers.metric.errorRate')" :hint="t('workers.hint.24h')"><template #value><UiSkeleton v-if="metricsLoading" width="56px" height="22px" /><template v-else>{{ metricsUnavailable || errorRate === null ? '—' : errorRate.toFixed(2) + '%' }}</template></template><UiMetricFoot>{{ metricsLoading ? t('common.loading') : metricsUnavailable ? t('common.metricsUnavailable') : plural('workers.foot.errors', metrics?.errors ?? 0, { count: formatCount(metrics?.errors) }) }}</UiMetricFoot></UiMetricCard>
      <UiMetricCard :label="t('workers.metric.latency')" :hint="t('workers.hint.24h')"><template #value><UiSkeleton v-if="metricsLoading" width="56px" height="22px" /><template v-else-if="metricsUnavailable">—</template><template v-else><UiNum :value="metrics?.latency.p50" kind="duration" /> / <UiNum :value="metrics?.latency.p99" kind="duration" /></template></template><UiMetricFoot>{{ metricsUnavailable ? t('common.metricsUnavailable') : metricsFreshness ? `${t('workers.foot.wallTime')} · ${metricsFreshness}` : t('workers.foot.wallTime') }}</UiMetricFoot></UiMetricCard>
      <UiMetricCard :label="t('workers.metric.cpu')" :hint="t('workers.hint.24h')"><template #value><UiSkeleton v-if="metricsLoading" width="56px" height="22px" /><template v-else-if="metricsUnavailable">—</template><UiNum v-else :value="metrics?.cpuMs" kind="duration" /></template><UiMetricFoot>{{ metricsUnavailable ? t('common.metricsUnavailable') : metricsFreshness ? `${t('workers.foot.teamCpu')} · ${metricsFreshness}` : t('workers.foot.teamCpu') }}</UiMetricFoot></UiMetricCard>
    </div>

    <section class="card" style="padding: 0; position: relative">
      <div style="display: flex; gap: 10px; align-items: center; padding: 12px 14px; border-bottom: 1px solid var(--b1)">
        <div class="inp" style="width: 280px; display: flex; align-items: center; gap: 8px; padding: 0 10px">
          <UiIcon name="search" />
          <input
            v-model="query"
            type="search"
            :placeholder="t('workers.filterPlaceholder')"
            :aria-label="t('workers.filterAria')"
            style="background: none; border: none; outline: none; color: inherit; font: inherit; width: 100%; padding: 7px 0"
          />
        </div>
        <UiSegmented role="group" :aria-label="t('workers.statusAria')">
          <UiSegment :pressed="statusFilter === 'ALL'" @click="statusFilter = 'ALL'">{{ t('workers.status.all') }} <span v-if="!listLoading" class="n">{{ statusCounts.ALL }}</span></UiSegment>
          <UiSegment :pressed="statusFilter === 'ACTIVE'" @click="statusFilter = 'ACTIVE'">{{ t('workers.status.active') }} <span v-if="!listLoading" class="n">{{ statusCounts.ACTIVE }}</span></UiSegment>
          <UiSegment :pressed="statusFilter === 'FAILED'" @click="statusFilter = 'FAILED'">{{ t('workers.status.errors') }} <span v-if="!listLoading" class="n">{{ statusCounts.FAILED }}</span></UiSegment>
          <UiSegment :pressed="statusFilter === 'OTHER'" @click="statusFilter = 'OTHER'">{{ t('workers.status.other') }} <span v-if="!listLoading" class="n">{{ statusCounts.OTHER }}</span></UiSegment>
        </UiSegmented>
        <div style="flex: 1"></div>
        <UiSelect v-model="sortKey" :aria-label="t('workers.sortAria')" style="min-width: 180px"><option v-for="(label, key) in sortLabels" :key="key" :value="key">{{ label }}</option></UiSelect>
      </div>
      <table class="tbl">
        <thead><tr><th>{{ t('workers.table.worker') }}</th><th>{{ t('common.status') }}</th><th>{{ t('workers.table.deployment') }}</th><th>{{ t('workers.table.bindings') }}</th><th>{{ t('workers.table.requests') }}</th><th>{{ t('workers.table.errors') }}</th><th>{{ t('workers.table.p99') }}</th><th></th></tr></thead>
        <tbody>
          <UiSkeletonRows v-if="listLoading" :cols="8" :label="t('workers.loading')" />
          <tr v-else-if="error"><td colspan="8" style="padding: 12px 14px"><UiErrorState :error="error" :retry="refreshWorkersPage" /></td></tr>
          <tr v-else-if="pageRows.length === 0">
            <td colspan="8" class="muted" style="padding: 18px">
              <div v-if="noTeams" data-test="workers-no-team" style="display: flex; flex-direction: column; gap: 8px; align-items: flex-start">
                <span style="color: var(--t1); font-weight: 600">{{ t('workers.noTeamTitle') }}</span>
                <span>{{ t('workers.noTeamBody') }}</span>
                <UiButton variant="primary" size="sm" data-test="create-first-team-empty" @click="openCreateTeam"><UiIcon name="plus" />{{ t('workers.createTeam') }}</UiButton>
              </div>
              <template v-else-if="workers.length === 0">
                {{ t('workers.emptyCell', { cell: activeCell || t('common.noCellSelected'), team: activeTeam ? activeTeamName : t('common.noTeam') }) }}
                <span v-if="otherCellsWorkerCount > 0" data-test="other-cells-hint">
                  {{ plural('workers.emptyCellOther', otherCellsWorkerCount) }}
                </span>
              </template>
              <template v-else>{{ t('workers.emptyFilter') }}</template>
            </td>
          </tr>
          <UiLinkRow
            v-for="w in pageRows"
            :key="w.workerId"
            v-else
            :to="workerPath(w)"
            @contextmenu="openRowMenu($event, w)"
          >
            <td><div class="nm"><NuxtLink :to="workerPath(w)">{{ w.name }}</NuxtLink></div><div class="sm id-line"><span class="mono">{{ w.workerId }}</span><UiCopyButton :text="w.workerId" :label="t('workers.copyWorkerId')" /></div><div class="sm"><NuxtLink v-if="w.projectName" :to="projectConsolePath(w.projectName, w.teamId, w.environmentName)">{{ w.projectName }} / {{ w.environmentName ?? '—' }}</NuxtLink><span v-else class="dim">—</span></div></td>
            <td><UiBadge :tone="workerStatus(w.status).tone" dot>{{ workerStatus(w.status).label }}</UiBadge></td>
            <td><UiButton v-if="w.pendingTemplate" size="sm" :disabled="action.pending.value" @click.stop="resumeTemplate(w)">{{ t('workers.resumeTemplate') }}</UiButton><UiErrorInline v-if="resumeError?.workerId === w.workerId" :error="resumeError.error" :retry="() => resumeTemplate(w)" /><template v-if="!w.pendingTemplate"><div v-if="w.activeVersionId" class="num">{{ activeVersionName(w) }}</div><div v-else class="muted">—</div><div v-if="w.activeVersionId" class="sm id-line"><span class="mono">{{ w.activeVersionId }}</span><UiCopyButton :text="w.activeVersionId" :label="t('workers.copyVersionId')" /></div></template></td>
            <td><span class="sm">{{ t('workers.entrypoint', { entrypoint: w.entrypoint }) }}</span></td>
            <td class="num"><UiSkeleton v-if="metricsLoading" width="40px" height="14px" /><UiNum v-else :value="workerMetrics[w.workerId]?.requests" /></td>
            <td class="num" :style="workerMetrics[w.workerId]?.errors ? 'color: var(--err)' : ''"><UiSkeleton v-if="metricsLoading" width="32px" height="14px" /><UiNum v-else :value="workerMetrics[w.workerId]?.errors" /></td>
            <td class="num dim"><UiSkeleton v-if="metricsLoading" width="40px" height="14px" /><UiNum v-else :value="workerMetrics[w.workerId]?.latency.p99" kind="duration" /></td>
            <td style="text-align: right"><UiIconButton icon="more" :size="15" :label="t('common.moreActionsFor', { name: w.name })" @click.stop="openRowMenu($event, w)" /></td>
          </UiLinkRow>
        </tbody>
      </table>
      <div style="display: flex; align-items: center; justify-content: space-between; padding: 10px 14px; border-top: 1px solid var(--b1); font-size: 12.5px" class="muted">
        <span v-if="!listLoading">{{ t('workers.pageSummary', { count: filtered.length, noun: plural({ one: 'workers.worker', other: 'workers.workers' }, filtered.length), page: page + 1, pages: pageCount, sort: sortLabels[sortKey].toLowerCase() }) }}</span>
        <div style="display: flex; gap: 6px">
          <UiButton variant="secondary" size="sm" :disabled="page === 0" :style="page === 0 ? 'opacity:.5' : ''" @click="page--">{{ t('common.previous') }}</UiButton>
          <UiButton variant="secondary" size="sm" :disabled="page + 1 >= pageCount" :style="page + 1 >= pageCount ? 'opacity:.5' : ''" @click="page++">{{ t('common.next') }}</UiButton>
        </div>
      </div>
    </section>

    <section class="card" style="padding: 16px">
      <div class="ch-h"><span class="t">{{ t('workers.templateTitle') }}</span><span class="muted" style="font-size: 12.5px">{{ t('workers.templateSubtitle') }}</span></div>
      <div style="display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 8px">
        <button
          v-for="t in templates"
          :key="t.key"
          class="card tpl"
          style="padding: 12px; background: var(--s2); text-align: left; cursor: pointer; border: 1px solid var(--b1); color: inherit"
          :disabled="!!templateUnavailable(t)"
          :title="templateUnavailable(t) ?? undefined"
          @click="openCreate(t.key)"
        >
          <div class="nm" style="font-size: 13px">{{ t.title }}</div>
          <div class="muted" style="font-size: 12px; margin-top: 3px">{{ templateUnavailable(t) ?? t.blurb }}</div>
        </button>
      </div>
      <OperatorSetup
        v-if="unavailableTemplates.length"
        class="tpl-setup"
        style="margin-top: 12px"
        :docs="OPERATOR_DOCS.cellCapabilities"
        message-key="workers.templateUnavailable"
      >
        <ul style="margin: 0; padding-left: 18px">
          <li v-for="entry in unavailableTemplates" :key="entry.template.key">
            {{ entry.template.title }} —
            {{
              t('workers.templateUnavailableAdmin', {
                cell: activeCell || '—',
                missing: entry.missing.join(', '),
              })
            }}
          </li>
        </ul>
      </OperatorSetup>
    </section>

    <!-- create dialog -->
    <UiDialog :open="overlays.isOpen('create')" :label="t('workers.createTitle')" width="440px" :static="action.pending.value" @close="closeCreateDialog">
      <template #title>{{ t('workers.createTitle') }}</template>
      <form class="dlg-body" novalidate @submit.prevent="submitCreate">
            <label>
              <span class="muted">{{ t('workers.workerName') }}</span>
              <input
                id="worker-create-name"
                v-model="createName"
                class="mono"
                placeholder="my-worker"
                autofocus
                required
                :aria-invalid="!!(createNameError || createServerNameError)"
                :aria-describedby="
                  createNameError || createServerNameError
                    ? 'worker-create-name-hint worker-create-name-error'
                    : 'worker-create-name-hint'
                "
                @input="createServerNameError = ''"
              />
              <span id="worker-create-name-hint" class="dlg-hint" style="display: block; margin-top: 4px">{{ t('workers.nameHint') }}</span>
              <span
                v-if="createNameError || createServerNameError"
                id="worker-create-name-error"
                role="alert"
                style="display: block; color: var(--err); font-size: 12.5px; margin-top: 4px"
                >{{ createNameError || createServerNameError }}</span
              >
            </label>
            <label>
              <span class="muted">{{ t('workers.source') }}</span>
              <UiSelect v-model="createTemplate" :aria-label="t('workers.source')">
                <option v-for="tpl in templates" :key="tpl.key" :value="tpl.key" :disabled="!!templateUnavailable(tpl)">{{ tpl.title }} — {{ templateUnavailable(tpl) ?? tpl.blurb }}</option>
                <option value="git">{{ t('workers.githubRepository') }}</option>
              </UiSelect>
            </label>
            <template v-if="createTemplate === 'git'">
              <label>{{ t('workers.githubInstallation') }}
                <UiSelect v-model="installId" :aria-label="t('workers.githubInstallation')"><option v-if="gitLoading && !gitInstallations.length" value="" disabled>{{ t('common.loading') }}</option><option v-for="i in gitInstallations" :key="i.installationId" :value="i.installationId">{{ i.accountLogin }} · {{ i.installationId }}</option></UiSelect>
              </label>
              <UiErrorInline v-if="gitLoadError" :error="gitLoadError" :retry="loadInstallations" />
              <NuxtLink v-else-if="!installId && !gitLoading" to="/settings#github">{{ t('workers.manageGithub') }}</NuxtLink>
              <GitSourcePicker v-if="installId" :installation-id="installId" @select="gitSource = $event" />
              <span v-if="gitSource" class="dlg-hint mono">{{ t('workers.commit', { sha: gitSource.commitSha.slice(0, 12) }) }}</span>
              <label>{{ t('workers.rootDirectory') }} <input v-model="gitDirectory"></label>
              <label>{{ t('workers.installCommand') }} <input v-model="gitInstallCommand"></label>
              <label>{{ t('workers.buildCommand') }} <input v-model="gitBuildCommand"></label>
              <GitBuildVariables v-model="gitBuildEnvironment" />
            </template>
            <p v-if="!activeTeam" class="dlg-hint" role="alert">{{ t('workers.teamRequired') }}</p>
            <p v-else-if="createTemplate !== 'git'" class="dlg-hint">{{ t('workers.createHint', { team: activeTeamName, cell: activeCell }) }}</p>
            <p v-if="activeCellDraining" style="color: var(--warn); font-size: 12.5px; margin: 0">{{ t('workers.draining', { cell: activeCell ?? '' }) }}</p>
            <UiErrorInline v-if="createError && !createServerNameError" :error="createError" />
            <div class="dlg-acts">
              <UiButton variant="secondary" type="button" :disabled="action.pending.value" @click="closeCreateDialog">{{ t('common.cancel') }}</UiButton>
              <UiButton variant="primary" type="submit" :disabled="action.pending.value || !activeTeam || (createTemplate === 'git' && !gitSource)">{{ createTemplate === 'git' ? t('workers.createAndQueue') : action.pending.value ? t('workers.deploying') : t('workers.createAndDeploy') }}</UiButton>
            </div>
          </form>
    </UiDialog>

    <UiDialog :open="overlays.isOpen('createTeam')" :label="t('workers.createTeamTitle')" width="420px" :static="teamAction.pending.value" @close="closeCreateTeamDialog">
      <template #title>{{ t('workers.createTeamTitle') }}</template>
      <form class="dlg-body" novalidate @submit.prevent="submitCreateTeam">
        <label>
          <span class="muted">{{ t('workers.teamName') }}</span>
          <input
            id="team-create-name"
            v-model="createTeamName"
            maxlength="191"
            required
            autofocus
            :aria-invalid="!!createTeamNameError"
            :aria-describedby="createTeamNameError ? 'team-create-name-error' : undefined"
            @input="createTeamError = null"
          />
          <span
            v-if="createTeamNameError"
            id="team-create-name-error"
            role="alert"
            style="display: block; color: var(--err); font-size: 12.5px; margin-top: 4px"
            >{{ createTeamNameError }}</span
          >
        </label>
        <label>
          <span class="muted">{{ t('workers.teamId') }}</span>
          <input
            id="team-create-id"
            v-model="createTeamId"
            class="mono"
            maxlength="63"
            placeholder="acme"
            autocapitalize="none"
            spellcheck="false"
            required
            :aria-invalid="!!createTeamIdError"
            :aria-describedby="
              createTeamIdError ? 'team-create-id-hint team-create-id-error' : 'team-create-id-hint'
            "
            @input="createTeamError = null"
          />
          <span id="team-create-id-hint" class="dlg-hint" style="display: block; margin-top: 4px">{{ t('workers.teamIdHint') }}</span>
          <span
            v-if="createTeamIdError"
            id="team-create-id-error"
            role="alert"
            style="display: block; color: var(--err); font-size: 12.5px; margin-top: 4px"
            >{{ createTeamIdError }}</span
          >
        </label>
        <p v-if="createTeamError" role="alert" style="color: var(--err); font-size: 12.5px; margin: 0">{{ createTeamError }}</p>
        <div class="dlg-acts">
          <UiButton variant="secondary" type="button" :disabled="teamAction.pending.value" @click="closeCreateTeamDialog">{{ t('common.cancel') }}</UiButton>
          <UiButton variant="primary" type="submit" :disabled="teamAction.pending.value">{{ teamAction.pending.value ? t('workers.creatingTeam') : t('workers.createTeam') }}</UiButton>
        </div>
      </form>
    </UiDialog>

    <!-- delete confirmation -->
    <UiDialog :open="overlays.isOpen('confirmDelete')" :label="t('workers.deleteWorker')" width="400px" alert :static="action.pending.value" @close="closeDeleteDialog">
      <template #title>{{ t('workers.deleteTitle', { name: deleteTarget?.name ?? '' }) }}</template>
      <div class="dlg-body">
            <p class="muted" style="font-size: 13px; margin: 0">{{ t('workers.deleteBody') }}</p>
            <div class="dlg-acts">
              <UiButton variant="secondary" :disabled="action.pending.value" @click="closeDeleteDialog">{{ t('common.cancel') }}</UiButton>
              <UiButton variant="primary" style="background: var(--err)" :disabled="action.pending.value" @click="submitDelete">{{ action.pending.value ? t('common.deleting') : t('workers.deleteWorker') }}</UiButton>
            </div>
          </div>
    </UiDialog>

    <RowMenu
      v-if="rowMenu.open"
      :actions="rowActions"
      :x="rowMenu.x"
      :y="rowMenu.y"
      @pick="pickRowAction"
      @close="rowMenu.open = false"
    />

  </div></template>

<style>
.id-line {
  display: inline-flex;
  align-items: center;
  gap: 4px;
}
.tpl:hover {
  border-color: var(--t3) !important;
}
</style>
