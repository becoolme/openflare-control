<script setup lang="ts">
import { encodeObject, decodeObject, publicR2ObjectUrl } from '~/utils/r2Object'
import type { R2BucketInfo } from '~/composables/useConsoleApi'
/** Real R2 object browser: lists with prefix+delimiter folder semantics,
 *  uploads/downloads as base64 through cell ops (4 MiB channel cap),
 *  deletes with confirmation. Ops execute on the cell — when none is
 *  connected the page surfaces the PENDING state honestly. */
definePageMeta({
  nav: 'R2',
  crumbs: (r) => [{ label: 'storage', to: '/storage' }, { label: 'r2', to: '/r2' }, { label: decodeURIComponent(String(r.params.bucket ?? '')) }],
})
const route = useRoute()
const bucket = computed(() => String((route.params as { bucket?: string }).bucket))
const prefixPath = computed(() => {
  const p = (route.params as { path?: string[] | string }).path
  if (!p) return ''
  return Array.isArray(p) ? p.join('/') + (p.length ? '/' : '') : String(p)
})
const { activeCell } = useCellSelection()
const action = useAction()
const router = useRouter()
const { copy } = useCopy()

const bucketInfo = ref<R2BucketInfo | null>(null)
let bucketInfoSeq = 0
async function loadBucketInfo() {
  const seq = ++bucketInfoSeq
  if (!activeCell.value) {
    bucketInfo.value = null
    return
  }
  try {
    const result = await consoleApi<{ buckets: R2BucketInfo[] }>(
      `/api/v1/cells/${encodeURIComponent(activeCell.value)}/r2/buckets`
    )
    if (seq !== bucketInfoSeq) return
    bucketInfo.value = result.buckets.find((b) => b.bucket_name === bucket.value) ?? null
  } catch {
    if (seq === bucketInfoSeq) bucketInfo.value = null
  }
}
watch([activeCell, bucket], () => void loadBucketInfo(), { immediate: true })

async function submitOp(kind: string, payload: Record<string, unknown>) {
      const cell = activeCell.value
      const submitted = await consoleApi<{ opId: string }>(
        `/api/v1/cells/${encodeURIComponent(activeCell.value)}/r2/buckets/${encodeURIComponent(bucket.value)}/ops`,
        { method: 'POST', body: { kind, payload } }
      )
      return waitForOp(cell, submitted.opId, 15_000)
}
function runOp(kind: string, payload: Record<string, unknown>) {
  return action.run(() => submitOp(kind, payload), { silent: true })
}

interface R2ObjectRow {
  key: string
  size?: number
  uploaded?: string
  httpMetadata?: { contentType?: string }
  contentType?: string
}
const objects = ref<R2ObjectRow[]>([])
const folders = ref<string[]>([])
const listState = ref<'idle' | 'pending' | 'error'>('idle')
const listNote = ref('')
const nextCursor = ref<string | null>(null)
let listSeq = 0
async function load(more = false) {
  const seq = ++listSeq
  const cursor = more ? nextCursor.value : undefined
  if (!more) { nextCursor.value = null; objects.value = []; folders.value = [] }
  if (!activeCell.value) return
  listState.value = 'pending'
  const op = await submitOp('R2_LIST', { prefix: prefixPath.value, delimiter: '/', cursor: cursor ?? undefined, limit: 500 }).catch(() => undefined)
  if (seq !== listSeq) return
  if (!op || op.status !== 'DONE') {
    listState.value = 'error'
    listNote.value = !op
      ? 'op submit failed'
      : op.status === 'PENDING'
        ? 'list op is still PENDING — no cell is connected to execute it'
        : op.error ?? `op ${op.status}`
    return
  }
  const result = op.result as {
    objects?: R2ObjectRow[]
    keys?: R2ObjectRow[]
    cursor?: string | null
    truncated?: boolean
    prefixes?: string[]
    delimitedPrefixes?: string[]
  }
  objects.value = [...new Map([...objects.value, ...(result?.objects ?? result?.keys ?? [])].map((o) => [o.key, o])).values()]
  folders.value = [...new Set([...folders.value, ...(result?.prefixes ?? result?.delimitedPrefixes ?? [])])]
  nextCursor.value = result?.truncated && result.cursor !== cursor ? result.cursor ?? null : null
  listState.value = 'idle'
  listNote.value = ''
}
watch([activeCell, bucket, prefixPath], () => void load(), { immediate: true })

