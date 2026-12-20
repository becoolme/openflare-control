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
import GitSourceBindingForm from './GitSourceBindingForm.vue'
import GitSourceBindingSummary from './GitSourceBindingSummary.vue'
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
import { useDirtyGuard } from '~/composables/useDirtyGuard'
import { sameVersionValue } from '~/utils/versionDiff'
import {
  appGitBindingPayload,
  appGitDraftFrom,
  type AppGitBindingDraft,
  type AppGitBindingInfo,
  type AppGitSourceInstallation,
} from '~/utils/appGitSource'
import { NODE_BASE_IMAGE_VERSIONS } from 'openflare-app-build'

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
const formComponent = ref<InstanceType<typeof GitSourceBindingForm> | null>(null)
const editing = ref(false)
const confirmDisconnect = ref(false)
const browsing = ref(false)
const draft = reactive<AppGitBindingDraft>(appGitDraftFrom(null))
const draftBaseline = ref<AppGitBindingDraft>(appGitDraftFrom(null))
/** Newest first; a stored value outside the list stays selectable. */
const nodeVersionOptions = computed(() => {
  const versions = [...NODE_BASE_IMAGE_VERSIONS].reverse() as string[]
  const current = draft.nodeVersion.trim()
  return current && !versions.includes(current) ? [current, ...versions] : versions
})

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
const bindingStatusLabel = computed(() => {
  const status = binding.value?.status
  if (!status) return ''
  const key = 'appSource.status.' + status
  const translated = t(key)
  return translated === key ? status : translated
})
const strategyLabel = (strategy: string | null | undefined) => {
  const value = strategy ?? 'auto'
  if (value === 'dockerfile') return t('appSource.strategyDockerfile')
  if (value === 'generated') return t('appSource.strategyGenerated')
  return t('appSource.strategyAuto')
}
const bindingRows = computed(() => {
  const current = binding.value
  if (!current) return []
  const rows: { label: string; value: string; href?: string | null }[] = [
    {
      label: t('gitSource.repository'),
      value: current.repository,
      href: repositoryUrl.value,
    },
    { label: t('gitSource.branch'), value: current.branch },
    {
      label: t('gitSource.installation'),
      value:
        installations.value.find(
          (installation) => installation.installationId === current.installationId
        )?.accountLogin ??
        current.installationId ??
        '—',
    },
    { label: t('gitSource.rootDirectory'), value: current.rootDirectory },
    {
      label: t('gitSource.watchPaths'),
      value: current.watchPaths?.length ? current.watchPaths.join(', ') : '—',
    },
    { label: t('appSource.strategy'), value: strategyLabel(current.strategy) },
    { label: t('appSource.dockerfile'), value: current.dockerfilePath ?? 'Dockerfile' },
  ]
  if (current.buildTarget) {
    rows.push({ label: t('appSource.buildTarget'), value: current.buildTarget })
  }
  const nodeVersion = current.overrides?.runtimeVersion
  if (typeof nodeVersion === 'string' && nodeVersion) {
    rows.push({ label: t('appSource.nodeVersion'), value: nodeVersion })
  }
  rows.push({
    label: t('appSource.latestCommit'),
    value: current.latestCommitSha ? shortCommitSha(current.latestCommitSha) : '—',
  })
  return rows
})
const formFieldErrors = computed(() => ({
  scope: fieldErrors.installationId,
  repository: fieldErrors.repository,
  branch: fieldErrors.branch,
  rootDirectory: fieldErrors.rootDirectory,
  watchPaths: fieldErrors.watchPaths,
  dockerfilePath: fieldErrors.dockerfilePath,
  buildTarget: fieldErrors.buildTarget,
}))
const submitLabel = computed(() =>
  binding.value ? t('appSource.updateSource') : t('appSource.connectRepository')
)

function applyDraft(next: AppGitBindingDraft) {
  Object.assign(draft, next)
  draftBaseline.value = JSON.parse(JSON.stringify(next)) as AppGitBindingDraft
}
const sourceDirty = computed(() => showForm.value && !sameVersionValue(draft, draftBaseline.value))
useDirtyGuard(sourceDirty)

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
    fieldErrors.dockerfilePath = t('appSource.errorDockerfilePath')
  const buildTarget = draft.buildTarget.trim()
  if (buildTarget && !/^[A-Za-z0-9_.-]{1,128}$/.test(buildTarget))
    fieldErrors.buildTarget = t('appSource.errorBuildTarget')
  return Object.values(fieldErrors).every((message) => !message)
}

async function focusInvalid() {
  await focusFirstInvalidControl(formComponent.value?.formEl ?? null)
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
    { success: wasBound ? t('appSource.updated') : t('appSource.connected') }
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
    { success: t('appSource.reconnected') }
  )
  if (!result) return
  binding.value = result.binding
  await load()
}

async function disconnect() {
  const result = await action.run(
    () => apiDeleteAppGitBinding(props.cell, props.teamId, props.name),
    { success: t('appSource.disconnected') }
  )
  if (!result) return
  confirmDisconnect.value = false
  binding.value = result.binding
  editing.value = false
  await load()
}

