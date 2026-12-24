<script setup lang="ts">
import { formatDate, formatDuration } from '~/utils/format'
import I18nText from '~/components/I18nText.vue'
import {
  ConsoleApiError,
  apiCreateGitConnection,
  apiGitConnection,
  apiGitConnections,
  apiGitHubApps,
  apiGitInstallations,
  apiPatchGitConnection,
  apiPutGitInstallation,
  apiStartUpdate,
  apiSwitchEdgeMode,
  apiSwitchScaleZero,
  apiSwitchUpdateChannel,
  apiUpdateCheck,
  apiUpdateJob,
  apiUpdateStatus,
  type AdvisorySeverity,
  type GitConnectionInfo,
  type GitHubAppInfo,
  type GitInstallationInfo,
  type GitInstallationStatus,
  type UpdateJob,
  type UpdateStatus,
} from '~/composables/useConsoleApi'
import { useToasts } from '~/composables/useToast'
import { useI18n } from '~/composables/useI18n'
import { useDirtyGuard } from '~/composables/useDirtyGuard'
import { sameVersionValue } from '~/utils/versionDiff'
import type { ActionErrorInfo } from '~/composables/useAction'
import { focusControlById, isFieldValidationStatus, serverErrorField } from '~/utils/formValidation'
import { safeHttpUrl } from '~/utils/safeHttpUrl'
import {
  UPDATE_CHECK_FAILURE_THRESHOLD,
  updateCheckFailureKind,
  updateCheckFailureMessageKey,
  updateStatusErrorMessage,
  type UpdateCheckFailureKind,
} from '~/utils/updateCheckFailure'
import {
  type GitConnectionDraft,
  type GitInstallationDraft,
  gitInstallationInputFrom,
  gitInstallationValidationKey,
  normalizeGitConnectionCreateDraft,
  normalizeGitConnectionPatchDraft,
  normalizeGitInstallationDraft,
  validateGitConnectionDraftFields,
  validateGitInstallationDraftFields,
  type GitConnectionValidationField,
  type GitInstallationValidationField,
} from '~/utils/gitDeploy'

definePageMeta({
  nav: 'Settings',
  crumbs: () => [{ label: 'settings' }],
})

const status = ref<UpdateStatus | null>(null)
const { t } = useI18n()
const route = useRoute()
const router = useRouter()
const job = ref<UpdateJob | null>(null)
const loading = ref(true)
/** First read only: later refreshes keep the last known status on screen. */
const statusLoading = computed(() => loading.value && !status.value)
const checking = ref(false)
const starting = ref(false)
const loadError = ref<string | null>(null)
const pollError = ref<string | null>(null)
const confirmOpen = ref(false)
const successOpen = ref(false)
const confirmText = ref('')
const upgradeError = ref<string | null>(null)
const toasts = useToasts()
const { updaterConfigured, refresh: refreshAuth } = useConsoleAuth()
const { data: advisoryFeed, active: activeAdvisories, refresh: refreshAdvisories } = useAdvisories()
const updateAvailability = useUpdateAvailable()

/* Shell polling owns the shared check-failure state; pages that run against a
 * partial test double without it keep an equivalent local counter. */
const hasSharedCheckState =
  typeof updateAvailability.noteSuccess === 'function' &&
  typeof updateAvailability.noteFailure === 'function' &&
  updateAvailability.lastCheckFailed !== undefined
const checkFailureKind = ref<UpdateCheckFailureKind | null>(null)
const checkFailureCount = ref(0)
const lastCheckFailed = computed(() =>
  hasSharedCheckState
    ? updateAvailability.lastCheckFailed?.value === true
    : checkFailureCount.value >= UPDATE_CHECK_FAILURE_THRESHOLD
)
const visibleCheckFailureKind = computed<UpdateCheckFailureKind | null>(() =>
  hasSharedCheckState
    ? (updateAvailability.failureKind?.value ?? null)
    : checkFailureKind.value
)

/* GitHub App installations are control-plane-global. Management stays here;
 * worker settings links to this card when repository binding has nothing to select. */
const defaultGitPrivateKeySecretRef = 'file:/run/secrets/github_app_private_key'
const defaultGitWebhookSecretRef = 'file:/run/secrets/github_webhook_secret'
const gitHubApps = ref<GitHubAppInfo[]>([])
const gitHubAppsLoading = ref(true)
const gitHubAppsError = ref<string | null>(null)
const gitInstallations = ref<GitInstallationInfo[]>([])
const gitInstallationsLoading = ref(true)
const gitInstallationsUnavailable = ref(false)
const gitInstallationsError = ref<string | null>(null)
const gitInstallationsActionError = ref<ActionErrorInfo | null>(null)
const gitInstallationDialogOpen = ref(false)
const gitInstallationEditing = ref(false)
const gitInstallationSuspendConfirm = ref<GitInstallationInfo | null>(null)
const gitInstallationFormActionError = ref<ActionErrorInfo | null>(null)
const gitInstallationAction = useAction()
const gitInstallationForm = reactive<GitInstallationDraft>({
  installationId: '',
  appId: '',
  accountLogin: '',
  accountType: 'Organization',
  status: 'ACTIVE',
  privateKeySecretRef: '',
  webhookSecretRef: '',
})
const gitInstallationFieldErrors = reactive<Record<GitInstallationValidationField, string>>({
  installationId: '',
  appId: '',
  accountLogin: '',
  accountType: '',
  status: '',
  privateKeySecretRef: '',
  webhookSecretRef: '',
})

const gitInstallationBaseline = ref<GitInstallationDraft | null>(null)
function snapshotGitInstallationForm(): GitInstallationDraft {
  return JSON.parse(JSON.stringify(gitInstallationForm)) as GitInstallationDraft
}
const gitInstallationDirty = computed(
  () =>
    gitInstallationDialogOpen.value &&
    gitInstallationBaseline.value !== null &&
    !sameVersionValue(gitInstallationForm, gitInstallationBaseline.value)
)
useDirtyGuard(gitInstallationDirty, { contextSensitive: false })

function fillGitInstallationForm(installation?: GitInstallationInfo) {
  gitInstallationForm.installationId = installation?.installationId ?? ''
  gitInstallationForm.appId = installation?.appId ?? ''
  gitInstallationForm.accountLogin = installation?.accountLogin ?? ''
  gitInstallationForm.accountType = installation?.accountType ?? 'Organization'
  gitInstallationForm.status = installation?.status ?? 'ACTIVE'
  gitInstallationForm.privateKeySecretRef =
    installation?.privateKeySecretRef ?? defaultGitPrivateKeySecretRef
  gitInstallationForm.webhookSecretRef =
    installation?.webhookSecretRef ?? defaultGitWebhookSecretRef
  gitInstallationBaseline.value = snapshotGitInstallationForm()
}

function clearGitInstallationFieldErrors() {
  for (const field of Object.keys(gitInstallationFieldErrors) as GitInstallationValidationField[])
    gitInstallationFieldErrors[field] = ''
}

