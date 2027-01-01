<script setup lang="ts">
import { onBeforeUnmount } from 'vue'
import { paramText } from '~/utils/routeParam'
import { useI18n } from '~/composables/useI18n'
import { useDirtyGuard } from '~/composables/useDirtyGuard'
import type { DeploySourceInput } from '~/composables/useConsoleApi'
import WorkerSourceDiff, { type SourceDiffFile } from '~/components/WorkerSourceDiff.vue'
import {
  EFFECTIVE_WORKER_CONFIG_FILE,
  effectiveWorkerConfigText,
} from '~/utils/workerConfigFile'

/** Files tab: source files of the active version, editable in place.
 * Saving redeploys the full module set as a new activated version. */
definePageMeta({
  nav: 'Workers',
  crumbs: (r) => [{ label: 'workers', to: '/workers' }, { label: paramText(r.params.name), dynamic: true, to: `/workers/${encodeURIComponent(String(r.params.name))}?team=${encodeURIComponent(String(r.query.team ?? ''))}` }, { label: 'files' }],
})
const { t } = useI18n()
const route = useRoute()
const name = computed(() => String((route.params as { name?: string }).name))
const { detail, pending, refresh } = useWorkerDetail(name)
const { activeCell } = useCellSelection()
const action = useAction()
onMounted(() => void refresh())

const worker = computed(() => detail.value?.worker ?? null)
const activeVersion = computed(() => {
  const versions = detail.value?.versions ?? []
  return versions.find((v) => v.versionId === worker.value?.activeVersionId) ?? versions[0] ?? null
})

/* ---------- bundle loading ---------- */
type TextModuleType = 'esModule' | 'commonJs' | 'json' | 'text'
type BinaryModuleType = 'data' | 'wasm'
interface ModuleFile {
  key: string
  name: string
  text: string
  type?: TextModuleType | BinaryModuleType
  dataBase64?: string
  byteSize?: number
  readOnly?: boolean
  generated?: boolean
}
const moduleFiles = ref<ModuleFile[]>([])
const sourceConfig = ref<Record<string, unknown> | null>(null)
const sourceMainModule = ref('')
const configFile = computed<ModuleFile | null>(() => {
  const w = worker.value
  if (!w || !sourceConfig.value) return null
  return {
    key: 'generated:effective-worker-config',
    name: EFFECTIVE_WORKER_CONFIG_FILE,
    text: effectiveWorkerConfigText(w.name, {
      mainModule: sourceMainModule.value,
      ...sourceConfig.value,
    }),
    readOnly: true,
    generated: true,
  }
})
const files = computed<ModuleFile[]>(() =>
  configFile.value ? [...moduleFiles.value, configFile.value] : moduleFiles.value
)
const bundleError = ref<string | null>(null)
const bundleLoading = ref(false)
const loadedVersionId = ref<string | null>(null)
let sourceGeneration = 0

function base64ByteLength(data: string): number {
  const padding = data.endsWith('==') ? 2 : data.endsWith('=') ? 1 : 0
  return Math.max(0, Math.floor((data.length * 3) / 4) - padding)
}

