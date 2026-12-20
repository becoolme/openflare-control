<script setup lang="ts">
/**
 * Create an app from a GitHub repository.
 *
 * The picker uses the team-scoped installation discovery endpoints: an
 * installation another team has claimed is never offered. Once a branch is
 * selected, the plane's no-clone detection preview (under the same discovery
 * scope and authorization) inspects the selected root when the team already
 * binds the installation; an unclaimed installation is deliberately not
 * readable before it is claimed. In that case the form falls back to the
 * catalog's branch-tip commit and manual port entry, and the create itself
 * claims the installation. The exact commit a successful preview reports is
 * the commit passed to create, so the create builds the same tree the
 * operator reviewed.
 */
import { computed, onBeforeUnmount, reactive, ref, watch } from 'vue'
import AppBuildDetection from '~/components/AppBuildDetection.vue'
import GitSourcePicker from '~/components/GitSourcePicker.vue'
import { ConsoleApiError, type GitSource } from '~/composables/useConsoleApi'
import type { GitDetectionPreview, GitSourceInstallation } from '~/types/generated/plane-openapi.v1'
import type { AppBuildOverrides } from '~/utils/appBuildDetection'
import {
  focusFirstInvalidControl,
  isFieldValidationStatus,
  serverErrorField,
} from '~/utils/formValidation'
import { isValidGitRootDirectory } from '~/utils/gitDeploy'
import { useDirtyGuard } from '~/composables/useDirtyGuard'
import { useI18n } from '~/composables/useI18n'
import { sameVersionValue } from '~/utils/versionDiff'
import {
  APPS_PAGE,
  DNS_LABEL,
  isReservedAppName,
  standaloneApiPath,
  standalonePath,
} from '~/utils/standaloneContainers'

const props = defineProps<{
  cell: string
  teamId: string
  disabled?: boolean
}>()
const emit = defineEmits<{
  'busy-change': [busy: boolean]
}>()

const router = useRouter()
const { t } = useI18n()
const DETECTION_DEBOUNCE_MS = 300

/* ---------- account (installation) and repository selection ----------
 * Each active installation this team may use is one GitHub user or
 * organization, so the picker is labelled by account login. The numeric
 * installation id only appears when two installations share a login. */
const installations = ref<GitSourceInstallation[]>([])
const installationId = ref('')
const installationsLoading = ref(false)
const installationsError = ref<string | null>(null)
const installationsPage = ref(1)
const nextInstallationsPage = ref<number | null>(null)
const selectedSource = ref<GitSource | null>(null)
let installationSeq = 0

function accountLabel(installation: GitSourceInstallation): string {
  const login = installation.accountLogin
  const duplicated = installations.value.filter((row) => row.accountLogin === login).length > 1
  if (duplicated) return t('gitSource.accountDuplicate', { login, id: installation.installationId })
  return installation.accountType === 'Organization'
    ? t('gitSource.accountOrganization', { login })
    : login
}

function discoveryPath(): string {
  return `${standaloneApiPath(props.cell, props.teamId)}/git-deploy/installations`
}

function catalogBase(id: string): string {
  return `${discoveryPath()}/${encodeURIComponent(id)}/catalog`
}

function detectionPreviewPath(id: string): string {
  return `${discoveryPath()}/${encodeURIComponent(id)}/detection-preview`
}

async function loadInstallations(page: number) {
  if (!props.cell || !props.teamId) return
  installationsPage.value = page
  const mine = ++installationSeq
  installationsLoading.value = true
  installationsError.value = null
  try {
    const result = await consoleApi<{
      installations: GitSourceInstallation[]
      nextPage: number | null
    }>(`${discoveryPath()}?page=${page}`)
    if (mine !== installationSeq) return
    installations.value = [
      ...new Map(
        [...installations.value, ...result.installations].map((row) => [row.installationId, row])
      ).values(),
    ]
    nextInstallationsPage.value = result.nextPage
    if (page === 1 && !installationId.value && result.installations.length === 1) {
      installationId.value = result.installations[0]!.installationId
    }
  } catch (error) {
    if (mine === installationSeq) {
      installationsError.value = error instanceof Error ? error.message : String(error)
    }
  } finally {
    if (mine === installationSeq) installationsLoading.value = false
  }
}

