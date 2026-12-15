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
import { computed, onBeforeUnmount, ref, watch } from 'vue'
import AppBuildDetection from '~/components/AppBuildDetection.vue'
import GitSourcePicker from '~/components/GitSourcePicker.vue'
import { ConsoleApiError, type GitSource } from '~/composables/useConsoleApi'
import type { GitDetectionPreview, GitSourceInstallation } from '~/types/generated/plane-openapi.v1'
import type { AppBuildOverrides } from '~/utils/appBuildDetection'
import { isValidGitRootDirectory } from '~/utils/gitDeploy'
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
const DETECTION_DEBOUNCE_MS = 300

/* ---------- installation and repository selection ---------- */
const installations = ref<GitSourceInstallation[]>([])
const installationId = ref('')
const installationsLoading = ref(false)
const installationsError = ref<string | null>(null)
const installationsPage = ref(1)
const nextInstallationsPage = ref<number | null>(null)
const selectedSource = ref<GitSource | null>(null)
let installationSeq = 0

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
  if (source && !nameEdited.value) appName.value = defaultAppName(source.repository)
}

function onNameInput() {
  nameEdited.value = true
}

/* ---------- detection preview ---------- */
const rootDirectory = ref('.')
const normalizedRoot = computed(() => rootDirectory.value.trim() || '.')
const rootInvalid = computed(() => !isValidGitRootDirectory(normalizedRoot.value))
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

function onPortInput() {
  portEdited.value = true
  if (plan.value?.strategy !== 'generated') return
  if (!Number.isInteger(port.value) || port.value < 1 || port.value > 65535) return
  overrides.value = { ...overrides.value, port: port.value }
}

/* ---------- create ---------- */
const submitting = ref(false)
watch(submitting, (busy) => emit('busy-change', busy), { immediate: true, flush: 'sync' })
const submitError = ref<string | null>(null)

function formError(): string | null {
  const name = appName.value.trim()
  if (!installationId.value) return 'Choose a GitHub installation.'
  if (!selectedSource.value) return 'Choose a repository and branch.'
  if (rootInvalid.value) return 'Root directory must be a relative POSIX directory.'
  if (!DNS_LABEL.test(name)) {
    return 'Name must be a lowercase DNS label (a–z, 0–9, "-", at most 63 characters).'
  }
  if (isReservedAppName(name)) return `"${name}" is reserved by the console; pick another name.`
  if (!Number.isInteger(port.value) || port.value < 1 || port.value > 65535) {
    return 'Container port must be between 1 and 65535.'
  }
  return null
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
  const invalid = formError()
  if (invalid) {
    submitError.value = invalid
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
    submitError.value = error instanceof Error ? error.message : String(error)
  } finally {
    submitting.value = false
  }
}
</script>

<template>
  <form class="agi" data-git-import novalidate @submit.prevent="submit">
    <div class="agi-block">
      <div class="agi-title">Repository</div>
      <div class="csf-row csf-row-top agi-install-row">
        <label class="csf-f">
          <span class="csf-l">GitHub installation</span>
          <UiSelect
            v-model="installationId"
            aria-label="GitHub installation"
            data-git-installation
            :disabled="disabled || installationsLoading"
          >
            <option value="" disabled>Select installation</option>
            <option
              v-for="installation in installations"
              :key="installation.installationId"
              :value="installation.installationId"
            >
              {{ installation.accountLogin }} · {{ installation.installationId }}
            </option>
          </UiSelect>
          <span class="csf-hint">Only active installations this team may use are listed.</span>
        </label>
        <div class="agi-install-actions">
          <UiButton
            v-if="nextInstallationsPage"
            variant="secondary"
            size="sm"
            type="button"
            :disabled="installationsLoading"
            data-git-more-installations
            @click="loadInstallations(nextInstallationsPage)"
          >
            {{ installationsLoading ? 'Loading…' : 'More installations' }}
          </UiButton>
        </div>
      </div>
      <p
        v-if="installationsLoading && !installations.length"
        class="csf-hint"
        data-git-installations-loading
      >
        Loading GitHub installations…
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
            <strong>Could not load GitHub installations.</strong>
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
              Retry
            </UiButton>
          </div>
        </div>
      </UiBanner>
      <p v-else-if="!installations.length" class="csf-hint" data-git-no-installations>
        No active GitHub installation is available to this team.
        <NuxtLink to="/settings#github">Manage installations</NuxtLink>
      </p>

      <GitSourcePicker
        v-if="installationId"
        :installation-id="installationId"
        :catalog-base="catalogBase(installationId)"
        @select="onSourceSelect"
      />

      <label class="csf-f agi-root">
        <span class="csf-l">Root directory</span>
        <input
          v-model="rootDirectory"
          class="inp mono"
          placeholder="."
          aria-label="Root directory"
          spellcheck="false"
          data-git-root
        />
        <span class="csf-hint">
          The app is built from this directory inside the repository; use
          <span class="mono">.</span> for the repository root.
        </span>
      </label>
      <p v-if="rootInvalid" class="agi-error" role="alert" data-git-root-error>
        Root directory must be a relative POSIX directory without empty,
        <span class="mono">.</span> or <span class="mono">..</span> segments.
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
            @input="onNameInput"
          />
          <span class="csf-hint"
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
            @input="onPortInput"
          />
          <span class="csf-hint"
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
