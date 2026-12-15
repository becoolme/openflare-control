<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import type {
  GitConnectionInfo,
  GitProviderId,
  GitSource,
  GitDeploymentJobInfo,
  GitInstallationInfo,
  GitRepositoryBindingInfo,
} from '~/composables/useConsoleApi'
import { apiGitDeploymentJobs } from '~/composables/useConsoleApi'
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

const emit = defineEmits<{
  edit: []
  cancel: []
  save: []
  disconnect: []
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
const providerConnections = computed(() =>
  activeConnections.value.filter((connection) => connection.provider === provider.value)
)
const bindingProvider = computed<GitProviderId>(() => props.binding?.provider ?? 'github')
const bindingIsForge = computed(() => bindingProvider.value !== 'github')
const title = computed(
  () => `${PROVIDER_NAMES[props.binding ? bindingProvider.value : provider.value]} deployments`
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
function selectProvider(next: GitProviderId) {
  provider.value = next
  if (next !== 'github') {
    connectionId.value = providerConnections.value[0]?.connectionId ?? ''
  }
}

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
          : 'Choose a GitHub installation.'
        : connectionId.value
          ? ''
          : `Choose a ${PROVIDER_NAMES[provider.value]} connection.`,
    repository: isValidProviderRepository(provider.value, repository.value)
      ? ''
      : provider.value === 'gitlab'
        ? 'Enter a repository path like group/project.'
        : 'Enter a repository like owner/repo.',
    branch: isValidGitBranchName(branch.value.trim())
      ? ''
      : 'Enter a valid Git branch name without spaces or characters such as ~ ^ : ? * [ ].',
    rootDirectory: isValidGitRootDirectory(rootDirectory.value.trim() || '.')
      ? ''
      : 'Enter a repository-relative directory such as . or apps/web.',
    watchPaths:
      paths.length > 20
        ? 'Enter at most 20 watch paths.'
        : paths.some((path) => !isValidGitWatchPath(path))
          ? 'Watch paths must be repository-relative globs without leading or trailing slashes.'
          : '',
    installCommand:
      installCommand.value.trim().length > 1024
        ? 'Install command must be at most 1024 characters.'
        : '',
    buildCommand:
      buildCommand.value.trim().length > 1024
        ? 'Build command must be at most 1024 characters.'
        : '',
  }
})
function fieldError(field: BindingFormField): string {
  return submitAttempted.value ? bindingFieldErrors.value[field] : ''
}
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
const canDisconnect = computed(
  () => props.binding?.status === 'ACTIVE' && bindingInstallationActive.value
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
        gap: 10px;
        padding: 12px 16px;
        border-bottom: 1px solid var(--b1);
      "
    >
      <span class="sec-t" style="font-size: 14px">{{ title }}</span>
      <UiBadge v-if="binding" :tone="binding.status === 'ACTIVE' ? 'ok' : 'neu'" dot>
        {{ binding.status }}
      </UiBadge>
      <UiBadge v-else-if="canConnect" tone="neu" dot>NOT CONNECTED</UiBadge>
      <div style="flex: 1"></div>
      <UiButton
        v-if="binding?.status === 'ACTIVE' && Boolean(binding.latestCommitSha)"
        variant="secondary"
        size="sm"
        :disabled="pending || !canRedeploy"
        @click="emit('redeploy')"
      >
        Redeploy
      </UiButton>
      <UiButton v-if="binding && !editing" variant="secondary" size="sm" @click="emit('edit')">
        Edit
      </UiButton>
      <UiButton
        v-if="canConnect"
        variant="primary"
        size="sm"
        data-test="git-connect"
        @click="emit('edit')"
      >
        Connect repository
      </UiButton>
      <UiButton
        v-if="binding?.status === 'ACTIVE'"
        variant="secondary"
        size="sm"
        :disabled="pending || !canDisconnect"
        @click="emit('disconnect')"
      >
        Disconnect
      </UiButton>
      <UiButton
        v-if="binding?.status === 'DISABLED'"
        variant="secondary"
        size="sm"
        :disabled="pending"
        @click="emit('reconnect')"
      >
        Connect
      </UiButton>
    </div>

    <div v-if="initiallyLoading" style="padding: 14px 16px"><UiSkeleton :lines="3" /></div>
    <div v-else-if="unavailable" class="muted" style="padding: 14px 16px">Not configured</div>

    <template v-else>
      <div
        v-if="installationLifecycleBlocked"
        class="muted"
        style="padding: 10px 16px; border-bottom: 1px solid var(--b1); font-size: 12.5px"
      >
        {{
          bindingIsForge ? 'Git connection is not active.' : 'GitHub installation is not active.'
        }}
      </div>
      <div v-if="binding && !editing" style="padding: 12px 16px; font-size: 13px">
        <div style="display: grid; grid-template-columns: 140px minmax(0, 1fr); row-gap: 8px">
          <span class="muted">Repository</span>
          <a
            v-if="repositoryUrl"
            class="mono"
            :href="repositoryUrl"
            target="_blank"
            rel="noopener"
            style="color: inherit; word-break: break-all"
            >{{ binding.repository }}</a
          >
          <span v-else class="mono" style="word-break: break-all">{{ binding.repository }}</span>
          <template v-if="bindingIsForge">
            <span class="muted">Connection</span>
            <span class="mono">{{
              bindingConnection
                ? `${bindingConnection.displayName} · ${bindingConnection.baseUrl}`
                : binding.connectionId
            }}</span>
          </template>
          <template v-else>
            <span class="muted">Installation</span>
            <span class="mono">{{
              bindingInstallation?.accountLogin ?? binding.installationId
            }}</span>
          </template>
          <span class="muted">Branch</span><span class="mono">{{ binding.branch }}</span>
          <span class="muted">Root directory</span
          ><span class="mono">{{ binding.rootDirectory }}</span>
          <span class="muted">Watch paths</span
          ><span class="mono" style="word-break: break-all">{{
            binding.watchPaths?.length ? binding.watchPaths.join(', ') : '—'
          }}</span>
          <span class="muted">Install command</span
          ><span class="mono" style="word-break: break-all">{{
            binding.installCommand ?? '—'
          }}</span>
          <span class="muted">Build command</span
          ><span class="mono" style="word-break: break-all">{{ binding.buildCommand ?? '—' }}</span>
          <span class="muted">Updated</span><span>{{ formatGitTimestamp(binding.updatedAt) }}</span>
        </div>
      </div>

      <form
        aria-label="Repository binding"
        v-if="showForm"
        style="padding: 14px 16px; display: flex; flex-direction: column; gap: 12px"
        novalidate
        @submit.prevent="submitForm"
      >
        <div style="display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 12px">
          <label v-if="availableProviders.length > 1" class="control-field">
            <span class="muted">Provider</span>
            <UiSelect
              :model-value="provider"
              @update:model-value="selectProvider($event as GitProviderId)"
            >
              <option v-for="id in availableProviders" :key="id" :value="id">
                {{ PROVIDER_NAMES[id] }}
              </option>
            </UiSelect>
          </label>
          <label v-if="provider !== 'github'" class="control-field">
            <span class="muted">Connection</span>
            <UiSelect
              v-model="connectionId"
              required
              :aria-invalid="!!fieldError('scope')"
              :aria-describedby="fieldError('scope') ? 'git-scope-error' : undefined"
            >
              <option v-if="!connectionId" value="" disabled>Connection</option>
              <option
                v-for="connection in providerConnections"
                :key="connection.connectionId"
                :value="connection.connectionId"
              >
                {{ connection.displayName }} · {{ connection.baseUrl }}
              </option>
            </UiSelect>
            <span v-if="fieldError('scope')" id="git-scope-error" class="git-error" role="alert">{{
              fieldError('scope')
            }}</span>
          </label>
          <label v-else class="control-field">
            <span class="muted">Installation</span>
            <UiSelect
              v-model="installationId"
              required
              :aria-invalid="!!fieldError('scope')"
              :aria-describedby="fieldError('scope') ? 'git-scope-error' : undefined"
            >
              <option v-if="!installationId" value="" disabled>Installation</option>
              <option
                v-for="installation in activeInstallations"
                :key="installation.installationId"
                :value="installation.installationId"
              >
                {{ installation.accountLogin }} · {{ installation.installationId }}
              </option>
            </UiSelect>
            <span v-if="fieldError('scope')" id="git-scope-error" class="git-error" role="alert">{{
              fieldError('scope')
            }}</span>
          </label>
          <label class="control-field">
            <span class="muted">Repository</span>
            <input
              v-model="repository"
              :placeholder="provider === 'gitlab' ? 'group/project' : 'owner/repo'"
              class="mono"
              required
              :aria-invalid="!!fieldError('repository')"
              :aria-describedby="fieldError('repository') ? 'git-repository-error' : undefined"
            />
            <span
              v-if="fieldError('repository')"
              id="git-repository-error"
              class="git-error"
              role="alert"
              >{{ fieldError('repository') }}</span
            >
          </label>
          <label class="control-field">
            <span class="muted">Branch</span>
            <input
              v-model="branch"
              placeholder="main"
              class="mono"
              required
              :aria-invalid="!!fieldError('branch')"
              :aria-describedby="fieldError('branch') ? 'git-branch-error' : undefined"
            />
            <span
              v-if="fieldError('branch')"
              id="git-branch-error"
              class="git-error"
              role="alert"
              >{{ fieldError('branch') }}</span
            >
          </label>
          <label class="control-field">
            <span class="muted">Root directory</span>
            <input
              v-model="rootDirectory"
              placeholder="."
              class="mono"
              :aria-invalid="!!fieldError('rootDirectory')"
              :aria-describedby="fieldError('rootDirectory') ? 'git-root-error' : undefined"
            />
            <span
              v-if="fieldError('rootDirectory')"
              id="git-root-error"
              class="git-error"
              role="alert"
              >{{ fieldError('rootDirectory') }}</span
            >
          </label>
          <label class="control-field">
            <span class="muted">Watch paths</span>
            <input
              v-model="watchPaths"
              placeholder="packages/shared/**, docs/**"
              class="mono"
              :aria-invalid="!!fieldError('watchPaths')"
              :aria-describedby="fieldError('watchPaths') ? 'git-watch-error' : undefined"
            />
            <span
              v-if="fieldError('watchPaths')"
              id="git-watch-error"
              class="git-error"
              role="alert"
              >{{ fieldError('watchPaths') }}</span
            >
          </label>
          <label class="control-field">
            <span class="muted">Install command</span>
            <input
              v-model="installCommand"
              class="mono"
              maxlength="1024"
              :aria-invalid="!!fieldError('installCommand')"
              :aria-describedby="fieldError('installCommand') ? 'git-install-error' : undefined"
            />
            <span
              v-if="fieldError('installCommand')"
              id="git-install-error"
              class="git-error"
              role="alert"
              >{{ fieldError('installCommand') }}</span
            >
          </label>
          <label class="control-field">
            <span class="muted">Build command</span>
            <input
              v-model="buildCommand"
              class="mono"
              maxlength="1024"
              :aria-invalid="!!fieldError('buildCommand')"
              :aria-describedby="fieldError('buildCommand') ? 'git-build-error' : undefined"
            />
            <span
              v-if="fieldError('buildCommand')"
              id="git-build-error"
              class="git-error"
              role="alert"
              >{{ fieldError('buildCommand') }}</span
            >
          </label>
        </div>
        <p v-if="error" role="alert" class="git-form-error">
          {{ error }}
          <span v-if="errorCode" class="mono dim" style="margin-left: 6px; font-size: 11px">
            {{ errorCode }}
          </span>
        </p>
        <UiButton
          v-if="provider === 'github'"
          size="sm"
          style="align-self: flex-start; justify-self: start"
          @click="browsing = !browsing"
          >{{ browsing ? 'Close repository list' : 'Browse repositories' }}</UiButton
        >
        <p v-if="changingSource && binding?.hasBuildEnvironment" class="muted"
          >Changing the Git source clears its build variables and secrets for future builds.</p
        >
        <GitSourcePicker
          v-if="browsing && provider === 'github'"
          :installation-id="installationId"
          @select="pickSource"
        />
        <div class="pnl-form-acts">
          <UiButton variant="secondary" size="sm" @click="emit('cancel')"> Cancel </UiButton>
          <UiButton variant="primary" size="sm" type="submit" :disabled="pending">
            {{ binding?.status === 'ACTIVE' ? 'Update' : 'Connect' }}
          </UiButton>
        </div>
      </form>

      <div
        v-if="!binding && !showForm && !error"
        class="muted"
        style="padding: 14px 16px; font-size: 13px"
      >
        <div
          v-if="installations.length === 0 && !(connections ?? []).length"
          style="display: flex; align-items: center; gap: 10px"
        >
          <span>No installations</span>
          <UiButton variant="secondary" size="sm" to="/settings#github">Add installation</UiButton>
        </div>
        <div
          v-else-if="availableProviders.length === 0"
          style="display: flex; align-items: center; gap: 10px"
        >
          <span>No active installations</span>
          <UiButton variant="secondary" size="sm" to="/settings#github">
            Manage installations
          </UiButton>
        </div>
        <template v-else
          >Connect a repository to build and deploy this worker on every push.</template
        >
      </div>

      <div v-if="binding || latestJob" style="padding: 12px 16px; border-top: 1px solid var(--b1)">
        <div class="sec-t" style="font-size: 13px; margin-bottom: 8px">Latest deployment</div>
        <GitDeploymentSummary :job="latestJob" :pending="pending" @cancel="emit('cancelJob')" />
        <GitDeploymentEvents v-if="latestJob" :key="latestJob.deploymentId" :job="latestJob" />
        <form
          v-if="latestJob"
          role="search"
          aria-label="Build history"
          class="history-filter control-row"
          @submit.prevent="readHistory()"
          ><label class="control-field"
            >Commit
            <input
              v-model.trim="commitDraft"
              pattern="[0-9a-fA-F]{4,40}"
              placeholder="Commit SHA or prefix"
          /></label>
          <UiButton size="sm" type="submit" :disabled="searching">Find builds</UiButton>
          <UiButton v-if="history !== null" size="sm" type="button" @click="resetHistory()"
            >Reset history</UiButton
          >
        </form>
        <p v-if="historyError" role="alert">{{ historyError }}</p><p
          v-else-if="history && !history.length"
          >No matching builds</p
        >
        <details v-for="job in visibleHistory" :key="job.deploymentId" class="history-job">
          <summary class="mono"
            >{{ job.commitSha.slice(0, 8) }} · {{ job.status }} ·
            {{ formatGitTimestamp(job.createdAt) }}</summary
          >
          <GitDeploymentSummary :job="job" read-only />
          <GitDeploymentEvents :job="job" />
          <div v-if="job.versionId || job.planeRevision" class="sm"
            >Version {{ job.versionId ?? '—' }} · revision {{ job.planeRevision ?? '—' }}</div
          >
        </details>
        <UiButton v-if="olderCursor" size="sm" :disabled="searching" @click="readHistory(true)"
          >Older builds</UiButton
        >
      </div>
    </template>

    <div
      v-if="error && !showForm"
      role="alert"
      style="
        padding: 10px 16px;
        border-top: 1px solid var(--b1);
        color: var(--err);
        font-size: 12.5px;
      "
    >
      {{ error }}
      <span v-if="errorCode" class="mono dim" style="margin-left: 6px; font-size: 11px">
        {{ errorCode }}
      </span>
    </div>
  </section>
</template>

<style scoped>
.git-error,
.git-form-error {
  color: var(--err);
  font-size: 12.5px;
}
.git-form-error {
  margin: 0;
}
.history-filter {
  margin: 12px 0;
}
.history-job {
  margin-top: 8px;
}
</style>