async function loadBundle(force = false) {
  const v = activeVersion.value
  const w = worker.value
  const generation = ++sourceGeneration
  if (!v?.versionId || !w || !activeCell.value) return
  if (!force && loadedVersionId.value === v.versionId) return
  bundleLoading.value = true
  bundleError.value = null
  sourceConfig.value = null
  sourceMainModule.value = ''
  try {
    const source = await consoleApi<{
      mainModule: string
      modules?: { name: string; type?: ModuleFile['type']; text?: string; dataBase64?: string }[]
      config?: Record<string, unknown>
    }>(
      `/api/v1/cells/${encodeURIComponent(activeCell.value)}/teams/${encodeURIComponent(w.teamId)}/workers/${encodeURIComponent(w.name)}/versions/${encodeURIComponent(v.versionId)}/source`
    )
    if (generation !== sourceGeneration) return
    moduleFiles.value = (source?.modules ?? []).map((m) => {
      const type = m.type ?? 'esModule'
      if (type === 'data' || type === 'wasm') {
        const bytes = m.dataBase64 ? base64ByteLength(m.dataBase64) : 0
        return {
          key: `module:${m.name}`,
          name: m.name,
          type,
          dataBase64: m.dataBase64,
          byteSize: bytes,
          text: t('worker.files.binaryModule', { type, size: formatBytes(bytes) }),
          readOnly: true,
        }
      }
      return { key: `module:${m.name}`, name: m.name, type, text: m.text ?? '' }
    })
    sourceConfig.value = source.config ?? null
    sourceMainModule.value = source.mainModule
    loadedVersionId.value = v.versionId
    if (!selectedName.value && (moduleFiles.value.length > 0 || configFile.value)) {
      selectedName.value =
        moduleFiles.value.find((f) => f.name === 'main.js' || f.name === 'index.js')?.key ??
        moduleFiles.value[0]?.key ??
        configFile.value?.key ??
        ''
    }
  } catch (e) {
    if (generation === sourceGeneration)
      bundleError.value = e instanceof Error ? e.message : t('worker.files.loadFailed')
  } finally {
    if (generation === sourceGeneration) bundleLoading.value = false
  }
}
watch(activeVersion, () => void loadBundle(), { immediate: false })
onMounted(() => void loadBundle())
watch(detail, () => void loadBundle())

/* ---------- editing ---------- */
const selectedName = ref('')
const selected = computed(() => files.value.find((f) => f.key === selectedName.value) ?? null)
const draft = ref('')
const savedText = ref('')
watch(selected, (f) => {
  draft.value = f?.text ?? ''
  savedText.value = f?.text ?? ''
})
const dirty = computed(
  () => !!selected.value && !selected.value.readOnly && draft.value !== savedText.value
)
const anyDirty = computed(() =>
  moduleFiles.value.some((f) => !f.readOnly && f.text !== originalText(f.name))
)
const filesDirty = computed(() => dirty.value || anyDirty.value)
useDirtyGuard(filesDirty)
watch(dirty, (d) => {
  if (d && (deployPhase.value === 'live' || deployPhase.value === 'stale')) deployPhase.value = 'idle'
})
const originals = ref(new Map<string, string>())
function originalText(n: string): string {
  return originals.value.get(n) ?? ''
}
function rememberSaved() {
  originals.value = new Map(moduleFiles.value.map((f) => [f.name, f.text]))
}
watch(moduleFiles, rememberSaved, { immediate: true })
function applyDraft() {
  const f = selected.value
  if (!f || f.readOnly) return
  f.text = draft.value
  savedText.value = draft.value
}
function select(n: string) {
  applyDraft()
  selectedName.value = n
}

/* ---------- save: redeploy the module set based on the active version ----------
 * Activation is a control-plane fact; the edge only serves the new version
 * once the cell has applied the publication. Track ack_status honestly. */
const saveError = ref<string | null>(null)
type DeployPhase = 'idle' | 'deploying' | 'converging' | 'live' | 'stale'
const deployPhase = ref<DeployPhase>('idle')
const deployRevision = ref<number | null>(null)

let filesDisposed = false
let convergenceTimer: ReturnType<typeof setTimeout> | undefined
let convergenceWake: (() => void) | null = null
function wakeConvergence() {
  if (convergenceTimer !== undefined) {
    clearTimeout(convergenceTimer)
    convergenceTimer = undefined
  }
  const wake = convergenceWake
  convergenceWake = null
  wake?.()
}
function convergenceSleep(ms: number) {
  return new Promise<void>((resolve) => {
    convergenceWake = resolve
    convergenceTimer = setTimeout(() => {
      convergenceTimer = undefined
      convergenceWake = null
      resolve()
    }, ms)
  })
}
onBeforeUnmount(() => {
  filesDisposed = true
  wakeConvergence()
})

