<script setup lang="ts">
import { workerPath } from '~/utils/workerPath'
import { declaredContainerClasses } from '~/utils/containers'
import { sameVersionValue } from '~/utils/versionDiff'
import { statusLabel } from '~/utils/statusLabel'
import { versionNameLabel } from '~/utils/versionLabel'
import { useI18n } from '~/composables/useI18n'
import { confirmDirtyDiscard, useDirtyGuard } from '~/composables/useDirtyGuard'
import { apiDeployTemplate, type DeploySourceInput } from '~/composables/useConsoleApi'
/**
 * Worker detail shell. Resolves the real worker by name (no fixture
 * validation — a worker that exists on the cell renders, anything else
 * shows a real not-found state) and owns the header actions: Deploy,
 * Visit, copy URL, delete.
 */
const route = useRoute()
const { t, locale } = useI18n()
definePageMeta({ key: (route) => JSON.stringify([(route.params as { name?: string }).name, route.query.team]) })
const router = useRouter()
const name = computed(() => String((route.params as { name?: string }).name))
const { detail, pending, error, notFound, refresh } = useWorkerDetail(name)
const { activeCell, cells, resolving: cellResolving } = useCellSelection()
const { has } = useCellCapabilities()
const features = useFeatures()
void features.resolve()
const action = useAction()

watch([name, activeCell, () => route.query.team], () => void refresh(), { immediate: true })

const tabs = computed(() => [
  { label: t('worker.tab.overview'), name: 'workers-name', path: '' },
  { label: t('worker.tab.deployments'), name: 'workers-name-deployments', path: '/deployments' },
  { label: t('worker.tab.logs'), name: 'workers-name-logs', path: '/logs' },
  { label: t('worker.tab.cron'), name: 'workers-name-cron', path: '/cron' },
  { label: t('worker.tab.variables'), name: 'workers-name-variables', path: '/variables' },
  { label: t('worker.tab.bindings'), name: 'workers-name-bindings', path: '/bindings' },
  { label: t('worker.tab.files'), name: 'workers-name-files', path: '/files' },
  { label: t('worker.tab.domains'), name: 'workers-name-domains', path: '/domains' },
    { label: t('nav.Security'),name:'workers-name-security',path:'/security'},
  ...(features.on('analytics')
    ? [{ label: t('worker.tab.analytics'), name: 'workers-name-analytics', path: '/analytics' }]
    : []),
  // Only when the feature is on, the active version declares `[[containers]]` and the cell runs them.
  ...(features.on('workerContainers') &&
    has('containers') &&
    declaredContainerClasses(detail.value).length > 0
    ? [{ label: t('worker.tab.containers'), name: 'workers-name-containers', path: '/containers' }]
    : []),
  { label: t('worker.tab.settings'), name: 'workers-name-settings', path: '/settings' },
].map((tab) => ({ ...tab, to: detail.value ? workerPath(detail.value.worker, tab.path) : '/workers' })))
// Tabs that reload their own data after a deploy. Remounting them on every new
// version would wipe in-flight state (Variables drafts, the Files rollout status).
const selfRefreshingTabs = new Set(['workers-name-variables', 'workers-name-files'])

const worker = computed(() => detail.value?.worker ?? null)
const primaryHostname = computed(
  () => canonicalHostname(detail.value?.hostnames ?? [])?.hostname ?? null
)
const statusInfo = computed(() => statusLabel('worker', worker.value?.status))
const activeVersionLabel = computed(() => {
  const id = worker.value?.activeVersionId
  if (!id) return ''
  const version = detail.value?.versions.find((item) => item.versionId === id)
  return version ? versionNameLabel(version, t, locale.value) : ''
})

const { copy } = useCopy()
async function copyUrl() {
  if (!primaryHostname.value) return
  await copy(workerUrl(primaryHostname.value))
}
function visit() {
  if (!primaryHostname.value) return
  window.open(workerUrl(primaryHostname.value), '_blank', 'noopener')
}

/* A Worker created from a template whose first deploy failed has no version
 * yet: say so and offer the retry instead of looking like an empty Worker. */
const pendingTemplate = computed(() =>
  worker.value && !worker.value.activeVersionId ? (worker.value.pendingTemplate ?? null) : null
)
const resumeError = ref<string | null>(null)
async function resumeTemplate() {
  const w = worker.value
  const attempt = pendingTemplate.value
  if (!w || !attempt) return
  resumeError.value = null
  const deployed = await action.run(
    () => apiDeployTemplate(activeCell.value, w.teamId, w.name, attempt.attemptId),
    { success: t('worker.deployed', { name: w.name }) }
  )
  if (!deployed) resumeError.value = action.error.value ?? t('workers.templateFailed')
  await refresh()
}

