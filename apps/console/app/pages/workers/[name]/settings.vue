<script setup lang="ts">
import { paramText } from '~/utils/routeParam'
import type {
  GitBindingInput,
  GitProviderId,
  GitRepositoryBindingInfo,
} from '~/composables/useConsoleApi'
import type { ActionErrorInfo } from '~/composables/useAction'
import {
  gitBindingValidationKey,
  normalizeGitBindingDraft,
  validateGitBindingDraft,
} from '~/utils/gitDeploy'
import { useI18n } from '~/composables/useI18n'
import { useDirtyGuard } from '~/composables/useDirtyGuard'
import { sameVersionValue } from '~/utils/versionDiff'

/** Real settings: vars, secrets and hostnames CRUD against the plane.
 *  Secrets are write-only — the API never returns their values, only keys. */
definePageMeta({
  nav: 'Workers',
  crumbs: (r) => [
    { label: 'workers', to: '/workers' },
    {
      label: paramText(r.params.name),
      dynamic: true,
      to: `/workers/${encodeURIComponent(String(r.params.name))}?team=${encodeURIComponent(String(r.query.team ?? ''))}`,
    },
    { label: 'settings' },
  ],
})
const { t } = useI18n()
const route = useRoute()
const name = computed(() => String((route.params as { name?: string }).name))
const { detail, pending, refresh } = useWorkerDetail(name)
const { activeCell } = useCellSelection()
const action = useAction()
onMounted(() => void refresh())

const worker = computed(() => detail.value?.worker ?? null)

/* Pausing retains the binding. Removal requires a separate confirmation. */
const git = useWorkerGitDeploy(worker)
const gitEditing = ref(false)
const gitError = ref<string | null>(null)
const gitActionError = ref<ActionErrorInfo | null>(null)
const gitForm = reactive({
  provider: 'github' as GitProviderId,
  installationId: '',
  connectionId: '',
  repository: '',
  branch: 'main',
  rootDirectory: '.',
  watchPaths: '',
  installCommand: '',
  buildCommand: '',
})
const gitFormBaseline = ref<typeof gitForm | null>(null)
function snapshotGitForm(): typeof gitForm {
  return JSON.parse(JSON.stringify(gitForm)) as typeof gitForm
}

function fillGitForm(binding: GitRepositoryBindingInfo | null = git.binding.value) {
  // Without a binding, default to GitHub when an installation exists and to
  // the first active forge connection otherwise.
  const firstConnection = git.activeConnections.value[0]
  gitForm.provider =
    binding?.provider ??
    (binding || git.activeInstallations.value.length || !firstConnection
      ? 'github'
      : firstConnection.provider)
  gitForm.installationId =
    binding?.installationId ?? git.activeInstallations.value[0]?.installationId ?? ''
  gitForm.connectionId =
    binding?.connectionId ??
    git.activeConnections.value.find((c) => c.provider === gitForm.provider)?.connectionId ??
    ''
  gitForm.repository = binding?.repository ?? ''
  gitForm.branch = binding?.branch ?? 'main'
  gitForm.rootDirectory = binding?.rootDirectory ?? '.'
  gitForm.watchPaths = (binding?.watchPaths ?? []).join(' ')
  gitForm.installCommand = binding?.installCommand ?? ''
  gitForm.buildCommand = binding?.buildCommand ?? ''
  gitFormBaseline.value = snapshotGitForm()
}
const gitFormDirty = computed(
  () =>
    gitEditing.value &&
    gitFormBaseline.value !== null &&
    !sameVersionValue(gitForm, gitFormBaseline.value)
)
useDirtyGuard(gitFormDirty)

watch(
  () => git.binding.value,
  (binding) => {
    if (!gitEditing.value) fillGitForm(binding)
  }
)
watch(
  () => [git.activeInstallations.value, git.activeConnections.value],
  () => {
    if (!gitForm.installationId && !gitForm.connectionId) fillGitForm(git.binding.value)
  }
)

function startGitEdit() {
  fillGitForm(git.binding.value)
  gitError.value = null
  gitActionError.value = null
  gitEditing.value = true
}
function cancelGitEdit() {
  fillGitForm(git.binding.value)
  gitError.value = null
  gitActionError.value = null
  gitEditing.value = false
}

const GIT_PROVIDER_NAMES: Record<GitProviderId, string> = {
  github: 'GitHub',
  gitlab: 'GitLab',
  gitea: 'Gitea',
}