async function awaitConvergence(revision: number, timeoutMs: number): Promise<boolean> {
  let deadline = Date.now() + timeoutMs
  let hiddenSince: number | null = null
  const isHidden = () => typeof document !== 'undefined' && document.hidden
  while (!filesDisposed) {
    if (isHidden()) {
      // Pause while hidden: no requests are issued, and the wait does not
      // eat into the convergence timeout.
      hiddenSince ??= Date.now()
      await convergenceSleep(1500)
      continue
    }
    if (hiddenSince !== null) {
      deadline += Date.now() - hiddenSince
      hiddenSince = null
    }
    if (Date.now() >= deadline) return false
    try {
      const cell = await consoleApi<{
        latestPublication?: { revision: number; ack_status: string } | null
      }>(`/api/v1/cells/${encodeURIComponent(activeCell.value)}`)
      if (filesDisposed) return false
      const pub = cell?.latestPublication
      if (pub && pub.revision >= revision && pub.ack_status === 'APPLIED') return true
    } catch {
      /* transient read failure — keep waiting */
    }
    if (filesDisposed) return false
    await convergenceSleep(1500)
  }
  return false
}

const reviewOpen = ref(false)
const pendingChanges = computed<SourceDiffFile[]>(() =>
  moduleFiles.value
    .filter((f) => !f.readOnly && f.text !== originalText(f.name))
    .map((f) => ({ name: f.name, before: originalText(f.name), after: f.text }))
)
function openReview() {
  if (action.pending.value || deployPhase.value === 'deploying' || deployPhase.value === 'converging')
    return
  saveError.value = null
  applyDraft()
  if (!anyDirty.value) return
  reviewOpen.value = true
}
function closeReview() {
  if (action.pending.value) return
  reviewOpen.value = false
}

async function save(deploy: boolean) {
  saveError.value = null
  applyDraft()
  const w = worker.value
  if (!w) return
  const baseVersionId = activeVersion.value?.versionId
  if (!baseVersionId) {
    saveError.value = t('worker.files.noActiveVersion')
    deployPhase.value = 'idle'
    return
  }
  let modules: DeploySourceInput['modules']
  try {
    modules = moduleFiles.value.map((f) => {
      if (f.type === 'data' || f.type === 'wasm') {
        if (!f.dataBase64) throw new Error(t('worker.files.binaryCannotReconstruct', { name: f.name }))
        return { name: f.name, type: f.type, dataBase64: f.dataBase64 }
      }
      return { name: f.name, type: f.type ?? 'esModule', text: f.text }
    })
  } catch (error) {
    saveError.value = error instanceof Error ? error.message : t('worker.files.cannotReconstruct')
    if (deploy) deployPhase.value = 'idle'
    return
  }
  if (deploy) deployPhase.value = 'deploying'
  const done = await action.run(
    () =>
      apiDeploySource(activeCell.value, w.teamId, w.name, {
        baseVersionId,
        modules,
        activate: deploy,
        publish: deploy,
      }),
    { silent: true }
  )
  if (done === undefined) {
    if (filesDisposed) return
    saveError.value = action.error.value
    if (deploy) deployPhase.value = 'idle'
    return
  }
  // The plane accepted exactly these module bytes. Mark them clean at once;
  // the later detail refresh only confirms normalization/convergence and may
  // lag behind the successful write.
  rememberSaved()
  // Only a deploy changes the active version. A version-only save must keep
  // the editor as is: reloading the unchanged active version's source would
  // replace the saved edits with the live text.
  if (deploy) loadedVersionId.value = null
  reviewOpen.value = false
  await refresh()
  if (filesDisposed) return
  if (!deploy) {
    deployPhase.value = 'idle'
    deployRevision.value = null
    useToasts().ok(t('worker.files.versionSavedOnly'))
    return
  }
  const rev = (done as { revision?: number | null }).revision ?? null
  deployRevision.value = rev
  if (rev === null) {
    deployPhase.value = 'idle'
    useToasts().ok(t('worker.files.deployed'))
    return
  }
  useToasts().ok(t('worker.files.deployedWaiting'))
  deployPhase.value = 'converging'
  const applied = await awaitConvergence(rev, 60_000)
  if (filesDisposed) return
  deployPhase.value = applied ? 'live' : 'stale'
  if (applied) useToasts().ok(t('worker.files.liveOnEdge'))
}
const saveButtonLabel = computed(() => {
  if (deployPhase.value === 'deploying' || (action.pending.value && deployPhase.value !== 'converging'))
    return t('worker.files.deploying')
  if (deployPhase.value === 'converging') return t('worker.files.converging')
  return t('worker.files.saveDeploy')
})
const fmtSize = (f: ModuleFile) => formatBytes(f.byteSize ?? new Blob([f.text]).size)
</script>