function gitInstallationFieldId(field: GitInstallationValidationField): string {
  return `git-installation-${field.replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`)}`
}

const gitInstallationFieldOrder: GitInstallationValidationField[] = [
  'installationId',
  'appId',
  'accountLogin',
  'accountType',
  'status',
  'privateKeySecretRef',
  'webhookSecretRef',
]

async function focusGitInstallationInvalid() {
  const field = gitInstallationFieldOrder.find((name) => gitInstallationFieldErrors[name])
  if (field) await focusControlById(gitInstallationFieldId(field))
}

function validateGitInstallationForm(): boolean {
  clearGitInstallationFieldErrors()
  const errors = validateGitInstallationDraftFields(gitInstallationForm)
  for (const [field, error] of Object.entries(errors)) {
    gitInstallationFieldErrors[field as GitInstallationValidationField] = t(
      gitInstallationValidationKey(error)
    )
  }
  return !gitInstallationFieldOrder.some((field) => gitInstallationFieldErrors[field])
}

async function refreshGitInstallations() {
  gitInstallationsError.value = null
  gitInstallationsActionError.value = null
  gitInstallationsUnavailable.value = false
  gitInstallationsLoading.value = true
  try {
    const data = await apiGitInstallations()
    gitInstallations.value = data.installations
    gitInstallationsUnavailable.value = false
  } catch (error) {
    if (error instanceof ConsoleApiError && error.status === 404) {
      gitInstallations.value = []
      gitInstallationsUnavailable.value = true
    } else {
      gitInstallationsError.value = error instanceof Error ? error.message : String(error)
    }
  } finally {
    gitInstallationsLoading.value = false
  }
}

async function refreshGitHubApps() {
  gitHubAppsError.value = null
  try {
    const data = await apiGitHubApps()
    gitHubApps.value = data.apps
  } catch (error) {
    gitHubApps.value = []
    gitHubAppsError.value = error instanceof Error ? error.message : String(error)
  } finally {
    gitHubAppsLoading.value = false
  }
}

function openGitInstallationAdd() {
  fillGitInstallationForm()
  gitInstallationEditing.value = false
  gitInstallationFormActionError.value = null
  clearGitInstallationFieldErrors()
  gitInstallationDialogOpen.value = true
}

function openGitInstallationEdit(installation: GitInstallationInfo) {
  fillGitInstallationForm(installation)
  gitInstallationEditing.value = true
  gitInstallationFormActionError.value = null
  clearGitInstallationFieldErrors()
  gitInstallationDialogOpen.value = true
}

function closeGitInstallationDialog() {
  gitInstallationDialogOpen.value = false
  gitInstallationFormActionError.value = null
  clearGitInstallationFieldErrors()
}

async function saveGitInstallation() {
  gitInstallationFormActionError.value = null
  if (!validateGitInstallationForm()) {
    await focusGitInstallationInvalid()
    return
  }
  const normalized = normalizeGitInstallationDraft(gitInstallationForm)
  const editing = gitInstallationEditing.value
  const saved = await gitInstallationAction.run(
    () => apiPutGitInstallation(normalized.installationId, normalized.input),
    {
      success: editing
        ? t('settings.githubInstallationUpdated')
        : t('settings.githubInstallationRegistered'),
    }
  )
  if (saved !== undefined) {
    closeGitInstallationDialog()
    await refreshGitInstallations()
  } else {
    const detail = gitInstallationAction.errorDetail.value
    const message = detail?.message ?? gitInstallationAction.error.value ?? ''
    const conflict = detail?.code === 'OF_GITHUB_INSTALLATION_CREDENTIAL_CONFLICT'
    const field = conflict
      ? 'privateKeySecretRef'
      : message.includes('privateKeySecretRef and webhookSecretRef')
        ? 'privateKeySecretRef'
        : serverErrorField(message, [
            ['privateKeySecretRef', ['privatekeysecretref', 'private key']],
            ['webhookSecretRef', ['webhooksecretref', 'webhook secret']],
            ['installationId', ['installationid', 'installation id', 'installation']],
            ['appId', ['appid', 'app id']],
            ['accountLogin', ['accountlogin', 'account login']],
            ['accountType', ['accounttype', 'account type']],
            ['status', ['status']],
          ] as const)
    if (field && isFieldValidationStatus(detail?.status)) {
      gitInstallationFieldErrors[field] = message
      gitInstallationFormActionError.value = null
      await focusGitInstallationInvalid()
    } else {
      gitInstallationFormActionError.value = detail
    }
  }
}

async function runGitInstallationTransition(
  installation: GitInstallationInfo,
  target: GitInstallationStatus
) {
  gitInstallationsError.value = null
  gitInstallationsActionError.value = null
  const updated = await gitInstallationAction.run(
    () =>
      apiPutGitInstallation(
        installation.installationId,
        gitInstallationInputFrom(installation, target)
      ),
    {
      success:
        target === 'ACTIVE'
          ? t('settings.githubInstallationActivated')
          : t('settings.githubInstallationSuspended'),
    }
  )
  if (updated !== undefined) await refreshGitInstallations()
  else gitInstallationsActionError.value = gitInstallationAction.errorDetail.value
}

function gitInstallationSuspendAffected(installation: GitInstallationInfo): string {
  const count = installation.bindings
  if (typeof count !== 'number') return t('gitInstallations.suspendAffectedUnknown')
  return t(count === 1 ? 'gitInstallations.suspendAffectedOne' : 'gitInstallations.suspendAffectedMany', {
    count,
  })
}

function transitionGitInstallation(
  installation: GitInstallationInfo,
  target: GitInstallationStatus
) {
  if (target === 'SUSPENDED') {
    if (gitInstallationAction.pending.value) return
    gitInstallationSuspendConfirm.value = installation
    return
  }
  void runGitInstallationTransition(installation, target)
}

async function confirmGitInstallationSuspend() {
  const installation = gitInstallationSuspendConfirm.value
  if (!installation || gitInstallationAction.pending.value) return
  gitInstallationSuspendConfirm.value = null
  await runGitInstallationTransition(installation, 'SUSPENDED')
}

/* Self-hosted forge connections. The item read is intentional: edit always
 * re-reads the row so the form is not built from a stale list projection. */
const gitConnections = ref<GitConnectionInfo[]>([])
const gitConnectionsLoading = ref(true)
const gitConnectionsError = ref<string | null>(null)
const gitConnectionsActionError = ref<ActionErrorInfo | null>(null)
const gitConnectionDialogOpen = ref(false)
const gitConnectionEditingId = ref<string | null>(null)
const gitConnectionFormError = ref<string | null>(null)
const gitConnectionFormActionError = ref<ActionErrorInfo | null>(null)
const gitConnectionAction = useAction()
const gitConnectionItemLoading = ref(false)
const gitConnectionWebhookSecret = ref<string | null>(null)
const gitConnectionWebhookSecretPath = ref<string | null>(null)
const gitConnectionForm = reactive<GitConnectionDraft>({
  provider: 'gitlab',
  displayName: '',
  baseUrl: '',
  tokenUsername: '',
  accessToken: '',
  status: 'ACTIVE',
  rotateWebhookSecret: false,
})
const gitConnectionFieldErrors = reactive<Record<GitConnectionValidationField, string>>({
  provider: '',
  displayName: '',
  baseUrl: '',
  accessToken: '',
  tokenUsername: '',
  status: '',
})

const gitConnectionBaseline = ref<GitConnectionDraft | null>(null)
function snapshotGitConnectionForm(): GitConnectionDraft {
  return JSON.parse(JSON.stringify(gitConnectionForm)) as GitConnectionDraft
}
const gitConnectionDirty = computed(
  () =>
    gitConnectionDialogOpen.value &&
    gitConnectionBaseline.value !== null &&
    !sameVersionValue(gitConnectionForm, gitConnectionBaseline.value)
)
useDirtyGuard(gitConnectionDirty, { contextSensitive: false })

function fillGitConnectionForm(connection?: GitConnectionInfo) {
  gitConnectionForm.provider = connection?.provider ?? 'gitlab'
  gitConnectionForm.displayName = connection?.displayName ?? ''
  gitConnectionForm.baseUrl = connection?.baseUrl ?? ''
  gitConnectionForm.tokenUsername = connection?.tokenUsername ?? ''
  gitConnectionForm.accessToken = ''
  gitConnectionForm.status = connection?.status ?? 'ACTIVE'
  gitConnectionForm.rotateWebhookSecret = false
  gitConnectionBaseline.value = snapshotGitConnectionForm()
}

function clearGitConnectionFieldErrors() {
  for (const field of Object.keys(gitConnectionFieldErrors) as GitConnectionValidationField[])
    gitConnectionFieldErrors[field] = ''
}

function gitConnectionFieldId(field: GitConnectionValidationField): string {
  return `git-connection-${field.replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`)}`
}

const gitConnectionFieldOrder: GitConnectionValidationField[] = [
  'provider',
  'displayName',
  'baseUrl',
  'tokenUsername',
  'status',
  'accessToken',
]

async function focusGitConnectionInvalid() {
  const field = gitConnectionFieldOrder.find((name) => gitConnectionFieldErrors[name])
  if (field) await focusControlById(gitConnectionFieldId(field))
}

function validateGitConnectionForm(mode: 'create' | 'edit'): boolean {
  clearGitConnectionFieldErrors()
  gitConnectionFormError.value = null
  Object.assign(gitConnectionFieldErrors, validateGitConnectionDraftFields(gitConnectionForm, mode, t))
  return !gitConnectionFieldOrder.some((field) => gitConnectionFieldErrors[field])
}

async function refreshGitConnections() {
  gitConnectionsError.value = null
  gitConnectionsActionError.value = null
  try {
    const data = await apiGitConnections()
    gitConnections.value = data.connections
  } catch (error) {
    gitConnections.value = []
    gitConnectionsError.value = error instanceof Error ? error.message : String(error)
  } finally {
    gitConnectionsLoading.value = false
  }
}

function openGitConnectionAdd() {
  fillGitConnectionForm()
  gitConnectionEditingId.value = null
  gitConnectionFormError.value = null
  gitConnectionFormActionError.value = null
  clearGitConnectionFieldErrors()
  gitConnectionDialogOpen.value = true
}

async function openGitConnectionEdit(connection: GitConnectionInfo) {
  if (gitConnectionItemLoading.value) return
  gitConnectionItemLoading.value = true
  gitConnectionsActionError.value = null
  try {
    const fresh = await apiGitConnection(connection.connectionId)
    fillGitConnectionForm(fresh.connection)
    gitConnectionEditingId.value = connection.connectionId
    gitConnectionFormError.value = null
    gitConnectionFormActionError.value = null
    gitConnectionDialogOpen.value = true
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    gitConnectionsActionError.value =
      error instanceof ConsoleApiError
        ? { message, code: error.code, status: error.status, errorId: error.errorId }
        : { message }
    toasts.err(message)
  } finally {
    gitConnectionItemLoading.value = false
  }
}

function closeGitConnectionDialog() {
  gitConnectionDialogOpen.value = false
  gitConnectionForm.accessToken = ''
  gitConnectionFormError.value = null
  gitConnectionFormActionError.value = null
  clearGitConnectionFieldErrors()
}

async function saveGitConnection() {
  gitConnectionFormActionError.value = null
  const editingId = gitConnectionEditingId.value
  if (!validateGitConnectionForm(editingId ? 'edit' : 'create')) {
    await focusGitConnectionInvalid()
    return
  }
  const editing = Boolean(editingId)
  const saved = await gitConnectionAction.run(
    () =>
      editingId
        ? apiPatchGitConnection(editingId, normalizeGitConnectionPatchDraft(gitConnectionForm))
        : apiCreateGitConnection(normalizeGitConnectionCreateDraft(gitConnectionForm)),
    {
      success: editing
        ? t('settings.gitConnectionUpdated')
        : t('settings.gitConnectionCreated'),
    }
  )
  if (saved !== undefined) {
    closeGitConnectionDialog()
    if (saved.webhookSecret) {
      gitConnectionWebhookSecret.value = saved.webhookSecret
      gitConnectionWebhookSecretPath.value = saved.connection.webhookPath
    }
    await refreshGitConnections()
  } else {
    const detail = gitConnectionAction.errorDetail.value
    const message = detail?.message ?? gitConnectionAction.error.value ?? ''
    const field = serverErrorField(message, [
      ['displayName', ['displayname', 'display name']],
      ['tokenUsername', ['tokenusername', 'token username']],
      ['accessToken', ['accesstoken', 'access token']],
      ['baseUrl', ['baseurl', 'base url']],
      ['provider', ['provider']],
      ['status', ['status']],
    ] as const)
    if (field && isFieldValidationStatus(detail?.status)) {
      gitConnectionFieldErrors[field] = message
      gitConnectionFormActionError.value = null
      gitConnectionFormError.value = null
      await focusGitConnectionInvalid()
    } else {
      gitConnectionFormActionError.value = detail
    }
  }
}

