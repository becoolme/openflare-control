<script setup lang="ts">
import { computed, nextTick, ref, watch } from 'vue'
import type {
  GitConnectionInfo,
  GitProviderId,
  GitSource,
  GitDeploymentJobInfo,
  GitInstallationInfo,
  GitRepositoryBindingInfo,
} from '~/composables/useConsoleApi'
import { apiGitDeploymentJobs } from '~/composables/useConsoleApi'
import GitSourceBindingForm from './GitSourceBindingForm.vue'
import GitSourceBindingSummary from './GitSourceBindingSummary.vue'
import { useI18n } from '~/composables/useI18n'
import { OPERATOR_DOCS } from '~/utils/operatorDocs'
import {
  formatGitTimestamp,
  isValidGitBranchName,
  isValidGitRootDirectory,
  isValidGitWatchPath,
  isValidProviderRepository,
  parseGitWatchPaths,
} from '~/utils/gitDeploy'

const props = defineProps<{
  installations: GitInstallationInfo[]
  /** Self-hosted GitLab/Gitea connections (operator-managed). */
  connections?: GitConnectionInfo[]
  binding: GitRepositoryBindingInfo | null
  jobs?: GitDeploymentJobInfo[]
  latestJob: GitDeploymentJobInfo | null
  loading: boolean
  unavailable: boolean
  error: string | null
  errorCode?: string | null
  errorStatus?: number | null
  pending: boolean
  editing: boolean
}>()

const provider = defineModel<GitProviderId>('provider', { default: 'github' })
const installationId = defineModel<string>('installationId', { required: true })
const connectionId = defineModel<string>('connectionId', { default: '' })
const repository = defineModel<string>('repository', { required: true })
const branch = defineModel<string>('branch', { required: true })
const rootDirectory = defineModel<string>('rootDirectory', { required: true })
const watchPaths = defineModel<string>('watchPaths', { default: '' })
const installCommand = defineModel<string>('installCommand', { required: true })
const buildCommand = defineModel<string>('buildCommand', { required: true })

const { t } = useI18n()
const emit = defineEmits<{
  edit: []
  cancel: []
  save: []
  disconnect: []
  unbind: [revision: string]
  reconnect: []
  redeploy: []
  cancelJob: []
}>()

const PROVIDER_NAMES: Record<GitProviderId, string> = {
  github: 'GitHub',
  gitlab: 'GitLab',
  gitea: 'Gitea',
}
const activeInstallations = computed(() =>
  props.installations.filter((installation) => installation.status === 'ACTIVE')
)
const activeConnections = computed(() =>
  (props.connections ?? []).filter((connection) => connection.status === 'ACTIVE')
)
/** Providers with at least one active scope the form can bind against. */
const availableProviders = computed(() => {
  const ids: GitProviderId[] = []
  if (activeInstallations.value.length) ids.push('github')
  for (const id of ['gitlab', 'gitea'] as const) {
    if (activeConnections.value.some((connection) => connection.provider === id)) ids.push(id)
  }
  return ids
})
const bindingProvider = computed<GitProviderId>(() => props.binding?.provider ?? 'github')
const bindingIsForge = computed(() => bindingProvider.value !== 'github')
const title = computed(() =>
  t('workerGitDeploy.title', {
    provider: PROVIDER_NAMES[props.binding ? bindingProvider.value : provider.value],
  })
)
const bindingInstallation = computed(() =>
  props.installations.find(
    (installation) => installation.installationId === props.binding?.installationId
  )
)
const bindingConnection = computed(() =>
  (props.connections ?? []).find(
    (connection) => connection.connectionId === props.binding?.connectionId
  )
)
const bindingInstallationActive = computed(() =>
  bindingIsForge.value
    ? bindingConnection.value?.status === 'ACTIVE'
    : bindingInstallation.value?.status === 'ACTIVE'
)
const repositoryUrl = computed(() => {
  const binding = props.binding
  if (!binding) return null
  if (!bindingIsForge.value) return `https://github.com/${binding.repository}`
  return bindingConnection.value ? `${bindingConnection.value.baseUrl}/${binding.repository}` : null
})