watch(
  () => [props.cell, props.teamId] as const,
  () => {
    ++installationSeq
    installations.value = []
    installationId.value = ''
    selectedSource.value = null
    installationsError.value = null
    nextInstallationsPage.value = null
    installationsLoading.value = false
    if (props.cell && props.teamId) void loadInstallations(1)
  },
  { immediate: true }
)

/* ---------- app identity ---------- */
const appName = ref('')
const nameEdited = ref(false)
const port = ref(8080)
const portEdited = ref(false)

function defaultAppName(repository: string): string {
  const leaf = repository.split('/').pop() ?? ''
  const normalized = leaf
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-+/, '')
    .slice(0, 63)
    .replace(/-+$/, '')
  return DNS_LABEL.test(normalized) ? normalized : ''
}

function onSourceSelect(source: GitSource | null) {
  selectedSource.value = source
  fieldErrors.source = ''
  if (source && !nameEdited.value) appName.value = defaultAppName(source.repository)
}

function onNameInput() {
  nameEdited.value = true
  fieldErrors.name = ''
}

/* ---------- detection preview ---------- */
const rootDirectory = ref('.')
const normalizedRoot = computed(() => rootDirectory.value.trim() || '.')
const rootInvalid = computed(() => !isValidGitRootDirectory(normalizedRoot.value))
const rootServerError = ref('')
const rootClientError = computed(() =>
  rootInvalid.value
    ? 'Root directory must be a relative POSIX directory without empty, . or .. segments.'
    : ''
)
const shownRootError = computed(() => rootClientError.value || rootServerError.value)
const fieldErrors = reactive({ installation: '', source: '', name: '', port: '' })
const formEl = ref<HTMLFormElement | null>(null)
const detection = ref<GitDetectionPreview | null>(null)
const detectionPending = ref(false)
const detectionError = ref<string | null>(null)
const detectionErrorCode = ref<string | null>(null)
const overrides = ref<AppBuildOverrides>({})
let detectionSeq = 0
let detectionTimer: ReturnType<typeof setTimeout> | null = null

const outcome = computed(() => detection.value?.plan ?? null)
const plan = computed(() => (outcome.value?.ok ? (outcome.value.plan ?? null) : null))
const detectionFailure = computed(() =>
  outcome.value && !outcome.value.ok ? (outcome.value.error ?? null) : null
)
const detectionClaimRequired = computed(
  () => detectionErrorCode.value === 'OF_GIT_INSTALLATION_NOT_OWNED'
)
const reviewCommit = computed(
  () => detection.value?.commitSha ?? selectedSource.value?.commitSha ?? ''
)

function clearDetectionTimer() {
  if (detectionTimer !== null) {
    clearTimeout(detectionTimer)
    detectionTimer = null
  }
}

function repositoryParts(repository: string): { owner: string; name: string } {
  const index = repository.lastIndexOf('/')
  return { owner: repository.slice(0, index), name: repository.slice(index + 1) }
}

async function runDetection(source: GitSource, root: string, installation: string, mine: number) {
  const parts = repositoryParts(source.repository)
  const query = new URLSearchParams({
    repositoryOwner: parts.owner,
    repositoryName: parts.name,
    branch: source.branch,
    rootDirectory: root,
  })
  const path = `${detectionPreviewPath(installation)}?${query}`
  try {
    const result = await consoleApi<GitDetectionPreview>(path)
    if (mine === detectionSeq) detection.value = result
  } catch (error) {
    if (mine === detectionSeq) {
      detectionError.value = error instanceof Error ? error.message : String(error)
      detectionErrorCode.value = error instanceof ConsoleApiError ? (error.code ?? null) : null
      if (
        error instanceof ConsoleApiError &&
        error.status === 400 &&
        /rootdirectory|root directory/i.test(detectionError.value)
      ) {
        rootServerError.value = detectionError.value
      }
    }
  } finally {
    if (mine === detectionSeq) detectionPending.value = false
  }
}

