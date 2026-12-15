<script setup lang="ts">
/**
 * Detection result for an app build context.
 *
 * Rendered from the shared `planAppBuild` preview returned by the upload and
 * GitHub detection-preview endpoints. It covers the three decisions a caller
 * has to present before deploying:
 *
 *  - a Dockerfile was found and the build will use it as-is;
 *  - a framework was detected and a Dockerfile will be generated, with the
 *    evidence and a collapsible preview of the generated file;
 *  - nothing matched, with the list of inputs the detector checked.
 *
 * Overrides stay local to the caller through `v-model:overrides`. Only the
 * start command and port are edited here; every other override keeps the value
 * the surrounding form already holds. The generated preview always shows the
 * detected plan, so it does not re-render while the user types an override.
 */
import { computed, ref, watch } from 'vue'
import {
  appBuildEvidence,
  appFrameworkLabel,
  type AppBuildDetectionPreview,
  type AppBuildOverrides,
} from '~/utils/appBuildDetection'

const props = withDefaults(
  defineProps<{
    preview?: AppBuildDetectionPreview | null
    /** A detection request is in flight. */
    pending?: boolean
    /** False for read-only viewers; hides the override inputs. */
    editable?: boolean
  }>(),
  { preview: null, pending: false, editable: true }
)

const overrides = defineModel<AppBuildOverrides>('overrides', { default: () => ({}) })

const outcome = computed(() => props.preview?.plan ?? null)
const plan = computed(() => (outcome.value?.ok ? (outcome.value.plan ?? null) : null))
const failure = computed(() =>
  outcome.value && !outcome.value.ok ? (outcome.value.error ?? null) : null
)
const detection = computed(() => plan.value?.detection ?? null)
const state = computed<'pending' | 'empty' | 'none' | 'dockerfile' | 'generated'>(() => {
  if (props.pending) return 'pending'
  if (!plan.value) return failure.value ? 'none' : 'empty'
  return plan.value.strategy === 'dockerfile' ? 'dockerfile' : 'generated'
})

const evidence = computed(() => appBuildEvidence(plan.value, detection.value))
const frameworkLabel = computed(() => appFrameworkLabel(detection.value?.framework))
const confidence = computed(() => detection.value?.confidence ?? null)
const templateId = computed(() => plan.value?.templateId ?? detection.value?.templateId ?? null)
const generatedDockerfile = computed(() =>
  plan.value?.strategy === 'generated' ? plan.value.dockerfile : null
)
const detectedStart = computed(() => detection.value?.start ?? null)
const detectedPort = computed(() => detection.value?.port ?? plan.value?.port ?? null)
const effectiveStart = computed(() => overrides.value.start?.trim() || detectedStart.value || null)
const effectivePort = computed(() => overrides.value.port ?? detectedPort.value)

const overridesChanged = computed(
  () => Boolean(overrides.value.start?.trim()) || overrides.value.port != null
)

function patchOverrides(next: AppBuildOverrides) {
  const merged = { ...overrides.value, ...next } as Record<string, unknown>
  for (const [key, value] of Object.entries(merged)) {
    if (value === undefined || value === null || value === '') delete merged[key]
  }
  overrides.value = merged as AppBuildOverrides
}

function onStartInput(event: Event) {
  patchOverrides({ start: (event.target as HTMLInputElement).value })
}

const portDraft = ref('')
const portError = ref('')
watch(
  () => overrides.value.port,
  (port) => {
    portDraft.value = port == null ? '' : String(port)
    portError.value = ''
  },
  { immediate: true }
)

function onPortInput(event: Event) {
  const input = (event.target as HTMLInputElement).value
  portDraft.value = input
  const raw = input.trim()
  if (raw === '') {
    portError.value = ''
    patchOverrides({ port: null })
    return
  }
  const port = Number(raw)
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    portError.value = 'Port must be a whole number between 1 and 65535.'
    return
  }
  portError.value = ''
  patchOverrides({ port })
}
</script>