<template>
  <UiSkeletonPage v-if="pending && !detail"/>
  <div v-else-if="!activeVersion" class="muted" style="padding: 20px 0">{{ t('worker.files.noDeployedVersion') }}</div>
  <div v-else style="display: flex; flex-direction: column; gap: 12px">
    <WorkerVersionContext
      :version-id="activeVersion.versionId"
      :active-version-id="worker?.activeVersionId ?? null"
      has-saved-version
      save-effect="optional"
    />
    <div v-if="bundleError" role="alert" style="color: var(--err); font-size: 12.5px">{{ t('worker.filesLoadFailed') }} {{ bundleError }}<UiButton variant="secondary" size="sm" style="margin-left: 10px" :disabled="bundleLoading" @click="loadBundle(true)">{{ t('common.retry') }}</UiButton></div>
    <div style="display: flex; gap: 12px; min-height: 420px; flex-wrap: wrap">
      <section class="card wf-list">
        <button
          v-for="f in files"
          :key="f.key"
          type="button"
          class="wf-item"
          :class="{ on: f.key === selectedName, gen: f.generated }"
          :title="f.generated ? t('worker.files.generatedTitle', { name: f.name }) : f.name"
          @click="select(f.key)"
        >
          <span class="wf-name mono">{{ f.name }}</span>
          <span v-if="!f.readOnly && f.text !== originalText(f.name)" class="wf-dirty">●</span>
          <span class="wf-size">{{ fmtSize(f) }}</span>
        </button>
        <div v-if="files.length === 0 && !bundleLoading && !bundleError" class="muted" style="font-size: 12.5px; padding: 8px">{{ t('worker.files.noFiles') }}</div>
        <div v-if="bundleLoading" style="padding: 8px"><UiSkeleton :lines="5" /></div>
      </section>
      <section class="card" style="padding: 0; flex: 1; min-width: 320px; display: flex; flex-direction: column; overflow: hidden">
        <div style="display: flex; align-items: center; justify-content: space-between; padding: 8px 12px; border-bottom: 1px solid var(--b1)">
          <span style="display: flex; align-items: baseline; gap: 8px; min-width: 0">
            <span class="mono" style="font-size: 12.5px; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap" :title="selected?.name">{{ selected?.name }}<span v-if="dirty" style="color: var(--warn, #d97706)"> ●</span></span>
            <span v-if="selected?.generated" class="muted" style="font-size: 11px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis">{{ t('worker.files.generatedNote') }}</span>
            <span v-else-if="selected?.readOnly" class="muted" style="font-size: 11px; white-space: nowrap">{{ t('worker.files.readOnly') }}</span>
          </span>
          <span style="display: flex; align-items: center; gap: 10px; flex-shrink: 0">
            <span v-if="deployPhase === 'deploying'" class="muted" style="font-size: 12px">{{ t('worker.files.deployingStatus') }}</span>
            <span v-else-if="deployPhase === 'converging'" class="muted" style="font-size: 12px">{{ t('worker.files.rollingOut') }}</span>
            <span v-else-if="deployPhase === 'live'" style="color: var(--ok, var(--accent)); font-size: 12px">{{ t('worker.files.liveRev', { revision: deployRevision ?? '' }) }}</span>
            <span v-else-if="deployPhase === 'stale'" class="muted" style="font-size: 12px">{{ t('worker.files.staleRev', { revision: deployRevision ?? '' }) }}</span>
            <span v-else-if="dirty || anyDirty" style="color: var(--warn, #d97706); font-size: 12px">{{ t('worker.files.unsaved') }}</span>
            <!-- A read-only file is never editable, so its pane offers no save
                 unless another module already carries unsaved edits. -->
            <UiButton
              v-if="!selected?.readOnly || anyDirty"
              variant="primary"
              size="sm"
              data-test="save-deploy"
              :disabled="action.pending.value || deployPhase === 'converging' || (!dirty && !anyDirty)"
              @click="openReview"
            >{{ saveButtonLabel }}</UiButton>
          </span>
        </div>
        <div v-if="bundleLoading && !files.length" style="padding: 14px"><UiSkeleton :lines="8" /></div>
        <UiCodeEditor
          v-else
          :key="selectedName"
          v-model="draft"
          :readonly="selected?.readOnly ?? false"
        />
        <div v-if="saveError" style="color: var(--err); font-size: 12.5px; padding: 8px 12px; border-top: 1px solid var(--b1)">{{ saveError }}</div>
      </section>
    </div>
    <UiDialog
      :open="reviewOpen"
      :title="t('worker.files.reviewTitle')"
      width="min(760px, 100%)"
      :static="action.pending.value"
      @close="closeReview"
    >
      <div class="dlg-body">
        <p class="muted" style="font-size: 13px; margin: 0">
          {{ t('worker.files.reviewIntro', { name: worker?.name ?? '' }) }}
        </p>
        <WorkerSourceDiff :changes="pendingChanges" />
        <p class="dlg-hint">{{ t('worker.files.reviewDeployHint') }}</p>
        <p v-if="saveError" role="alert" style="color: var(--err); font-size: 12.5px; margin: 0">
          {{ saveError }}
        </p>
        <UiDialogActions>
          <UiButton variant="secondary" :disabled="action.pending.value" @click="closeReview">{{
            t('common.cancel')
          }}</UiButton>
          <UiButton
            variant="secondary"
            data-save-version
            :disabled="action.pending.value"
            @click="save(false)"
            >{{
              action.pending.value ? t('worker.saving') : t('worker.files.saveVersionOnly')
            }}</UiButton
          >
          <UiButton
            variant="primary"
            data-save-deploy
            :disabled="action.pending.value"
            @click="save(true)"
            >{{ action.pending.value ? t('worker.saving') : t('worker.files.saveDeploy') }}</UiButton
          >
        </UiDialogActions>
      </div>
    </UiDialog>
  </div>
</template>

<style scoped>
.wf-list {
  padding: 6px;
  width: 260px;
  max-width: 100%;
  flex-shrink: 0;
  align-self: flex-start;
}
.wf-item {
  display: flex;
  align-items: baseline;
  gap: 8px;
  width: 100%;
  padding: 7px 10px;
  border: none;
  border-radius: 6px;
  background: none;
  color: var(--t3);
  font-size: 12.5px;
  text-align: left;
  cursor: pointer;
}
.wf-item:hover {
  color: var(--t1);
}
.wf-item.on {
  background: var(--s2);
  color: var(--t1);
}
.wf-item.gen {
  margin-top: 4px;
  position: relative;
}
.wf-item.gen::before {
  content: '';
  position: absolute;
  top: -3px;
  left: 10px;
  right: 10px;
  border-top: 1px solid var(--b1);
}
.wf-name {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.wf-dirty {
  color: var(--warn, #d97706);
}
.wf-size {
  flex: none;
  color: var(--t4, var(--t3));
  font-size: 11px;
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
}
</style>