/* upload */
const uploadOpen = ref(false)
const uploadKey = ref('')
const uploadText = ref('')
const uploadState = ref<string | null>(null)
const file = shallowRef<File | null>(null)
const customMetadata = ref('')
function chooseFile(event: Event) {
  file.value = (event.target as HTMLInputElement).files?.[0] ?? null
  if (file.value && !uploadKey.value) uploadKey.value = file.value.name
}
async function submitUpload() {
  const key = (prefixPath.value + uploadKey.value).replace(/^\/+/, '')
  if (!uploadKey.value.trim()) return
  uploadState.value = 'uploading'
  const op = await action.run(async () => {
    const metadata = customMetadata.value.trim() ? JSON.parse(customMetadata.value) : undefined
    const selected = file.value
    const body = selected ? { bodyBase64: await encodeObject(selected) } : { body: uploadText.value }
    return submitOp('R2_PUT', { key, ...body, contentType: selected ? selected.type || 'application/octet-stream' : 'text/plain', customMetadata: metadata })
  }, { silent: true })
  uploadState.value = null
  if (op?.status === 'DONE') {
    useToasts().ok(`object ${key} written`)
    uploadOpen.value = false
    uploadKey.value = ''
    uploadText.value = ''
    file.value = null
    customMetadata.value = ''
    await load()
  } else if (op) {
    useToasts().err(`upload ${op?.status ?? 'failed'}: ${op?.error ?? 'op did not complete'}`)
  }
}

/* download/view */
interface ObjectMeta { etag?: string; httpEtag?: string; uploaded?: string; customMetadata?: Record<string, string> }
const viewing = shallowRef<{ key: string; body: string | null; blob: Blob; meta: ObjectMeta; imageUrl: string | null } | null>(null)
watch(viewing, (_, prev) => { if (prev?.imageUrl) URL.revokeObjectURL(prev.imageUrl) })
async function viewObject(key: string) {
  const op = await runOp('R2_GET', { key })
  if (op?.status !== 'DONE') {
    if (op) useToasts().err(op.error ?? `Read ${op.status}`)
    return
  }
  const result = op.result as { found?: boolean; bodyBase64?: string; object?: R2ObjectRow & ObjectMeta }
  if (!result?.found || typeof result.bodyBase64 !== 'string') { useToasts().err('Object no longer exists'); return }
  const bytes = decodeObject(result.bodyBase64)
  const type = result.object?.httpMetadata?.contentType ?? result.object?.contentType ?? 'application/octet-stream'
  const blob = new Blob([bytes], { type })
  const isImage = type.startsWith('image/')
  let body: string | null = null
  if (!isImage) try { body = new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, 32768)) } catch { /* binary */ }
  const meta: ObjectMeta = result.object ?? {}
  viewing.value = { key, body, blob, meta: { ...meta, etag: meta.etag ?? meta.httpEtag }, imageUrl: isImage ? URL.createObjectURL(blob) : null }
}
function download() {
  if (!viewing.value) return
  const link = document.createElement('a')
  link.href = URL.createObjectURL(viewing.value.blob)
  link.download = viewing.value.key.split('/').pop() || 'object'
  link.click()
  setTimeout(() => URL.revokeObjectURL(link.href), 1000)
}

/* delete */
const confirmDelete = ref<string | null>(null)
async function submitDelete() {
  const key = confirmDelete.value
  if (!key) return
  const op = await runOp('R2_DELETE', { key })
  confirmDelete.value = null
  if (op?.status === 'DONE') {
    useToasts().ok(`object ${key} deleted`)
    await load()
  } else {
    useToasts().err(`delete ${op?.status ?? 'failed'}: ${op?.error ?? 'op did not complete'}`)
  }
}