type BindingFormField =
  | 'scope'
  | 'repository'
  | 'branch'
  | 'rootDirectory'
  | 'watchPaths'
  | 'installCommand'
  | 'buildCommand'
const submitAttempted = ref(false)
watch(
  () => props.editing,
  (editing) => {
    if (!editing) submitAttempted.value = false
  }
)
const bindingFieldErrors = computed<Record<BindingFormField, string>>(() => {
  const paths = parseGitWatchPaths(watchPaths.value)
  return {
    scope:
      provider.value === 'github'
        ? installationId.value
          ? ''
          : t('workerGitDeploy.error.chooseInstallation')
        : connectionId.value
          ? ''
          : t('workerGitDeploy.error.chooseConnection', {
              provider: PROVIDER_NAMES[provider.value],
            }),
    repository: isValidProviderRepository(provider.value, repository.value)
      ? ''
      : provider.value === 'gitlab'
        ? t('workerGitDeploy.error.gitlabRepository')
        : t('workerGitDeploy.error.repository'),
    branch: isValidGitBranchName(branch.value.trim()) ? '' : t('workerGitDeploy.error.branch'),
    rootDirectory: isValidGitRootDirectory(rootDirectory.value.trim() || '.')
      ? ''
      : t('workerGitDeploy.error.rootDirectory'),
    watchPaths:
      paths.length > 20
        ? t('workerGitDeploy.error.watchPathCount')
        : paths.some((path) => !isValidGitWatchPath(path))
          ? t('workerGitDeploy.error.watchPathFormat')
          : '',
    installCommand:
      installCommand.value.trim().length > 1024
        ? t('workerGitDeploy.error.installCommandLength')
        : '',
    buildCommand:
      buildCommand.value.trim().length > 1024 ? t('workerGitDeploy.error.buildCommandLength') : '',
  }
})
const displayedFieldErrors = computed(() => (submitAttempted.value ? bindingFieldErrors.value : {}))
function submitForm() {
  submitAttempted.value = true
  if (Object.values(bindingFieldErrors.value).some(Boolean)) return
  emit('save')
}

/* Redeploy is gated on the binding projection plus installation lifecycle:
 * the plane only exposes latestCommitSha when a commit exists, and mutations
 * against a suspended/removed installation are rejected server-side. */
const canRedeploy = computed(
  () =>
    props.binding?.status === 'ACTIVE' &&
    bindingInstallationActive.value &&
    Boolean(props.binding.latestCommitSha)
)
const canDisconnect = computed(() => props.binding?.status === 'ACTIVE')
/* Disconnect is an inline two-step confirm (the AppSourceSettings pattern):
 * the first click only names what would stop deploying. The armed state is
 * keyed to the binding itself — once the parent reports a different
 * status/repository/branch (a successful disconnect or reconnect), the
 * disconnect confirmation must not lie in wait for the next binding. */
const confirmDisconnect = ref(false)
const confirmUnbind = ref(false)
/* The revision is captured when Unbind opens the confirmation. Once the
 * server rejects it with 412, the refreshed binding supplies the next
 * captured revision while the confirmation stays open on the new data. Other
 * failures close the confirmation like any other completed attempt. */
const unbindRevision = ref('')
function armUnbind() {
  unbindRevision.value = props.binding?.revision ?? ''
  confirmUnbind.value = true
}
function cancelUnbind() {
  confirmUnbind.value = false
  unbindRevision.value = ''
}
function unbind() {
  emit('unbind', unbindRevision.value)
}
/* Arming swaps the Disconnect button for the confirm bar, destroying the
 * focused element: move focus onto the confirm button, and back onto the
 * re-rendered Disconnect button on Cancel or Escape. */