function dismissGitConnectionWebhookSecret() {
  gitConnectionWebhookSecret.value = null
  gitConnectionWebhookSecretPath.value = null
}

const gitConnectionsDisplayError = computed(
  () => gitConnectionsActionError.value?.message ?? gitConnectionsError.value
)
const gitConnectionFormDisplayError = computed(
  () => gitConnectionFormActionError.value?.message ?? gitConnectionFormError.value
)

const gitInstallationsDisplayError = computed(
  () => gitInstallationsActionError.value?.message ?? null
)
const gitInstallationFormDisplayError = computed(
  () => gitInstallationFormActionError.value?.message ?? null
)

const currentVersion = computed(() => status.value?.currentVersion ?? t('settings.unknownWord'))
const latestVersion = computed(() => status.value?.latestVersion ?? null)
const updateAvailable = computed(() => Boolean(status.value?.updateAvailable))
const upgradeAdvisories = computed(() => {
  if (!status.value?.advisories?.length) return activeAdvisories.value
  const dismissed = new Set(
    (advisoryFeed.value?.advisories ?? [])
      .filter((advisory) => advisory.dismissed)
      .map((advisory) => advisory.id)
  )
  return status.value.advisories.filter((advisory) => !dismissed.has(advisory.id))
})
const advisoryFeedUnavailable = computed(() => {
  const updater = status.value?.advisoryFeed?.status
  const plane = advisoryFeed.value?.status
  if (updater === 'ok' || plane === 'ok') return false
  return updater === 'unavailable' || plane === 'unavailable'
})
const advisoryFixedNow = (fixedIn: string | null) =>
  Boolean(
    fixedIn &&
    latestVersion.value &&
    fixedIn.replace(/^v/, '') === latestVersion.value.replace(/^v/, '')
  )
const upgradeReleaseNotes = computed(() => {
  const notes = status.value?.releaseNotes
  if (!notes || notes.state !== 'ok' || notes.targetVersion !== latestVersion.value) return []
  return Array.isArray(notes.versions) ? notes.versions : []
})
const supported = computed(() => Boolean(status.value?.support.supported))
const isActiveJobStatus = (status: UpdateJob['status']) =>
  status === 'QUEUED' || status === 'RUNNING'
const jobActive = computed(() => (job.value ? isActiveJobStatus(job.value.status) : false))
const canUpgrade = computed(
  () =>
    supported.value &&
    updateAvailable.value &&
    Boolean(latestVersion.value) &&
    !jobActive.value &&
    !starting.value
)
/** A finished upgrade stays on the card only while it still asks something
 *  of the operator: a failure to read, or a success whose console reload has
 *  not been acknowledged yet. Old successes are history, not state. */
const finishedAck = ref(0)
const showFinishedJob = computed(() => {
  void finishedAck.value
  const j = platformJob.value
  if (!j || isActiveJobStatus(j.status)) return false
  if (j.status === 'FAILED' || j.status === 'INTERRUPTED') return true
  if (j.status !== 'SUCCEEDED') return false
  try {
    return !window.localStorage.getItem(celebratedKey(j.id))
  } catch {
    return false
  }
})
const statusTone = computed(() => {
  if (jobActive.value) return 'info' as const
  if (job.value?.status === 'FAILED' || job.value?.status === 'INTERRUPTED') return 'err' as const
  if (lastCheckFailed.value) return 'warn' as const
  if (updateAvailable.value || !supported.value) return 'warn' as const
  return 'ok' as const
})
const statusText = computed(() => {
  if (jobActive.value)
    return t('settings.state.updating', { version: job.value?.targetVersion ?? '' })
  if (job.value?.status === 'FAILED') return t('settings.state.lastFailed')
  if (job.value?.status === 'INTERRUPTED') return t('settings.state.lastInterrupted')
  if (updateAvailable.value) return t('settings.state.available')
  if (lastCheckFailed.value) return t('settings.state.lastCheckFailed')
  if (!supported.value) return t('settings.state.manual')
  return t('settings.state.upToDate')
})

const JOB_STATUS_KEYS: Record<UpdateJob['status'], string> = {
  QUEUED: 'settings.jobStatus.queued',
  RUNNING: 'settings.jobStatus.running',
  SUCCEEDED: 'settings.jobStatus.succeeded',
  FAILED: 'settings.jobStatus.failed',
  INTERRUPTED: 'settings.jobStatus.interrupted',
}
function jobStatusLabel(status: UpdateJob['status']): string {
  const key = JOB_STATUS_KEYS[status]
  return key ? t(key) : status
}

const ADVISORY_SEVERITY_KEYS: Record<AdvisorySeverity, string> = {
  info: 'advisory.severity.info',
  low: 'advisory.severity.low',
  medium: 'advisory.severity.medium',
  high: 'advisory.severity.high',
  critical: 'advisory.severity.critical',
}
function advisorySeverityLabel(severity: AdvisorySeverity): string {
  return severity in ADVISORY_SEVERITY_KEYS ? t(ADVISORY_SEVERITY_KEYS[severity]) : severity
}

const DEFAULT_EDGE_HOLD_SECONDS = 60
const tenantHoldSeconds = computed(() => {
  const configured = status.value?.edgeUpstreamHoldMs
  if (typeof configured !== 'number' || !Number.isFinite(configured) || configured < 0)
    return DEFAULT_EDGE_HOLD_SECONDS
  return configured === 0 ? 0 : Math.max(1, Math.round(configured / 1000))
})

const STEP_ORDER = [
  'preflight',
  'backup',
  'checkout',
  'env',
  'plan',
  'pull',
  'control',
  'edge',
  'runtime',
  'console',
  'verify',
  'done',
]

/** Honest per-stage service impact. The point of the staged rollout is that
 *  only the edge and runtime stages touch tenant traffic (requests are held
 *  rather than failed, within EDGE_UPSTREAM_HOLD_MS) — the UI must say
 *  exactly when that window is happening instead of hiding behind a single
 *  progress bar. */
const STEP_IMPACT: Record<string, 'none' | 'management' | 'tenant'> = {
  queued: 'none',
  preflight: 'none',
  backup: 'none',
  checkout: 'none',
  env: 'none',
  plan: 'none',
  pull: 'none',
  control: 'management',
  edge: 'tenant',
  runtime: 'tenant',
  console: 'management',
  verify: 'none',
  rollback: 'tenant',
  done: 'none',
}
/* ---------- update channel ----------
 * Channel switching is intentionally not a rollout job: it only changes which
 * immutable release coordinates future checks may discover. The updater reads
 * the authoritative env file on every check, so the write takes effect without
 * recreating the sidecar. */
const updateChannel = computed(() => status.value?.updateChannel ?? null)
const updateChannelCurrent = computed(() => updateChannel.value?.channel ?? 'stable')
const updateChannelTarget = computed<'stable' | 'rc'>(() =>
  updateChannelCurrent.value === 'rc' ? 'stable' : 'rc'
)
const channelBodyKey = computed(() =>
  updateChannelTarget.value === 'rc' ? 'settings.channelRcBody' : 'settings.channelStableBody'
)
const channelSwitchOpen = ref(false)
const channelSwitchText = ref('')
const channelSwitching = ref(false)
const channelSwitchError = ref<string | null>(null)

function openChannelSwitch() {
  channelSwitchText.value = ''
  channelSwitchError.value = null
  channelSwitchOpen.value = true
}

async function submitChannelSwitch() {
  const target = updateChannelTarget.value
  if (channelSwitchText.value !== target || channelSwitching.value) return
  channelSwitching.value = true
  channelSwitchError.value = null
  try {
    await apiSwitchUpdateChannel(target)
    channelSwitchOpen.value = false
    toasts.ok(t('settings.channelSwitched', { target }))
    await refreshStatus()
    await checkUpdates(true)
  } catch (error) {
    channelSwitchError.value = error instanceof Error ? error.message : String(error)
    toasts.err(channelSwitchError.value)
  } finally {
    channelSwitching.value = false
  }
}

/* ---------- Cloudflare edge proxy mode ----------
 * The switch job shares the updater's job store, so the generic polling
 * infrastructure covers it — the two cards partition jobs by kind. */
const edgeMode = computed(() => status.value?.edgeMode ?? null)
const edgeModeCurrent = computed(() => edgeMode.value?.mode ?? null)
const edgeModeJob = computed(() => (job.value?.kind === 'edge-mode' ? job.value : null))
const platformJob = computed(() =>
  job.value?.kind === 'edge-mode' || job.value?.kind === 'scale-zero' ? null : job.value
)
const edgeSwitchOpen = ref(false)
const edgeSwitchText = ref('')
const edgeSwitching = ref(false)
const edgeSwitchError = ref<string | null>(null)
const edgeTargetMode = computed<'proxied' | 'dns-only'>(() =>
  edgeModeCurrent.value === 'proxied' ? 'dns-only' : 'proxied'
)
const edgeModeLabel = computed(() => {
  if (!edgeMode.value?.available) return t('common.unavailable')
  if (!edgeModeCurrent.value) return t('settings.unknownWord')
  return edgeModeCurrent.value
})

/* ---------- tenant scale-to-zero ----------
 * This is cell-local host runtime policy for the all-in-one deployment. The
 * updater persists it in the installation env file, cell-init re-renders
 * of-host.toml, and the runtime chain is recreated. */
