<script setup lang="ts">
/** Files tab: source files of the active version, editable in place.
 * Saving redeploys the full module set as a new activated version. */
definePageMeta({
  nav: 'Workers',
  crumbs: (r) => [{ label: 'workers', to: '/workers' }, { label: decodeURIComponent(String(r.params.name ?? '')), to: `/workers/${encodeURIComponent(String(r.params.name))}?team=${encodeURIComponent(String(r.query.team ?? ''))}` }, { label: 'files' }],
})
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
interface ModuleFile {
  name: string
  text: string
}
const files = ref<ModuleFile[]>([])
const bundleError = ref<string | null>(null)
const bundleLoading = ref(false)
const loadedDigest = ref<string | null>(null)

async function loadBundle() {
  const v = activeVersion.value
  if (!v?.bundleSha256 || !activeCell.value) return
  if (loadedDigest.value === v.bundleSha256) return
  bundleLoading.value = true
  bundleError.value = null
  try {
    // the bundle endpoint streams the raw artifact as octet-stream (not the
    // usual data envelope); the artifact itself is the module-set JSON, so
    // parse it manually — content-type-driven parsing would yield a blob.
    const res = await fetch(
      `/api/v1/cells/${encodeURIComponent(activeCell.value)}/bundles/${encodeURIComponent(v.bundleSha256)}`
    )
    if (!res.ok) throw new Error(`bundle fetch failed (${res.status})`)
    const bundle = JSON.parse(await res.text()) as { modules?: { name: string; text: string }[] }
    files.value = (bundle?.modules ?? []).map((m) => ({ name: m.name, text: m.text }))
    loadedDigest.value = v.bundleSha256
    if (!selectedName.value && files.value.length > 0) {
      selectedName.value =
        files.value.find((f) => f.name === 'main.js' || f.name === 'index.js')?.name ??
        files.value[0]!.name
    }
  } catch (e) {
    bundleError.value = e instanceof Error ? e.message : 'could not load the bundle'
  } finally {
    bundleLoading.value = false
  }
}
watch(activeVersion, () => void loadBundle(), { immediate: false })
onMounted(() => void loadBundle())
watch(detail, () => void loadBundle())

/* ---------- editing ---------- */
const selectedName = ref('')
const selected = computed(() => files.value.find((f) => f.name === selectedName.value) ?? null)
const draft = ref('')
const savedText = ref('')
watch(selected, (f) => {
  draft.value = f?.text ?? ''
  savedText.value = f?.text ?? ''
})
const dirty = computed(() => draft.value !== savedText.value)
const anyDirty = computed(() => files.value.some((f) => f.text !== originalText(f.name)))
watch(dirty, (d) => {
  if (d && (deployPhase.value === 'live' || deployPhase.value === 'stale')) deployPhase.value = 'idle'
})
const originals = new Map<string, string>()
function originalText(n: string): string {
  return originals.get(n) ?? ''
}
watch(
  files,
  (fs) => {
    originals.clear()
    for (const f of fs) originals.set(f.name, f.text)
  },
  { immediate: true }
)
function applyDraft() {
  const f = selected.value
  if (!f) return
  f.text = draft.value
  savedText.value = draft.value
}
function select(n: string) {
  applyDraft()
  selectedName.value = n
}

/* ---------- save: redeploy the full module set, carrying bindings ----------
 * Activation is a control-plane fact; the edge only serves the new version
 * once the cell has applied the publication. Track ack_status honestly. */
const saveError = ref<string | null>(null)
type DeployPhase = 'idle' | 'deploying' | 'converging' | 'live' | 'stale'
const deployPhase = ref<DeployPhase>('idle')
const deployRevision = ref<number | null>(null)

async function awaitConvergence(revision: number, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    try {
      const cell = await consoleApi<{
        latestPublication?: { revision: number; ack_status: string } | null
      }>(`/api/v1/cells/${encodeURIComponent(activeCell.value)}`)
      const pub = cell?.latestPublication
      if (pub && pub.revision >= revision && pub.ack_status === 'APPLIED') return true
    } catch {
      /* transient read failure — keep waiting */
    }
    await new Promise((r) => setTimeout(r, 1500))
  }
  return false
}

