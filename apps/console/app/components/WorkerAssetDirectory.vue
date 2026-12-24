<script setup lang="ts">
import { useI18n } from '~/composables/useI18n'
import { previewAssetRoute, type AssetRoutePreview } from '~/utils/assetRoute'
import { statusLabel } from '~/utils/statusLabel'

const props = defineProps<{
  cell: string
  team: string
  worker: string
  config: Record<string, unknown>
  busy: boolean
}>()
const emit = defineEmits<{ dirty: [dirty: boolean] }>()
const { t } = useI18n()
const routingOptions = computed(() =>
  (['BINDING_ONLY', 'ASSETS_FIRST', 'WORKER_FIRST'] as const).map((value) => ({
    value,
    ...statusLabel('assetRouting', value),
  }))
)
const entries = ref<{ file: File; path: string }[]>([])
const excludedPaths = ref<string[]>([])
interface Manifest {
  schemaVersion: number
  files: { path: string; mime: string; sha256: string; size: number }[]
  htmlHandling?: string
  notFoundHandling?: string
}
const htmlEdit = ref<string | null>(null)
const fallbackEdit = ref<string | null>(null)
const routingEdit = ref<string | null>(null)
const rulesEdit = ref<string | null>(null)
const basePathEdit = ref<string | null>(null)
const basePath = computed({
  get: () =>
    basePathEdit.value ??
    (typeof props.config.assetsBasePath === 'string' ? props.config.assetsBasePath : '/'),
  set: (v: string) => {
    basePathEdit.value = v
  },
})
const previewPath = ref('/')
const method = ref('GET')
const name = ref('ASSETS')
const error = ref('')
const completed = ref(0)
const assetBindings = computed(() =>
  Array.isArray(props.config.bindings)
    ? props.config.bindings.filter((b) => b?.type === 'ASSETS')
    : []
)
const inputKey = ref(0)
const target = ref('')
watch(
  () => assetBindings.value.map((b) => b.name).join(','),
  () => {
    if (!assetBindings.value.some((b) => b.name === target.value))
      target.value = assetBindings.value[0]?.name ?? ''
  },
  { immediate: true }
)
const assetBinding = computed(() => assetBindings.value.find((b) => b.name === target.value))
const base = computed(
  () =>
    '/api/v1/cells/' +
    encodeURIComponent(props.cell) +
    '/teams/' +
    encodeURIComponent(props.team) +
    '/workers/' +
    encodeURIComponent(props.worker) +
    '/assets/'
)
const manifest = ref<Manifest | null>(null)
const manifestError = ref('')
const reload = ref(0)
watch(
  () => [base.value, assetBinding.value?.resourceId, target.value, reload.value],
  async (_, previous, onCleanup) => {
    let stale = false
    onCleanup(() => {
      stale = true
    })
    const digest = assetBinding.value?.resourceId
    manifest.value = null
    manifestError.value = ''
    if (!previous || previous[1] !== digest || previous[2] !== target.value) {
      htmlEdit.value = null
      fallbackEdit.value = null
      name.value = target.value || 'ASSETS'
      clear()
    }
    if (!digest) return
    try {
      const current = await consoleApi<Manifest>(
        base.value + 'manifests/' + encodeURIComponent(digest)
      )
      if (!stale) manifest.value = current
    } catch (e) {
      if (!stale) manifestError.value = e instanceof Error ? e.message : String(e)
    }
  },
  { immediate: true }
)
const defaultHtmlHandling = computed(() => manifest.value?.htmlHandling ?? 'auto-trailing-slash')
const defaultFallbackHandling = computed(() => manifest.value?.notFoundHandling ?? 'none')
const defaultRouting = computed(() =>
  typeof props.config.assetsRouting === 'string'
    ? props.config.assetsRouting
    : assetBindings.value.length
      ? 'BINDING_ONLY'
      : 'ASSETS_FIRST'
)
const defaultRuleText = computed(() =>
  Array.isArray(props.config.assetsRunWorkerFirst)
    ? props.config.assetsRunWorkerFirst.join('\n')
    : ''
)
const defaultBasePath = computed(() =>
  typeof props.config.assetsBasePath === 'string' ? props.config.assetsBasePath : '/'
)
const html = computed({
  get: () => htmlEdit.value ?? defaultHtmlHandling.value,
  set: (v: string) => {
    htmlEdit.value = v
  },
})
const fallback = computed({
  get: () => fallbackEdit.value ?? defaultFallbackHandling.value,
  set: (v: string) => {
    fallbackEdit.value = v
  },
})
const routing = computed({
  get: () => routingEdit.value ?? defaultRouting.value,
  set: (value: string) => {
    routingEdit.value = value
  },
})
const ruleText = computed({
  get: () => rulesEdit.value ?? defaultRuleText.value,
  set: (value: string) => {
    rulesEdit.value = value
  },
})
const rules = computed(() => ruleText.value.split(/\r?\n/).filter((rule) => rule.length > 0))
const policyEdited = computed(
  () =>
    (htmlEdit.value !== null && htmlEdit.value !== defaultHtmlHandling.value) ||
    (fallbackEdit.value !== null && fallbackEdit.value !== defaultFallbackHandling.value)
)
const routeSettingsEdited = computed(
  () =>
    (routingEdit.value !== null && routingEdit.value !== defaultRouting.value) ||
    (rulesEdit.value !== null && rulesEdit.value !== defaultRuleText.value) ||
    (basePathEdit.value !== null && basePathEdit.value !== defaultBasePath.value)
)
const assetsDirty = computed(
  () => entries.value.length > 0 || policyEdited.value || routeSettingsEdited.value
)
watchEffect(() => emit('dirty', assetsDirty.value))
const bindingNameError = computed(() =>
  /^[A-Za-z_$][A-Za-z0-9_$]{0,63}$/.test(name.value.trim())
    ? ''
    : t('workerAssets.error.invalidBindingName')
)
const preview = computed(() =>
  previewAssetRoute(routing.value, rules.value, method.value, previewPath.value, basePath.value)
)
function previewText(value: AssetRoutePreview) {
  switch (value.kind) {
    case 'worker':
      return t('workerAssets.preview.worker')
    case 'checkManifest':
      return t('workerAssets.preview.checkManifest')
    case 'enterPath':
      return t('workerAssets.preview.enterPath')
    case 'assetsRule':
      return t('workerAssets.preview.assetsRule', { rule: value.rule })
    case 'workerRule':
      return t('workerAssets.preview.workerRule', { rule: value.rule })
  }
}
const excludedSummary = computed(() => {
  const count = excludedPaths.value.length
  const shown = excludedPaths.value.slice(0, 3).join(', ')
  const paths =
    count > 3 ? t('workerAssets.excludedMore', { paths: shown, count: count - 3 }) : shown
  return t(count === 1 ? 'workerAssets.excludedOne' : 'workerAssets.excludedMany', {
    count,
    paths,
  })
})
function selectDirectory(event: Event) {
  error.value = ''
  completed.value = 0
  const files = Array.from((event.target as HTMLInputElement).files ?? [])
  const mapped = files.map((file) => ({
    file,
    path: file.webkitRelativePath.slice(file.webkitRelativePath.indexOf('/')),
  }))
  const isHidden = ({ path }: { path: string }) =>
    path.split('/').some((segment) => segment.startsWith('.') && segment !== '.well-known')
  excludedPaths.value = mapped
    .filter(({ path }) => path && isHidden({ path }))
    .map(({ path }) => path)
  const selected = mapped
    .filter(({ path }) => path && !isHidden({ path }))
    .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
  entries.value = selected
  name.value = assetBinding.value?.name ?? 'ASSETS'
  if (!selected.length) error.value = t('workerAssets.error.chooseDirectory')
  else if (selected.length > 8192) error.value = t('workerAssets.error.maxFiles')
  else if (selected.some(({ file }) => file.size > 8 * 1024 * 1024))
    error.value = t('workerAssets.error.maxFileSize')
}
function clear() {
  entries.value = []
  excludedPaths.value = []
  error.value = ''
  inputKey.value++
}
async function prepare() {
  if (error.value) throw new Error(error.value)
  const routeSettings = {
    assetsRouting: routing.value === 'BINDING_ONLY' ? null : routing.value,
    assetsRunWorkerFirst: routing.value === 'ASSETS_FIRST' ? rules.value : [],
    assetsBasePath:
      routing.value === 'BINDING_ONLY' || basePath.value === '/' ? null : basePath.value,
  }
  const policyChanged = policyEdited.value
  if (!entries.value.length && !policyChanged) {
    return assetBinding.value &&
      (routingEdit.value !== null || rulesEdit.value !== null || basePathEdit.value !== null)
      ? routeSettings
      : {}
  }
  const bindingName = name.value.trim()
  if (bindingNameError.value) throw new Error(bindingNameError.value)
  const bindings = props.config.bindings ?? []
  if (!Array.isArray(bindings)) throw new Error(t('workerAssets.error.invalidBindingDefinitions'))
  if (assetBinding.value && !manifest.value)
    throw new Error(manifestError.value || t('workerAssets.error.loadingManifest'))
  const others = bindings.filter(
    (binding) => binding?.type !== 'ASSETS' || binding.name !== target.value
  )
  if (others.some((b) => b.type === 'ASSETS') && routeSettings.assetsRouting !== null)
    throw new Error(t('workerAssets.error.multipleBindings'))
  if (others.some((b) => b.name === bindingName)) throw new Error(t('workerAssets.error.nameInUse'))
  const files = entries.value.length ? [] : [...(manifest.value?.files ?? [])]
  completed.value = 0
  for (const { file, path } of entries.value) {
    const { digest } = await consoleApi<{ digest: string }>(base.value + 'objects', {
      method: 'POST',
      body: file,
      headers: { 'content-type': 'application/octet-stream' },
    })
    files.push({
      mime: file.type || 'application/octet-stream',
      path,
      sha256: digest,
      size: file.size,
    })
    completed.value++
  }
  const { digest } = await consoleApi<{ digest: string }>(base.value + 'manifests', {
    method: 'POST',
    body: { files, htmlHandling: html.value, notFoundHandling: fallback.value, schemaVersion: 1 },
  })
  return {
    bindings: [
      ...others,
      { ...assetBinding.value, name: bindingName, type: 'ASSETS', resourceId: digest },
    ],
    ...routeSettings,
  }
}
defineExpose({ prepare })
</script>
<template>
  <details class="fsec">
    <summary>{{ t('workerAssets.title') }}</summary>
    <fieldset :disabled="busy" class="fsec-b asset-fields control-row">
      <label v-if="assetBindings.length" class="control-field"
        >{{ t('workerAssets.assetBinding') }}
        <UiSelect v-model="target" :aria-label="t('workerAssets.assetBinding')"
          ><option v-for="b in assetBindings" :key="b.name" :value="b.name">{{ b.name }}</option
          ><option value="">{{ t('workerAssets.newBinding') }}</option></UiSelect
        >
      </label>
      <p v-if="manifestError" role="alert" class="asset-wide"
        >{{ manifestError }}
        <UiButton size="sm" @click="reload++">{{ t('common.retry') }}</UiButton></p
      >
      <label class="control-field"
        >{{ t('workerAssets.publicDirectory') }}
        <input :key="inputKey" type="file" webkitdirectory multiple @change="selectDirectory"
      /></label>
      <p v-if="error" role="alert" class="asset-wide">{{ error }}</p>
      <p v-if="excludedPaths.length" role="status" class="asset-wide muted">
        {{ excludedSummary }}
      </p>
      <template v-if="entries.length">
        <details class="asset-wide"
          ><summary>{{ t('workerAssets.filesCount', { count: entries.length }) }}</summary>
          <ul class="asset-files"
            ><li v-for="entry in entries" :key="entry.path">{{ entry.path }}</li></ul
          >
        </details>
        <label class="control-field"
          >{{ t('workerAssets.bindingName') }}
          <input
            v-model="name"
            :aria-label="t('workerAssets.bindingName')"
            required
            :aria-invalid="!!bindingNameError"
            :aria-describedby="
              bindingNameError
                ? 'asset-binding-name-hint asset-binding-name-error'
                : 'asset-binding-name-hint'
            "
          />
          <span id="asset-binding-name-hint" class="csf-hint">{{
            t('workerAssets.bindingNameHint')
          }}</span>
          <span
            v-if="bindingNameError"
            id="asset-binding-name-error"
            class="asset-error"
            role="alert"
            >{{ bindingNameError }}</span
          >
        </label>
      </template>
      <UiSkeleton
        v-if="assetBinding && !manifest && !manifestError && !entries.length"
        class="asset-wide"
        :lines="3"
      />
      <template v-if="entries.length || manifest">
        <details v-if="manifest && !entries.length" class="asset-wide"
          ><summary>{{ t('workerAssets.filesCount', { count: manifest.files.length }) }}</summary
          ><ul class="asset-files"
            ><li v-for="f in manifest.files" :key="f.path">{{ f.path }}</li></ul
          ></details
        >
        <label class="control-field"
          >{{ t('workerAssets.htmlPaths') }}
          <UiSelect v-model="html"
            ><option
              v-for="v in [
                'auto-trailing-slash',
                'force-trailing-slash',
                'drop-trailing-slash',
                'none',
              ]"
              :key="v"
              >{{ v }}</option
            ></UiSelect
          ></label
        >
        <label class="control-field"
          >{{ t('workerAssets.missingPath') }}
          <UiSelect v-model="fallback"
            ><option v-for="v in ['none', '404-page', 'single-page-application']" :key="v">{{
              v
            }}</option></UiSelect
          ></label
        >
        <p v-if="busy" role="status" class="pnl-note asset-wide">{{
          t('workerAssets.uploadedCount', { completed, total: entries.length })
        }}</p>
      </template>
      <template v-if="entries.length || assetBinding">
        <label class="control-field"
          >{{ t('workerAssets.routing') }}
          <UiSelect v-model="routing">
            <option v-for="option in routingOptions" :key="option.value" :value="option.value">{{
              option.label
            }}</option>
          </UiSelect>
        </label>
        <label v-if="routing !== 'BINDING_ONLY'" class="control-field"
          >{{ t('workerAssets.basePath') }} <input v-model="basePath" placeholder="/docs/" required
        /></label>
        <label v-if="routing === 'ASSETS_FIRST'" class="control-field asset-wide"
          >{{ t('workerAssets.workerFirstPaths') }}
          <textarea v-model="ruleText" rows="3" placeholder="/api/*&#10;!/api/static/*" />
        </label>
        <details class="asset-wide asset-preview"
          ><summary>{{ t('workerAssets.previewRules') }}</summary
          ><div class="control-row">
            <label class="control-field"
              >{{ t('workerAssets.method') }}
              <UiSelect v-model="method"
                ><option
                  v-for="v in ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS']"
                  :key="v"
                  >{{ v }}</option
                ></UiSelect
              ></label
            >
            <label class="control-field"
              >{{ t('workerAssets.requestPath') }} <input v-model="previewPath" maxlength="2048"
            /></label>
            <output class="asset-decision mono" :aria-label="t('workerAssets.routingDecision')">{{
              previewText(preview)
            }}</output></div
          >
        </details>
      </template>
      <UiButton v-if="error || entries.length" size="sm" @click="clear">{{
        t('workerAssets.clearSelection')
      }}</UiButton>
    </fieldset>
  </details>
</template>
<style scoped>
.asset-fields {
  display: flex;
}
.asset-wide {
  flex: 1 0 100%;
  margin: 0;
}
.asset-fields p[role='alert'] {
  color: var(--err);
  font-size: 13px;
}
.asset-error {
  color: var(--err);
  font-size: 12.5px;
}
.asset-fields summary {
  cursor: pointer;
  color: var(--t2);
  font-size: 12.5px;
}
.asset-preview .control-row {
  margin-top: 8px;
}
.asset-decision {
  align-self: center;
  color: var(--t1);
  font-size: 12.5px;
}
.asset-files {
  max-height: 10rem;
  overflow: auto;
  margin: 6px 0 0;
  padding-left: 18px;
  color: var(--t2);
  font-size: 12.5px;
}
</style>