const scaleZero = computed(() => status.value?.scaleZero ?? null)
const scaleZeroJob = computed(() => (job.value?.kind === 'scale-zero' ? job.value : null))
const scaleSwitchOpen = ref(false)
const scaleSwitchText = ref('')
const scaleSwitching = ref(false)
const scaleSwitchError = ref<string | null>(null)
const scaleZeroTarget = computed(() => !(scaleZero.value?.enabled ?? true))
const scaleZeroTargetLabel = computed(() => (scaleZeroTarget.value ? 'enable' : 'disable'))
const scaleZeroLabel = computed(() => {
  if (!scaleZero.value?.available) return t('common.unavailable')
  if (scaleZero.value.enabled === null) return t('settings.unknownWord')
  return scaleZero.value.enabled ? t('overview.enabled') : t('settings.disabledWord')
})

function openScaleSwitch() {
  scaleSwitchText.value = ''
  scaleSwitchError.value = null
  scaleSwitchOpen.value = true
}

async function submitScaleSwitch() {
  const target = scaleZeroTarget.value
  const expected = scaleZeroTargetLabel.value
  if (scaleSwitchText.value !== expected || scaleSwitching.value) return
  scaleSwitching.value = true
  scaleSwitchError.value = null
  try {
    const started = await apiSwitchScaleZero(target)
    job.value = started.job
    scaleSwitchOpen.value = false
    toasts.ok(target ? t('settings.scaleEnableStarted') : t('settings.scaleDisableStarted'))
    void pollJob(started.job.id)
  } catch (error) {
    scaleSwitchError.value = error instanceof Error ? error.message : String(error)
    toasts.err(scaleSwitchError.value)
  } finally {
    scaleSwitching.value = false
  }
}

function openEdgeSwitch() {
  edgeSwitchText.value = ''
  edgeSwitchError.value = null
  edgeSwitchOpen.value = true
}

async function submitEdgeSwitch() {
  const target = edgeTargetMode.value
  if (edgeSwitchText.value !== target || edgeSwitching.value) return
  edgeSwitching.value = true
  edgeSwitchError.value = null
  try {
    const started = await apiSwitchEdgeMode(target)
    job.value = started.job
    edgeSwitchOpen.value = false
    toasts.ok(t('settings.edgeSwitchStarted', { target }))
    void pollJob(started.job.id)
  } catch (error) {
    edgeSwitchError.value = error instanceof Error ? error.message : String(error)
    toasts.err(edgeSwitchError.value)
  } finally {
    edgeSwitching.value = false
  }
}

const stepInfo = computed(() => {
  const step = job.value?.step ?? ''
  const impact = STEP_IMPACT[step]
  return impact
    ? { label: t(`settings.step.${step}`), impact }
    : { label: step, impact: 'none' as const }
})
const impactTone = computed(() => {
  if (stepInfo.value.impact === 'tenant') return 'err'
  if (stepInfo.value.impact === 'management') return 'warn'
  return 'neu'
})
const impactText = computed(() => {
  if (stepInfo.value.impact === 'tenant') return t('settings.impact.tenant')
  if (stepInfo.value.impact === 'management') return t('settings.impact.management')
  return t('settings.impact.none')
})
const progress = computed(() => {
  if (!job.value) return 0
  if (job.value.status === 'SUCCEEDED') return 100
  if (job.value.step === 'rollback') return 85
  const index = STEP_ORDER.indexOf(job.value.step)
  if (index < 0) return 8
  return Math.max(5, Math.round((index / (STEP_ORDER.length - 1)) * 100))
})

let pollTimer: ReturnType<typeof setTimeout> | null = null
let pollTick: (() => Promise<void>) | null = null
let pollingJobId: string | null = null
let inFlightJobId: string | null = null
let disposed = false
const isHidden = () => typeof document !== 'undefined' && document.hidden
function clearPollTimer() {
  if (pollTimer) clearTimeout(pollTimer)
  pollTimer = null
}
function stopPolling() {
  clearPollTimer()
  pollTick = null
  pollingJobId = null
}
function schedulePollTick() {
  clearPollTimer()
  if (disposed || !pollTick || isHidden()) return
  pollTimer = setTimeout(() => {
    pollTimer = null
    if (pollTick) void pollTick()
  }, 1500)
}
function onPollVisibilityChange() {
  if (isHidden()) {
    clearPollTimer()
    return
  }
  if (!disposed && pollTick && pollingJobId && inFlightJobId !== pollingJobId) void pollTick()
}
if (typeof document !== 'undefined')
  document.addEventListener('visibilitychange', onPollVisibilityChange)

async function refreshStatus() {
  loadError.value = null
  try {
    status.value = await apiUpdateStatus()
    const summary = status.value.job
    if (!summary) return
    const active = summary.status === 'QUEUED' || summary.status === 'RUNNING'
    if (active && job.value?.id !== summary.id) {
      void pollJob(summary.id)
    } else if (!active && job.value?.id !== summary.id) {
      job.value = { ...summary, log: [] }
      maybeCelebrateUpdate(summary)
    }
  } catch (error) {
    loadError.value = updateStatusErrorMessage(error, t)
  } finally {
    loading.value = false
  }
}

async function checkUpdates(silent = false) {
  if (checking.value) return
  checking.value = true
  checkFailureKind.value = null
  try {
    await apiUpdateCheck()
    await refreshStatus()
    if (!hasSharedCheckState) {
      checkFailureKind.value = null
      checkFailureCount.value = 0
    }
    updateAvailability.noteSuccess?.()
    if (!silent) toasts.ok(t('settings.releaseCheckComplete'))
  } catch (error) {
    const kind = updateCheckFailureKind(error)
    if (!hasSharedCheckState) {
      checkFailureKind.value = kind
      checkFailureCount.value += 1
    }
    updateAvailability.noteFailure?.(kind)
    const message = t(updateCheckFailureMessageKey(kind))
    if (!silent) toasts.err(message)
  } finally {
    checking.value = false
  }
}

function openConfirm() {
  confirmText.value = ''
  upgradeError.value = null
  confirmOpen.value = true
}

async function submitUpdate() {
  const target = latestVersion.value
  if (!target || confirmText.value !== target || starting.value) return
  starting.value = true
  upgradeError.value = null
  try {
    const started = await apiStartUpdate(target)
    job.value = started.job
    confirmOpen.value = false
    toasts.ok(t('settings.updateStarted', { version: target }))
    void pollJob(started.job.id)
  } catch (error) {
    upgradeError.value = error instanceof Error ? error.message : String(error)
    toasts.err(upgradeError.value)
  } finally {
    starting.value = false
  }
}

async function pollJob(jobId: string) {
  if (pollingJobId === jobId && pollTick) return
  stopPolling()
  pollingJobId = jobId
  const tick = async () => {
    if (disposed || pollingJobId !== jobId || isHidden() || inFlightJobId === jobId) return
    inFlightJobId = jobId
    try {
      const found = await apiUpdateJob(jobId)
      // A request in flight at unmount must not touch page state or schedule
      // the next tick: that is how polling used to outlive the page. If the tab
      // has since hidden, discard this result and fetch fresh state on return.
      if (disposed || pollingJobId !== jobId || isHidden()) return
      if (inFlightJobId === jobId) inFlightJobId = null
      pollError.value = null
      job.value = found.job
      if (found.job.status === 'SUCCEEDED') {
        // edge-mode jobs are not platform upgrades: nothing was updated, so
        // the toast and the celebration must name the switch instead.
        if (found.job.kind === 'edge-mode') {
          toasts.ok(t('settings.edgeSwitched', { target: found.job.edgeModeTarget ?? '' }))
        } else if (found.job.kind === 'scale-zero') {
          toasts.ok(
            found.job.scaleZeroTarget
              ? t('settings.scaleNowEnabled')
              : t('settings.scaleNowDisabled')
          )
        } else {
          toasts.ok(t('settings.platformUpdated', { version: found.job.targetVersion ?? '' }))
        }
        maybeCelebrateUpdate(found.job)
        stopPolling()
        await refreshStatus()
        return
      }
      if (found.job.status === 'FAILED' || found.job.status === 'INTERRUPTED') {
        toasts.err(
          found.job.error ??
            t('settings.jobFailed', {
              label:
                found.job.kind === 'edge-mode'
                  ? t('settings.edgeModeSwitchLabel')
                  : found.job.kind === 'scale-zero'
                    ? t('settings.scaleZeroSwitchLabel')
                    : t('settings.updateLabel'),
              status:
                found.job.status === 'INTERRUPTED'
                  ? t('settings.interruptedWord')
                  : t('settings.failedWord'),
            })
        )
        stopPolling()
        await refreshStatus()
        return
      }
    } catch (error) {
      if (disposed || pollingJobId !== jobId) return
      // The console container itself is recreated during a real upgrade. Keep
      // polling through that window instead of declaring the job lost.
      pollError.value = error instanceof Error ? error.message : String(error)
    } finally {
      if (inFlightJobId === jobId) inFlightJobId = null
    }
    if (disposed || pollingJobId !== jobId) return
    schedulePollTick()
  }
  pollTick = tick
  void tick()
}

// A finished upgrade is easy to miss when the operator is not watching the
// job card at the right second: surface one prominent dialog per succeeded
// job, whether the success is observed live through polling or discovered
// on a later visit. Dismissal is remembered per job so the dialog never
// nags twice for the same upgrade.
function celebratedKey(jobId: string) {
  return `openflare-update-celebrated-${jobId}`
}

function maybeCelebrateUpdate(found: { id: string; status: string; kind?: string }) {
  if (found.status !== 'SUCCEEDED') return
  // the celebration is platform-upgrade only — an edge-mode switch neither
  // recreates the console nor needs the reload prompt
  if (found.kind === 'edge-mode' || found.kind === 'scale-zero') return
  try {
    if (window.localStorage.getItem(celebratedKey(found.id))) return
  } catch {
    // storage can be unavailable (private mode) — the dialog simply reappears
  }
  successOpen.value = true
}