const disconnectGroup = ref<HTMLElement | null>(null)
async function armDisconnect() {
  confirmDisconnect.value = true
  await nextTick()
  disconnectGroup.value?.querySelector<HTMLElement>('[data-test="git-disconnect-confirm"]')?.focus()
}
async function cancelDisconnect() {
  if (!confirmDisconnect.value) return
  confirmDisconnect.value = false
  await nextTick()
  disconnectGroup.value?.querySelector<HTMLElement>('[data-test="git-disconnect"]')?.focus()
}
watch(
  () => props.binding?.bindingId,
  () => {
    confirmUnbind.value = false
    unbindRevision.value = ''
  }
)
watch(
  () => [props.binding?.status, props.binding?.repository, props.binding?.branch] as const,
  () => {
    confirmDisconnect.value = false
    if (!props.binding || props.binding.status !== 'DISABLED') {
      confirmUnbind.value = false
      unbindRevision.value = ''
    }
  }
)
watch(
  () => props.errorStatus,
  (status) => {
    if (status == null || !confirmUnbind.value) return
    if (status === 412) {
      if (props.binding?.status === 'DISABLED' && props.binding.revision) {
        unbindRevision.value = props.binding.revision
        return
      }
    }
    confirmUnbind.value = false
    unbindRevision.value = ''
  }
)
/* Entering or leaving the edit form disarms too: a form Cancel/Save must
 * not leave the confirmation armed behind it. */
watch(
  () => props.editing,
  () => {
    confirmDisconnect.value = false
  }
)
const installationLifecycleBlocked = computed(
  () => Boolean(props.binding) && !bindingInstallationActive.value
)
const showForm = computed(
  () => !props.unavailable && availableProviders.value.length > 0 && props.editing
)
/* unbound and idle: show a compact "not connected" row; the form opens only after Connect */
const canConnect = computed(
  () =>
    !props.binding &&
    !props.editing &&
    !props.unavailable &&
    !initiallyLoading.value &&
    availableProviders.value.length > 0
)
const browsing = ref(false)
function pickSource(source: GitSource | null) {
  if (!source) return
  repository.value = source.repository
  branch.value = source.branch
}
watch([provider, installationId, connectionId, showForm], () => {
  browsing.value = false
})
const changingSource = computed(() => {
  const current = props.binding
  return Boolean(
    current &&
    (provider.value !== (current.provider ?? 'github') ||
      (provider.value === 'github'
        ? installationId.value !== current.installationId
        : connectionId.value !== (current.connectionId ?? '')) ||
      repository.value.trim().toLowerCase() !== current.repository.toLowerCase() ||
      branch.value.trim() !== current.branch ||
      (rootDirectory.value.trim() || '.') !== current.rootDirectory)
  )
})
const submitLabel = computed(() =>
  props.binding?.status === 'ACTIVE' ? t('workerGitDeploy.update') : t('workerGitDeploy.connect')
)
const bindingRows = computed(() => {
  const binding = props.binding
  if (!binding) return []
  const rows: { label: string; value: string; href?: string | null }[] = [
    {
      label: t('gitSource.repository'),
      value: binding.repository,
      href: repositoryUrl.value,
    },
  ]
  if (bindingIsForge.value) {
    rows.push({
      label: t('gitSource.connection'),
      value: bindingConnection.value
        ? `${bindingConnection.value.displayName} · ${bindingConnection.value.baseUrl}`
        : (binding.connectionId ?? ''),
    })
  } else {
    rows.push({
      label: t('gitSource.installation'),
      value: bindingInstallation.value?.accountLogin ?? binding.installationId ?? '—',
    })
  }
  rows.push(
    { label: t('gitSource.branch'), value: binding.branch },
    { label: t('gitSource.rootDirectory'), value: binding.rootDirectory },
    {
      label: t('gitSource.watchPaths'),
      value: binding.watchPaths?.length ? binding.watchPaths.join(', ') : '—',
    },
    { label: t('gitSource.installCommand'), value: binding.installCommand ?? '—' },
    { label: t('gitSource.buildCommand'), value: binding.buildCommand ?? '—' },
    { label: t('gitSource.updated'), value: formatGitTimestamp(binding.updatedAt) }
  )
  return rows
})
const commitDraft = ref('')
const commitFilter = ref('')
const history = ref<GitDeploymentJobInfo[] | null>(null)
const nextCursor = ref<string | null>(null)
const searching = ref(false)
const historyError = ref('')
let historyRequest = 0
const scopeKey = computed(() =>
  props.latestJob
    ? [props.latestJob.cellId, props.latestJob.teamId, props.latestJob.workerName].join('/')
    : ''
)
function resetHistory() {
  historyRequest++
  history.value = null
  commitFilter.value = ''
  commitDraft.value = ''
  nextCursor.value = null
  historyError.value = ''
  searching.value = false
}
watch(scopeKey, resetHistory)
const visibleHistory = computed(() => history.value ?? props.jobs?.slice(1) ?? [])
const olderCursor = computed(() =>
  history.value !== null
    ? nextCursor.value
    : props.jobs?.length === 25
      ? props.jobs.at(-1)?.deploymentId
      : null
)
async function readHistory(older = false) {
  const scope = props.latestJob
  if (!scope) return
  const commit = older ? commitFilter.value : commitDraft.value.trim()
  const before = older ? olderCursor.value : null
  if (older && !before) return
  if (!older && !commit) {
    resetHistory()
    return
  }
  const prior = older ? visibleHistory.value : []
  const request = ++historyRequest
  searching.value = true
  historyError.value = ''
  try {
    const result = await apiGitDeploymentJobs(scope.cellId, scope.teamId, scope.workerName, 25, {
      commit,
      before: before ?? undefined,
    })
    if (request !== historyRequest) return
    history.value = [...prior, ...result.jobs]
    nextCursor.value = result.nextCursor ?? null
    commitFilter.value = commit
  } catch (e) {
    if (request === historyRequest) historyError.value = e instanceof Error ? e.message : String(e)
  } finally {
    if (request === historyRequest) searching.value = false
  }
}
const initiallyLoading = computed(() => props.loading && !props.binding && !props.latestJob)
</script>