/* bucket-level public access + lifecycle */
const publicAccessOpen = ref(false)
const confirmBucketDelete = ref(false)
const bucketIsRemote = computed(() => !!bucketInfo.value?.backend)
const bucketDeleteLabel = computed(() => (bucketIsRemote.value ? 'Detach bucket' : 'Delete bucket'))
function syncBucketInfo(updated: R2BucketInfo) {
  bucketInfo.value = { ...updated }
}
async function submitBucketDelete() {
  const done = await action.run(() => apiDeleteR2(activeCell.value, bucket.value), {
    success: bucketIsRemote.value ? 'Detach requested' : 'Bucket deleted',
  })
  if (done !== undefined) {
    confirmBucketDelete.value = false
    await router.push('/r2')
  }
}

const publicObjectLinks = computed(() => {
  const key = viewing.value?.key
  if (!key) return []
  return (bucketInfo.value?.domains ?? []).map((hostname) => ({
    hostname,
    url: publicR2ObjectUrl(hostname, key),
  }))
})

const crumbsPath = computed(() => {
  const parts = prefixPath.value.split('/').filter(Boolean)
  return parts.map((p, i) => ({
    label: p,
    to: `/r2/${encodeURIComponent(bucket.value)}/objects/${parts.slice(0, i + 1).map(encodeURIComponent).join('/')}`,
  }))
})
</script>