function dismissSuccess() {
  if (job.value) {
    try {
      window.localStorage.setItem(celebratedKey(job.value.id), '1')
    } catch {
      // best-effort persistence only
    }
  }
  finishedAck.value++
  successOpen.value = false
}

function reloadConsole() {
  // reloading is itself an acknowledgment of the finished upgrade — without
  // this the celebration dialog would resurface right after the reload
  if (job.value) {
    try {
      window.localStorage.setItem(celebratedKey(job.value.id), '1')
    } catch {
      // storage unavailable — worst case the dialog reappears once more
    }
  }
  window.location.reload()
}

onMounted(async () => {
  void refreshGitHubApps()
  void refreshGitInstallations()
  void refreshGitConnections()
  void refreshAdvisories()
  const appMarker = route.query.githubApp
  if (typeof appMarker === 'string') {
    if (appMarker === 'created') toasts.ok(t('settings.githubAppCreated'))
    else if (appMarker === 'installed') toasts.ok(t('settings.githubAppInstalled'))
    else if (appMarker === 'requested') toasts.ok(t('settings.githubAppRequested'))
    else toasts.err(t('settings.githubAppFailed', { marker: appMarker }))
    const query = { ...route.query }
    delete query.githubApp
    void router.replace({ query })
    if (appMarker === 'installed') void refreshGitInstallations()
  }
  // Without the updater profile there is no status to load: skip the
  // request instead of logging a failed one on this page too. The metrics
  // below render their unavailable state from the null status.
  if (updaterConfigured.value === null) await refreshAuth()
  if (updaterConfigured.value === false) {
    loading.value = false
  } else {
    await refreshStatus()
  }
  updateAvailability.latest.value = status.value?.updateAvailable
    ? status.value.latestVersion
    : null
  // Backend check on page entry, but do not toast interrupt the operator if
  // the registry or updater sidecar is unavailable.
  const active = status.value?.job
  const activeRunning = active?.status === 'QUEUED' || active?.status === 'RUNNING'
  if (status.value?.support.supported && !activeRunning) void checkUpdates(true)
})
onBeforeUnmount(() => {
  disposed = true
  stopPolling()
  if (typeof document !== 'undefined')
    document.removeEventListener('visibilitychange', onPollVisibilityChange)
})
</script>