function bindingInputFrom(
  binding: GitRepositoryBindingInfo,
  status: 'ACTIVE' | 'DISABLED'
): GitBindingInput {
  const scope =
    binding.provider && binding.provider !== 'github'
      ? { provider: binding.provider, connectionId: binding.connectionId ?? null }
      : { installationId: binding.installationId }
  return {
    ...scope,
    repository: binding.repository,
    branch: binding.branch,
    rootDirectory: binding.rootDirectory,
    watchPaths: binding.watchPaths ?? [],
    installCommand: binding.installCommand,
    buildCommand: binding.buildCommand,
    status,
  }
}

async function saveGitBinding() {
  const current = worker.value
  if (!current) return
  gitActionError.value = null
  const validationError = validateGitBindingDraft(gitForm)
  gitError.value = validationError ? t(gitBindingValidationKey(validationError)) : null
  if (gitError.value) return
  const hadBinding = Boolean(git.binding.value)
  const input: GitBindingInput = normalizeGitBindingDraft(gitForm)
  const done = await action.run(
    () => apiPutGitBinding(activeCell.value, current.teamId, current.name, input),
    {
      success: hadBinding
        ? t('workerSettings.bindingUpdated', { provider: GIT_PROVIDER_NAMES[gitForm.provider] })
        : t('workerSettings.repositoryConnected', {
            provider: GIT_PROVIDER_NAMES[gitForm.provider],
          }),
    }
  )
  if (done !== undefined) {
    gitEditing.value = false
    await git.refresh()
  } else {
    gitActionError.value = action.errorDetail.value
  }
}

async function unbindGit(revision: string) {
  const current = worker.value
  const binding = git.binding.value
  if (!current || binding?.status !== 'DISABLED') return
  gitError.value = null
  gitActionError.value = null
  const done = await action.run(() =>
    apiUnbindWorkerGit(activeCell.value, current.teamId, current.name, revision)
  )
  if (done !== undefined) gitEditing.value = false
  // Refresh before publishing the error so a 412 updates the confirmation's
  // captured revision and visible binding data together.
  await git.refresh()
  if (done === undefined) gitActionError.value = action.errorDetail.value
}

async function setGitBindingStatus(status: 'ACTIVE' | 'DISABLED') {
  const current = worker.value
  const binding = git.binding.value
  if (!current || !binding) return
  gitError.value = null
  gitActionError.value = null
  const done = await action.run(
    () =>
      apiPutGitBinding(
        activeCell.value,
        current.teamId,
        current.name,
        bindingInputFrom(binding, status)
      ),
    {
      success: t('workerSettings.repositoryStatus', {
        provider: GIT_PROVIDER_NAMES[binding.provider ?? 'github'],
        status:
          status === 'ACTIVE' ? t('workerSettings.connected') : t('workerSettings.disconnected'),
      }),
    }
  )
  if (done !== undefined) {
    gitEditing.value = false
    await git.refresh()
  } else {
    gitActionError.value = action.errorDetail.value
  }
}

/* Actions refresh the binding+jobs even when the plane rejects them: a typed
 * 409 means the local view is stale (the job turned terminal, the binding was
 * disabled), and re-reading is the only honest response. */
async function redeployGit() {
  const current = worker.value
  if (!current) return
  gitError.value = null
  gitActionError.value = null
  const done = await action.run(
    () => apiGitRedeploy(activeCell.value, current.teamId, current.name),
    { success: t('workerSettings.redeploymentQueued') }
  )
  await git.refresh()
  if (done === undefined) gitActionError.value = action.errorDetail.value
}

async function cancelGitJob() {
  const current = worker.value
  const job = git.latestJob.value
  if (!current || !job) return
  gitError.value = null
  gitActionError.value = null
  const done = await action.run(
    () =>
      apiGitCancelDeploymentJob(activeCell.value, current.teamId, current.name, job.deploymentId),
    {
      success: (result) =>
        result.outcome === 'CANCELED'
          ? t('workerSettings.deploymentCanceled')
          : t('workerSettings.cancellationRequested'),
    }
  )
  await git.refresh()
  if (done === undefined) gitActionError.value = action.errorDetail.value
}

const gitInlineError = computed(
  () => gitActionError.value?.message ?? gitError.value ?? git.error.value
)
</script>

