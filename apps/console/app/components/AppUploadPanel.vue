<script setup lang="ts">
/**
 * Build-context upload panel (image build pipeline §9.1–§9.4).
 *
 * One panel serves both entry points: `create` on New app (create the app from
 * the upload) and `deploy` on an existing app's Deployments tab. It packs the
 * dropped folder or archive in the browser, reads the server upload cap before
 * sending anything, uploads with progress, starts the build, and renders the
 * build's stage logs while it runs.
 */
import GitStageLogs from '~/components/GitStageLogs.vue'
import AppUploadDropZone from '~/components/AppUploadDropZone.vue'
import AppBuildDetection from '~/components/AppBuildDetection.vue'
import { uploadAppBuildContext } from '~/composables/useAppUpload'
import {
  planPackedBuildContext,
  type AppBuildDetectionPreview,
  type AppBuildOverrides,
  type AppBuildPlanOutcome,
} from '~/utils/appBuildDetection'
import {
  BuildContextError,
  BuildContextTooLargeError,
  packBuildContextArchive,
  packBuildContextFiles,
  packDroppedBuildContext,
  type BuildContextFileInput,
  type DataTransferItemLike,
  type PackedBuildContext,
} from '~/utils/buildContext'
import {
  appUploadPath,
  buildContextOversizeMessage,
  isBuildContextArchive,
} from '~/utils/appUpload'
import {
  DNS_LABEL,
  appUploadCommand,
  isReservedAppName,
  standaloneApiPath,
  standalonePath,
  type StandaloneContainer,
  type StandaloneDeployment,
} from '~/utils/standaloneContainers'
import { formatBytes } from '~/utils/format'
import { focusControlById, isFieldValidationStatus, serverErrorField } from '~/utils/formValidation'

const props = withDefaults(
  defineProps<{
    cell: string
    teamId: string
    /** Required in `deploy` mode: the app that receives the deployment. */
    appName?: string
    mode: 'create' | 'deploy'
    /** Compressed upload cap from `GET /api/v1/image-builds/settings`. */
    maxUploadBytes?: number
    disabled?: boolean
    initialItems?: readonly DataTransferItemLike[] | null
    initialFiles?: readonly BuildContextFileInput[] | null
  }>(),
  { maxUploadBytes: undefined, disabled: false, initialItems: null, initialFiles: null }
)
const emit = defineEmits<{
  created: [name: string, teamId: string]
  deployed: [deploymentId: string]
  'busy-change': [busy: boolean]
  'packed-context-change': [packed: boolean]
}>()

const cliCommand = computed(() =>
  appUploadCommand(
    props.cell,
    props.teamId,
    props.mode === 'create' ? draftName.value.trim() || '.' : (props.appName ?? '.')
  )
)

/* ---------- packing ---------- */
type UploadSource =
  | { readonly items: readonly DataTransferItemLike[] }
  | { readonly files: readonly BuildContextFileInput[] }

const packed = ref<PackedBuildContext | null>(null)
const packing = ref(false)
const packError = ref<string | null>(null)
const includeSecrets = ref(false)
/** Latest pack input, so the secret-file choice can repack without a drop. */
let lastSource: UploadSource | null = null

/* ---------- detection ----------
 * The shared app-build planner runs on the packed file list before any bytes
 * leave the browser. A root Dockerfile wins; otherwise a detected framework
 * renders a generated Dockerfile; when neither matches, submission is blocked
 * with the planner's checked-inputs message. */
const dockerfilePath = ref('Dockerfile')
const detection = ref<AppBuildPlanOutcome | null>(null)
const detecting = ref(false)
const overrides = ref<AppBuildOverrides>({})
/** True once the user sets a port, so detection no longer replaces it. */
const portEdited = ref(false)
let detectionSeq = 0

const detectionPreview = computed<AppBuildDetectionPreview | null>(() =>
  detection.value ? { plan: detection.value } : null
)
const plan = computed(() => (detection.value?.ok ? detection.value.plan : null))
const detectionError = computed(() =>
  detection.value && !detection.value.ok ? detection.value.error : null
)