function scheduleDetection() {
  ++detectionSeq
  clearDetectionTimer()
  detection.value = null
  detectionError.value = null
  detectionErrorCode.value = null
  detectionPending.value = false
  rootServerError.value = ''
  overrides.value = {}
  portEdited.value = false
  port.value = 8080
  const source = selectedSource.value
  const root = normalizedRoot.value
  const installation = installationId.value
  if (!source || !installation || rootInvalid.value || props.disabled) return
  detectionPending.value = true
  const mine = detectionSeq
  detectionTimer = setTimeout(() => {
    detectionTimer = null
    void runDetection(source, root, installation, mine)
  }, DETECTION_DEBOUNCE_MS)
}

watch([selectedSource, normalizedRoot, installationId], scheduleDetection)

onBeforeUnmount(() => {
  ++detectionSeq
  clearDetectionTimer()
  if (submitting.value) emit('busy-change', false)
})

/* Detection chooses the listening port until the operator edits either the
 * container port or the generated-build override. Keep those two fields in
 * sync in the same way the upload flow does. */
const detectedPort = computed(
  () => detection.value?.portHint ?? plan.value?.port ?? plan.value?.detection?.port ?? null
)
watch(detectedPort, (value) => {
  if (value !== null && !portEdited.value) port.value = value
})
watch(
  () => overrides.value.port,
  (value) => {
    if (value == null || value === port.value) return
    port.value = value
    portEdited.value = true
  }
)

interface GitImportDraftSnapshot {
  appName: string
  rootDirectory: string
  port: number
  overrides: AppBuildOverrides
}
const submittedSnapshot = ref<GitImportDraftSnapshot | null>(null)
const gitImportDirty = computed(() => {
  const submitted = submittedSnapshot.value
  if (submitted) {
    return (
      appName.value !== submitted.appName ||
      normalizedRoot.value !== submitted.rootDirectory ||
      port.value !== submitted.port ||
      !sameVersionValue(overrides.value, submitted.overrides)
    )
  }
  const defaultName = selectedSource.value ? defaultAppName(selectedSource.value.repository) : ''
  return (
    appName.value !== defaultName ||
    normalizedRoot.value !== '.' ||
    portEdited.value ||
    Object.keys(overrides.value).length > 0
  )
})
useDirtyGuard(gitImportDirty)

function onPortInput() {
  fieldErrors.port = ''
  portEdited.value = true
  if (plan.value?.strategy !== 'generated') return
  if (!Number.isInteger(port.value) || port.value < 1 || port.value > 65535) return
  overrides.value = { ...overrides.value, port: port.value }
}

/* ---------- create ---------- */
const submitting = ref(false)
watch(submitting, (busy) => emit('busy-change', busy), { immediate: true, flush: 'sync' })
const submitError = ref<string | null>(null)

function validateForm(): boolean {
  fieldErrors.installation = installationId.value ? '' : t('gitSource.accountRequired')
  fieldErrors.source = selectedSource.value ? '' : 'Choose a repository and branch.'
  const name = appName.value.trim()
  fieldErrors.name = ''
  if (!DNS_LABEL.test(name)) {
    fieldErrors.name = 'Name must be a lowercase DNS label (a–z, 0–9, "-", at most 63 characters).'
  } else if (isReservedAppName(name)) {
    fieldErrors.name = `"${name}" is reserved by the console; pick another name.`
  }
  fieldErrors.port =
    !Number.isInteger(port.value) || port.value < 1 || port.value > 65535
      ? 'Container port must be between 1 and 65535.'
      : ''
  return (
    !fieldErrors.installation &&
    !fieldErrors.source &&
    !rootInvalid.value &&
    !fieldErrors.name &&
    !fieldErrors.port
  )
}

const submitDisabled = computed(
  () =>
    props.disabled === true ||
    submitting.value ||
    detectionPending.value ||
    !selectedSource.value ||
    (!plan.value && !detectionClaimRequired.value)
)

