<script setup lang="ts">
import { previewAssetRoute } from '~/utils/assetRoute'
const props = defineProps<{
  cell: string
  team: string
  worker: string
  config: Record<string, unknown>
  busy: boolean
}>()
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
const html = computed({
  get: () => htmlEdit.value ?? manifest.value?.htmlHandling ?? 'auto-trailing-slash',
  set: (v: string) => {
    htmlEdit.value = v
  },
})
const fallback = computed({
  get: () => fallbackEdit.value ?? manifest.value?.notFoundHandling ?? 'none',
  set: (v: string) => {
    fallbackEdit.value = v
  },
})
const routing = computed({
  get: () =>
    routingEdit.value ??
    (typeof props.config.assetsRouting === 'string'
      ? props.config.assetsRouting
      : assetBindings.value.length
        ? 'BINDING_ONLY'
        : 'ASSETS_FIRST'),
  set: (value: string) => {
    routingEdit.value = value
  },
})
const ruleText = computed({
  get: () =>
    rulesEdit.value ??
    (Array.isArray(props.config.assetsRunWorkerFirst)
      ? props.config.assetsRunWorkerFirst.join('\n')
      : ''),
  set: (value: string) => {
    rulesEdit.value = value
  },
})
const rules = computed(() => ruleText.value.split(/\r?\n/).filter((rule) => rule.length > 0))
const bindingNameError = computed(() =>
  /^[A-Za-z_$][A-Za-z0-9_$]{0,63}$/.test(name.value.trim())
    ? ''
    : 'Use 1–64 letters, digits, underscores or $; start with a letter, underscore or $.'
)
const preview = computed(() =>
  previewAssetRoute(routing.value, rules.value, method.value, previewPath.value, basePath.value)
)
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
  if (!selected.length) error.value = 'Choose a directory containing public files'
  else if (selected.length > 8192) error.value = 'Maximum 8,192 files'
  else if (selected.some(({ file }) => file.size > 8 * 1024 * 1024))
    error.value = 'Maximum 8 MiB per file'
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
  const policyEdited =
    (htmlEdit.value !== null &&
      htmlEdit.value !== (manifest.value?.htmlHandling ?? 'auto-trailing-slash')) ||
    (fallbackEdit.value !== null &&
      fallbackEdit.value !== (manifest.value?.notFoundHandling ?? 'none'))
  if (!entries.value.length && !policyEdited) {
    return assetBinding.value &&
      (routingEdit.value !== null || rulesEdit.value !== null || basePathEdit.value !== null)
      ? routeSettings
      : {}
  }
  const bindingName = name.value.trim()
  if (bindingNameError.value) throw new Error(bindingNameError.value)
  const bindings = props.config.bindings ?? []
  if (!Array.isArray(bindings)) throw new Error('Invalid binding definitions')
  if (assetBinding.value && !manifest.value)
    throw new Error(manifestError.value || 'Loading asset manifest')
  const others = bindings.filter(
    (binding) => binding?.type !== 'ASSETS' || binding.name !== target.value
  )
  if (others.some((b) => b.type === 'ASSETS') && routeSettings.assetsRouting !== null)
    throw new Error('Choose binding-only routing for multiple asset bindings')
  if (others.some((b) => b.name === bindingName))
    throw new Error('Asset binding name already in use')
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
    <summary>Static assets</summary>
    <fieldset :disabled="busy" class="fsec-b asset-fields control-row">
      <label v-if="assetBindings.length" class="control-field"
        >Asset binding
        <UiSelect v-model="target" aria-label="Asset binding"
          ><option v-for="b in assetBindings" :key="b.name" :value="b.name">{{ b.name }}</option
          ><option value="">New binding</option></UiSelect
        >
      </label>
      <p v-if="manifestError" role="alert" class="asset-wide"
        >{{ manifestError }} <UiButton size="sm" @click="reload++">Retry</UiButton></p
      >
      <label class="control-field"
        >Public directory
        <input :key="inputKey" type="file" webkitdirectory multiple @change="selectDirectory"
      /></label>
      <p v-if="error" role="alert" class="asset-wide">{{ error }}</p>
      <p v-if="excludedPaths.length" role="status" class="asset-wide muted">
        {{ excludedPaths.length }} hidden file{{ excludedPaths.length === 1 ? '' : 's' }} excluded
        from the upload (paths with a segment starting with “.”, except .well-known):
        {{ excludedPaths.slice(0, 3).join(', ')
        }}{{ excludedPaths.length > 3 ? `, and ${excludedPaths.length - 3} more` : '' }}
      </p>
      <template v-if="entries.length">
        <details class="asset-wide"
          ><summary>{{ entries.length }} files</summary>
          <ul class="asset-files"
            ><li v-for="entry in entries" :key="entry.path">{{ entry.path }}</li></ul
          >
        </details>
        <label class="control-field"
          >Binding name
          <input
            v-model="name"
            aria-label="Binding name"
            required
            :aria-invalid="!!bindingNameError"
            :aria-describedby="
              bindingNameError
                ? 'asset-binding-name-hint asset-binding-name-error'
                : 'asset-binding-name-hint'
            "
          />
          <span id="asset-binding-name-hint" class="csf-hint"
            >Letters, digits, underscores and $; start with a letter, underscore or $.</span
          >
          <span
            v-if="bindingNameError"
            id="asset-binding-name-error"
            class="asset-error"
            role="alert"
            >{{ bindingNameError }}</span
          >
        </label>
      </template>
      <template v-if="entries.length || manifest">
        <details v-if="manifest && !entries.length" class="asset-wide"
          ><summary>{{ manifest.files.length }} files</summary
          ><ul class="asset-files"
            ><li v-for="f in manifest.files" :key="f.path">{{ f.path }}</li></ul
          ></details
        >
        <label class="control-field"
          >HTML paths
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
          >Missing path
          <UiSelect v-model="fallback"
            ><option v-for="v in ['none', '404-page', 'single-page-application']" :key="v">{{
              v
            }}</option></UiSelect
          ></label
        >
        <p v-if="busy" role="status" class="pnl-note asset-wide"
          >{{ completed }} / {{ entries.length }} files uploaded</p
        >
      </template>
      <template v-if="entries.length || assetBinding">
        <label class="control-field"
          >Routing
          <UiSelect v-model="routing">
            <option value="BINDING_ONLY">Binding only</option>
            <option value="ASSETS_FIRST">Assets first</option>
            <option value="WORKER_FIRST">Worker first</option>
          </UiSelect>
        </label>
        <label v-if="routing !== 'BINDING_ONLY'" class="control-field"
          >Asset base path <input v-model="basePath" placeholder="/docs/" required
        /></label>
        <label v-if="routing === 'ASSETS_FIRST'" class="control-field asset-wide"
          >Worker-first paths
          <textarea v-model="ruleText" rows="3" placeholder="/api/*&#10;!/api/static/*" />
        </label>
        <details class="asset-wide asset-preview"
          ><summary>Preview path rules</summary
          ><div class="control-row">
            <label class="control-field"
              >Method
              <UiSelect v-model="method"
                ><option
                  v-for="v in ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS']"
                  :key="v"
                  >{{ v }}</option
                ></UiSelect
              ></label
            >
            <label class="control-field"
              >Request path <input v-model="previewPath" maxlength="2048"
            /></label>
            <output class="asset-decision mono" aria-label="Routing decision">{{
              preview
            }}</output></div
          >
        </details>
      </template>
      <UiButton v-if="error || entries.length" size="sm" @click="clear">Clear selection</UiButton>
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
