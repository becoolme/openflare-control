<script setup lang="ts">
import { computed, reactive, ref, watch } from 'vue'
import {
  ConsoleApiError,
  apiAppGitBinding,
  apiAppGitInstallations,
  apiAppGitRedeploy,
  apiDeleteAppGitBinding,
  apiPutAppGitBinding,
} from '~/composables/useConsoleApi'
import { useI18n } from '~/composables/useI18n'
import {
  focusFirstInvalidControl,
  isFieldValidationStatus,
  serverErrorField,
} from '~/utils/formValidation'
import {
  gitBindingValidationKey,
  shortCommitSha,
  validateGitBindingDraftFields,
  type GitBindingValidationField,
} from '~/utils/gitDeploy'
import {
  appGitBindingPayload,
  appGitDraftFrom,
  type AppGitBindingDraft,
  type AppGitBindingInfo,
  type AppGitSourceInstallation,
} from '~/utils/appGitSource'

const props = defineProps<{
  apiPath: string
  cell: string
  teamId: string
  name: string
}>()

const action = useAction()
const { t } = useI18n()
const binding = ref<AppGitBindingInfo | null>(null)
const installations = ref<AppGitSourceInstallation[]>([])
const loading = ref(true)
const unavailable = ref(false)
const error = ref<string | null>(null)
/** True once the binding read returned a binding or a definite 404. A failed
 *  read leaves it false so the Connect form never replaces an existing source. */
const bindingKnown = ref(false)
const formError = ref<string | null>(null)
const fieldErrors = reactive({
  installationId: '',
  repository: '',
  branch: '',
  rootDirectory: '',
  watchPaths: '',
  dockerfilePath: '',
  buildTarget: '',
})
const formEl = ref<HTMLFormElement | null>(null)
const editing = ref(false)
const confirmDisconnect = ref(false)
const browsing = ref(false)
const draft = reactive<AppGitBindingDraft>(appGitDraftFrom(null))

const discoveryBase = computed(
  () =>
    `/api/v1/cells/${encodeURIComponent(props.cell)}/teams/${encodeURIComponent(props.teamId)}/containers/git-deploy`
)
const repositoryUrl = computed(() =>
  binding.value ? `https://github.com/${binding.value.repository}` : null
)
const activeInstallations = computed(() =>
  installations.value.filter((installation) => installation.status === 'ACTIVE')
)
/** Keep a bound installation selectable even if the list no longer offers it,
 *  so a suspended installation is visible instead of silently replaced. */
const installationOptions = computed(() => {
  const options = [...activeInstallations.value]
  const bound = binding.value?.installationId
  if (bound && !options.some((installation) => installation.installationId === bound)) {
    options.unshift({
      installationId: bound,
      appId: '',
      accountLogin: bound,
      accountType: '',
      status: 'ACTIVE',
    })
  }
  return options
})
const canRedeploy = computed(
  () => binding.value?.status === 'ACTIVE' && Boolean(binding.value.latestCommitSha)
)
const showForm = computed(
  () =>
    editing.value ||
    (!binding.value &&
      bindingKnown.value &&
      !unavailable.value &&
      installationOptions.value.length > 0)
)

function applyDraft(next: AppGitBindingDraft) {
  Object.assign(draft, next)
}

function isMissingBinding(e: unknown): boolean {
  return (
    e instanceof ConsoleApiError &&
    e.status === 404 &&
    (!e.code || e.code === 'OF_GIT_BINDING_NOT_FOUND')
  )
}

async function load() {
  if (!props.apiPath || !props.cell || !props.teamId) {
    loading.value = false
    return
  }
  loading.value = true
  confirmDisconnect.value = false
  error.value = null
  unavailable.value = false
  bindingKnown.value = false
  let bindingMissing = false
  let installationsMissing = false
  try {
    const result = await apiAppGitBinding(props.cell, props.teamId, props.name)
    binding.value = result.binding
    bindingKnown.value = true
  } catch (e) {
    if (isMissingBinding(e)) {
      binding.value = null
      bindingMissing = true
      bindingKnown.value = true
    } else {
      error.value = e instanceof Error ? e.message : String(e)
    }
  }
  try {
    const result = await apiAppGitInstallations(props.cell, props.teamId)
    installations.value = result.installations ?? []
  } catch (e) {
    installations.value = []
    if (e instanceof ConsoleApiError && e.status === 404) installationsMissing = true
    else if (!error.value) error.value = e instanceof Error ? e.message : String(e)
  }
  unavailable.value = bindingMissing && installationsMissing && error.value === null
  if (!editing.value) {
    applyDraft(appGitDraftFrom(binding.value, installationOptions.value[0]?.installationId ?? ''))
  }
  loading.value = false
}