function appliedOverrides(): Record<string, unknown> {
  const applied: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(overrides.value)) {
    if (value !== undefined && value !== null && value !== '') applied[key] = value
  }
  if (portEdited.value && applied.port == null) applied.port = port.value
  return applied
}

async function submit() {
  if (submitting.value || props.disabled) return
  submitError.value = null
  if (!validateForm()) {
    await focusFirstInvalidControl(formEl.value)
    return
  }
  const source = selectedSource.value
  const currentPlan = plan.value
  if (!source || (!currentPlan && !detectionClaimRequired.value)) {
    submitError.value =
      detectionFailure.value?.message ??
      detectionError.value ??
      'Build detection is still running; wait for the result before creating the app.'
    return
  }

  const github: Record<string, unknown> = {
    installationId: installationId.value,
    repository: source.repository,
    branch: source.branch,
    rootDirectory: normalizedRoot.value,
    commitSha: detection.value?.commitSha ?? source.commitSha,
  }
  if (currentPlan?.strategy === 'generated') {
    const applied = appliedOverrides()
    if (Object.keys(applied).length) github.overrides = applied
  }
  const name = appName.value.trim()
  submitting.value = true
  try {
    const created = await consoleApi<{
      container?: { name?: string; teamId?: string }
    }>(standaloneApiPath(props.cell, props.teamId), {
      method: 'POST',
      body: {
        name,
        ports: [{ name: 'http', containerPort: port.value, protocol: 'http' }],
        instance: 'basic',
        autoDomain: true,
        source: { github },
      },
    })
    submitting.value = false
    submittedSnapshot.value = {
      appName: appName.value,
      rootDirectory: normalizedRoot.value,
      port: port.value,
      overrides: JSON.parse(JSON.stringify(overrides.value)) as AppBuildOverrides,
    }
    await router.push(
      standalonePath(
        {
          name: created.container?.name ?? name,
          teamId: created.container?.teamId ?? props.teamId,
        },
        '/deployments'
      )
    )
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    const status = error instanceof ConsoleApiError ? error.status : undefined
    const code = error instanceof ConsoleApiError ? error.code : undefined
    const field = serverErrorField(message, [
      ['port', ['containerport', 'container port', 'ports.0']],
      ['source', ['repository', 'branch', 'commitsha', 'commit']],
      ['installation', ['installationid', 'installation']],
      ['name', ['reserved', 'dns label', 'name', 'already exists', 'worker named']],
    ] as const)
    const lowerMessage = message.toLowerCase()
    const serverField = lowerMessage.includes('configured default domain')
      ? null
      : code === 'OF_CONTAINER_EXISTS' || lowerMessage.includes('non-reserved name')
        ? 'name'
        : /rootdirectory|root directory/i.test(message)
          ? ('root' as const)
          : field
    if (serverField && isFieldValidationStatus(status)) {
      if (serverField === 'root') rootServerError.value = message
      else fieldErrors[serverField] = message
      submitError.value = null
      await focusFirstInvalidControl(formEl.value)
    } else submitError.value = message
  } finally {
    submitting.value = false
  }
}
</script>