<template>
  <div class="wrap pg-settings" style="display: flex; flex-direction: column; gap: 20px">
    <div style="display: flex; align-items: flex-end; justify-content: space-between; gap: 16px">
      <div>
        <div class="gl" style="margin-bottom: 6px">{{ t('settings.eyebrow') }}</div>
        <h1 style="margin: 0; font-size: 26px; font-weight: 600; letter-spacing: -0.03em">{{
          t('settings.title')
        }}</h1>
        <p class="muted" style="margin: 6px 0 0; font-size: 13.5px">
          {{ t('settings.subtitle') }}
        </p>
      </div>
    </div>

    <UiBanner v-if="loadError" tone="err" icon="warn">{{ loadError }}</UiBanner>
    <UiBanner v-else-if="status && !status.support.supported" tone="warn" icon="lock">
      {{ status.support.reason }}
    </UiBanner>
    <UiBanner v-else-if="updaterConfigured === false" tone="warn" icon="lock">
      {{ t('settings.updaterUnavailable') }}
    </UiBanner>
    <UiBanner
      v-else-if="visibleCheckFailureKind"
      tone="warn"
      icon="warn"
      data-update-check-failed
    >
      {{ t(updateCheckFailureMessageKey(visibleCheckFailureKind)) }}
    </UiBanner>
    <UiBanner v-else-if="status?.incompleteVersion" tone="info" icon="info">
      {{ t('settings.incompleteVersion', { version: status.incompleteVersion }) }}
    </UiBanner>

    <section class="card pu" data-platform-update>
      <div class="ch-h">
        <div style="min-width: 0">
          <span class="t">{{ t('settings.platformUpdate') }}</span>
          <span class="muted" style="font-size: 12.5px">{{
            t('settings.platformUpdateHint')
          }}</span>
        </div>
        <UiButton
          variant="secondary"
          size="sm"
          :disabled="checking || loading"
          data-check-updates
          @click="checkUpdates()"
        >
          <UiIcon name="redo" :size="12" />{{
            checking ? t('common.checking') : t('settings.checkUpdates')
          }}
        </UiButton>
      </div>

      <!-- One state at a time: what is happening now, and the one action it needs. -->
      <UiSkeleton v-if="statusLoading" :lines="3" />
      <div v-else-if="jobActive && platformJob" class="pu-state update-job" data-pu-state="running">
        <div class="pu-head">
          <div class="pu-title">
            <UiIcon name="spin" :size="13" class="job-spin" />
            {{ t('settings.updateInProgress', { version: platformJob.targetVersion }) }}
            <UiBadge :tone="statusTone" dot>{{ jobStatusLabel(platformJob.status) }}</UiBadge>
          </div>
          <span class="muted pu-pct">{{ progress }}%</span>
        </div>
        <div class="progress"><i :style="{ width: `${progress}%` }"></i></div>
        <div class="pu-step muted">
          <span>{{ stepInfo.label }}</span>
          <UiBadge :tone="impactTone" dot>{{ impactText }}</UiBadge>
          <span class="mono pu-id">{{ platformJob.id }}</span>
        </div>
        <UiBanner v-if="pollError" tone="info" icon="redo">
          {{ t('settings.reconnecting') }}
        </UiBanner>
        <details v-if="platformJob.log?.length" class="pu-log">
          <summary>{{ t('settings.showLog') }}</summary>
          <pre class="update-log">{{ platformJob.log.join('\n') }}</pre>
        </details>
      </div>

      <div
        v-else-if="platformJob && showFinishedJob"
        class="pu-state update-job"
        data-pu-state="finished"
      >
        <div class="pu-head">
          <div class="pu-title">
            <UiBadge :tone="platformJob.status === 'SUCCEEDED' ? 'ok' : 'err'" dot>{{
              jobStatusLabel(platformJob.status)
            }}</UiBadge>
            <template v-if="platformJob.status === 'SUCCEEDED'"
              >{{ t('settings.upgradedTo', { version: platformJob.targetVersion }) }}</template
            >
            <template v-else>{{
              t('settings.upgradeUnfinished', { version: platformJob.targetVersion })
            }}</template>
            <span class="mono pu-id">{{ platformJob.id }}</span>
          </div>
          <UiButton
            v-if="platformJob.status === 'SUCCEEDED'"
            variant="primary"
            size="sm"
            @click="reloadConsole"
          >
            {{ t('settings.reloadConsole') }}
          </UiButton>
          <span v-else class="muted pu-pct">{{ progress }}% · {{ stepInfo.label }}</span>
        </div>
        <UiErrorDetail v-if="platformJob.error" :error="platformJob.error" />
        <details v-if="platformJob.log?.length" class="pu-log">
          <summary>{{ t('settings.showLog') }}</summary>
          <pre class="update-log">{{ platformJob.log.join('\n') }}</pre>
        </details>
      </div>

      <div
        v-if="!statusLoading && !jobActive && updateAvailable && latestVersion"
        class="pu-head"
        data-pu-state="available"
      >
        <div>
          <div class="pu-title">
            <span class="mono">{{ currentVersion }} → {{ latestVersion }}</span>
            <UiBadge tone="warn" dot>{{ t('settings.state.available') }}</UiBadge>
          </div>
          <div class="muted pu-sub">{{ t('settings.updateNote') }}</div>
        </div>
        <UiButton variant="primary" :disabled="!canUpgrade" @click="openConfirm">
          <UiIcon name="arrup" />{{ t('settings.upgradeTo', { version: latestVersion }) }}
        </UiButton>
      </div>
      <div
        v-else-if="!statusLoading && !jobActive && !showFinishedJob"
        class="pu-head"
        data-pu-state="current"
      >
        <div class="pu-title">
          <UiBadge :tone="lastCheckFailed ? 'warn' : supported ? 'ok' : 'warn'" dot>{{
            lastCheckFailed
              ? t('settings.state.lastCheckFailed')
              : supported
                ? t('settings.state.upToDate')
                : t('settings.state.manual')
          }}</UiBadge>
          <span>{{ lastCheckFailed ? t('settings.lastCheckFailedBody') : t('settings.noUpdate') }}</span>
        </div>
        <span class="muted pu-sub">{{
          status?.checkedAt
            ? t('settings.checkedAt', {
                time: formatDate(status.checkedAt),
              })
            : t('settings.notChecked')
        }}</span>
      </div>

      <div v-if="upgradeAdvisories.length" class="upgrade-advisories" data-upgrade-advisories>
        <div v-for="advisory in upgradeAdvisories" :key="advisory.id" class="upgrade-advisory">
          <UiBadge
            :tone="
              advisory.severity === 'critical' || advisory.severity === 'high'
                ? 'err'
                : advisory.severity === 'medium'
                  ? 'warn'
                  : 'info'
            "
            dot
          >
            {{ advisorySeverityLabel(advisory.severity) }}
          </UiBadge>
          <div class="upgrade-advisory-body">
            <b>{{ advisory.title }}</b>
            <span class="muted"> {{ advisory.summary }}</span>
            <div v-if="advisory.fixedIn" class="upgrade-advisory-fixed">
              <I18nText v-if="advisoryFixedNow(advisory.fixedIn)" keypath="settings.fixedInResolves"
                ><template #version
                  ><span
                    class="mono"
                    :class="{ 'fixed-target': advisoryFixedNow(advisory.fixedIn) }"
                  >
                    {{ advisory.fixedIn }}
                  </span></template
                ></I18nText
              >
              <I18nText v-else keypath="settings.fixedIn"
                ><template #version
                  ><span class="mono">{{ advisory.fixedIn }}</span></template
                ></I18nText
              >
            </div>
          </div>
          <a
            v-if="safeHttpUrl(advisory.url, { allow: ['https:'] })"
            :href="safeHttpUrl(advisory.url, { allow: ['https:'] }) ?? undefined"
            target="_blank"
            rel="noopener noreferrer"
            >{{ t('settings.details') }}</a
          >
        </div>
      </div>

      <!-- Settings that shape discovery, kept quiet below the state. -->
      <div v-if="!statusLoading" class="pu-foot">
        <div class="pu-channel">
          <span>{{ t('settings.updateChannel') }}</span>
          <UiBadge
            :tone="updateChannelCurrent === 'rc' ? 'warn' : 'ok'"
            dot
            :title="
              updateChannelCurrent === 'rc'
                ? t('settings.channelRcHint')
                : t('settings.channelStableHint')
            "
            >{{ updateChannelCurrent }}</UiBadge
          >
          <span
            v-if="advisoryFeedUnavailable"
            class="muted upgrade-advisory-unavailable"
            data-advisory-unavailable
          >
            · {{ t('settings.advisoryUnavailable') }}
          </span>
        </div>
        <UiButton
          v-if="updateChannel?.available"
          variant="secondary"
          size="sm"
          :disabled="jobActive || channelSwitching"
          @click="openChannelSwitch"
        >
          {{ t('settings.switchTo', { target: updateChannelTarget }) }}
        </UiButton>
      </div>
    </section>

    <div style="display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 12px">
      <UiMetricCard :label="t('settings.metric.currentRelease')">
        <template #value
          ><UiSkeleton v-if="statusLoading" width="72px" height="22px" /><span
            v-else
            class="mono"
            >{{ currentVersion }}</span
          ></template
        >
        <UiMetricFoot>{{
          statusLoading
            ? t('common.loading')
            : (status?.currentVersionSource ?? t('common.unavailable'))
        }}</UiMetricFoot>
      </UiMetricCard>
      <UiMetricCard :label="t('settings.metric.latestStable')">
        <template #value
          ><UiSkeleton v-if="statusLoading" width="72px" height="22px" /><span
            v-else
            class="mono"
            >{{ latestVersion ?? '—' }}</span
          ></template
        >
        <UiMetricFoot>{{
          statusLoading
            ? t('common.loading')
            : status?.checkedAt
              ? formatDate(status.checkedAt)
              : t('settings.notChecked')
        }}</UiMetricFoot>
      </UiMetricCard>
      <UiMetricCard :label="t('settings.metric.updateState')">
        <template #value>
          <UiSkeleton v-if="statusLoading" width="72px" height="22px" />
          <span v-else style="display: inline-flex; align-items: center; gap: 7px">
            <UiBadge :tone="statusTone" dot>{{ statusText }}</UiBadge>
            <UiIcon v-if="jobActive" name="spin" :size="12" class="job-spin" />
          </span>
        </template>
        <UiMetricFoot>{{ t('settings.singleTrain') }}</UiMetricFoot>
      </UiMetricCard>
      <UiMetricCard :label="t('settings.metric.registry')">
        <template #value
          ><UiSkeleton v-if="statusLoading" width="72px" height="22px" /><span
            v-else
            class="mono"
            style="font-size: 13px"
            >{{ status?.registry ?? '—' }}</span
          ></template
        >
        <UiMetricFoot>{{
          statusLoading ? t('common.loading') : (status?.mode ?? t('common.unavailable'))
        }}</UiMetricFoot>
      </UiMetricCard>
    </div>


    <InstallationAbout />
    <TeamMembers />
    <SecurityTwoFactor />
    <SecurityStepUp />
    <SecuritySessions />
    <RuntimeSettings />

    <section class="card" style="padding: 16px; display: flex; flex-direction: column; gap: 14px">
      <div class="ch-h">
        <span class="t">{{ t('settings.edgeProxy') }}</span>
        <span class="muted" style="font-size: 12.5px">{{ t('settings.edgeProxyHint') }}</span>
      </div>

      <UiSkeleton v-if="statusLoading" :lines="3" />
      <div
        v-else
        style="display: flex; align-items: center; justify-content: space-between; gap: 14px"
      >
        <div style="display: flex; flex-direction: column; gap: 4px">
          <div
            style="font-size: 14px; font-weight: 600; display: flex; align-items: center; gap: 8px"
          >
            <UiBadge
              :tone="
                edgeModeCurrent === 'proxied'
                  ? 'ok'
                  : edgeModeCurrent === 'dns-only'
                    ? 'warn'
                    : 'neu'
              "
              dot
              >{{ edgeModeLabel }}</UiBadge
            >
            <span
              v-if="edgeMode?.baseDomain"
              class="mono"
              style="font-size: 12.5px; font-weight: 400; opacity: 0.75"
              >*.{{ edgeMode.baseDomain }}</span
            >
          </div>
          <div class="muted" style="font-size: 12.5px; max-width: 640px">
            <template v-if="edgeModeCurrent === 'proxied'">
              {{ t('settings.edgeProxiedHint') }}
            </template>
            <template v-else-if="edgeModeCurrent === 'dns-only'">
              {{ t('settings.edgeDnsOnlyHint') }}
            </template>
            <template v-else>
              {{ t('settings.edgeUnknownHint') }}
            </template>
          </div>
        </div>
        <UiButton
          v-if="
            edgeMode?.available && (edgeModeCurrent === 'proxied' || edgeModeCurrent === 'dns-only')
          "
          variant="secondary"
          :disabled="jobActive || edgeSwitching"
          @click="openEdgeSwitch"
        >
          <UiIcon name="redo" />{{ t('settings.switchTo', { target: edgeTargetMode }) }}
        </UiButton>
      </div>

      <div v-if="edgeModeJob" style="border-top: 1px solid var(--b1); padding-top: 14px">
        <div style="display: flex; align-items: center; gap: 8px">
          <UiBadge
            :tone="
              edgeModeJob.status === 'SUCCEEDED'
                ? 'ok'
                : edgeModeJob.status === 'FAILED' || edgeModeJob.status === 'INTERRUPTED'
                  ? 'err'
                  : 'info'
            "
            dot
            >{{ jobStatusLabel(edgeModeJob.status) }}</UiBadge
          >
          <UiIcon
            v-if="isActiveJobStatus(edgeModeJob.status)"
            name="spin"
            :size="13"
            class="job-spin"
          />
          <span class="muted" style="font-size: 12.5px">{{
            t('settings.edgeSwitchingTo', {
              target: edgeModeJob.edgeModeTarget ?? '',
              step: edgeModeJob.step,
            })
          }}</span>
        </div>
        <UiErrorDetail
          v-if="edgeModeJob.error"
          :error="edgeModeJob.error"
          style="margin-top: 10px"
        />
        <pre v-if="edgeModeJob.log?.length" class="update-log">{{
          edgeModeJob.log.join('\n')
        }}</pre>
      </div>
    </section>

    <section class="card" style="padding: 16px; display: flex; flex-direction: column; gap: 14px">
      <div class="ch-h">
        <span class="t">{{ t('settings.scaleToZero') }}</span>
        <span class="muted" style="font-size: 12.5px">{{ t('settings.scaleToZeroHint') }}</span>
      </div>

      <UiSkeleton v-if="statusLoading" :lines="3" />
      <div
        v-else
        style="display: flex; align-items: center; justify-content: space-between; gap: 14px"
      >
        <div style="display: flex; flex-direction: column; gap: 4px">
          <div
            style="font-size: 14px; font-weight: 600; display: flex; align-items: center; gap: 8px"
          >
            <UiBadge
              :tone="
                scaleZero?.enabled === true ? 'ok' : scaleZero?.enabled === false ? 'warn' : 'neu'
              "
              dot
              >{{ scaleZeroLabel }}</UiBadge
            >
            <span
              v-if="scaleZero?.idleMs"
              class="mono"
              style="font-size: 12.5px; font-weight: 400; opacity: 0.75"
              >{{
                t('settings.idleMinutes', { minutes: Math.round(scaleZero.idleMs / 60000) })
              }}</span
            >
          </div>
          <div class="muted" style="font-size: 12.5px; max-width: 680px">
            <template v-if="scaleZero?.enabled">
              {{ t('settings.scaleEnabledHint') }}
            </template>
            <template v-else-if="scaleZero?.enabled === false">
              {{ t('settings.scaleDisabledHint') }}
            </template>
            <template v-else>
              {{ t('settings.scaleUnknownHint') }}
            </template>
          </div>
          <div v-if="scaleZero?.error" class="muted" style="font-size: 12px; color: var(--warn)">{{
            scaleZero.error
          }}</div>
        </div>
        <UiButton
          v-if="scaleZero?.available && scaleZero.enabled !== null"
          variant="secondary"
          :disabled="jobActive || scaleSwitching"
          @click="openScaleSwitch"
        >
          <UiIcon name="redo" />{{ scaleZeroTarget ? t('common.enable') : t('common.disable') }}
        </UiButton>
      </div>

      <div v-if="scaleZeroJob" style="border-top: 1px solid var(--b1); padding-top: 14px">
        <div style="display: flex; align-items: center; gap: 8px">
          <UiBadge
            :tone="
              scaleZeroJob.status === 'SUCCEEDED'
                ? 'ok'
                : scaleZeroJob.status === 'FAILED' || scaleZeroJob.status === 'INTERRUPTED'
                  ? 'err'
                  : 'info'
            "
            dot
            >{{ jobStatusLabel(scaleZeroJob.status) }}</UiBadge
          >
          <span class="muted" style="font-size: 12.5px">{{
            t(
              scaleZeroJob.scaleZeroTarget
                ? 'settings.scaleSwitchingEnable'
                : 'settings.scaleSwitchingDisable',
              { step: scaleZeroJob.step }
            )
          }}</span>
        </div>
        <UiErrorDetail
          v-if="scaleZeroJob.error"
          :error="scaleZeroJob.error"
          style="margin-top: 10px"
        />
        <pre v-if="scaleZeroJob.log?.length" class="update-log">{{
          scaleZeroJob.log.join('\n')
        }}</pre>
      </div>
    </section>

    <GitHubAppSettings
      :apps="gitHubApps"
      :loading="gitHubAppsLoading"
      :error="gitHubAppsError"
      @refresh="refreshGitHubApps"
    />

    <GitConnections
      v-model:provider="gitConnectionForm.provider"
      v-model:display-name="gitConnectionForm.displayName"
      v-model:base-url="gitConnectionForm.baseUrl"
      v-model:token-username="gitConnectionForm.tokenUsername"
      v-model:access-token="gitConnectionForm.accessToken"
      v-model:status="gitConnectionForm.status"
      v-model:rotate-webhook-secret="gitConnectionForm.rotateWebhookSecret"
      :connections="gitConnections"
      :loading="gitConnectionsLoading"
      :error="gitConnectionsDisplayError"
      :error-code="gitConnectionsActionError?.code ?? null"
      :pending="gitConnectionAction.pending.value || gitConnectionItemLoading"
      :dialog-open="gitConnectionDialogOpen"
      :editing="Boolean(gitConnectionEditingId)"
      :form-error="gitConnectionFormDisplayError"
      :form-error-code="gitConnectionFormActionError?.code ?? null"
      :field-errors="gitConnectionFieldErrors"
      :webhook-secret="gitConnectionWebhookSecret"
      :webhook-secret-path="gitConnectionWebhookSecretPath"
      @add="openGitConnectionAdd"
      @edit="openGitConnectionEdit"
      @cancel="closeGitConnectionDialog"
      @save="saveGitConnection"
      @dismiss-secret="dismissGitConnectionWebhookSecret"
      @clear-field="gitConnectionFieldErrors[$event] = ''"
    />

    <GitInstallations
      v-model:installation-id="gitInstallationForm.installationId"
      v-model:app-id="gitInstallationForm.appId"
      v-model:account-login="gitInstallationForm.accountLogin"
      v-model:account-type="gitInstallationForm.accountType"
      v-model:status="gitInstallationForm.status"
      v-model:private-key-secret-ref="gitInstallationForm.privateKeySecretRef"
      v-model:webhook-secret-ref="gitInstallationForm.webhookSecretRef"
      :installations="gitInstallations"
      :loading="gitInstallationsLoading"
      :unavailable="gitInstallationsUnavailable"
      :error="gitInstallationsDisplayError"
      :load-error="gitInstallationsError"
      :error-code="gitInstallationsActionError?.code ?? null"
      :pending="gitInstallationAction.pending.value"
      :dialog-open="gitInstallationDialogOpen"
      :editing="gitInstallationEditing"
      :form-error="gitInstallationFormDisplayError"
      :form-error-code="gitInstallationFormActionError?.code ?? null"
      :field-errors="gitInstallationFieldErrors"
      @add="openGitInstallationAdd"
      @edit="openGitInstallationEdit"
      @cancel="closeGitInstallationDialog"
      @save="saveGitInstallation"
      @transition="transitionGitInstallation"
      @refresh="refreshGitInstallations"
      @clear-field="gitInstallationFieldErrors[$event] = ''"
    />

    <UiDialog
      :open="gitInstallationSuspendConfirm !== null"
      :label="t('gitInstallations.suspendDialogLabel')"
      width="460px"
      alert
      @close="gitInstallationSuspendConfirm = null"
    >
      <template #title>
        {{ t('gitInstallations.suspendTitle', { login: gitInstallationSuspendConfirm?.accountLogin ?? '' }) }}
      </template>
      <div class="dlg-body">
        <p class="muted" style="font-size: 13px; margin: 0">
          {{
            gitInstallationSuspendConfirm
              ? gitInstallationSuspendAffected(gitInstallationSuspendConfirm)
              : ''
          }}
          {{ t('gitInstallations.suspendBody') }}
        </p>
        <div class="dlg-acts">
          <UiButton
            variant="secondary"
            :disabled="gitInstallationAction.pending.value"
            @click="gitInstallationSuspendConfirm = null"
            >{{ t('common.cancel') }}</UiButton
          >
          <UiButton
            variant="primary"
            style="background: var(--err)"
            :disabled="gitInstallationAction.pending.value"
            @click="confirmGitInstallationSuspend"
            >{{
              gitInstallationAction.pending.value
                ? t('gitInstallations.suspending')
                : t('gitInstallations.suspendConfirm')
            }}</UiButton
          >
        </div>
      </div>
    </UiDialog>

    <Teleport to="body">
      <UiDialog
        :open="successOpen && platformJob"
        :label="t('settings.updateComplete')"
        width="440px"
        alert
        @close="dismissSuccess"
      >
        <div
          style="
            padding: 20px 18px 0;
            display: flex;
            flex-direction: column;
            align-items: center;
            gap: 10px;
            text-align: center;
          "
        >
          <span class="success-badge"><UiIcon name="check" :size="26" /></span>
          <div style="font-weight: 700; font-size: 17px">{{ t('settings.updateComplete') }}</div>
          <div class="muted" style="font-size: 13.5px">
            {{ t('settings.updateCompleteBody', { version: platformJob!.targetVersion }) }}
          </div>
        </div>
        <div style="padding: 14px 18px 18px; display: flex; flex-direction: column; gap: 14px">
          <p class="muted" style="font-size: 13px; margin: 0; text-align: center">
            {{ t('settings.reloadNote') }}
          </p>
          <div style="display: flex; justify-content: center; gap: 8px">
            <UiButton variant="secondary" type="button" @click="dismissSuccess">{{
              t('common.later')
            }}</UiButton>
            <UiButton variant="primary" type="button" @click="reloadConsole">{{
              t('settings.reloadConsole')
            }}</UiButton>
          </div>
        </div>
      </UiDialog>

      <UiDialog
        :open="confirmOpen"
        :label="t('settings.upgradeTitle', { version: latestVersion ?? '' })"
        width="470px"
        alert
        :static="starting"
        @close="!starting && (confirmOpen = false)"
      >
        <div class="dlg-h">
          {{ t('settings.upgradeTitle', { version: latestVersion ?? '' }) }}
        </div>
        <form class="dlg-body" @submit.prevent="submitUpdate">
          <p class="muted" style="font-size: 13px; margin: 0">
            {{ t('settings.upgradeBody') }}
          </p>
          <ul class="upgrade-impact">
            <li>
              {{
                tenantHoldSeconds > 0
                  ? t('settings.upgradeTenantImpact', { seconds: tenantHoldSeconds })
                  : t('settings.upgradeTenantImpactDisabled')
              }}
            </li>
            <li>{{ t('settings.upgradeCannotCancel') }}</li>
            <li>{{ t('settings.upgradeRollbackNote') }}</li>
          </ul>
          <div v-if="upgradeReleaseNotes.length" class="update-notes">
            <div class="update-notes-label">{{ t('settings.updateNotesLabel') }}</div>
            <div
              class="update-notes-scroll"
              tabindex="0"
              :aria-label="t('settings.updateNotesAria')"
            >
              <section v-for="notesVersion in upgradeReleaseNotes" :key="notesVersion.version">
                <div class="update-notes-version">
                  <span class="mono">{{ notesVersion.version }}</span>
                  <span v-if="notesVersion.title"> — {{ notesVersion.title }}</span>
                </div>
                <ul v-if="notesVersion.entries.length">
                  <li v-for="(entry, index) in notesVersion.entries" :key="index">{{ entry }}</li>
                </ul>
                <p v-else class="update-notes-empty">{{ t('settings.updateNotesEmpty') }}</p>
              </section>
            </div>
          </div>
          <label>
            <span class="muted">{{
              t('settings.typeToConfirm', { version: latestVersion ?? '' })
            }}</span>
            <input v-model="confirmText" :placeholder="latestVersion ?? ''" autofocus />
          </label>
          <p v-if="upgradeError" role="alert" class="settings-switch-error">{{ upgradeError }}</p>
          <div class="dlg-acts">
            <UiButton
              variant="secondary"
              type="button"
              :disabled="starting"
              @click="!starting && (confirmOpen = false)"
              >{{ t('common.cancel') }}</UiButton
            >
            <UiButton
              variant="primary"
              type="submit"
              :disabled="starting || confirmText !== latestVersion"
            >
              {{ starting ? t('settings.starting') : t('settings.startUpgrade') }}
            </UiButton>
          </div>
        </form>
      </UiDialog>

      <UiDialog
        :open="channelSwitchOpen"
        :label="t('settings.channelDialogTitle')"
        width="500px"
        alert
        :static="channelSwitching"
        @close="!channelSwitching && (channelSwitchOpen = false)"
      >
        <div class="dlg-h">
          {{ t('settings.channelDialogHeading', { target: updateChannelTarget }) }}
        </div>
        <form class="dlg-body" @submit.prevent="submitChannelSwitch">
          <p class="muted" style="font-size: 13px; margin: 0">
            <I18nText v-if="channelBodyKey === 'settings.channelRcBody'" keypath="settings.channelRcBody">
              <template #version><span class="mono">vX.Y.Z-rc.N</span></template>
            </I18nText>
            <I18nText v-else keypath="settings.channelStableBody">
              <template #version><span class="mono">vX.Y.Z</span></template>
            </I18nText>
          </p>
          <label>
            <span class="muted"
              ><I18nText keypath="settings.typeToConfirm" :params="{ version: updateChannelTarget }">
                <template #version
                  ><span class="mono">{{ updateChannelTarget }}</span></template
                ></I18nText
              ></span
            >
            <input v-model="channelSwitchText" :placeholder="updateChannelTarget" autofocus />
          </label>
          <p v-if="channelSwitchError" role="alert" class="settings-switch-error">{{
            channelSwitchError
          }}</p>
          <div class="dlg-acts">
            <UiButton
              variant="secondary"
              type="button"
              :disabled="channelSwitching"
              @click="!channelSwitching && (channelSwitchOpen = false)"
              >{{ t('common.cancel') }}</UiButton
            >
            <UiButton
              variant="primary"
              type="submit"
              :disabled="channelSwitching || channelSwitchText !== updateChannelTarget"
            >
              {{ channelSwitching ? t('settings.switching') : t('settings.switchChannel') }}
            </UiButton>
          </div>
        </form>
      </UiDialog>

      <UiDialog
        :open="scaleSwitchOpen"
        :label="t('settings.scaleDialogTitle')"
        width="500px"
        alert
        :static="scaleSwitching"
        @close="!scaleSwitching && (scaleSwitchOpen = false)"
      >
        <div class="dlg-h">
          {{
            scaleZeroTarget
              ? t('settings.scaleDialogHeadingEnable')
              : t('settings.scaleDialogHeadingDisable')
          }}
        </div>
        <form class="dlg-body" @submit.prevent="submitScaleSwitch">
          <p class="muted" style="font-size: 13px; margin: 0">
            <I18nText keypath="settings.scaleBody">
              <template #file><span class="mono">of-host.toml</span></template>
            </I18nText>
          </p>
          <p v-if="scaleZeroTarget" class="muted" style="font-size: 13px; margin: 0">
            <I18nText keypath="settings.scaleEnabledAfter">
              <template #duration
                ><span class="mono">{{ formatDuration(scaleZero?.idleMs ?? 600000) }}</span></template
              >
            </I18nText>
          </p>
          <p v-else class="muted" style="font-size: 13px; margin: 0">
            {{ t('settings.scaleDisabledAfter') }}
          </p>
          <label>
            <span class="muted"
              ><I18nText
                keypath="settings.typeToConfirm"
                :params="{ version: scaleZeroTargetLabel }"
              >
                <template #version
                  ><span class="mono">{{ scaleZeroTargetLabel }}</span></template
                ></I18nText
              ></span
            >
            <input v-model="scaleSwitchText" :placeholder="scaleZeroTargetLabel" autofocus />
          </label>
          <p v-if="scaleSwitchError" role="alert" class="settings-switch-error">{{
            scaleSwitchError
          }}</p>
          <div class="dlg-acts">
            <UiButton
              variant="secondary"
              type="button"
              :disabled="scaleSwitching"
              @click="!scaleSwitching && (scaleSwitchOpen = false)"
              >{{ t('common.cancel') }}</UiButton
            >
            <UiButton
              variant="primary"
              type="submit"
              :disabled="scaleSwitching || scaleSwitchText !== scaleZeroTargetLabel"
            >
              {{
                scaleSwitching
                  ? t('settings.starting')
                  : scaleZeroTarget
                    ? t('settings.enableScaleToZero')
                    : t('settings.disableScaleToZero')
              }}
            </UiButton>
          </div>
        </form>
      </UiDialog>

      <UiDialog
        :open="edgeSwitchOpen"
        :label="t('settings.edgeDialogTitle')"
        width="500px"
        alert
        :static="edgeSwitching"
        @close="!edgeSwitching && (edgeSwitchOpen = false)"
      >
        <div class="dlg-h">
          {{ t('settings.edgeDialogHeading', { target: edgeTargetMode }) }}
        </div>
        <form class="dlg-body" @submit.prevent="submitEdgeSwitch">
          <p class="muted" style="font-size: 13px; margin: 0">
            <I18nText keypath="settings.edgeBody">
              <template #wildcard
                ><span class="mono">*.{{ edgeMode?.baseDomain }}</span></template
              >
            </I18nText>
          </p>
          <p v-if="edgeTargetMode === 'proxied'" class="muted" style="font-size: 13px; margin: 0">
            {{ t('settings.edgeProxiedAfter') }}
          </p>
          <p v-else class="muted" style="font-size: 13px; margin: 0">
            {{ t('settings.edgeDnsOnlyAfter') }}
          </p>
          <p
            v-if="edgeTargetMode === 'proxied'"
            style="
              font-size: 13px;
              margin: 0;
              padding: 10px 12px;
              border: 1px solid var(--warn);
              border-radius: 6px;
              color: var(--warn);
            "
          >
            <I18nText keypath="settings.edgePreflight">
              <template #mode
                ><strong>{{ t('settings.edgeTlsModeFull') }}</strong></template
              >
              <template #strict
                ><strong>{{ t('settings.edgeTlsModeFullStrict') }}</strong></template
              >
            </I18nText>
          </p>
          <label>
            <span class="muted"
              ><I18nText keypath="settings.typeToConfirm" :params="{ version: edgeTargetMode }">
                <template #version><span class="mono">{{ edgeTargetMode }}</span></template>
              </I18nText></span
            >
            <input v-model="edgeSwitchText" :placeholder="edgeTargetMode" autofocus />
          </label>
          <p v-if="edgeSwitchError" role="alert" class="settings-switch-error">{{
            edgeSwitchError
          }}</p>
          <div class="dlg-acts">
            <UiButton
              variant="secondary"
              type="button"
              :disabled="edgeSwitching"
              @click="!edgeSwitching && (edgeSwitchOpen = false)"
              >{{ t('common.cancel') }}</UiButton
            >
            <UiButton
              variant="primary"
              type="submit"
              :disabled="edgeSwitching || edgeSwitchText !== edgeTargetMode"
            >
              {{ edgeSwitching ? t('settings.starting') : t('settings.switchEdgeMode') }}
            </UiButton>
          </div>
        </form>
      </UiDialog>
    </Teleport>
  </div>