function edit() {
  confirmDisconnect.value = false
  applyDraft(
    appGitDraftFrom(
      binding.value,
      binding.value?.installationId ?? installationOptions.value[0]?.installationId ?? ''
    )
  )
  formError.value = null
  clearFieldErrors()
  browsing.value = false
  editing.value = true
}

function cancelEdit() {
  confirmDisconnect.value = false
  editing.value = false
  formError.value = null
  clearFieldErrors()
  browsing.value = false
  applyDraft(appGitDraftFrom(binding.value, installationOptions.value[0]?.installationId ?? ''))
}

function pickSource(source: { repository: string; branch: string } | null) {
  if (!source) return
  draft.repository = source.repository
  draft.branch = source.branch
  fieldErrors.repository = ''
  fieldErrors.branch = ''
}

function clearFieldErrors() {
  for (const field of Object.keys(fieldErrors) as (keyof typeof fieldErrors)[])
    fieldErrors[field] = ''
}

function validDockerfilePath(value: string): boolean {
  return (
    value.length <= 256 &&
    !value.includes('\u0000') &&
    !value.startsWith('/') &&
    !/^[A-Za-z]:/.test(value) &&
    !value.split('/').includes('..')
  )
}

function validate(): boolean {
  clearFieldErrors()
  formError.value = null
  const errors = validateGitBindingDraftFields({
    provider: 'github',
    installationId: draft.installationId,
    repository: draft.repository,
    branch: draft.branch,
    rootDirectory: draft.rootDirectory,
    watchPaths: draft.watchPaths,
    installCommand: '',
    buildCommand: '',
  })
  for (const [field, error] of Object.entries(errors)) {
    if (field in fieldErrors) {
      fieldErrors[field as GitBindingValidationField as keyof typeof fieldErrors] = t(
        gitBindingValidationKey(error)
      )
    }
  }
  const dockerfilePath = draft.dockerfilePath.trim()
  if (dockerfilePath && !validDockerfilePath(dockerfilePath))
    fieldErrors.dockerfilePath = 'Dockerfile path must stay inside the build context.'
  const buildTarget = draft.buildTarget.trim()
  if (buildTarget && !/^[A-Za-z0-9_.-]{1,128}$/.test(buildTarget))
    fieldErrors.buildTarget =
      'Build stage may use letters, digits, . _ - only, up to 128 characters.'
  return Object.values(fieldErrors).every((message) => !message)
}

async function focusInvalid() {
  await focusFirstInvalidControl(formEl.value)
}

async function saveServerError() {
  const detail = action.errorDetail.value
  const message = action.error.value ?? ''
  const field = serverErrorField(message, [
    ['dockerfilePath', ['dockerfilepath', 'dockerfile']],
    ['buildTarget', ['buildtarget', 'build target']],
    ['rootDirectory', ['rootdirectory', 'root directory']],
    ['watchPaths', ['watchpaths', 'watch path']],
    ['installationId', ['installationid', 'installation']],
    ['repository', ['repository']],
    ['branch', ['branch']],
  ] as const)
  if (field && isFieldValidationStatus(detail?.status)) fieldErrors[field] = message
  else formError.value = message
  await focusInvalid()
}

async function save() {
  if (!validate()) {
    await focusInvalid()
    return
  }
  const wasBound = Boolean(binding.value)
  const result = await action.run(
    () =>
      apiPutAppGitBinding(
        props.cell,
        props.teamId,
        props.name,
        appGitBindingPayload(draft, binding.value)
      ),
    { success: wasBound ? 'Source settings updated' : 'Repository connected' }
  )
  if (!result) {
    await saveServerError()
    return
  }
  binding.value = result.binding
  editing.value = false
  browsing.value = false
  await load()
}