async function save() {
  saveError.value = null
  deployPhase.value = 'deploying'
  applyDraft()
  const w = worker.value
  if (!w) return
  const bindings = activeVersion.value?.bindings ?? []
  const done = await action.run(
    () =>
      apiDeploySource(activeCell.value, w.teamId, w.name, {
        modules: files.value.map((f) => ({ name: f.name, type: 'esModule' as const, text: f.text })),
        ...(bindings.length > 0 ? { bindings: bindings as unknown as Record<string, unknown>[] } : {}),
      }),
    { silent: true }
  )
  if (done === undefined) {
    saveError.value = action.error.value
    deployPhase.value = 'idle'
    return
  }
  loadedDigest.value = null
  await refresh()
  const rev = (done as { revision?: number | null }).revision ?? null
  deployRevision.value = rev
  if (rev === null) {
    deployPhase.value = 'idle'
    useToasts().ok('deployed')
    return
  }
  useToasts().ok('deployed — waiting for the edge')
  deployPhase.value = 'converging'
  const applied = await awaitConvergence(rev, 60_000)
  deployPhase.value = applied ? 'live' : 'stale'
  if (applied) useToasts().ok('live on the edge')
}
const saveButtonLabel = computed(() => {
  if (deployPhase.value === 'deploying' || (action.pending.value && deployPhase.value !== 'converging'))
    return 'Deploying…'
  if (deployPhase.value === 'converging') return 'Converging…'
  return 'Save & deploy'
})
const fmtSize = (t: string) => formatBytes(new Blob([t]).size)
</script>

<template>
  <div v-if="pending && !detail" class="muted" style="padding: 20px 0">Loading…</div>
  <div v-else-if="!activeVersion" class="muted" style="padding: 20px 0">No deployed version yet.</div>
  <div v-else style="display: flex; flex-direction: column; gap: 12px">
    <div v-if="bundleError" style="color: var(--err); font-size: 12.5px">{{ bundleError }}</div>
    <div style="display: flex; gap: 12px; min-height: 420px; flex-wrap: wrap">
      <section class="card" style="padding: 8px; width: 200px; flex-shrink: 0; align-self: flex-start">
        <button
          v-for="f in files"
          :key="f.name"
          style="display: block; width: 100%; text-align: left; padding: 7px 10px; border: none; background: none; cursor: pointer; font-size: 12.5px; border-radius: 4px; color: inherit"
          :style="f.name === selectedName ? 'background: var(--s2); color: var(--t1)' : 'color: var(--t3)'"
          @click="select(f.name)"
        >
          <span class="mono">{{ f.name }}</span><span v-if="f.text !== originalText(f.name)" style="color: var(--warn, #d97706); margin-left: 4px">●</span>
          <span class="muted" style="font-size: 11px; margin-left: 6px">{{ fmtSize(f.text) }}</span>
        </button>
        <div v-if="files.length === 0 && !bundleLoading" class="muted" style="font-size: 12.5px; padding: 8px">No files.</div>
        <div v-if="bundleLoading" class="muted" style="font-size: 12.5px; padding: 8px">Loading…</div>
      </section>
      <section class="card" style="padding: 0; flex: 1; min-width: 320px; display: flex; flex-direction: column; overflow: hidden">
        <div style="display: flex; align-items: center; justify-content: space-between; padding: 8px 12px; border-bottom: 1px solid var(--b1)">
          <span class="mono" style="font-size: 12.5px">{{ selectedName }}<span v-if="dirty" style="color: var(--warn, #d97706)"> ●</span></span>
          <span style="display: flex; align-items: center; gap: 10px">
            <span v-if="deployPhase === 'deploying'" class="muted" style="font-size: 12px">deploying…</span>
            <span v-else-if="deployPhase === 'converging'" class="muted" style="font-size: 12px">rolling out to the edge…</span>
            <span v-else-if="deployPhase === 'live'" style="color: var(--ok, var(--accent)); font-size: 12px">live · rev {{ deployRevision }}</span>
            <span v-else-if="deployPhase === 'stale'" class="muted" style="font-size: 12px">edge convergence pending · rev {{ deployRevision }}</span>
            <span v-else-if="dirty || anyDirty" style="color: var(--warn, #d97706); font-size: 12px">unsaved changes</span>
            <UiButton
              variant="primary"
              size="sm"
              :disabled="action.pending.value || deployPhase === 'converging' || (!dirty && !anyDirty)"
              @click="save"
            >{{ saveButtonLabel }}</UiButton>
          </span>
        </div>
        <UiCodeEditor v-model="draft" />
        <div v-if="saveError" style="color: var(--err); font-size: 12.5px; padding: 8px 12px; border-top: 1px solid var(--b1)">{{ saveError }}</div>
      </section>
    </div>
  </div>
</template>