/* deploy dialog: paste or edit worker source, deploys through deploy-source */
const deployOpen = ref(false)
const modules = ref<DeploySourceInput['modules']>([])
const mainModule = ref('')
const loadingModule = ref(false)
const selectedFile = ref('')
const selectedModule = computed(() => modules.value.find((file) => file.name === selectedFile.value))
const baseVersion = ref<string | null>(null)
const activate = ref(true)
const currentConfig = ref<Record<string, unknown>>({})
const configEdits = ref<Record<string, unknown>>({})
const invalidConfig = ref(false)
const assetDirectoryDirty = ref(false)
const versionSettingsDirty = ref(false)
const unsupportedJson = computed(() => {
  const json = configEdits.value.jsonVars ?? currentConfig.value.jsonVars
  return !!json && typeof json === 'object' && Object.keys(json).length > 0 &&
    cells.value.find(cell => cell.cellId === activeCell.value)?.capabilities?.jsonBindings !== true
})
const loadingSource = ref(false)
const initialModulesJson = ref<string | null>(null)
const initialMainModule = ref<string | null>(null)
const deployDirty = computed(
  () =>
    deployOpen.value &&
    ((initialModulesJson.value !== null &&
        JSON.stringify(modules.value) !== initialModulesJson.value) ||
      (initialMainModule.value !== null && mainModule.value !== initialMainModule.value) ||
      Object.entries(configEdits.value).some(
        ([key, value]) => !sameVersionValue(value, currentConfig.value[key])
      ) ||
      assetDirectoryDirty.value ||
      versionSettingsDirty.value)
)
useDirtyGuard(deployDirty)
function closeDeploy() {
  if (action.pending.value) return
  if (!deployDirty.value) {
    deployOpen.value = false
    return
  }
  void confirmDirtyDiscard().then((confirmed) => {
    if (confirmed) deployOpen.value = false
  })
}
const assetDirectory = useTemplateRef('assetDirectory')
let editorGeneration = 0
watch([name, activeCell, () => route.query.team], () => {
  editorGeneration++
  deployOpen.value = false
})
const deployError = ref<string | null>(null)
const DEFAULT_SOURCE =
  'export default {\n  fetch(req) {\n    return new Response(`hello from ${req.headers.get("host")}\\n`)\n  },\n}\n'
/** Version-settings section to open first (e.g. `?configure=observability` from the logs drawer). */
const deployField = ref<string | undefined>()
async function openDeploy(field?: string) {
  const w = worker.value
  if (!w) return
  deployField.value = typeof field === 'string' ? field : undefined
  const generation = ++editorGeneration
  modules.value = []
  currentConfig.value = {}
  configEdits.value = {}
  invalidConfig.value = false
  assetDirectoryDirty.value = false
  versionSettingsDirty.value = false
  loadingModule.value = false
  deployError.value = null
  initialModulesJson.value = null
  initialMainModule.value = null
  deployOpen.value = true
  activate.value = true
  baseVersion.value = w.activeVersionId
  loadingSource.value = true
  try {
    const source = w.activeVersionId
      ? await consoleApi<Pick<DeploySourceInput, 'modules'> & { mainModule: string; config: Record<string, unknown> }>(
        `/api/v1/cells/${encodeURIComponent(activeCell.value)}/teams/${encodeURIComponent(w.teamId)}/workers/${encodeURIComponent(w.name)}/versions/${encodeURIComponent(w.activeVersionId)}/source`)
      : { config: { compatibilityDate: w.compatibilityDate }, mainModule: 'main.js', modules: [{ name: 'main.js', type: 'esModule' as const, text: DEFAULT_SOURCE }] }
    if (generation !== editorGeneration) return
    currentConfig.value = source.config
    modules.value = source.modules
    mainModule.value = source.mainModule
    selectedFile.value = source.mainModule
    initialModulesJson.value = JSON.stringify(source.modules)
    initialMainModule.value = source.mainModule
  } catch (error) {
    if (generation === editorGeneration) deployError.value = error instanceof Error ? error.message : String(error)
  } finally { if (generation === editorGeneration) loadingSource.value = false }
}
/* deep link: `?configure=<field>` opens the deploy dialog on that version setting, then drops the query */
watch(
  [worker, () => route.query.configure],
  ([w, configure]) => {
    if (!w || typeof configure !== 'string' || !configure) return
    const { configure: _drop, ...query } = route.query
    void navigateTo({ path: route.path, query }, { replace: true })
    void openDeploy(configure)
  },
  { immediate: true }
)
async function submitDeploy() {
  deployError.value = null
  const w = worker.value
  if (!w || !activeCell.value || action.pending.value || loadingModule.value || invalidConfig.value || (activate.value && unsupportedJson.value)) return
  if (!modules.value.length) {
    deployError.value = t('worker.sourceEmpty')
    return
  }
  const generation = editorGeneration
  const cell = activeCell.value
  const r = await action.run(
    async () => {
      const assetConfig = await assetDirectory.value?.prepare()
      if (generation !== editorGeneration || !deployOpen.value) throw new Error('Deployment canceled')
      return apiDeploySource(cell, w.teamId, w.name, {
        compatibilityDate: currentConfig.value.compatibilityDate as string | undefined,
        ...configEdits.value,
        ...assetConfig,
        baseVersionId: baseVersion.value,
        mainModule: mainModule.value,
        modules: modules.value,
        activate: activate.value,
        publish: activate.value,
      })
    },
    { success: activate.value ? t('worker.deployed', { name: w.name }) : t('worker.versionSaved') }
  )
  if (generation !== editorGeneration) return
  if (r !== undefined) {
    deployOpen.value = false
    await refresh()
  } else {
    deployError.value = action.error.value ?? t('worker.deployFailed')
  }
}