<template>
  <UiSkeletonPage v-if="pending && !detail" />
  <div v-else style="display: flex; flex-direction: column; gap: 16px">
    <WorkerGitDeploy
      v-model:provider="gitForm.provider"
      v-model:installation-id="gitForm.installationId"
      v-model:connection-id="gitForm.connectionId"
      v-model:repository="gitForm.repository"
      v-model:branch="gitForm.branch"
      v-model:root-directory="gitForm.rootDirectory"
      v-model:watch-paths="gitForm.watchPaths"
      v-model:install-command="gitForm.installCommand"
      v-model:build-command="gitForm.buildCommand"
      :installations="git.installations.value"
      :connections="git.connections.value"
      :binding="git.binding.value"
      :jobs="git.jobs.value"
      :latest-job="git.latestJob.value"
      :loading="git.pending.value"
      :unavailable="git.unavailable.value"
      :error="gitInlineError"
      :error-code="gitActionError?.code ?? null"
      :error-status="gitActionError?.status ?? null"
      :pending="action.pending.value"
      :editing="gitEditing"
      @edit="startGitEdit"
      @cancel="cancelGitEdit"
      @save="saveGitBinding"
      @unbind="unbindGit"
      @disconnect="setGitBindingStatus('DISABLED')"
      @reconnect="setGitBindingStatus('ACTIVE')"
      @redeploy="redeployGit"
      @cancel-job="cancelGitJob"
    />
    <DeployHookCard
      v-if="worker && activeCell"
      kind="worker"
      :key="'hook:' + activeCell + worker.workerId"
      :cell="activeCell"
      :team-id="worker.teamId"
      :name="worker.name"
      :deployments-to="`/workers/${encodeURIComponent(worker.name)}/deployments?team=${encodeURIComponent(worker.teamId)}`"
      @triggered="() => { void git.refresh(); void refresh() }"
    />
    <GitBuildSettings @saved="git.refresh" v-if="worker && activeCell && git.binding.value" :key="'build:' + activeCell + worker.workerId" :cell="activeCell" :team="worker.teamId" :worker="worker.name" :expand="route.hash === '#git-build'" />
    <GitPreviews v-if="worker && activeCell && git.binding.value" :key="'previews:' + activeCell + worker.workerId" :cell="activeCell" :team="worker.teamId" :worker="worker.name" />
    <section v-if="detail?.activeCompatibility" class="card pnl" :aria-label="t('workerSettings.compatibility')">
      <div class="pnl-h"><h2 class="pnl-t">{{ t('workerSettings.compatibility') }}</h2></div>
      <div style="display: flex; flex-direction: column; gap: 8px; font-size: 13px">
        <div class="kv-line"><span class="muted">{{ t('overview.compatibilityDate') }}</span><span class="mono">{{ detail.activeCompatibility.date }}</span></div>
        <div class="kv-line"><span class="muted">{{ t('workerSettings.flags') }}</span><span class="mono">{{ detail.activeCompatibility.flags.join(', ') || t('workerSettings.none') }}</span></div>
        <div v-if="detail.versionMetadata" class="kv-line"><span class="muted">{{ t('workerSettings.versionMetadataBinding') }}</span><span class="mono">{{ detail.versionMetadata }}</span></div>
      </div>
    </section>
    <WorkerExecutionLimits
      v-if="worker && activeCell"
      :key="'limits:' + activeCell + worker.workerId + worker.activeVersionId"
      :cell="activeCell"
      :team="worker.teamId"
      :worker="worker.name"
    />
    <WorkerApiTokens
      v-if="worker && activeCell"
      :key="'tokens:' + activeCell + worker.workerId"
      :cell="activeCell"
      :team="worker.teamId"
      :worker="worker.name"
    />
    <DoMigrations
      v-if="worker && activeCell"
      :key="'do:' + activeCell + worker.workerId"
      :cell="activeCell"
      :team="worker.teamId"
      :worker="worker.name"
    />
    <WorkerEnvironments
      v-if="worker && activeCell"
      :key="'env:' + activeCell + worker.workerId"
      :cell="activeCell"
      :team="worker.teamId"
      :worker="worker.name"
    />
    <CachePurges
      v-if="worker && activeCell"
      :key="activeCell + worker.workerId"
      :cell="activeCell"
      :team="worker.teamId"
      :worker="worker.name"
    />
  </div>
</template>
