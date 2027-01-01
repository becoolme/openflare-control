<script setup lang="ts">
import {
  ConsoleApiError,
  apiCreateGitConnection,
  apiGitConnection,
  apiGitConnections,
  apiGitHubApps,
  apiGitInstallations,
  apiPatchGitConnection,
  apiPutGitInstallation,
  type GitConnectionInfo,
  type GitHubAppInfo,
  type GitInstallationInfo,
  type GitInstallationStatus,
} from '~/composables/useConsoleApi'
import { useToasts } from '~/composables/useToast'
import { useI18n } from '~/composables/useI18n'
import { useDirtyGuard } from '~/composables/useDirtyGuard'
import { sameVersionValue } from '~/utils/versionDiff'
import type { ActionErrorInfo } from '~/composables/useAction'
import { focusControlById, isFieldValidationStatus, serverErrorField } from '~/utils/formValidation'
import { firstQueryValue } from '~/utils/nav'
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
import type { GitProviderRemoveTarget } from '~/components/GitProviderRemoveDialog.vue'

const { t } = useI18n()
const route = useRoute()
const router = useRouter()
const toasts = useToasts()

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
  return t(
    count === 1 ? 'gitInstallations.suspendAffectedOne' : 'gitInstallations.suspendAffectedMany',
    {
      count,
    }
  )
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
  Object.assign(
    gitConnectionFieldErrors,
    validateGitConnectionDraftFields(gitConnectionForm, mode, t)
  )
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
      success: editing ? t('settings.gitConnectionUpdated') : t('settings.gitConnectionCreated'),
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

/* Removed installations stay readable through the API (deployments still
 * reference them) but are no longer something to manage here. */
const visibleGitInstallations = computed(() =>
  gitInstallations.value.filter((installation) => installation.status !== 'REMOVED')
)

const gitProviderRemoveTarget = ref<GitProviderRemoveTarget | null>(null)

function removeGitConnection(connection: GitConnectionInfo) {
  gitProviderRemoveTarget.value = {
    kind: 'connection',
    id: connection.connectionId,
    name: connection.displayName,
    bindings: connection.bindings,
  }
}

function removeGitInstallation(installation: GitInstallationInfo) {
  gitProviderRemoveTarget.value = {
    kind: 'installation',
    id: installation.installationId,
    name: installation.accountLogin,
    bindings: installation.bindings,
  }
}

async function gitProviderRemoved(target: GitProviderRemoveTarget) {
  gitProviderRemoveTarget.value = null
  if (target.kind === 'connection') await refreshGitConnections()
  else await refreshGitInstallations()
}

onMounted(() => {
  void refreshGitHubApps()
  void refreshGitInstallations()
  void refreshGitConnections()
  const appMarker = firstQueryValue(route.query.githubApp)
  if (appMarker === null) return
  if (appMarker === 'created') toasts.ok(t('settings.githubAppCreated'))
  else if (appMarker === 'installed') toasts.ok(t('settings.githubAppInstalled'))
  else if (appMarker === 'requested') toasts.ok(t('settings.githubAppRequested'))
  else toasts.err(t('settings.githubAppFailed', { marker: appMarker }))
  const query = { ...route.query }
  delete query.githubApp
  // The callback lands on plain /settings; keep the integrations tab selected
  // after consuming the one-time marker so the page does not fall back to Account.
  query.tab = 'integrations'
  void router.replace({ query })
  if (appMarker === 'installed') void refreshGitInstallations()
})
</script>

<template>
  <div class="settings-integrations" style="display: flex; flex-direction: column; gap: 20px">
    <section
      id="git-providers"
      class="git-providers"
      aria-labelledby="git-providers-title"
      style="display: flex; flex-direction: column; gap: 12px"
    >
      <header>
        <h2 id="git-providers-title" class="sec-t" style="font-size: 15px; margin: 0">
          {{ t('gitProviders.title') }}
        </h2>
        <p class="muted" style="margin: 4px 0 0; font-size: 12.5px">
          {{ t('gitProviders.subtitle') }}
        </p>
      </header>
      <GitHubAppSettings
        :apps="gitHubApps"
        :loading="gitHubAppsLoading"
        :error="gitHubAppsError"
        @refresh="refreshGitHubApps"
      />

      <GitInstallations
        v-model:installation-id="gitInstallationForm.installationId"
        v-model:app-id="gitInstallationForm.appId"
        v-model:account-login="gitInstallationForm.accountLogin"
        v-model:account-type="gitInstallationForm.accountType"
        v-model:status="gitInstallationForm.status"
        v-model:private-key-secret-ref="gitInstallationForm.privateKeySecretRef"
        v-model:webhook-secret-ref="gitInstallationForm.webhookSecretRef"
        :installations="visibleGitInstallations"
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
        @remove="removeGitInstallation"
        @refresh="refreshGitInstallations"
        @clear-field="gitInstallationFieldErrors[$event] = ''"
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
        @remove="removeGitConnection"
        @cancel="closeGitConnectionDialog"
        @save="saveGitConnection"
        @dismiss-secret="dismissGitConnectionWebhookSecret"
        @clear-field="gitConnectionFieldErrors[$event] = ''"
      />
    </section>

    <GitProviderRemoveDialog
      :target="gitProviderRemoveTarget"
      @close="gitProviderRemoveTarget = null"
      @removed="gitProviderRemoved"
    />

    <UiDialog
      :open="gitInstallationSuspendConfirm !== null"
      :label="t('gitInstallations.suspendDialogLabel')"
      width="460px"
      alert
      @close="gitInstallationSuspendConfirm = null"
    >
      <template #title>
        {{
          t('gitInstallations.suspendTitle', {
            login: gitInstallationSuspendConfirm?.accountLogin ?? '',
          })
        }}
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
        <UiDialogActions>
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
        </UiDialogActions>
      </div>
    </UiDialog>
  </div>
</template>