/* header overflow menu incl. delete — teleported popover anchored to the
   trigger button so it never participates in document flow */
const menuOpen = ref(false)
const menuPos = reactive({ x: 0, y: 0 })
const menuActions = computed(() => [
  { key: 'delete', label: t('worker.delete'), icon: 'trash', danger: true },
])
function toggleMenu(event: MouseEvent) {
  if (menuOpen.value) {
    menuOpen.value = false
    return
  }
  const rect = (event.currentTarget as HTMLElement).getBoundingClientRect()
  menuPos.x = Math.max(8, rect.right - 180)
  menuPos.y = rect.bottom + 6
  menuOpen.value = true
}
function pickMenuAction(key: string) {
  menuOpen.value = false
  if (key === 'delete') confirmDelete.value = true
}
const confirmDelete = ref(false)
function closeDelete() {
  if (!action.pending.value) confirmDelete.value = false
}
async function submitDelete() {
  const w = worker.value
  if (!w) return
  const done = await action.run(() => apiDeleteWorker(activeCell.value, w.teamId, w.name), {
    success: t('worker.deleted', { name: w.name }),
  })
  if (done !== undefined) {
    confirmDelete.value = false
    void router.push('/workers')
  }
}
</script>

<template><div class="wrap" style="display: flex; flex-direction: column; gap: 18px">
    <UiSkeletonPage v-if="(pending || cellResolving) && !detail" :label="t('worker.loading')" />
    <div v-else-if="notFound" style="padding: 30px 0">
      <h1 style="font-size: 20px; margin: 0 0 8px">{{ t('worker.notFound') }}</h1>
      <p class="muted" style="font-size: 13.5px">{{ t('worker.notFoundBody', { name, cell: activeCell ?? '' }) }}</p>
      <NuxtLink class="lnk" to="/workers" style="font-size: 13.5px">{{ t('worker.back') }}</NuxtLink>
    </div>
    <div v-else-if="error" style="padding: 30px 0">
      <h1 style="font-size: 20px; margin: 0 0 8px">{{ t('worker.loadFailed') }}</h1>
      <p role="alert" style="color: var(--err); font-size: 13.5px; margin: 0 0 12px">{{ error }}</p>
      <UiButton variant="secondary" size="sm" :disabled="pending" @click="refresh()">{{ t('common.retry') }}</UiButton>
      <NuxtLink class="lnk" to="/workers" style="font-size: 13.5px; margin-left: 12px">{{ t('worker.back') }}</NuxtLink>
    </div>

    <template v-else-if="worker">
    <!-- Identity + tabs stay pinned under the top bar while the tab content scrolls. -->
    <div class="wk-head">
    <div style="display: flex; align-items: flex-start; justify-content: space-between; gap: 16px">
      <div style="display: flex; gap: 14px; align-items: center; min-width: 0">
        <span class="pico" style="width: 44px; height: 44px; border-radius: 11px; color: var(--accent)"><UiIcon name="zap" :size="20" /></span>
        <div style="min-width: 0">
          <div style="display: flex; align-items: center; flex-wrap: wrap; gap: 6px 10px">
            <h1 style="margin: 0; font-size: 24px; font-weight: 600; letter-spacing: -0.03em; min-width: 0; overflow-wrap: anywhere">{{ worker.name }}</h1>
            <UiBadge :tone="statusInfo.tone" dot>{{ statusInfo.label }}</UiBadge>
            <span class="kind" style="display: inline-flex; align-items: center; gap: 4px; font-size: 12px"><span class="mono">{{ worker.workerId }}</span><UiCopyButton :text="worker.workerId" :label="t('workers.copyWorkerId')" /></span>
          </div>
          <div style="font-family: 'Geist Mono', monospace; font-size: 12.5px; color: var(--t3); margin-top: 6px; display: flex; gap: 8px; align-items: center; white-space: nowrap; overflow: hidden">
            <template v-if="primaryHostname">
              <span style="color: var(--t2); min-width: 0; overflow: hidden; text-overflow: ellipsis" :title="primaryHostname">{{ primaryHostname }}</span>
              <UiIconButton icon="copy" :label="t('workers.copyUrl')" @click="copyUrl" />
            </template>
            <span v-else class="dim">{{ t('worker.noIngress') }}</span>
            <span class="dim">·</span>
            <template v-if="worker.activeVersionId">
              <span v-if="activeVersionLabel">{{ activeVersionLabel }}</span>
              <span class="mono" style="font-size: 11.5px">{{ worker.activeVersionId }}</span>
              <UiCopyButton
                :text="worker.activeVersionId"
                :label="t('workers.copyVersionId')"
              />
            </template>
            <span v-else>{{ t('worker.noActiveVersion') }}</span>
          </div>
        </div>
      </div>
      <div style="display: flex; gap: 8px; flex: none">
        <UiButton variant="secondary" :disabled="!primaryHostname" :style="!primaryHostname ? 'opacity:.5' : ''" @click="visit"><UiIcon name="ext" :size="13" />{{ t('worker.visit') }}</UiButton>
        <UiButton variant="primary" @click="openDeploy()"><UiIcon name="upload" :size="13" />{{ t('worker.deploy') }}</UiButton>
        <UiIconButton
          icon="more"
          :size="15"
          :label="t('worker.more')"
          style="width: 34px; height: 34px; border-color: var(--b2)"
          aria-haspopup="menu"
          :aria-expanded="menuOpen"
          :aria-controls="menuOpen ? 'worker-header-menu' : undefined"
          @click="toggleMenu"
        />
      </div>
    </div>
    <RowMenu
      v-if="menuOpen"
      id="worker-header-menu"
      :actions="menuActions"
      :x="menuPos.x"
      :y="menuPos.y"
      @pick="pickMenuAction"
      @close="menuOpen = false"
    />
    <div v-if="pendingTemplate" class="card" role="status" style="padding: 12px 14px; display: flex; align-items: center; gap: 12px; justify-content: space-between">
      <div style="font-size: 13px; min-width: 0">
        <div>{{ t('worker.pendingTemplate', { name: pendingTemplate.name }) }}</div>
        <div v-if="resumeError" role="alert" style="color: var(--err); font-size: 12.5px; margin-top: 4px">{{ resumeError }}</div>
      </div>
      <UiButton size="sm" :disabled="action.pending.value" @click="resumeTemplate">{{ t('worker.resumeTemplate') }}</UiButton>
    </div>
    <UiTabs><UiTab v-for="tab in tabs" :key="tab.label" :to="tab.to" :active="tab.name === route.name" :aria-current="tab.name === route.name ? 'page' : undefined">{{ tab.label }}</UiTab></UiTabs>
    </div>

    <NuxtPage :key="`${activeCell}:${worker.workerId}:${selfRefreshingTabs.has(String(route.name)) ? '' : detail?.versions.length ?? 0}`" />

    <!-- deploy dialog -->
    <UiDialog :open="deployOpen" :label="t('worker.deployLabel')" dlg-class="dd" :static="action.pending.value" @close="closeDeploy">
          <div class="dd-h">{{ t('worker.deployTitle', { name: worker.name }) }}</div>
          <form class="dd-f" @submit.prevent="submitDeploy">
            <div class="dd-body">
            <p v-if="pendingTemplate" role="status" class="muted" style="font-size: 12.5px; margin: 0">
              {{ t('worker.templateReplaced', { name: pendingTemplate.name }) }}
            </p>
            <label class="dd-src">
              <span v-if="loadingSource">{{ t('worker.loadingSource') }}</span>
              <UiSelect v-if="modules.length" v-model="selectedFile" :aria-label="t('worker.module')" class="mono">
                <option v-for="file in modules" :key="file.name" :value="file.name">{{ file.name }} · {{ file.type }}</option>
              </UiSelect>
              <textarea
                v-if="selectedModule && 'text' in selectedModule"
                v-model="selectedModule.text"
                rows="12"
                spellcheck="false"
                class="mono dd-code"
                :aria-label="t('worker.moduleSource', { name: selectedModule.name })"
              />
            </label>
            <span v-if="selectedModule && 'dataBase64' in selectedModule" class="pnl-note">{{ t('worker.binaryModule', { name: selectedModule.name }) }}</span>
            <WorkerModules v-if="modules.length" v-model="modules" v-model:main="mainModule" v-model:selected="selectedFile" v-model:loading="loadingModule" />
            <WorkerVersionSettings v-if="modules.length" v-model="configEdits" v-model:invalid="invalidConfig" :worker="worker.name" :current="currentConfig" :cell="activeCell" :team="worker.teamId" :worker-id="worker.workerId" :initial-field="deployField" @dirty="versionSettingsDirty = $event" />
            <WorkerAssetDirectory v-if="modules.length" ref="assetDirectory" :cell="activeCell" :team="worker.teamId" :worker="worker.name" :config="{ ...currentConfig, ...configEdits }" :busy="action.pending.value" @dirty="assetDirectoryDirty = $event" />
            <p v-if="unsupportedJson" role="status" class="pnl-note">{{ t('worker.jsonCandidate') }}</p>
            <p v-if="deployError" style="color: var(--err); font-size: 12.5px; margin: 0">{{ deployError }}</p>
            </div>
            <div class="dd-foot">
              <label class="dd-act"><input v-model="activate" type="checkbox"> {{ t('worker.activateOnSave') }}</label>
              <UiButton variant="secondary" type="button" :disabled="action.pending.value" @click="closeDeploy">{{ t('common.cancel') }}</UiButton>
              <UiButton variant="primary" type="submit" :disabled="action.pending.value || loadingSource || loadingModule || invalidConfig || (activate && unsupportedJson) || !modules.length">{{ action.pending.value ? t('worker.saving') : activate ? t('worker.deploy') : t('worker.saveVersion') }}</UiButton>
            </div>
          </form>
    </UiDialog>

    <!-- delete confirmation -->
    <UiDialog :open="confirmDelete" :label="t('worker.delete')" width="400px" alert :static="action.pending.value" @close="closeDelete">
      <template #title>{{ t('worker.deleteTitle', { name: worker.name }) }}</template>
      <div class="dlg-body">
            <p class="muted" style="font-size: 13px; margin: 0">{{ t('worker.deleteBody') }}</p>
            <div class="dlg-acts">
              <UiButton variant="secondary" :disabled="action.pending.value" @click="closeDelete">{{ t('common.cancel') }}</UiButton>
              <UiButton variant="primary" style="background: var(--err)" :disabled="action.pending.value" @click="submitDelete">{{ action.pending.value ? t('common.deleting') : t('worker.delete') }}</UiButton>
            </div>
          </div>
    </UiDialog>
    </template>
  </div></template>