<template>
  <form ref="formEl" class="agi" data-git-import novalidate @submit.prevent="submit">
    <div class="agi-block">
      <div class="agi-title">Repository</div>
      <div class="csf-row csf-row-top agi-install-row">
        <label class="csf-f">
          <span class="csf-l">{{ t('gitSource.account') }}</span>
          <UiSelect
            v-model="installationId"
            :aria-label="t('gitSource.account')"
            data-git-installation
            :disabled="disabled || installationsLoading"
            :aria-invalid="fieldErrors.installation ? 'true' : undefined"
            :aria-describedby="
              fieldErrors.installation ? 'git-import-installation-error' : undefined
            "
            @change="fieldErrors.installation = ''"
          >
            <option value="" disabled>{{ t('gitSource.selectAccount') }}</option>
            <option
              v-for="installation in installations"
              :key="installation.installationId"
              :value="installation.installationId"
            >
              {{ accountLabel(installation) }}
            </option>
          </UiSelect>
          <span
            v-if="fieldErrors.installation"
            id="git-import-installation-error"
            class="csf-error"
            role="alert"
            >{{ fieldErrors.installation }}</span
          >
          <span v-else class="csf-hint">{{ t('gitSource.accountHint') }}</span>
        </label>
        <div class="agi-install-actions">
          <UiButton
            v-if="nextInstallationsPage"
            variant="secondary"
            size="sm"
            type="button"
            :loading="installationsLoading"
            data-git-more-installations
            @click="loadInstallations(nextInstallationsPage)"
          >
            {{ installationsLoading ? t('common.loading') : t('gitSource.moreAccounts') }}
          </UiButton>
        </div>
      </div>
      <p v-if="installationsLoading && !installations.length" data-git-installations-loading>
        <UiSkeleton :lines="2" :label="t('gitSource.accountsLoading')" />
      </p>
      <UiBanner
        v-else-if="installationsError"
        tone="err"
        icon="warn"
        role="alert"
        data-git-installations-error
      >
        <div class="agi-detection-error">
          <div>
            <strong>{{ t('gitSource.accountsLoadFailed') }}</strong>
            <span>{{ installationsError }}</span>
          </div>
          <div>
            <UiButton
              variant="secondary"
              size="sm"
              type="button"
              :disabled="installationsLoading"
              data-git-installations-retry
              @click="loadInstallations(installationsPage)"
            >
              {{ t('common.retry') }}
            </UiButton>
          </div>
        </div>
      </UiBanner>
      <p v-else-if="!installations.length" class="csf-hint" data-git-no-installations>
        {{ t('gitSource.noAccounts') }}
        <NuxtLink to="/settings#github">{{ t('gitSource.manageAccounts') }}</NuxtLink>
      </p>

      <GitSourcePicker
        v-if="installationId"
        :installation-id="installationId"
        :catalog-base="catalogBase(installationId)"
        :invalid="!!fieldErrors.source"
        error-id="git-import-source-error"
        @select="onSourceSelect"
      />
      <p v-if="fieldErrors.source" id="git-import-source-error" class="agi-error" role="alert">
        {{ fieldErrors.source }}
      </p>

      <label class="csf-f agi-root">
        <span class="csf-l">Root directory</span>
        <input
          v-model="rootDirectory"
          class="inp mono"
          placeholder="."
          aria-label="Root directory"
          spellcheck="false"
          data-git-root
          :aria-invalid="shownRootError ? 'true' : undefined"
          :aria-describedby="shownRootError ? 'git-root-directory-error' : undefined"
          @input="rootServerError = ''"
        />
        <span v-if="!shownRootError" class="csf-hint">
          The app is built from this directory inside the repository; use
          <span class="mono">.</span> for the repository root.
        </span>
      </label>
      <p
        v-if="shownRootError"
        id="git-root-directory-error"
        class="agi-error"
        role="alert"
        data-git-root-error
      >
        {{ shownRootError }}
      </p>
    </div>

    <div v-if="selectedSource" class="agi-block" data-git-detection-section>
      <div class="agi-title">
        Build detection
        <span v-if="reviewCommit" class="muted mono agi-commit" data-git-review-commit>
          commit {{ reviewCommit.slice(0, 12) }}
        </span>
      </div>
      <AppBuildDetection
        :preview="detection"
        :pending="detectionPending"
        v-model:overrides="overrides"
      />
      <UiBanner
        v-if="detectionError"
        :tone="detectionClaimRequired ? 'warn' : 'err'"
        icon="warn"
        role="alert"
        data-git-detection-error
      >
        <div class="agi-detection-error">
          <div>
            <strong>{{
              detectionClaimRequired
                ? 'Build detection is unavailable before the installation is claimed.'
                : 'Build detection failed.'
            }}</strong>
            <span data-git-detection-error-message>{{ detectionError }}</span>
          </div>
          <div v-if="detectionClaimRequired" class="agi-detection-error-hint">
            This installation is not bound to the team yet, so its repository contents cannot be
            previewed. If no other team has claimed it, creating the app claims the installation and
            starts the first build at the selected commit; detection runs inside that build. Confirm
            the container port before continuing.
          </div>
          <div v-else class="agi-detection-error-hint">
            The app can be created once detection succeeds. Retry, or choose another installation,
            branch or root directory.
          </div>
          <div>
            <UiButton
              variant="secondary"
              size="sm"
              type="button"
              data-git-detection-retry
              @click="scheduleDetection"
            >
              Retry detection
            </UiButton>
          </div>
        </div>
      </UiBanner>
    </div>

    <div class="agi-block">
      <div class="agi-title">App</div>
      <div class="csf-row csf-row-top">
        <label class="csf-f">
          <span class="csf-l">Name</span>
          <input
            v-model="appName"
            class="inp mono"
            placeholder="api"
            aria-label="GitHub app name"
            spellcheck="false"
            data-git-name
            :aria-invalid="fieldErrors.name ? 'true' : undefined"
            :aria-describedby="fieldErrors.name ? 'git-import-name-error' : undefined"
            @input="onNameInput"
          />
          <span v-if="fieldErrors.name" id="git-import-name-error" class="csf-error" role="alert">{{
            fieldErrors.name
          }}</span>
          <span v-else class="csf-hint"
            >Lowercase DNS label; also the app's hostname inside its environment.</span
          >
        </label>
        <label class="csf-f agi-port">
          <span class="csf-l">Container port</span>
          <input
            v-model.number="port"
            class="inp mono"
            type="number"
            min="1"
            max="65535"
            aria-label="GitHub container port"
            data-git-port
            :aria-invalid="fieldErrors.port ? 'true' : undefined"
            :aria-describedby="fieldErrors.port ? 'git-import-port-error' : undefined"
            @input="onPortInput"
          />
          <span v-if="fieldErrors.port" id="git-import-port-error" class="csf-error" role="alert">{{
            fieldErrors.port
          }}</span>
          <span v-else class="csf-hint"
            >Prefilled from the Dockerfile or framework detection when known.</span
          >
        </label>
      </div>
      <p class="csf-hint">
        Creates a project and production environment when needed, exposes the app on its automatic
        hostname, and deploys the reviewed commit. Build logs open on the deployments page.
      </p>
    </div>

    <p v-if="submitError" role="alert" class="agi-error" data-git-submit-error>{{ submitError }}</p>
    <div class="agi-actions">
      <UiButton variant="secondary" type="button" :to="APPS_PAGE" :disabled="submitting"
        >Cancel</UiButton
      >
      <UiButton variant="primary" type="submit" :disabled="submitDisabled" data-git-submit>
        {{ submitting ? 'Creating…' : 'Create app' }}
      </UiButton>
    </div>
  </form>
</template>

<style scoped>
.agi {
  display: flex;
  flex-direction: column;
  gap: 14px;
}
.agi-block {
  display: flex;
  flex-direction: column;
  gap: 10px;
  padding: 12px;
  border: 1px solid var(--b1);
  border-radius: 8px;
  background: var(--s2);
}
.agi-title {
  display: flex;
  align-items: center;
  gap: 8px;
  font-size: 13px;
  font-weight: 600;
}
.agi-commit {
  font-size: 11.5px;
  font-weight: 400;
}
.agi-install-row {
  align-items: flex-start;
}
.agi-install-actions {
  display: flex;
  align-items: flex-end;
  padding-bottom: 2px;
}
.agi-root {
  max-width: 360px;
}
.agi-port {
  max-width: 160px;
}
.agi-detection-error {
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.agi-detection-error-hint {
  font-size: 12.5px;
}
.agi-error {
  margin: 0;
  color: var(--err);
  font-size: 13px;
}
.agi-actions {
  display: flex;
  justify-content: flex-end;
  gap: 8px;
}
</style>