async function analyze(context: PackedBuildContext) {
  const seq = ++detectionSeq
  detecting.value = true
  try {
    const path = dockerfilePath.value.trim()
    const result = await planPackedBuildContext(context, {
      dockerfilePath: path || 'Dockerfile',
    })
    if (seq === detectionSeq) detection.value = result
  } catch (error) {
    if (seq === detectionSeq) {
      detection.value = {
        ok: false,
        error: {
          code: 'OVERRIDES_INVALID',
          message: error instanceof Error ? error.message : String(error),
          checked: [],
        },
      }
    }
  } finally {
    if (seq === detectionSeq) detecting.value = false
  }
}

function rerunDetection() {
  if (packed.value) void analyze(packed.value)
}
watch(dockerfilePath, rerunDetection)

function packingErrorMessage(error: unknown): string {
  if (error instanceof BuildContextTooLargeError)
    return buildContextOversizeMessage(error.bytes, error.maxBytes, cliCommand.value)
  if (error instanceof BuildContextError) {
    if (error.code === 'BUILD_CONTEXT_ARCHIVE_UNSUPPORTED')
      return 'Drop a project folder, a .zip or a .tar.gz archive.'
    if (error.code === 'BUILD_CONTEXT_EMPTY') return 'That upload has no files to build.'
    return error.message
  }
  if (
    error instanceof Error &&
    /(directory|file system) entry cannot be read/.test(error.message)
  ) {
    return (
      'This browser cannot read a dropped folder. Save the project as a .zip or .tar.gz and drop ' +
      `the archive, or run \`${cliCommand.value}\` from a terminal.`
    )
  }
  return error instanceof Error ? error.message : String(error)
}

async function pack(input: UploadSource) {
  if (props.disabled) return
  const newSource = lastSource !== input
  lastSource = input
  if (newSource) {
    detection.value = null
    overrides.value = {}
    portEdited.value = false
  }
  packing.value = true
  packError.value = null
  packed.value = null
  submitError.value = null
  try {
    const options = {
      ...(props.maxUploadBytes !== undefined ? { maxUploadBytes: props.maxUploadBytes } : {}),
      excludeSecrets: !includeSecrets.value,
    }
    let nextPacked: PackedBuildContext
    if ('items' in input) {
      nextPacked = await packDroppedBuildContext(input.items, options)
    } else if (
      input.files.length === 1 &&
      isBuildContextArchive(input.files[0]!.path ?? input.files[0]!.name ?? '')
    ) {
      nextPacked = await packBuildContextArchive(input.files[0]!, options)
    } else {
      nextPacked = await packBuildContextFiles(input.files, options)
    }
    if (disposed) return
    packed.value = nextPacked
    packing.value = false
    await analyze(nextPacked)
  } catch (error) {
    packError.value = packingErrorMessage(error)
  } finally {
    packing.value = false
  }
}

function repack() {
  if (lastSource) void pack(lastSource)
}
watch(includeSecrets, () => repack())

function onIncludeSecrets(event: Event) {
  includeSecrets.value = (event.target as HTMLInputElement).checked
}

function reset() {
  packed.value = null
  packError.value = null
  lastSource = null
  detection.value = null
  overrides.value = {}
  portEdited.value = false
  uploadProgress.value = null
  submitError.value = null
  pollError.value = null
  pollFailures = 0
  lastPollOkAt.value = null
}

async function onItems(items: DataTransferItemLike[]) {
  await pack({ items })
}

async function onFiles(files: BuildContextFileInput[]) {
  await pack({ files })
}

onMounted(() => {
  if (props.initialItems?.length) void pack({ items: props.initialItems })
  else if (props.initialFiles?.length) void pack({ files: props.initialFiles })
})

/* ---------- create form ---------- */
const draftName = ref('')
const port = ref(8080)
const fieldErrors = reactive({ name: '', port: '' })