<style>
.wk-head {
  position: sticky;
  top: 53px;
  z-index: 4;
  display: flex;
  flex-direction: column;
  gap: 18px;
  margin: -12px -32px 0;
  padding: 12px 32px 0;
  background: var(--bg);
}
.dd {
  display: flex;
  flex-direction: column;
  width: min(760px, 95vw);
  max-height: 90vh;
  overflow: hidden;
}
.dd-h {
  flex: none;
  padding: 16px 20px;
  border-bottom: 1px solid var(--b1);
  font-weight: 600;
}
.dd-f {
  display: flex;
  flex-direction: column;
  min-height: 0;
}
.dd-body {
  display: flex;
  flex-direction: column;
  gap: 12px;
  min-height: 0;
  padding: 16px 20px;
  overflow: auto;
}
.dd-src {
  display: flex;
  flex-direction: column;
  gap: 8px;
  font-size: 13px;
}
.dd-code {
  width: 100%;
  box-sizing: border-box;
  min-height: 220px;
  font-size: 12.5px;
  line-height: 1.55;
  resize: vertical;
}
.dd-foot {
  display: flex;
  flex: none;
  align-items: center;
  gap: 8px;
  padding: 12px 20px;
  border-top: 1px solid var(--b1);
  background: var(--s2);
}
.dd-act {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  margin-right: auto;
  color: var(--t1);
  font-size: 13px;
}
@media (max-width: 900px) {
  .wk-head {
    margin-inline: -16px;
    padding-inline: 16px;
  }
}
</style>