<template>
  <div
    v-if="state === 'pending'"
    class="muted abd-pending"
    data-detection-state="pending"
    aria-live="polite"
  >
    Checking the build context for a Dockerfile or a supported framework…
  </div>

  <div v-else-if="state === 'none' && failure" class="abd" data-detection-state="none">
    <div class="abd-row">
      <UiBadge tone="warn" dot>No match</UiBadge>
      <span class="muted sm mono" data-detection-code>{{ failure.code }}</span>
    </div>
    <p class="abd-message" role="status" data-detection-message>{{ failure.message }}</p>
    <div v-if="failure.checked.length" class="abd-block">
      <div class="muted abd-label">Checked</div>
      <ul class="abd-list" data-detection-checked>
        <li v-for="item in failure.checked" :key="item">{{ item }}</li>
      </ul>
    </div>
  </div>

  <div v-else-if="state === 'dockerfile'" class="abd" data-detection-state="dockerfile">
    <div class="abd-row">
      <UiBadge tone="ok" dot>Dockerfile found</UiBadge>
      <span v-if="plan?.dockerfilePath" class="mono sm" data-dockerfile-path>{{
        plan.dockerfilePath
      }}</span>
    </div>
    <p class="abd-message muted">
      The repository Dockerfile is used as-is. Framework detection and app-build overrides are not
      applied when a Dockerfile is present under <span class="mono">auto</span>.
    </p>
    <div v-if="evidence.length" class="abd-block">
      <div class="muted abd-label">Evidence</div>
      <ul class="abd-list" data-detection-evidence>
        <li v-for="item in evidence" :key="item">{{ item }}</li>
      </ul>
    </div>
  </div>

  <div v-else-if="state === 'generated' && plan" class="abd" data-detection-state="generated">
    <div class="abd-row">
      <UiBadge tone="vio" dot>Generated</UiBadge>
      <strong data-detected-framework>{{ frameworkLabel }}</strong>
      <UiBadge
        v-if="confidence"
        :tone="confidence === 'high' ? 'ok' : 'warn'"
        data-detection-confidence
        >{{ confidence }} confidence</UiBadge
      >
      <span v-if="templateId" class="muted sm mono" data-template-id>{{ templateId }}</span>
    </div>

    <div v-if="evidence.length" class="abd-block">
      <div class="muted abd-label">Evidence</div>
      <ul class="abd-list" data-detection-evidence>
        <li v-for="item in evidence" :key="item">{{ item }}</li>
      </ul>
    </div>

    <details v-if="generatedDockerfile" class="abd-block abd-dockerfile" data-dockerfile-preview>
      <summary>Generated Dockerfile</summary>
      <pre class="abd-code" data-dockerfile-body>{{ generatedDockerfile }}</pre>
    </details>

    <div v-if="editable" class="abd-block abd-overrides" data-detection-overrides>
      <div class="muted abd-label">Overrides</div>
      <div class="abd-fields">
        <label class="abd-field">
          <span>Start command</span>
          <input
            type="text"
            class="inp"
            data-override-start
            autocomplete="off"
            spellcheck="false"
            :value="overrides.start ?? ''"
            :placeholder="detectedStart ?? 'detected command'"
            @input="onStartInput"
          />
        </label>
        <label class="abd-field abd-port">
          <span>Port</span>
          <input
            type="number"
            class="inp"
            data-override-port
            min="1"
            max="65535"
            inputmode="numeric"
            :value="portDraft"
            :placeholder="detectedPort == null ? 'detected port' : String(detectedPort)"
            :aria-invalid="!!portError"
            :aria-describedby="portError ? 'abd-port-error' : undefined"
            @input="onPortInput"
          />
          <span v-if="portError" id="abd-port-error" class="abd-error" role="alert">{{
            portError
          }}</span>
        </label>
      </div>
      <p class="muted abd-effective" data-detection-effective>
        Effective: <span class="mono">{{ effectiveStart ?? '—' }}</span> ·
        <span class="mono">port {{ effectivePort ?? '—' }}</span>
        <span v-if="overridesChanged" class="abd-override-note">override applied at build</span>
      </p>
    </div>

    <dl v-else class="abd-effective" data-detection-effective>
      <div>
        <dt class="muted">Start command</dt>
        <dd class="mono">{{ effectiveStart ?? '—' }}</dd>
      </div>
      <div>
        <dt class="muted">Port</dt>
        <dd class="mono">{{ effectivePort ?? '—' }}</dd>
      </div>
    </dl>
  </div>
</template>

<style scoped>
.abd {
  display: flex;
  flex-direction: column;
  gap: 8px;
  font-size: 13px;
}
.abd-pending {
  font-size: 12.5px;
}
.abd-row {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
}
.abd-message {
  margin: 0;
  font-size: 12.5px;
  line-height: 1.5;
  overflow-wrap: anywhere;
}
.abd-block {
  display: flex;
  flex-direction: column;
  gap: 4px;
}
.abd-label {
  font-size: 11.5px;
  text-transform: uppercase;
  letter-spacing: 0.04em;
}
.abd-list {
  margin: 0;
  padding-left: 18px;
  font-size: 12.5px;
  line-height: 1.5;
  overflow-wrap: anywhere;
}
.abd-dockerfile > summary {
  cursor: pointer;
  font-size: 12.5px;
  color: var(--t2);
}
.abd-code {
  margin: 6px 0 0;
  max-height: 280px;
  overflow: auto;
  white-space: pre-wrap;
  word-break: break-word;
  font-size: 12px;
  line-height: 1.5;
  padding: 10px;
  border: 1px solid var(--b1);
  border-radius: 6px;
  background: var(--s2);
  color: var(--t2);
}
.abd-fields {
  display: grid;
  grid-template-columns: minmax(0, 1fr) 120px;
  gap: 8px;
  align-items: end;
}
.abd-field {
  display: flex;
  flex-direction: column;
  gap: 3px;
  min-width: 0;
  font-size: 12px;
  color: var(--t2);
}
.abd-field .inp {
  width: 100%;
  box-sizing: border-box;
}
.abd-effective {
  margin: 0;
  font-size: 12px;
  display: flex;
  flex-direction: column;
  gap: 2px;
}
.abd-effective > div {
  display: flex;
  gap: 6px;
}
.abd-effective dt,
.abd-effective dd {
  margin: 0;
}
.abd-override-note {
  color: var(--warn, var(--t3));
  font-size: 11.5px;
}
.abd-error {
  color: var(--err);
  font-size: 12px;
}
@media (max-width: 560px) {
  .abd-fields {
    grid-template-columns: minmax(0, 1fr);
  }
}
</style>