const detectedPort = computed(() => plan.value?.port ?? plan.value?.detection?.port ?? null)

/** Detection selects the port a generated image listens on, until the user
 *  edits it. The container spec and the build override then stay in sync. */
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
  fieldErrors.port = ''
  portEdited.value = true
  if (plan.value?.strategy !== 'generated') return
  if (!Number.isInteger(port.value) || port.value < 1 || port.value > 65535) return
  overrides.value = { ...overrides.value, port: port.value }
}

function validateCreateFields(): boolean {
  fieldErrors.name = ''
  fieldErrors.port = ''
  if (props.mode !== 'create') return true
  const name = draftName.value.trim()
  if (!DNS_LABEL.test(name))
    fieldErrors.name = 'Name must be a lowercase DNS label (a–z, 0–9, "-", at most 63 characters).'
  else if (isReservedAppName(name))
    fieldErrors.name = `"${name}" is reserved by the console; pick another name.`
  if (!Number.isInteger(port.value) || port.value < 1 || port.value > 65535)
    fieldErrors.port = 'Container port must be between 1 and 65535.'
  return !fieldErrors.name && !fieldErrors.port
}

async function focusInvalidCreateField() {
  await focusControlById(fieldErrors.name ? 'app-upload-name' : 'app-upload-port')
}

/* ---------- upload and build ---------- */
const uploadProgress = ref<number | null>(null)
const submitting = ref(false)
const submitError = ref<string | null>(null)

interface BuildStartResponse {
  container?: StandaloneContainer & { name: string; teamId: string }
  deployment?: StandaloneDeployment
  build?: unknown
}

interface UploadResult {
  name: string
  teamId: string
  deploymentId: string
  status: string
  error: StandaloneDeployment['error'] | null
  logBase: string
  link: string
}

const result = ref<UploadResult | null>(null)
const TERMINAL = new Set(['ACTIVE', 'FAILED', 'CANCELED', 'SUPERSEDED'])
const terminal = computed(() => !!result.value && TERMINAL.has(result.value.status))
const pollError = ref<string | null>(null)
const pollRefreshing = ref(false)
const lastPollOkAt = ref<number | null>(null)
let pollTimer: ReturnType<typeof setTimeout> | null = null
let pollAttempts = 0
let pollFailures = 0
let disposed = false

function stopPolling() {
  if (pollTimer !== null) {
    clearTimeout(pollTimer)
    pollTimer = null
  }
}

const isHidden = () => typeof document !== 'undefined' && document.hidden

function schedulePoll() {
  stopPolling()
  if (disposed || !result.value || terminal.value || pollError.value || isHidden()) return
  if (pollAttempts++ > 240) {
    pollError.value = 'Stopped checking the build status after repeated polls.'
    return
  }
  pollTimer = setTimeout(() => {
    pollTimer = null
    void pollStatus().then(() => schedulePoll())
  }, 2500)
}

/** One status read. A failure is recorded (and stops automatic polling) so
 *  the panel can say the shown status is stale instead of freezing on
 *  BUILDING with no sign anything is wrong. Returns whether it succeeded. */
async function pollStatus(): Promise<boolean> {
  const current = result.value
  if (!current) return false
  try {
    const res = await consoleApi<{ deployments: StandaloneDeployment[] }>(
      `${standaloneApiPath(props.cell, props.teamId, current.name)}/deployments`
    )
    const found = (res.deployments ?? []).find((d) => d.deploymentId === current.deploymentId)
    if (disposed) return false
    if (!found) throw new Error('the deployment is not in the deployments list yet')
    result.value = {
      ...current,
      status: found.status ?? current.status,
      error: found.error ?? null,
    }
    pollError.value = null
    pollFailures = 0
    lastPollOkAt.value = Date.now()
    return true
  } catch (error) {
    if (disposed) return false
    pollFailures++
    pollError.value =
      `Could not refresh the build status (${error instanceof Error ? error.message : String(error)}).` +
      ' Showing the last known status.' +
      (pollFailures > 1 ? ` (${pollFailures} consecutive failures)` : '')
    return false
  }
}