async function redeploy() {
  const result = await action.run(() => apiAppGitRedeploy(props.cell, props.teamId, props.name), {
    success: (response) =>
      t('appSource.redeployQueued', { sha: shortCommitSha(response.job.commitSha) }),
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
      <span class="sec-t" style="font-size: 14px">{{ t('appSource.title') }}</span>
      <UiBadge v-if="binding" :tone="binding.status === 'ACTIVE' ? 'ok' : 'neu'" dot>
        {{ bindingStatusLabel }}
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
        {{ t('appSource.redeploy') }}
      </UiButton>
      <UiButton
        v-if="binding && binding.status === 'DISABLED'"
        variant="secondary"
        size="sm"
        :disabled="action.pending.value"
        data-source-reconnect
        @click="reconnect"
      >
        {{ t('appSource.reconnect') }}
      </UiButton>
      <UiButton v-if="binding && !editing" variant="secondary" size="sm" @click="edit">
        {{ t('common.edit') }}
      </UiButton>
      <template v-if="binding?.status === 'ACTIVE'">
        <span v-if="confirmDisconnect" class="muted" style="font-size: 12.5px">
          {{
            t('appSource.disconnectConfirmText', {
              repository: binding.repository,
              branch: binding.branch,
            })
          }}
        </span>
        <UiButton
          v-if="!confirmDisconnect"
          variant="secondary"
          size="sm"
          :disabled="action.pending.value"
          data-source-disconnect
          @click="confirmDisconnect = true"
        >
          {{ t('appSource.disconnect') }}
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
            {{ t('appSource.disconnectConfirm') }}
          </UiButton>
          <UiButton
            variant="secondary"
            size="sm"
            :disabled="action.pending.value"
            @click="confirmDisconnect = false"
          >
            {{ t('common.cancel') }}
          </UiButton>
        </template>
      </template>
    </div>

    <div v-if="loading" style="padding: 14px 16px">
      <UiSkeleton :lines="3" :label="t('appSource.loading')" />
    </div>
    <div v-else-if="unavailable" class="muted" style="padding: 14px 16px" data-source-unavailable>
      {{ t('appSource.unavailable') }}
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
          {{ t('common.retry') }}
        </UiButton>
      </div>

      <GitSourceBindingSummary
        v-if="binding && !showForm"
        data-source-binding
        :rows="bindingRows"
        :hint="t('appSource.pushHint')"
      />

      <div
        v-else-if="!showForm && bindingKnown && installations.length === 0"
        class="muted"
        style="padding: 14px 16px; font-size: 13px"
        data-source-no-installations
      >
        <span>{{ t('appSource.noInstallations') }}</span>
        <UiButton variant="secondary" size="sm" to="/settings#github" style="margin-left: 10px">
          {{ t('appSource.manageInstallations') }}
        </UiButton>
      </div>

      <GitSourceBindingForm
        v-if="showForm"
        ref="formComponent"
        v-model:repository="draft.repository"
        v-model:branch="draft.branch"
        v-model:root-directory="draft.rootDirectory"
        v-model:watch-paths="draft.watchPaths"
        :installation-id="draft.installationId"
        :form-label="t('appSource.formAria')"
        id-prefix="app-source"
        :providers="['github']"
        :installations="installationOptions"
        :field-errors="formFieldErrors"
        :error="formError"
        :pending="action.pending.value"
        :allow-browse="true"
        :browsing="browsing"
        :show-cancel="Boolean(binding)"
        :submit-label="submitLabel"
        @update:installation-id="draft.installationId = $event"
        @save="save"
        @cancel="cancelEdit"
        @toggle-browse="browsing = !browsing"
      >
        <template #extra-fields>
          <label class="control-field">
            <span class="muted">{{ t('appSource.strategy') }}</span>
            <UiSelect v-model="draft.strategy" :aria-label="t('appSource.strategyAria')">
              <option value="auto">{{ t('appSource.strategyAuto') }}</option>
              <option value="dockerfile">{{ t('appSource.strategyDockerfile') }}</option>
              <option value="generated">{{ t('appSource.strategyGenerated') }}</option>
            </UiSelect>
          </label>
          <label v-if="draft.strategy !== 'dockerfile'" class="control-field">
            <span class="muted">{{ t('appSource.nodeVersion') }}</span>
            <UiSelect v-model="draft.nodeVersion" :aria-label="t('appSource.nodeVersionAria')">
              <option value="">{{ t('appSource.nodeVersionAuto') }}</option>
              <option v-for="version in nodeVersionOptions" :key="version" :value="version">
                Node.js {{ version }}
              </option>
            </UiSelect>
          </label>
          <label class="control-field">
            <span class="muted">{{ t('appSource.dockerfilePath') }}</span>
            <input
              id="app-source-dockerfile-path"
              v-model="draft.dockerfilePath"
              placeholder="Dockerfile"
              class="mono"
              :aria-label="t('appSource.dockerfilePath')"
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
            <span class="muted">{{ t('appSource.buildTarget') }}</span>
            <input
              id="app-source-build-target"
              v-model="draft.buildTarget"
              placeholder="production"
              class="mono"
              :aria-label="t('appSource.buildTarget')"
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
        </template>
        <template #picker>
          <GitSourcePicker
            :installation-id="draft.installationId"
            :catalog-base="`${discoveryBase}/installations/${encodeURIComponent(draft.installationId)}/catalog`"
            @select="pickSource"
          />
        </template>
      </GitSourceBindingForm>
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