async function reconnect() {
  if (!binding.value) return
  const result = await action.run(
    () =>
      apiPutAppGitBinding(
        props.cell,
        props.teamId,
        props.name,
        appGitBindingPayload(appGitDraftFrom(binding.value), binding.value)
      ),
    { success: 'Repository reconnected' }
  )
  if (!result) return
  binding.value = result.binding
  await load()
}

async function disconnect() {
  const result = await action.run(
    () => apiDeleteAppGitBinding(props.cell, props.teamId, props.name),
    { success: 'Repository disconnected' }
  )
  if (!result) return
  confirmDisconnect.value = false
  binding.value = result.binding
  editing.value = false
  await load()
}

async function redeploy() {
  const result = await action.run(() => apiAppGitRedeploy(props.cell, props.teamId, props.name), {
    success: (response) => `Queued redeploy of ${shortCommitSha(response.job.commitSha)}`,
  })
  if (result) await load()
}

watch(
  () => [props.apiPath, props.cell, props.teamId, props.name],
  () => void load(),
  { immediate: true }
)
</script>

<template>
  <section class="card" style="padding: 0" data-app-source-settings>
    <div
      style="
        display: flex;
        align-items: center;
        gap: 10px;
        padding: 12px 16px;
        border-bottom: 1px solid var(--b1);
        flex-wrap: wrap;
      "
    >
      <span class="sec-t" style="font-size: 14px">Source</span>
      <UiBadge v-if="binding" :tone="binding.status === 'ACTIVE' ? 'ok' : 'neu'" dot>
        {{ binding.status }}
      </UiBadge>
      <div style="flex: 1"></div>
      <UiButton
        v-if="binding?.status === 'ACTIVE'"
        variant="secondary"
        size="sm"
        :disabled="action.pending.value || !canRedeploy"
        data-source-redeploy
        @click="redeploy"
      >
        Redeploy latest commit
      </UiButton>
      <UiButton
        v-if="binding && binding.status === 'DISABLED'"
        variant="secondary"
        size="sm"
        :disabled="action.pending.value"
        data-source-reconnect
        @click="reconnect"
      >
        Reconnect
      </UiButton>
      <UiButton v-if="binding && !editing" variant="secondary" size="sm" @click="edit">
        Edit
      </UiButton>
      <template v-if="binding?.status === 'ACTIVE'">
        <span v-if="confirmDisconnect" class="muted" style="font-size: 12.5px">
          Disconnect {{ binding.repository }} ({{ binding.branch }})? Pushes will stop deploying.
        </span>
        <UiButton
          v-if="!confirmDisconnect"
          variant="secondary"
          size="sm"
          :disabled="action.pending.value"
          data-source-disconnect
          @click="confirmDisconnect = true"
        >
          Disconnect
        </UiButton>
        <template v-else>
          <UiButton
            variant="secondary"
            size="sm"
            class="danger"
            :disabled="action.pending.value"
            data-source-disconnect-confirm
            @click="disconnect"
          >
            Confirm disconnect
          </UiButton>
          <UiButton
            variant="secondary"
            size="sm"
            :disabled="action.pending.value"
            @click="confirmDisconnect = false"
          >
            Cancel
          </UiButton>
        </template>
      </template>
    </div>

    <div v-if="loading" style="padding: 14px 16px"
      ><UiSkeleton :lines="3" label="Loading source settings…"
    /></div>
    <div v-else-if="unavailable" class="muted" style="padding: 14px 16px" data-source-unavailable>
      Source settings are not available on this control plane.
    </div>

    <template v-else>
      <div v-if="error" role="alert" style="padding: 10px 16px; color: var(--err); font-size: 13px">
        {{ error }}
        <UiButton
          v-if="!bindingKnown"
          variant="secondary"
          size="sm"
          style="margin-left: 10px"
          data-source-retry
          @click="load"
        >
          Retry
        </UiButton>
      </div>

      <div
        v-if="binding && !showForm"
        style="padding: 12px 16px; font-size: 13px"
        data-source-binding
      >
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
          <span class="muted">Branch</span><span class="mono">{{ binding.branch }}</span>
          <span class="muted">Installation</span>
          <span class="mono">{{
            installations.find((i) => i.installationId === binding?.installationId)?.accountLogin ??
            binding.installationId
          }}</span>
          <span class="muted">Root directory</span
          ><span class="mono">{{ binding.rootDirectory }}</span>
          <span class="muted">Watch paths</span>
          <span class="mono" style="word-break: break-all">{{
            binding.watchPaths?.length ? binding.watchPaths.join(', ') : '—'
          }}</span>
          <span class="muted">Strategy</span
          ><span class="mono">{{ binding.strategy ?? 'auto' }}</span>
          <span class="muted">Dockerfile</span
          ><span class="mono">{{ binding.dockerfilePath ?? 'Dockerfile' }}</span>
          <span v-if="binding.buildTarget" class="muted">Build stage</span
          ><span v-if="binding.buildTarget" class="mono">{{ binding.buildTarget }}</span>
          <span class="muted">Latest commit</span>
          <span class="mono">{{
            binding.latestCommitSha ? shortCommitSha(binding.latestCommitSha) : '—'
          }}</span>
        </div>
        <p class="csf-hint" style="margin-bottom: 0">
          Pushes to this branch queue a checkout and image build. The current deployment keeps
          serving until the next build activates.
        </p>
      </div>

      <div
        v-else-if="!showForm && bindingKnown && installations.length === 0"
        class="muted"
        style="padding: 14px 16px; font-size: 13px"
        data-source-no-installations
      >
        <span>No active GitHub installations.</span>
        <UiButton variant="secondary" size="sm" to="/settings#github" style="margin-left: 10px">
          Manage installations
        </UiButton>
      </div>

      <form
        v-if="showForm"
        ref="formEl"
        aria-label="App source"
        style="padding: 14px 16px; display: flex; flex-direction: column; gap: 12px"
        @submit.prevent="save"
      >
        <div style="display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 12px">
          <label class="control-field">
            <span class="muted">Installation</span>
            <UiSelect
              id="app-source-installation"
              v-model="draft.installationId"
              aria-label="GitHub installation"
              :aria-invalid="fieldErrors.installationId ? 'true' : undefined"
              :aria-describedby="
                fieldErrors.installationId ? 'app-source-installation-error' : undefined
              "
              @change="fieldErrors.installationId = ''"
            >
              <option v-if="!draft.installationId" value="" disabled>Installation</option>
              <option
                v-for="installation in installationOptions"
                :key="installation.installationId"
                :value="installation.installationId"
              >
                {{ installation.accountLogin }} · {{ installation.installationId }}
              </option>
            </UiSelect>
            <span
              v-if="fieldErrors.installationId"
              id="app-source-installation-error"
              role="alert"
              class="source-error"
              >{{ fieldErrors.installationId }}</span
            >
          </label>
          <label class="control-field">
            <span class="muted">Repository</span>
            <input
              id="app-source-repository"
              v-model="draft.repository"
              placeholder="owner/repo"
              class="mono"
              aria-label="Repository"
              :aria-invalid="fieldErrors.repository ? 'true' : undefined"
              :aria-describedby="fieldErrors.repository ? 'app-source-repository-error' : undefined"
              @input="fieldErrors.repository = ''"
            />
            <span
              v-if="fieldErrors.repository"
              id="app-source-repository-error"
              role="alert"
              class="source-error"
              >{{ fieldErrors.repository }}</span
            >
          </label>
          <label class="control-field">
            <span class="muted">Branch</span>
            <input
              id="app-source-branch"
              v-model="draft.branch"
              placeholder="main"
              class="mono"
              aria-label="Branch"
              :aria-invalid="fieldErrors.branch ? 'true' : undefined"
              :aria-describedby="fieldErrors.branch ? 'app-source-branch-error' : undefined"
              @input="fieldErrors.branch = ''"
            />
            <span
              v-if="fieldErrors.branch"
              id="app-source-branch-error"
              role="alert"
              class="source-error"
              >{{ fieldErrors.branch }}</span
            >
          </label>
          <label class="control-field">
            <span class="muted">Root directory</span>
            <input
              id="app-source-root-directory"
              v-model="draft.rootDirectory"
              placeholder="."
              class="mono"
              aria-label="Root directory"
              :aria-invalid="fieldErrors.rootDirectory ? 'true' : undefined"
              :aria-describedby="
                fieldErrors.rootDirectory ? 'app-source-root-directory-error' : undefined
              "
              @input="fieldErrors.rootDirectory = ''"
            />
            <span
              v-if="fieldErrors.rootDirectory"
              id="app-source-root-directory-error"
              role="alert"
              class="source-error"
              >{{ fieldErrors.rootDirectory }}</span
            >
          </label>
          <label class="control-field">
            <span class="muted">Watch paths</span>
            <input
              id="app-source-watch-paths"
              v-model="draft.watchPaths"
              placeholder="packages/shared/**, docs/**"
              class="mono"
              aria-label="Watch paths"
              :aria-invalid="fieldErrors.watchPaths ? 'true' : undefined"
              :aria-describedby="
                fieldErrors.watchPaths ? 'app-source-watch-paths-error' : undefined
              "
              @input="fieldErrors.watchPaths = ''"
            />
            <span
              v-if="fieldErrors.watchPaths"
              id="app-source-watch-paths-error"
              role="alert"
              class="source-error"
              >{{ fieldErrors.watchPaths }}</span
            >
          </label>
          <label class="control-field">
            <span class="muted">Strategy</span>
            <UiSelect v-model="draft.strategy" aria-label="Build strategy">
              <option value="auto">Auto</option>
              <option value="dockerfile">Dockerfile</option>
              <option value="generated">Generated</option>
            </UiSelect>
          </label>
          <label class="control-field">
            <span class="muted">Dockerfile path</span>
            <input
              id="app-source-dockerfile-path"
              v-model="draft.dockerfilePath"
              placeholder="Dockerfile"
              class="mono"
              aria-label="Dockerfile path"
              :aria-invalid="fieldErrors.dockerfilePath ? 'true' : undefined"
              :aria-describedby="
                fieldErrors.dockerfilePath ? 'app-source-dockerfile-path-error' : undefined
              "
              @input="fieldErrors.dockerfilePath = ''"
            />
            <span
              v-if="fieldErrors.dockerfilePath"
              id="app-source-dockerfile-path-error"
              role="alert"
              class="source-error"
              >{{ fieldErrors.dockerfilePath }}</span
            >
          </label>
          <label class="control-field">
            <span class="muted">Build stage</span>
            <input
              id="app-source-build-target"
              v-model="draft.buildTarget"
              placeholder="production"
              class="mono"
              aria-label="Build stage"
              :aria-invalid="fieldErrors.buildTarget ? 'true' : undefined"
              :aria-describedby="
                fieldErrors.buildTarget ? 'app-source-build-target-error' : undefined
              "
              @input="fieldErrors.buildTarget = ''"
            />
            <span
              v-if="fieldErrors.buildTarget"
              id="app-source-build-target-error"
              role="alert"
              class="source-error"
              >{{ fieldErrors.buildTarget }}</span
            >
          </label>
        </div>
        <UiButton
          size="sm"
          style="align-self: flex-start"
          type="button"
          @click="browsing = !browsing"
          >{{ browsing ? 'Close repository list' : 'Browse repositories' }}</UiButton
        >
        <GitSourcePicker
          v-if="browsing"
          :installation-id="draft.installationId"
          :catalog-base="`${discoveryBase}/installations/${encodeURIComponent(draft.installationId)}/catalog`"
          @select="pickSource"
        />
        <p v-if="formError" role="alert" style="color: var(--err); font-size: 13px; margin: 0">
          {{ formError }}
        </p>
        <div class="pnl-form-acts">
          <UiButton v-if="binding" variant="secondary" size="sm" type="button" @click="cancelEdit">
            Cancel
          </UiButton>
          <UiButton variant="primary" size="sm" type="submit" :disabled="action.pending.value">
            {{ binding ? 'Update source' : 'Connect repository' }}
          </UiButton>
        </div>
      </form>
    </template>
  </section>
</template>

<style scoped>
.control-field {
  display: flex;
  flex-direction: column;
  gap: 5px;
  font-size: 12.5px;
}
.control-field input,
.control-field select {
  min-width: 0;
}
.source-error {
  color: var(--err);
  font-size: 12px;
}
</style>