async function refreshStatusManually() {
  if (pollRefreshing.value || disposed) return
  pollRefreshing.value = true
  try {
    if (await pollStatus()) {
      // A successful manual check re-arms automatic polling, including
      // after the attempt cap stopped it.
      pollAttempts = 0
      schedulePoll()
    }
  } finally {
    pollRefreshing.value = false
  }
}

// Pause polling while the tab is hidden; resume (with a fresh check) when it
// becomes visible again, unless a poll failure already stopped automatic
// polling for the operator to retry manually.
function onUploadVisibilityChange() {
  if (isHidden()) {
    stopPolling()
    return
  }
  if (!disposed && result.value && !terminal.value && !pollError.value) void refreshStatusManually()
}
if (typeof document !== 'undefined')
  document.addEventListener('visibilitychange', onUploadVisibilityChange)

onBeforeUnmount(() => {
  disposed = true
  stopPolling()
  if (typeof document !== 'undefined')
    document.removeEventListener('visibilitychange', onUploadVisibilityChange)
  if (uploadBusy.value) emit('busy-change', false)
  if (packedContextActive.value) emit('packed-context-change', false)
})

function uploadErrorMessage(error: unknown): string {
  const code = (error as { code?: string } | null | undefined)?.code
  if (code === 'OF_BUILD_CONTEXT_TOO_LARGE') {
    if (packed.value && props.maxUploadBytes !== undefined)
      return buildContextOversizeMessage(
        packed.value.packedBytes,
        props.maxUploadBytes,
        cliCommand.value
      )
    return (
      'The control plane refused this build context as too large. ' +
      `Remove large files or run \`${cliCommand.value}\` from a terminal.`
    )
  }
  if (code === 'OF_IMAGE_BUILDS_DISABLED')
    return 'Image builds are disabled on this control plane; the upload was refused.'
  return error instanceof Error ? error.message : String(error)
}

/** Deployment source pinned to the strategy the preview showed. */
function buildSource(uploadId: string): Record<string, unknown> {
  const source: Record<string, unknown> = { upload: uploadId }
  const current = plan.value
  if (!current) return source
  source.strategy = current.strategy
  if (current.strategy === 'dockerfile') {
    source.dockerfile = current.dockerfilePath
    return source
  }
  const applied: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(overrides.value)) {
    if (value !== undefined && value !== null && value !== '') applied[key] = value
  }
  // In create mode the container port field owns the port. If the user edited
  // it before detection finished, it has no matching override yet.
  if (props.mode === 'create' && portEdited.value && applied.port == null) {
    applied.port = port.value
  }
  if (Object.keys(applied).length) source.overrides = applied
  return source
}