</template>

<style>
.settings-switch-error {
  margin: 0;
  color: var(--err);
  font-size: 12.5px;
}
.pg-settings .job-spin {
  color: var(--t3);
  flex: 0 0 auto;
}
.pg-settings .progress {
  height: 6px;
  border-radius: 999px;
  background: var(--s2);
  overflow: hidden;
}
.pg-settings .progress i {
  display: block;
  height: 100%;
  border-radius: inherit;
  background: var(--accent);
  transition: width 0.35s ease;
}
.dlg .upgrade-impact {
  margin: 0;
  padding-left: 18px;
  display: flex;
  flex-direction: column;
  gap: 6px;
  color: var(--t2);
  font-size: 12.5px;
  line-height: 1.45;
}
.dlg .update-notes {
  display: flex;
  flex-direction: column;
  gap: 7px;
}
.dlg .update-notes-label {
  font-size: 12px;
  font-weight: 650;
  color: var(--t2);
}
.dlg .update-notes-scroll {
  height: 220px;
  min-height: 0;
  overflow-y: auto;
  border: 1px solid var(--b1);
  border-radius: 8px;
  background: var(--s2);
  padding: 11px 12px;
}
.dlg .update-notes-scroll section + section {
  margin-top: 14px;
  padding-top: 12px;
  border-top: 1px solid var(--b1);
}
.dlg .update-notes-version {
  font-size: 12.5px;
  font-weight: 650;
  color: var(--t1);
  margin-bottom: 7px;
}
.dlg .update-notes-scroll ul {
  margin: 0;
  padding-left: 18px;
  color: var(--t2);
  font-size: 12.5px;
  line-height: 1.48;
}
.dlg .update-notes-scroll li + li {
  margin-top: 6px;
}
.dlg .update-notes-empty {
  margin: 0;
  color: var(--t3);
  font-size: 12px;
}
.pg-settings .update-log {
  margin: 12px 0 0;
  max-height: 280px;
  overflow: auto;
  padding: 10px;
  border: 1px solid var(--b1);
  border-radius: 8px;
  background: var(--s2);
  color: var(--t2);
  font-size: 11.5px;
  line-height: 1.5;
  white-space: pre-wrap;
}
.success-badge {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 52px;
  height: 52px;
  border-radius: 50%;
  background: color-mix(in srgb, var(--ok) 15%, transparent);
  color: var(--ok, #3fb950);
  border: 1px solid var(--ok, #3fb950);
}
.upgrade-advisories {
  display: flex;
  flex-direction: column;
  gap: 8px;
  border-top: 1px solid var(--b1);
  padding-top: 12px;
}
.upgrade-advisory {
  display: flex;
  align-items: flex-start;
  gap: 10px;
  font-size: 12.5px;
  line-height: 1.45;
}
.upgrade-advisory-body {
  min-width: 0;
  flex: 1;
}
.upgrade-advisory-fixed {
  margin-top: 2px;
}
.upgrade-advisory-fixed .fixed-target {
  font-weight: 700;
  color: var(--ok, #2f9e63);
}
.upgrade-advisory-unavailable {
  font-size: 12px;
}
.pu {
  padding: 16px;
  display: flex;
  flex-direction: column;
  gap: 14px;
}
.pu-state {
  display: flex;
  flex-direction: column;
  gap: 10px;
}
.pu-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 14px;
}
.pu-title {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px;
  font-size: 14px;
  font-weight: 600;
}
.pu-sub {
  margin-top: 4px;
  font-size: 12.5px;
}
.pu-pct {
  font-size: 12px;
  white-space: nowrap;
}
.pu-step {
  display: flex;
  align-items: center;
  gap: 8px;
  font-size: 12px;
}
.pu-id {
  font-size: 11.5px;
  font-weight: 400;
  color: var(--t3);
}
.pu-log summary {
  cursor: pointer;
  font-size: 12px;
  color: var(--t2);
}
.pu-log .update-log {
  margin-top: 8px;
}
.pu-foot {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  border-top: 1px solid var(--b1);
  padding-top: 12px;
}
.pu-channel {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px;
  font-size: 12.5px;
  color: var(--t2);
}
</style>