<template>
  <section class="card" style="padding: 0">
    <div
      style="
        display: flex;
        align-items: center;
        flex-wrap: wrap;
        gap: 10px;
        padding: 12px 16px;
        border-bottom: 1px solid var(--b1);
      "
    >
      <span class="sec-t" style="font-size: 14px">{{ title }}</span>
      <UiBadge v-if="binding" :tone="binding.status === 'ACTIVE' ? 'ok' : 'neu'" dot>
        {{ binding.status }}
      </UiBadge>
      <UiBadge v-else-if="canConnect" tone="neu" dot>{{
        t('workerGitDeploy.notConnected')
      }}</UiBadge>
      <div style="flex: 1"></div>
      <UiButton
        v-if="binding?.status === 'ACTIVE' && Boolean(binding.latestCommitSha)"
        variant="secondary"
        size="sm"
        :disabled="pending || !canRedeploy"
        @click="emit('redeploy')"
      >
        {{ t('workerGitDeploy.redeploy') }}
      </UiButton>
      <UiButton v-if="binding && !editing" variant="secondary" size="sm" @click="emit('edit')">
        {{ t('jsonEditor.edit') }}
      </UiButton>
      <UiButton
        v-if="canConnect"
        variant="primary"
        size="sm"
        data-test="git-connect"
        @click="emit('edit')"
      >
        {{ t('workerGitDeploy.connectRepository') }}
      </UiButton>
      <span
        v-if="binding?.status === 'ACTIVE'"
        ref="disconnectGroup"
        style="display: contents"
        @keydown.esc.prevent="cancelDisconnect"
      >
        <span v-if="confirmDisconnect" class="muted" role="status" style="font-size: 12.5px">
          {{
            t('workerGitDeploy.disconnectConfirmText', {
              repository: binding.repository,
              branch: binding.branch,
            })
          }}
        </span>
        <UiButton
          v-if="!confirmDisconnect"
          variant="secondary"
          size="sm"
          data-test="git-disconnect"
          :disabled="pending || !canDisconnect"
          @click="armDisconnect"
        >
          {{ t('workerGitDeploy.disconnect') }}
        </UiButton>
        <template v-else>
          <UiButton
            variant="secondary"
            size="sm"
            class="danger"
            data-test="git-disconnect-confirm"
            :disabled="pending || !canDisconnect"
            @click="emit('disconnect')"
          >
            {{ t('workerGitDeploy.disconnectConfirm') }}
          </UiButton>
          <UiButton
            variant="secondary"
            size="sm"
            data-test="git-disconnect-cancel"
            :disabled="pending"
            @click="cancelDisconnect"
          >
            {{ t('common.cancel') }}
          </UiButton>
        </template>
      </span>
      <template v-if="binding?.status === 'DISABLED' && !editing">
        <UiButton
          v-if="!confirmUnbind"
          size="sm"
          variant="secondary"
          data-test="git-unbind"
          :disabled="pending"
          @click="armUnbind"
          >{{ t('workerGitDeploy.unbind') }}</UiButton
        >
        <template v-else>
          <span role="status">{{
            t('workerGitDeploy.unbindPrompt', { repository: binding.repository })
          }}</span>
          <UiButton
            size="sm"
            variant="secondary"
            class="danger"
            data-test="git-unbind-confirm"
            :disabled="pending"
            @click="unbind"
            >{{ t('workerGitDeploy.unbind') }}</UiButton
          >
          <UiButton size="sm" variant="secondary" :disabled="pending" @click="cancelUnbind">{{
            t('common.cancel')
          }}</UiButton>
        </template>
      </template>
      <UiButton
        v-if="binding?.status === 'DISABLED' && !confirmUnbind"
        variant="secondary"
        size="sm"
        :disabled="pending"
        @click="emit('reconnect')"
      >
        {{ t('workerGitDeploy.connect') }}
      </UiButton>
    </div>

    <div v-if="initiallyLoading" style="padding: 14px 16px"><UiSkeleton :lines="3" /></div>
    <div v-else-if="unavailable" class="muted" style="padding: 14px 16px">
      <OperatorSetup
        :docs="OPERATOR_DOCS.githubInstallations"
        message-key="gitDeployments.notConfigured"
      />
    </div>

    <template v-else>
      <div
        v-if="installationLifecycleBlocked"
        class="muted"
        style="padding: 10px 16px; border-bottom: 1px solid var(--b1); font-size: 12.5px"
      >
        {{
          bindingIsForge
            ? t('workerGitDeploy.connectionInactive')
            : t('workerGitDeploy.installationInactive')
        }}
      </div>
      <GitSourceBindingSummary v-if="binding && !editing" :rows="bindingRows" />

      <GitSourceBindingForm
        v-if="showForm"
        v-model:provider="provider"
        v-model:installation-id="installationId"
        v-model:connection-id="connectionId"
        v-model:repository="repository"
        v-model:branch="branch"
        v-model:root-directory="rootDirectory"
        v-model:watch-paths="watchPaths"
        v-model:install-command="installCommand"
        v-model:build-command="buildCommand"
        :form-label="t('workerGitDeploy.bindingAria')"
        id-prefix="git"
        :provider-names="PROVIDER_NAMES"
        :providers="availableProviders"
        :installations="activeInstallations"
        :connections="activeConnections"
        :field-errors="displayedFieldErrors"
        :error="error"
        :error-code="errorCode"
        :pending="pending"
        :allow-browse="provider === 'github'"
        :browsing="browsing"
        :show-install-commands="true"
        :show-cancel="true"
        :show-change-source-warning="changingSource && Boolean(binding?.hasBuildEnvironment)"
        :submit-label="submitLabel"
        @save="submitForm"
        @cancel="emit('cancel')"
        @toggle-browse="browsing = !browsing"
      >
        <template #picker>
          <GitSourcePicker
            v-if="provider === 'github'"
            :installation-id="installationId"
            @select="pickSource"
          />
        </template>
      </GitSourceBindingForm>

      <div
        v-if="!binding && !showForm && !error"
        class="muted"
        style="padding: 14px 16px; font-size: 13px"
      >
        <div
          v-if="installations.length === 0 && !(connections ?? []).length"
          style="display: flex; align-items: center; gap: 10px"
        >
          <span>{{ t('workerGitDeploy.noInstallations') }}</span>
          <UiButton variant="secondary" size="sm" to="/settings#github">{{
            t('workerGitDeploy.addInstallation')
          }}</UiButton>
        </div>
        <div
          v-else-if="availableProviders.length === 0"
          style="display: flex; align-items: center; gap: 10px"
        >
          <span>{{ t('workerGitDeploy.noActiveInstallations') }}</span>
          <UiButton variant="secondary" size="sm" to="/settings#github">
            {{ t('workerGitDeploy.manageInstallations') }}
          </UiButton>
        </div>
        <template v-else>{{ t('workerGitDeploy.connectHelp') }}</template>
      </div>

      <div v-if="binding || latestJob" style="padding: 12px 16px; border-top: 1px solid var(--b1)">
        <div class="sec-t" style="font-size: 13px; margin-bottom: 8px">{{
          t('workerGitDeploy.latestDeployment')
        }}</div>
        <GitDeploymentSummary :job="latestJob" :pending="pending" @cancel="emit('cancelJob')" />
        <GitDeploymentEvents v-if="latestJob" :key="latestJob.deploymentId" :job="latestJob" />
        <form
          v-if="latestJob"
          role="search"
          :aria-label="t('workerGitDeploy.buildHistory')"
          class="history-filter control-row"
          @submit.prevent="readHistory()"
          ><label class="control-field"
            >{{ t('workerGitDeploy.commit') }}
            <input
              v-model.trim="commitDraft"
              pattern="[0-9a-fA-F]{4,40}"
              :placeholder="t('workerGitDeploy.commitPlaceholder')"
          /></label>
          <UiButton size="sm" type="submit" :disabled="searching">{{
            t('workerGitDeploy.findBuilds')
          }}</UiButton>
          <UiButton v-if="history !== null" size="sm" type="button" @click="resetHistory()">{{
            t('workerGitDeploy.resetHistory')
          }}</UiButton>
        </form>
        <p v-if="historyError" role="alert">{{ historyError }}</p><p
          v-else-if="history && !history.length"
          >{{ t('workerGitDeploy.noMatchingBuilds') }}</p
        >
        <details v-for="job in visibleHistory" :key="job.deploymentId" class="history-job">
          <summary class="mono"
            >{{ job.commitSha.slice(0, 8) }} · {{ job.status }} ·
            {{ formatGitTimestamp(job.createdAt) }}</summary
          >
          <GitDeploymentSummary :job="job" read-only />
          <GitDeploymentEvents :job="job" />
          <div v-if="job.versionId || job.planeRevision" class="sm">{{
            t('workerGitDeploy.versionRevision', {
              version: job.versionId ?? '—',
              revision: job.planeRevision ?? '—',
            })
          }}</div>
        </details>
        <UiButton v-if="olderCursor" size="sm" :disabled="searching" @click="readHistory(true)">{{
          t('workerGitDeploy.olderBuilds')
        }}</UiButton>
      </div>
    </template>

    <div v-if="error && !showForm" role="alert" class="git-error">
      {{ error }}
      <span v-if="errorCode" class="mono dim git-error-code">
        {{ errorCode }}
      </span>
    </div>
  </section>
</template>

<style scoped>
.git-error {
  padding: 10px 16px;
  border-top: 1px solid var(--b1);
  color: var(--err);
  font-size: 12.5px;
}
.git-error-code {
  margin-left: 6px;
  font-size: 11px;
}
.history-filter {
  margin: 12px 0;
}
.history-job {
  margin-top: 8px;
}
</style>