async function submit() {
  if (!packed.value || submitting.value || props.disabled) return
  if (!plan.value) {
    submitError.value =
      detectionError.value?.message ??
      'Build detection is still running; wait for the result before uploading.'
    return
  }
  if (!validateCreateFields()) {
    submitError.value = null
    await focusInvalidCreateField()
    return
  }
  const name = props.mode === 'create' ? draftName.value.trim() : (props.appName ?? '')
  if (!name) {
    submitError.value = 'App name is required.'
    return
  }
  submitting.value = true
  submitError.value = null
  uploadProgress.value = 0
  pollAttempts = 0
  pollFailures = 0
  pollError.value = null
  lastPollOkAt.value = null
  const containerPath = standaloneApiPath(props.cell, props.teamId)
  const appPath = standaloneApiPath(props.cell, props.teamId, name)
  try {
    const upload = await uploadAppBuildContext(
      appUploadPath(props.cell, props.teamId, name),
      packed.value.archive,
      (fraction) => {
        uploadProgress.value = Math.round(fraction * 100)
      }
    )
    if (disposed) return
    const source = buildSource(upload.uploadId)
    const body =
      props.mode === 'create'
        ? {
            name,
            ports: [{ name: 'http', containerPort: port.value, protocol: 'http' }],
            instance: 'basic',
            autoDomain: true,
            source,
          }
        : { source }
    const started = await consoleApi<BuildStartResponse>(
      props.mode === 'create' ? containerPath : `${appPath}/deployments`,
      { method: 'POST', body }
    )
    if (disposed) return
    const deployment = started.deployment
    if (!deployment) throw new Error('the plane did not return a deployment')
    const containerName = started.container?.name ?? name
    const teamId = started.container?.teamId ?? props.teamId
    result.value = {
      name: containerName,
      teamId,
      deploymentId: deployment.deploymentId,
      status: deployment.status ?? 'BUILDING',
      error: deployment.error ?? null,
      logBase: `${standaloneApiPath(props.cell, teamId, containerName)}/deployments/${encodeURIComponent(deployment.deploymentId)}/logs`,
      link:
        props.mode === 'create'
          ? standalonePath({ name: containerName, teamId })
          : standalonePath({ name: containerName, teamId }, '/deployments'),
    }
    uploadProgress.value = null
    if (props.mode === 'create') emit('created', containerName, teamId)
    else emit('deployed', deployment.deploymentId)
    schedulePoll()
  } catch (error) {
    uploadProgress.value = null
    const message = uploadErrorMessage(error)
    const status = (error as { status?: number } | null | undefined)?.status
    const code = (error as { code?: string } | null | undefined)?.code
    const field = serverErrorField(message, [
      ['port', ['containerport', 'container port', 'ports.0']],
      ['name', ['reserved', 'dns label', 'name', 'already exists', 'worker named']],
    ] as const)
    const lowerMessage = message.toLowerCase()
    const serverField = lowerMessage.includes('configured default domain')
      ? null
      : code === 'OF_CONTAINER_EXISTS' || lowerMessage.includes('non-reserved name')
        ? 'name'
        : field
    if (props.mode === 'create' && serverField && isFieldValidationStatus(status)) {
      fieldErrors[serverField] = message
      submitError.value = null
      await focusInvalidCreateField()
    } else submitError.value = message
  } finally {
    submitting.value = false
  }
}

const uploadBusy = computed(() => packing.value || submitting.value)
watch(uploadBusy, (busy) => emit('busy-change', busy), { immediate: true, flush: 'sync' })
const packedContextActive = computed(() => packed.value !== null && result.value === null)
watch(packedContextActive, (active) => emit('packed-context-change', active), {
  immediate: true,
  flush: 'sync',
})

const secretLabel = computed(
  () => packed.value?.secretFiles.map((file) => file.path).join(', ') ?? ''
)
</script>