<template><div class="wrap pg-r2objects" style="display: flex; flex-direction: column; gap: 18px">
    <div style="display: flex; align-items: flex-end; justify-content: space-between; gap: 16px">
      <div>
        <div class="gl" style="margin-bottom: 6px; display: flex; gap: 8px; align-items: center"><ResourceBindingChip kind="r2" />R2 bucket</div>
        <h1 style="margin: 0; font-size: 26px; font-weight: 600; letter-spacing: -0.03em; font-family: 'Geist Mono', monospace">{{ bucket }}</h1>
        <p class="muted" style="margin: 6px 0 0; font-size: 13px; display: flex; gap: 6px; align-items: center">
          <NuxtLink :to="`/r2/${encodeURIComponent(bucket)}/objects`" style="color: var(--link)">root</NuxtLink>
          <template v-for="c in crumbsPath" :key="c.to">/ <NuxtLink :to="c.to" style="color: var(--link)">{{ c.label }}</NuxtLink></template>
        </p>
      </div>
      <div style="display: flex; gap: 8px; align-items: center">
        <UiButton variant="secondary" :disabled="!bucketInfo" @click="publicAccessOpen = true"><UiIcon name="globe" />Public access</UiButton>
        <UiButton variant="secondary" @click="confirmBucketDelete = true"><UiIcon name="trash" />{{ bucketDeleteLabel }}</UiButton>
        <UiButton variant="primary" @click="file = null; uploadKey = ''; uploadText = ''; customMetadata = ''; uploadOpen = true"><UiIcon name="upload" />Upload object</UiButton>
      </div>
    </div>

    <R2BucketStats v-if="activeCell" :key="activeCell + ':' + bucket" :cell="activeCell" :bucket="bucket" />

    <section class="card" style="padding: 0">
      <div style="display: flex; gap: 10px; align-items: center; padding: 12px 14px; border-bottom: 1px solid var(--b1)">
        <span class="mono dim" style="font-size: 12px">/{{ prefixPath }}</span>
        <div style="flex: 1"></div>
        <UiButton variant="secondary" size="sm" @click="load()"><UiIcon name="redo" :size="12" />Refresh</UiButton>
      </div>
      <table class="tbl">
        <thead><tr><th>Object</th><th style="text-align: right">Size</th><th>Type</th><th style="width: 110px"></th></tr></thead>
        <tbody>
          <UiSkeletonRows v-if="listState === 'pending'" :cols="4" :rows="3" label="Listing objects…" />
          <tr v-else-if="listState === 'error'"><td colspan="4" style="padding: 16px; color: var(--err)">{{ listNote }}</td></tr>
          <tr v-else-if="objects.length === 0 && folders.length === 0"><td colspan="4" class="muted" style="padding: 16px">Empty here — upload the first object.</td></tr>
          <tr v-for="f in folders" :key="f">
            <td colspan="4">
              <NuxtLink :to="`/r2/${encodeURIComponent(bucket)}/objects/${f.split('/').filter(Boolean).map(encodeURIComponent).join('/')}`" class="row-link"><UiIcon name="folder" :size="14" />{{ f.replace(prefixPath, '') }}</NuxtLink>
            </td>
          </tr>
          <tr v-for="o in objects" :key="o.key">
            <td><a href="#" class="row-link" @click.prevent="viewObject(o.key)"><UiIcon name="file" :size="14" />{{ o.key.replace(prefixPath, '') }}</a></td>
            <td class="num dim" style="text-align: right"><UiNum :value="o.size" kind="bytes" /></td>
            <td class="sm">{{ o.httpMetadata?.contentType ?? o.contentType ?? '—' }}</td>
            <td style="text-align: right"><UiButton variant="secondary" size="sm" @click="confirmDelete = o.key">Delete</UiButton></td>
          </tr>
        </tbody>
      </table>
      <UiButton v-if="nextCursor" :disabled="listState === 'pending'" @click="load(true)">Load more objects</UiButton>
    </section>

    <!-- upload dialog -->
    <Teleport to="body">
      <div v-if="uploadOpen" class="dlg-backdrop" @click.self="uploadOpen = false">
        <div class="dlg" role="dialog" style="width: 480px">
          <div class="dlg-h">Upload object</div>
          <form class="dlg-body" @submit.prevent="submitUpload">
            <label>
              Key
              <input v-model="uploadKey" placeholder="notes/hello.txt" autofocus class="inp mono" />
              <span v-if="prefixPath" class="dlg-hint">Stored under <span class="mono">/{{ prefixPath }}</span></span>
            </label>
            <label>
              File
              <input type="file" class="file-inp" @change="chooseFile">
              <span class="dlg-hint">Up to 4 MiB. Leave empty to upload text instead.</span>
            </label>
            <label v-if="!file">
              Text content
              <textarea v-model="uploadText" rows="6" class="inp mono" />
            </label>
            <label>
              Custom metadata (JSON)
              <textarea v-model="customMetadata" class="inp mono" rows="3" placeholder='{"owner": "team-a"}' />
            </label>
            <div class="dlg-acts">
              <UiButton variant="secondary" type="button" @click="uploadOpen = false">Cancel</UiButton>
              <UiButton variant="primary" type="submit" :disabled="uploadState === 'uploading'">{{ uploadState === 'uploading' ? 'Uploading…' : 'Upload' }}</UiButton>
            </div>
          </form>
        </div>
      </div>
    </Teleport>

    <!-- viewer -->
    <Teleport to="body">
      <div v-if="viewing" class="dlg-backdrop" @click.self="viewing = null">
        <div class="dlg" role="dialog" style="width: 560px">
          <div class="dlg-h">{{ viewing.key.split('/').pop() }}</div>
          <div class="dlg-body">
            <img v-if="viewing.imageUrl" :src="viewing.imageUrl" :alt="viewing.key" class="obj-img" />
            <pre v-else-if="viewing.body !== null" aria-label="Text preview" class="dlg-pre mono">{{ viewing.body }}</pre>
            <p v-else class="dlg-hint">Binary object — no inline preview. Download it to inspect the contents.</p>
            <div v-if="publicObjectLinks.length" class="public-links">
              <div class="public-links-head">
                <span>Public links</span>
                <UiBadge v-if="bucketInfo?.public_access === false" tone="warn">public access disabled</UiBadge>
              </div>
              <div v-for="link in publicObjectLinks" :key="link.url" class="public-link-row">
                <a :href="link.url" target="_blank" rel="noopener" class="mono">{{ link.url }}</a>
                <UiIconButton icon="copy" :size="13" :label="`Copy public URL for ${link.hostname}`" style="width: 24px; height: 24px; flex: none" @click="copy(link.url)" />
              </div>
            </div>
            <dl class="dlg-meta">
              <dt>Key</dt><dd class="mono">{{ viewing.key }}</dd>
              <dt>Size</dt><dd><UiNum :value="viewing.blob.size" kind="bytes" /></dd>
              <dt>Content type</dt><dd class="mono">{{ viewing.blob.type || '—' }}</dd>
              <template v-if="viewing.meta.etag"><dt>ETag</dt><dd class="mono">{{ viewing.meta.etag }}</dd></template>
              <template v-if="viewing.meta.uploaded"><dt>Uploaded</dt><dd>{{ new Date(viewing.meta.uploaded).toLocaleString() }}</dd></template>
              <template v-for="(v, k) in viewing.meta.customMetadata ?? {}" :key="k"><dt>{{ k }}</dt><dd class="mono">{{ v }}</dd></template>
            </dl>
            <div class="dlg-acts">
              <UiButton variant="secondary" @click="viewing = null">Close</UiButton>
              <UiButton variant="primary" @click="download"><UiIcon name="download" :size="13" />Download</UiButton>
            </div>
          </div>
        </div>
      </div>
    </Teleport>

    <!-- delete confirm -->
    <Teleport to="body">
      <div v-if="confirmDelete" class="dlg-backdrop" @click.self="confirmDelete = null">
        <div class="dlg" role="alertdialog" style="width: 400px">
          <div class="dlg-h">Delete object?</div>
          <div class="dlg-body">
            <p class="mono" style="font-size: 12.5px; margin: 0; word-break: break-all">{{ confirmDelete }}</p>
            <div class="dlg-acts">
              <UiButton variant="secondary" @click="confirmDelete = null">Cancel</UiButton>
              <UiButton variant="primary" style="background: var(--err)" @click="submitDelete">Delete</UiButton>
            </div>
          </div>
        </div>
      </div>
    </Teleport>

    <R2PublicAccessDialog
      v-if="publicAccessOpen && bucketInfo"
      :cell="activeCell"
      :bucket="bucketInfo"
      @close="publicAccessOpen = false"
      @updated="syncBucketInfo"
    />

    <!-- bucket delete confirm -->
    <Teleport to="body">
      <div v-if="confirmBucketDelete" class="dlg-backdrop" @click.self="confirmBucketDelete = false">
        <div class="dlg" role="alertdialog" style="width: 400px">
          <div class="dlg-h">{{ bucketIsRemote ? 'Detach' : 'Delete' }} {{ bucket }}?</div>
          <div class="dlg-body">
            <p class="muted" style="font-size: 13px; margin: 0">{{ bucketIsRemote ? 'Detach this bucket and keep the remote objects.' : 'Delete this bucket and its objects?' }}</p>
            <div class="dlg-acts">
              <UiButton variant="secondary" @click="confirmBucketDelete = false">Cancel</UiButton>
              <UiButton variant="primary" style="background: var(--err)" :disabled="action.pending.value" @click="submitBucketDelete">{{ bucketIsRemote ? 'Detach bucket' : 'Delete bucket' }}</UiButton>
            </div>
          </div>
        </div>
      </div>
    </Teleport>
  </div></template>

<style scoped>
.public-links {
  display: grid;
  gap: 8px;
  padding: 12px;
  border: 1px solid var(--b1);
  border-radius: 8px;
  background: var(--s2);
}
.public-links-head {
  display: flex;
  align-items: center;
  gap: 8px;
  color: var(--t2);
  font-size: 12.5px;
  font-weight: 500;
}
.public-link-row {
  display: flex;
  align-items: flex-start;
  gap: 6px;
}
.public-link-row a {
  flex: 1;
  min-width: 0;
  color: var(--link);
  font-size: 12px;
  overflow-wrap: anywhere;
}
.obj-img {
  display: block;
  max-width: 100%;
  max-height: 340px;
  margin: 0 auto;
  border: 1px solid var(--b1);
  border-radius: 8px;
  background: var(--s2);
  object-fit: contain;
}
.file-inp {
  font-size: 12.5px;
  color: var(--t2);
}
</style>