<template>
  <section class="aup" data-upload-panel :data-mode="mode">
    <AppUploadDropZone
      v-if="!packed && !result"
      :disabled="disabled || packing"
      :compact="mode === 'create'"
      @items="onItems"
      @files="onFiles"
    />

    <p v-if="packing" class="muted" data-upload-packing style="font-size: 13px; margin: 0">
      Packing the build context…
    </p>
    <UiBanner v-if="packError" tone="err" icon="warn" role="alert" data-upload-error>
      {{ packError }}
    </UiBanner>

    <template v-if="packed && !result">
      <div class="aup-summary" data-upload-summary>
        <span
          ><strong>{{ packed.fileCount }}</strong> files</span
        >
        <span class="dim">·</span>
        <span
          ><strong>{{ formatBytes(packed.packedBytes) }}</strong> packed</span
        >
        <span class="dim">·</span>
        <span class="muted">{{
          packed.dockerignoreApplied ? '.dockerignore applied' : 'no .dockerignore'
        }}</span>
        <span v-if="packed.excludedFiles.length" class="muted" data-upload-excluded>
          · {{ packed.excludedFiles.length }} excluded
        </span>
      </div>

      <UiBanner
        v-if="packed.secretFiles.length"
        tone="warn"
        icon="lock"
        role="status"
        data-upload-secrets
      >
        <span>
          {{ includeSecrets ? 'Included' : 'Excluded' }} {{ packed.secretFiles.length }} file(s)
          that look like secrets: <span class="mono">{{ secretLabel }}</span>.
        </span>
        <label class="aup-check">
          <input
            :checked="includeSecrets"
            type="checkbox"
            data-upload-include-secrets
            @change="onIncludeSecrets"
          />
          Include them anyway
        </label>
      </UiBanner>

      <div class="aup-build" data-upload-build>
        <label class="csf-f aup-dockerfile">
          <span class="csf-l">Dockerfile path</span>
          <input
            v-model="dockerfilePath"
            class="inp mono"
            placeholder="Dockerfile"
            aria-label="Dockerfile path"
            spellcheck="false"
            data-upload-dockerfile-path
          />
          <span class="csf-hint"
            >Used when the packed context contains this file; otherwise a supported framework is
            built from a generated Dockerfile.</span
          >
        </label>
        <AppBuildDetection
          :preview="detectionPreview"
          :pending="detecting"
          v-model:overrides="overrides"
        />
        <UiBanner
          v-if="!detecting && detectionError"
          tone="err"
          icon="warn"
          role="alert"
          data-upload-detection-error
        >
          Nothing was uploaded. Add a Dockerfile (or correct the path), add a supported framework
          manifest, or run <span class="mono">{{ cliCommand }}</span> from a terminal.
        </UiBanner>
      </div>

      <div v-if="mode === 'create'" class="csf-row aup-fields">
        <label class="csf-f">
          <span class="csf-l">Name</span>
          <input
            id="app-upload-name"
            v-model="draftName"
            class="inp mono"
            placeholder="api"
            aria-label="App name"
            spellcheck="false"
            data-upload-name
            :aria-invalid="fieldErrors.name ? 'true' : undefined"
            :aria-describedby="fieldErrors.name ? 'app-upload-name-error' : undefined"
            @input="fieldErrors.name = ''"
          />
          <span v-if="fieldErrors.name" id="app-upload-name-error" class="csf-error" role="alert">{{
            fieldErrors.name
          }}</span>
          <span v-else class="csf-hint"
            >Lowercase DNS label; also the app's hostname inside its environment.</span
          >
        </label>
        <label class="csf-f" style="max-width: 160px">
          <span class="csf-l">Container port</span>
          <input
            id="app-upload-port"
            v-model.number="port"
            class="inp mono"
            type="number"
            min="1"
            max="65535"
            aria-label="Container port"
            data-upload-port
            :aria-invalid="fieldErrors.port ? 'true' : undefined"
            :aria-describedby="fieldErrors.port ? 'app-upload-port-error' : undefined"
            @input="onPortInput"
          />
          <span v-if="fieldErrors.port" id="app-upload-port-error" class="csf-error" role="alert">{{
            fieldErrors.port
          }}</span>
          <span v-else class="csf-hint">Served over HTTP on the first port.</span>
        </label>
      </div>
      <p v-else class="csf-hint">
        The new deployment builds from the uploaded context and activates only when the build
        succeeds.
      </p>

      <div
        v-if="uploadProgress !== null"
        class="aup-progress"
        data-upload-progress
        :data-percent="uploadProgress"
      >
        <div class="aup-bar"><span :style="{ width: `${uploadProgress}%` }" /></div>
        <span class="muted mono" style="font-size: 12px">
          {{
            submitting && uploadProgress < 100
              ? `Uploading… ${uploadProgress}%`
              : 'Starting the build…'
          }}
        </span>
      </div>

      <p v-if="submitError" role="alert" class="aup-error" data-upload-submit-error>{{
        submitError
      }}</p>

      <div class="aup-acts">
        <UiButton
          variant="secondary"
          type="button"
          :disabled="submitting"
          data-upload-reset
          @click="reset"
        >
          Choose another
        </UiButton>
        <UiButton
          variant="primary"
          type="button"
          :loading="submitting"
          :disabled="disabled || detecting || !plan"
          data-upload-submit
          @click="submit"
        >
          {{
            submitting
              ? 'Uploading…'
              : mode === 'create'
                ? 'Create app from upload'
                : 'Upload and deploy'
          }}
        </UiButton>
      </div>
      <p class="csf-hint">
        Larger projects can be deployed from a terminal with
        <span class="mono">{{ cliCommand }}</span>.
      </p>
    </template>

    <section v-if="result" class="aup-result" data-upload-result>
      <div class="aup-result-head">
        <span style="font-weight: 600">{{ result.name }}</span>
        <UiBadge
          :tone="result.status === 'ACTIVE' ? 'ok' : result.status === 'FAILED' ? 'err' : 'info'"
          dot
          data-upload-status
        >
          {{ result.status }}
        </UiBadge>
        <UiButton variant="secondary" size="sm" :to="result.link" data-upload-open>
          {{ mode === 'create' ? 'Open app' : 'View deployments' }}
        </UiButton>
      </div>
      <p class="csf-hint" style="margin: 0">
        Deployment <span class="mono">{{ result.deploymentId }}</span> builds from the uploaded
        context.
        <template v-if="result.status === 'ACTIVE'">The app is running the built image.</template>
        <template v-else-if="result.status === 'FAILED'"
          >The build failed; the stage logs below keep the output.</template
        >
        <template v-else-if="pollError">This status may be out of date.</template>
        <template v-else>The status and stage logs update as the build runs.</template>
      </p>
      <UiBanner
        v-if="pollError && !terminal"
        tone="warn"
        icon="warn"
        role="alert"
        data-upload-poll-error
      >
        <span>
          {{ pollError }}
          <span v-if="lastPollOkAt" class="muted"
            >Last successful check {{ new Date(lastPollOkAt).toLocaleTimeString() }}.</span
          >
        </span>
        <UiButton
          variant="secondary"
          size="sm"
          :disabled="pollRefreshing"
          data-upload-refresh-status
          @click="refreshStatusManually"
        >
          {{ pollRefreshing ? 'Refreshing…' : 'Refresh status' }}
        </UiButton>
      </UiBanner>
      <div v-if="result.error" role="alert" class="aup-error" data-upload-build-error>
        <strong v-if="result.error.code">{{ result.error.code }}</strong>
        <span v-if="result.error.code && result.error.message">: </span>{{ result.error.message }}
      </div>
      <GitStageLogs :logs-base="result.logBase" :poll="!terminal" />
    </section>
  </section>
</template>

<style scoped>
.aup {
  display: flex;
  flex-direction: column;
  gap: 12px;
}
.aup-summary {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 7px;
  font-size: 13px;
}
.aup-fields {
  align-items: flex-start;
}
.aup-build {
  display: flex;
  flex-direction: column;
  gap: 10px;
  padding: 12px;
  border: 1px solid var(--b1);
  border-radius: 8px;
  background: var(--s2);
}
.aup-dockerfile {
  max-width: 360px;
}
.aup-check {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  margin-top: 6px;
  font-size: 12.5px;
}
.aup-progress {
  display: flex;
  align-items: center;
  gap: 10px;
}
.aup-bar {
  flex: 1;
  height: 6px;
  overflow: hidden;
  border-radius: 3px;
  background: var(--b1);
}
.aup-bar > span {
  display: block;
  height: 100%;
  border-radius: 3px;
  background: var(--accent);
  transition: width 0.2s ease;
}
.aup-error {
  margin: 0;
  color: var(--err);
  font-size: 13px;
}
.aup-acts {
  display: flex;
  flex-wrap: wrap;
  justify-content: flex-end;
  gap: 8px;
}
.aup-result {
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.aup-result-head {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
}
</style>
