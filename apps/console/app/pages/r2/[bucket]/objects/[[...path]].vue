<script setup lang="ts">
import { useI18n } from '~/composables/useI18n'
import { paramText } from '~/utils/routeParam'
import {
  encodeObject,
  decodeObject,
  maxR2ObjectBytes,
  parseCustomMetadata,
  previewText,
  publicR2ObjectUrl,
  r2ActiveMarkupType,
  r2PrefixCrumbs,
  r2PrefixFromRoute,
  r2PrefixLocation,
  r2Previewable,
  r2RelativeName,
  r2SafeDownloadContentType,
  r2VerifiedInlineImageType,
} from '~/utils/r2Object'
import { relativeAge } from '~/utils/hostnames'
import type { OpInfo, R2BucketInfo } from '~/composables/useConsoleApi'
import type { RowMenuAction } from '~/components/RowMenu.vue'
/** Real R2 object browser: lists with prefix+delimiter folder semantics,
 *  uploads/downloads as base64 through cell ops (4 MiB channel cap),
 *  deletes with confirmation. Ops execute on the cell — when none is
 *  connected the page surfaces the PENDING state honestly. */
definePageMeta({
  nav: 'R2',
  crumbs: (r) => [
    { label: 'storage', to: '/storage' },
    { label: 'r2', to: '/r2' },
    { label: paramText(r.params.bucket), dynamic: true },
  ],
})
const { t } = useI18n()
const route = useRoute()
const bucket = computed(() => String((route.params as { bucket?: string }).bucket))
/** Folder prefix. Keys may hold empty segments (`a//b`, a leading `/`) that
 *  the path form cannot carry, so those travel in `?prefix=`. */
const prefixPath = computed(() =>
  r2PrefixFromRoute((route.params as { path?: string[] | string }).path, route.query.prefix)
)
const { activeCell } = useCellSelection()
/* One action runner per operation kind: a pending upload must not swallow
 * a delete confirm, and a double-click only re-enters its own kind. */
const deleteAction = useAction()
const downloadAction = useAction()
const bucketAction = useAction()
const router = useRouter()
const { copy } = useCopy()
const toasts = useToasts()

const bucketInfo = ref<R2BucketInfo | null>(null)
const bucketInfoError = ref<string | null>(null)
let bucketInfoSeq = 0
async function loadBucketInfo() {
  const seq = ++bucketInfoSeq
  if (!activeCell.value) {
    bucketInfo.value = null
    bucketInfoError.value = null
    return
  }
  try {
    const result = await consoleApi<{ buckets: R2BucketInfo[] }>(
      `/api/v1/cells/${encodeURIComponent(activeCell.value)}/r2/buckets`
    )
    if (seq !== bucketInfoSeq) return
    bucketInfo.value = result.buckets.find((b) => b.bucket_name === bucket.value) ?? null
    bucketInfoError.value = null
  } catch (e) {
    if (seq !== bucketInfoSeq) return
    bucketInfo.value = null
    bucketInfoError.value = e instanceof Error ? e.message : String(e)
  }
}
watch([activeCell, bucket], () => void loadBucketInfo(), { immediate: true })
const backendBadge = computed(() => {
  const state = bucketInfo.value?.backend ? bucketInfo.value.backend_state : null
  if (state === 'pending') return { tone: 'warn' as const, label: t('r2Objects.backendPending') }
  if (state === 'failed') return { tone: 'err' as const, label: t('r2Objects.backendFailed') }
  if (state === 'detaching')
    return { tone: 'warn' as const, label: t('r2Objects.backendDetaching') }
  return null
})

function errorMessage(e: unknown): string {
  return e instanceof Error ? e.message : String(e)
}
async function postOp(
  kind: string,
  payload: Record<string, unknown>,
  cell = activeCell.value
): Promise<{ opId: string }> {
  return consoleApi<{ opId: string }>(
    `/api/v1/cells/${encodeURIComponent(cell)}/r2/buckets/${encodeURIComponent(bucket.value)}/ops`,
    { method: 'POST', body: { kind, payload } }
  )
}
async function submitOp(
  kind: string,
  payload: Record<string, unknown>,
  cell = activeCell.value
): Promise<OpInfo> {
  const submitted = await postOp(kind, payload, cell)
  return waitForOp(cell, submitted.opId, 15_000)
}
/** A write the cell has not picked up yet: keep waiting in the background
 *  and refresh the listing once it lands. */
function followPendingOp(
  op: Pick<OpInfo, 'id' | 'kind'>,
  cell: string,
  hooks: {
    terminal?: (latest: OpInfo) => void
    unknown?: () => void
    settled?: () => void
  } = {}
) {
  void (async () => {
    try {
      for (let i = 0; i < 4; i++) {
        let latest: OpInfo
        try {
          latest = await waitForOp(cell, op.id, 30_000)
        } catch {
          if (cell === activeCell.value) hooks.unknown?.()
          return
        }
        if (cell !== activeCell.value) return
        if (latest.status === 'PENDING') continue
        hooks.terminal?.(latest)
        if (latest.status !== 'DONE')
          toasts.err(
            t('r2Objects.opIncomplete', {
              kind: latest.kind,
              status: latest.status,
              error: latest.error ?? t('r2Objects.opDidNotComplete'),
            })
          )
        statsChangedAt.value = Date.now()
        await load()
        return
      }
    } finally {
      hooks.settled?.()
    }
  })()
}
const statsChangedAt = ref(0)

interface R2HttpMetadata {
  contentType?: string
  contentLanguage?: string
  contentDisposition?: string
  contentEncoding?: string
  cacheControl?: string
  cacheExpiry?: string
}
interface R2ObjectRow {
  key: string
  size?: number
  etag?: string
  httpEtag?: string
  uploaded?: string
  httpMetadata?: R2HttpMetadata
  customMetadata?: Record<string, string>
  contentType?: string
}
const rowType = (o: R2ObjectRow) => o.httpMetadata?.contentType ?? o.contentType

/* ---------- selection ---------- */
const selected = ref<string[]>([])
const allSelected = computed(
  () => objects.value.length > 0 && objects.value.every((o) => selected.value.includes(o.key))
)
function toggleSelected(key: string, on: boolean) {
  selected.value = on
    ? [...new Set([...selected.value, key])]
    : selected.value.filter((k) => k !== key)
}
function toggleAll(on: boolean) {
  selected.value = on ? objects.value.map((o) => o.key) : []
}

/* ---------- listing ---------- */
const objects = ref<R2ObjectRow[]>([])
const folders = ref<string[]>([])
const listState = ref<'idle' | 'pending' | 'error'>('idle')
const loadingMore = ref(false)
const listNote = ref('')
const nextCursor = ref<string | null>(null)
const search = ref('')
const appliedSearch = ref('')
const listPrefix = computed(() => prefixPath.value + appliedSearch.value)
let listSeq = 0
/** Refresh keeps the current rows on screen until the new page arrives;
 *  `more` appends the next page. */
async function load(more = false) {
  const seq = ++listSeq
  const cell = activeCell.value
  if (!cell) {
    objects.value = []
    folders.value = []
    nextCursor.value = null
    listState.value = 'idle'
    return
  }
  const cursor = more ? nextCursor.value : null
  if (more) loadingMore.value = true
  else listState.value = 'pending'
  let op: OpInfo
  try {
    op = await submitOp(
      'R2_LIST',
      { prefix: listPrefix.value, delimiter: '/', cursor: cursor ?? undefined, limit: 500 },
      cell
    )
  } catch (e) {
    if (seq !== listSeq) return
    loadingMore.value = false
    listState.value = 'error'
    listNote.value = errorMessage(e)
    return
  }
  if (seq !== listSeq) return
  loadingMore.value = false
  if (op.status !== 'DONE') {
    listState.value = 'error'
    listNote.value =
      op.status === 'PENDING'
        ? t('r2Objects.listPending')
        : (op.error ?? t('r2Objects.listStatus', { status: op.status }))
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
  const pageObjects = result?.objects ?? result?.keys ?? []
  const pageFolders = result?.prefixes ?? result?.delimitedPrefixes ?? []
  objects.value = more
    ? [...new Map([...objects.value, ...pageObjects].map((o) => [o.key, o])).values()]
    : pageObjects
  folders.value = more ? [...new Set([...folders.value, ...pageFolders])] : pageFolders
  nextCursor.value =
    result?.truncated && result.cursor && result.cursor !== cursor ? result.cursor : null
  listState.value = 'idle'
  listNote.value = ''
  if (!more) selected.value = selected.value.filter((k) => objects.value.some((o) => o.key === k))
}
/* A different folder/bucket/cell is a different listing: clear it. */
watch(
  [activeCell, bucket, prefixPath],
  () => {
    objects.value = []
    folders.value = []
    nextCursor.value = null
    selected.value = []
    search.value = ''
    appliedSearch.value = ''
    void load()
  },
  { immediate: true }
)
function applySearch() {
  appliedSearch.value = search.value
  objects.value = []
  folders.value = []
  nextCursor.value = null
  selected.value = []
  void load()
}
function folderTo(prefix: string) {
  return r2PrefixLocation(bucket.value, prefix)
}
const crumbsPath = computed(() =>
  r2PrefixCrumbs(prefixPath.value).map((c) => ({ label: c.label, to: folderTo(c.prefix) }))
)

/** Mirror a successful write/delete into the loaded listing without
 *  reloading (keeps loaded pages and scroll position). */
function upsertLocal(row: R2ObjectRow) {
  if (!row.key.startsWith(listPrefix.value)) return
  const rest = row.key.slice(prefixPath.value.length)
  const cut = rest.indexOf('/')
  if (cut >= 0) {
    const folder = prefixPath.value + rest.slice(0, cut + 1)
    if (!folders.value.includes(folder)) folders.value = [...folders.value, folder].sort()
    return
  }
  const others = objects.value.filter((o) => o.key !== row.key)
  objects.value = [...others, row].sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0))
}
function removeLocal(keys: string[], folder?: string) {
  const gone = new Set(keys)
  objects.value = objects.value.filter((o) => !gone.has(o.key))
  selected.value = selected.value.filter((k) => !gone.has(k))
  if (folder) folders.value = folders.value.filter((f) => f !== folder)
}

/* ---------- upload ---------- */
interface UploadItem {
  file: File
  status: 'ready' | 'too-large' | 'uploading' | 'done' | 'pending' | 'unknown' | 'error'
  error?: string
  opId?: string
  submittedKey?: string
  submittedContentType?: string
  followOpId?: string
}
const uploadOpen = ref(false)
const uploadKey = ref('')
const uploadKeyCustom = ref(false)
const uploadText = ref('')
const uploadContentType = ref('text/plain')
const uploadItems = ref<UploadItem[]>([])
const customMetadata = ref('')
const uploading = ref(false)
const dragOver = ref(false)
const metadataCheck = computed(() =>
  parseCustomMetadata(customMetadata.value, {
    invalidJson: t('r2Objects.upload.errorMetadataJson'),
    notObject: t('r2Objects.upload.errorMetadataObject'),
    valueNotString: (key) => t('r2Objects.upload.errorMetadataValue', { key }),
  })
)
const metadataError = computed(() => (metadataCheck.value.ok ? '' : metadataCheck.value.error))
const multiUpload = computed(() => uploadItems.value.length > 1)
const trimmedKey = computed(() => uploadKey.value.trim())
const tooLarge = computed(() => uploadItems.value.filter((i) => i.status === 'too-large'))
const uploadBlocked = computed(
  () =>
    !activeCell.value ||
    uploading.value ||
    !!metadataError.value ||
    tooLarge.value.length > 0 ||
    (!multiUpload.value && !trimmedKey.value)
)
function openUpload() {
  uploadItems.value = []
  uploadKey.value = ''
  uploadKeyCustom.value = false
  uploadText.value = ''
  uploadContentType.value = 'text/plain'
  customMetadata.value = ''
  uploadOpen.value = true
}
function markUploadKeyCustom(event: Event) {
  uploadKeyCustom.value = !!(event.target as HTMLInputElement).value.trim()
}
function syncSingleFileSelection() {
  if (uploadItems.value.length > 1) return
  const only = uploadItems.value[0]
  if (!only) {
    if (!uploadKeyCustom.value) uploadKey.value = ''
    uploadContentType.value = 'text/plain'
    return
  }
  if (!uploadKeyCustom.value) uploadKey.value = only.file.name
  uploadContentType.value = only.file.type || 'application/octet-stream'
}
function addFiles(list: FileList | File[] | null | undefined, replace: boolean) {
  const files = [...(list ?? [])]
  if (!files.length) return
  const items: UploadItem[] = files.map((file) => ({
    file,
    status: file.size > maxR2ObjectBytes ? 'too-large' : 'ready',
  }))
  uploadItems.value = replace
    ? items
    : [...uploadItems.value.filter((i) => i.status !== 'done'), ...items]
  syncSingleFileSelection()
}
function chooseFiles(event: Event) {
  const input = event.target as HTMLInputElement
  addFiles(input.files, true)
  input.value = ''
}
function dropFiles(event: DragEvent) {
  dragOver.value = false
  addFiles(event.dataTransfer?.files, false)
}
function removeUploadItem(item: UploadItem) {
  uploadItems.value = uploadItems.value.filter((i) => i !== item)
  syncSingleFileSelection()
}
function refreshUploadItems() {
  uploadItems.value = [...uploadItems.value]
}
function applyUploadOp(item: UploadItem, op: OpInfo) {
  if (!uploadItems.value.includes(item) || item.opId !== op.id) return
  const key = item.submittedKey ?? prefixPath.value + item.file.name
  const contentType =
    item.submittedContentType ?? (item.file.type || 'application/octet-stream')
  if (op.status === 'DONE') {
    Object.assign(item, { status: 'done' as const, error: undefined })
    upsertLocal({
      key,
      size: item.file.size,
      uploaded: new Date().toISOString(),
      httpMetadata: { contentType },
    })
  } else if (op.status === 'PENDING') {
    Object.assign(item, { status: 'pending' as const, error: undefined })
  } else {
    Object.assign(item, {
      status: 'error' as const,
      error: op.error ?? t('r2Objects.opStatus', { status: op.status }),
    })
  }
  refreshUploadItems()
}
function markUploadUnknown(item: UploadItem, opId: string) {
  if (!uploadItems.value.includes(item) || item.opId !== opId) return
  Object.assign(item, {
    status: 'unknown' as const,
    error: t('r2Objects.upload.outcomeUnknownOp', { opId }),
  })
  refreshUploadItems()
}
function followPendingUpload(op: Pick<OpInfo, 'id' | 'kind'>, cell: string, item: UploadItem) {
  if (item.followOpId === op.id) return
  item.followOpId = op.id
  followPendingOp(op, cell, {
    terminal: (latest) => applyUploadOp(item, latest),
    unknown: () => markUploadUnknown(item, op.id),
    settled: () => {
      if (item.followOpId === op.id) item.followOpId = undefined
    },
  })
}
async function reconcileUploadItem(item: UploadItem, cell: string) {
  const opId = item.opId
  if (!opId) return
  let latest: OpInfo
  try {
    latest = await waitForOp(cell, opId, 1_000)
  } catch {
    markUploadUnknown(item, opId)
    return
  }
  if (cell !== activeCell.value) return
  applyUploadOp(item, latest)
  if (latest.status === 'DONE') statsChangedAt.value = Date.now()
  else if (latest.status === 'PENDING') followPendingUpload(latest, cell, item)
}
async function putObject(
  key: string,
  file: File | null,
  contentType: string,
  metadata: Record<string, string> | undefined,
  cell: string
) {
  const body = file
    ? { bodyBase64: await encodeObject(file, t('r2Objects.upload.errorFileTooLarge')) }
    : { body: uploadText.value }
  return postOp('R2_PUT', { key, ...body, contentType, customMetadata: metadata }, cell)
}
async function submitUpload() {
  if (uploadBlocked.value || !metadataCheck.value.ok) return
  const metadata = metadataCheck.value.value
  const cell = activeCell.value
  uploading.value = true
  const written: string[] = []
  const pending: string[] = []
  const unknown: string[] = []
  let failed = 0
  let jobs: { item: UploadItem | null; key: string; contentType: string }[] = []
  try {
    for (const item of uploadItems.value) {
      if ((item.status === 'pending' || item.status === 'unknown') && item.opId)
        await reconcileUploadItem(item, cell)
    }
    const retryable = (item: UploadItem) => item.status === 'ready' || item.status === 'error'
    jobs = multiUpload.value
      ? uploadItems.value.filter(retryable).map((item) => ({
          item,
          key: prefixPath.value + item.file.name,
          contentType: item.file.type || 'application/octet-stream',
        }))
      : !uploadItems.value.length || retryable(uploadItems.value[0]!)
        ? [
            {
              item: uploadItems.value[0] ?? null,
              key: prefixPath.value + trimmedKey.value,
              contentType: uploadContentType.value.trim() || 'application/octet-stream',
            },
          ]
        : []
    for (const job of jobs) {
      if (job.item) {
        Object.assign(job.item, {
          status: 'uploading' as const,
          error: undefined,
          opId: undefined,
          submittedKey: job.key,
          submittedContentType: job.contentType,
        })
        refreshUploadItems()
      }
      let submitted: { opId: string }
      try {
        submitted = await putObject(
          job.key,
          job.item?.file ?? null,
          job.contentType,
          metadata,
          cell
        )
      } catch (e) {
        failed++
        if (job.item) Object.assign(job.item, { status: 'error', error: errorMessage(e) })
        else toasts.err(t('r2Objects.uploadFailed', { error: errorMessage(e) }))
        refreshUploadItems()
        continue
      }
      if (job.item) {
        job.item.opId = submitted.opId
        refreshUploadItems()
      }
      let op: OpInfo
      try {
        op = await waitForOp(cell, submitted.opId, 15_000)
      } catch (e) {
        if (job.item) {
          unknown.push(job.key)
          markUploadUnknown(job.item, submitted.opId)
          followPendingUpload({ id: submitted.opId, kind: 'R2_PUT' }, cell, job.item)
        } else {
          failed++
          toasts.err(t('r2Objects.uploadFailed', { error: errorMessage(e) }))
        }
        continue
      }
      if (op.status === 'DONE') {
        written.push(job.key)
        if (job.item) applyUploadOp(job.item, op)
        else
          upsertLocal({
            key: job.key,
            size: new TextEncoder().encode(uploadText.value).length,
            uploaded: new Date().toISOString(),
            httpMetadata: { contentType: job.contentType },
          })
      } else if (op.status === 'PENDING') {
        pending.push(job.key)
        if (job.item) {
          applyUploadOp(job.item, op)
          followPendingUpload(op, cell, job.item)
        } else followPendingOp(op, cell)
      } else {
        failed++
        const msg = op.error ?? t('r2Objects.opStatus', { status: op.status })
        if (job.item) applyUploadOp(job.item, op)
        else toasts.err(t('r2Objects.uploadStatus', { status: op.status, error: msg }))
      }
      refreshUploadItems()
    }
  } finally {
    uploading.value = false
  }
  if (written.length) {
    statsChangedAt.value = Date.now()
    toasts.ok(
      t(written.length === 1 ? 'r2Objects.objectWrittenOne' : 'r2Objects.objectWrittenMany', {
        key: written[0] ?? '',
        count: written.length,
      })
    )
  }
  if (pending.length)
    toasts.ok(
      t(pending.length === 1 ? 'r2Objects.uploadPendingOne' : 'r2Objects.uploadPendingMany', {
        key: pending[0] ?? '',
        count: pending.length,
      })
    )
  if (unknown.length)
    toasts.err(
      t(unknown.length === 1 ? 'r2Objects.uploadUnknownOne' : 'r2Objects.uploadUnknownMany', {
        key: unknown[0] ?? '',
        count: unknown.length,
      })
    )
  const hasPending = uploadItems.value.some((i) => i.status === 'pending')
  const hasUnknown = uploadItems.value.some((i) => i.status === 'unknown')
  if (!failed && !hasUnknown && (jobs.length > 0 || !hasPending)) uploadOpen.value = false
}

/* ---------- view (HEAD first, GET only for preview/download) ---------- */
interface Viewing {
  key: string
  state: 'loading' | 'ready' | 'error'
  error?: string
  meta?: R2ObjectRow
  preview: 'none' | 'loading' | 'text' | 'image' | 'binary' | 'too-large' | 'skipped'
  text?: string
  truncated?: boolean
  imageUrl?: string | null
  blob?: Blob
}
const viewing = ref<Viewing | null>(null)
watch(viewing, (_, prev) => {
  if (prev?.imageUrl && prev.imageUrl !== viewing.value?.imageUrl)
    URL.revokeObjectURL(prev.imageUrl)
})
let viewSeq = 0
function patchViewing(seq: number, patch: Partial<Viewing>) {
  if (seq !== viewSeq || !viewing.value) return
  viewing.value = { ...viewing.value, ...patch }
}
const viewSize = computed(() => viewing.value?.meta?.size ?? viewing.value?.blob?.size)
const viewType = computed(
  () => (viewing.value?.meta ? rowType(viewing.value.meta) : undefined) ?? viewing.value?.blob?.type
)
const viewHttpMeta = computed(() =>
  Object.entries(viewing.value?.meta?.httpMetadata ?? {}).filter(
    ([k, v]) => k !== 'contentType' && v !== undefined && v !== null && v !== ''
  )
)
function closeViewer() {
  viewSeq++
  viewing.value = null
}
async function viewObject(key: string) {
  const seq = ++viewSeq
  const cell = activeCell.value
  viewing.value = { key, state: 'loading', preview: 'none' }
  let op: OpInfo
  try {
    op = await submitOp('R2_HEAD', { key }, cell)
  } catch (e) {
    return patchViewing(seq, { state: 'error', error: errorMessage(e) })
  }
  if (seq !== viewSeq) return
  // Older cells without R2_HEAD: GET carries the same metadata.
  if (op.status === 'FAILED') return void fetchBody(seq, key, cell, true)
  if (op.status !== 'DONE')
    return patchViewing(seq, {
      state: 'error',
      error:
        op.status === 'PENDING'
          ? t('r2Objects.readPending')
          : (op.error ?? t('r2Objects.readStatus', { status: op.status })),
    })
  const result = op.result as { found?: boolean; object?: R2ObjectRow }
  if (!result?.found) {
    removeLocal([key])
    return patchViewing(seq, { state: 'error', error: t('r2Objects.objectNoLongerExists') })
  }
  const meta = { ...result.object, key }
  if ((meta.size ?? 0) > maxR2ObjectBytes)
    return patchViewing(seq, { state: 'ready', meta, preview: 'too-large' })
  if (!r2Previewable(rowType(meta), meta.size))
    return patchViewing(seq, { state: 'ready', meta, preview: 'skipped' })
  patchViewing(seq, { state: 'ready', meta, preview: 'loading' })
  await fetchBody(seq, key, cell, false)
}
/** GET the body (≤ 4 MiB) and build the preview. */
async function fetchBody(
  seq: number,
  key: string,
  cell: string,
  withMeta: boolean
): Promise<Blob | null> {
  let op: OpInfo
  try {
    op = await submitOp('R2_GET', { key }, cell)
  } catch (e) {
    patchViewing(seq, withMeta ? { state: 'error', error: errorMessage(e) } : { preview: 'binary' })
    if (!withMeta) toasts.err(errorMessage(e))
    return null
  }
  if (seq !== viewSeq) return null
  if (op.status !== 'DONE') {
    if (op.error?.includes('R2_OBJECT_TOO_LARGE')) {
      patchViewing(seq, { state: 'ready', preview: 'too-large' })
      return null
    }
    const msg =
      op.status === 'PENDING'
        ? t('r2Objects.readPending')
        : (op.error ?? t('r2Objects.readStatus', { status: op.status }))
    patchViewing(seq, withMeta ? { state: 'error', error: msg } : { preview: 'binary' })
    if (!withMeta) toasts.err(msg)
    return null
  }
  const result = op.result as { found?: boolean; bodyBase64?: string; object?: R2ObjectRow }
  if (!result?.found || typeof result.bodyBase64 !== 'string') {
    removeLocal([key])
    patchViewing(seq, { state: 'error', error: t('r2Objects.objectNoLongerExists') })
    return null
  }
  const bytes = decodeObject(result.bodyBase64)
  const meta = { ...(viewing.value?.meta ?? {}), ...(result.object ?? {}), key }
  /* The stored content type is attacker-controlled: only a verified raster
   * image (allowlisted type *and* matching magic bytes) may become a
   * same-origin preview blob. Everything else — SVG/HTML included, however
   * it is labelled — is held only as an octet-stream download blob, so its
   * blob URL can never be parsed as a document in this origin. */
  const inlineImageType = r2VerifiedInlineImageType(rowType(meta), bytes)
  const blob = new Blob([bytes], { type: inlineImageType ?? r2SafeDownloadContentType })
  if (inlineImageType) {
    patchViewing(seq, {
      state: 'ready',
      meta,
      blob,
      preview: 'image',
      imageUrl: URL.createObjectURL(blob),
    })
    return blob
  }
  const activeMarkup = r2ActiveMarkupType(rowType(meta))
  const decoded = activeMarkup ? null : previewText(bytes)
  patchViewing(seq, {
    state: 'ready',
    meta,
    blob,
    imageUrl: null,
    preview:
      activeMarkup || viewing.value?.preview === 'skipped'
        ? 'skipped'
        : decoded
          ? 'text'
          : 'binary',
    text: decoded?.text,
    truncated: decoded?.truncated,
  })
  return blob
}
function saveBlob(blob: Blob, key: string) {
  const link = document.createElement('a')
  /* Re-wrap as octet-stream: never hand the browser a same-origin blob URL
   * typed with the object's stored content type. The `download` attribute
   * then saves the bytes, and even a browser that navigates to the URL
   * instead gets a download, not an HTML/SVG document in this origin. */
  link.href = URL.createObjectURL(new Blob([blob], { type: r2SafeDownloadContentType }))
  link.download = key.split('/').pop() || 'object'
  link.click()
  setTimeout(() => URL.revokeObjectURL(link.href), 1000)
}
async function downloadViewing() {
  const v = viewing.value
  if (!v) return
  if (v.blob) return saveBlob(v.blob, v.key)
  const seq = viewSeq
  const blob = await downloadAction.run(() => fetchBody(seq, v.key, activeCell.value, false), {
    silent: true,
  })
  if (blob) saveBlob(blob, v.key)
}
/** Row-menu download: GET without opening the viewer. */
async function downloadKey(row: R2ObjectRow) {
  if ((row.size ?? 0) > maxR2ObjectBytes) {
    toasts.err(t('r2Objects.downloadTooLarge', { key: row.key }))
    return
  }
  const op = await downloadAction.run(() => submitOp('R2_GET', { key: row.key }), { silent: true })
  if (!op) return
  const result = op.result as
    { found?: boolean; bodyBase64?: string; object?: R2ObjectRow } | undefined
  if (op.status !== 'DONE')
    toasts.err(
      t('r2Objects.downloadStatus', {
        status: op.status,
        error: op.error ?? t('r2Objects.opDidNotComplete'),
      })
    )
  else if (!result?.found || typeof result.bodyBase64 !== 'string')
    toasts.err(t('r2Objects.keyNoLongerExists', { key: row.key }))
  else
    saveBlob(
      new Blob([decodeObject(result.bodyBase64)], { type: r2SafeDownloadContentType }),
      row.key
    )
}

/* ---------- delete (single, selected, folder) ---------- */
interface DeleteRequest {
  keys: string[]
  folder?: string
  counting?: boolean
  capped?: boolean
  error?: string
}
const confirmDelete = ref<DeleteRequest | null>(null)
const folderScanCap = 10_000
let folderScanSeq = 0
async function requestFolderDelete(folder: string) {
  const seq = ++folderScanSeq
  const cell = activeCell.value
  confirmDelete.value = { keys: [], folder, counting: true }
  const keys: string[] = []
  let cursor: string | undefined
  try {
    for (;;) {
      const op = await submitOp('R2_LIST', { prefix: folder, cursor, limit: 1000 }, cell)
      if (seq !== folderScanSeq) return
      if (op.status !== 'DONE')
        throw new Error(
          op.status === 'PENDING'
            ? t('r2Objects.folderListPending')
            : (op.error ?? t('r2Objects.listStatus', { status: op.status }))
        )
      const r = op.result as {
        objects?: R2ObjectRow[]
        truncated?: boolean
        cursor?: string | null
      }
      keys.push(...(r?.objects ?? []).map((o) => o.key))
      if (!r?.truncated || !r.cursor || r.cursor === cursor) break
      if (keys.length >= folderScanCap) {
        confirmDelete.value = { keys, folder, capped: true }
        return
      }
      cursor = r.cursor
    }
    confirmDelete.value = { keys, folder }
  } catch (e) {
    if (seq === folderScanSeq) confirmDelete.value = { keys: [], folder, error: errorMessage(e) }
  }
}
function closeDelete() {
  folderScanSeq++
  confirmDelete.value = null
}
async function submitDelete() {
  const req = confirmDelete.value
  if (!req?.keys.length || req.counting) return
  const cell = activeCell.value
  const done: string[] = []
  // keys in the batch that did not finish (pending or failed); later batches
  // are not sent then, so the toast can say exactly what happened
  let stuck: string[] = []
  const op = await deleteAction.run(
    async () => {
      let last: OpInfo | undefined
      for (let i = 0; i < req.keys.length; i += 1000) {
        const batch = req.keys.slice(i, i + 1000)
        last = await submitOp('R2_DELETE', { keys: batch }, cell)
        if (last.status !== 'DONE') {
          stuck = batch
          return last
        }
        done.push(...batch)
      }
      return last
    },
    { silent: true }
  )
  const all = done.length === req.keys.length
  if (done.length) {
    // a capped folder delete leaves objects behind, so the folder row stays
    removeLocal(done, all && !req.capped ? req.folder : undefined)
    statsChangedAt.value = Date.now()
  }
  const notSent = req.keys.length - done.length - stuck.length
  const deletedPart = t('r2Objects.deletedPart', { done: done.length, total: req.keys.length })
  const notSentPart = notSent > 0 ? t('r2Objects.notSentPart', { count: notSent }) : ''
  if (!op) {
    // the runner already toasted the thrown error; say how far it got
    if (done.length) toasts.err(t('r2Objects.deleteRestFailed', { deletedPart }))
    return
  }
  confirmDelete.value = null
  if (op.status === 'DONE') {
    toasts.ok(
      t(req.keys.length === 1 ? 'r2Objects.objectDeletedOne' : 'r2Objects.objectDeletedMany', {
        key: req.keys[0] ?? '',
        count: req.keys.length,
      })
    )
  } else if (op.status === 'PENDING') {
    toasts.ok(
      req.keys.length === 1
        ? t('r2Objects.deletePendingOne')
        : t('r2Objects.deletePendingMany', { deletedPart, count: stuck.length, notSentPart })
    )
    followPendingOp(op, cell)
  } else {
    toasts.err(
      req.keys.length === 1
        ? t('r2Objects.deleteFailedOne', {
            status: op.status,
            error: op.error ?? t('r2Objects.opDidNotComplete'),
          })
        : t('r2Objects.deleteFailedMany', {
            deletedPart,
            count: stuck.length,
            status: op.status,
            error: op.error ?? t('r2Objects.opDidNotComplete'),
            notSentPart,
          })
    )
  }
}
const deleteTitle = computed(() => {
  const req = confirmDelete.value
  if (!req) return ''
  if (req.folder)
    return t('r2Objects.deleteFolderTitle', {
      folder: r2RelativeName(req.folder, prefixPath.value),
    })
  return t(req.keys.length === 1 ? 'r2Objects.deleteObjectTitle' : 'r2Objects.deleteObjectsTitle', {
    count: req.keys.length,
  })
})

/* ---------- row menu ---------- */
const rowMenu = reactive<{
  open: boolean
  x: number
  y: number
  row: R2ObjectRow | null
  folder: string | null
}>({
  open: false,
  x: 0,
  y: 0,
  row: null,
  folder: null,
})
function openRowMenu(event: MouseEvent, row: R2ObjectRow | null, folder: string | null = null) {
  event.preventDefault()
  event.stopPropagation()
  rowMenu.x = Math.min(event.clientX, window.innerWidth - 200)
  rowMenu.y = Math.min(event.clientY, window.innerHeight - 180)
  rowMenu.row = row
  rowMenu.folder = folder
  rowMenu.open = true
}
const publicDomains = computed(() =>
  bucketInfo.value?.public_access ? (bucketInfo.value.domains ?? []) : []
)
const rowActions = computed<RowMenuAction[]>(() => {
  if (rowMenu.folder)
    return [
      { key: 'open', label: t('r2Objects.menu.openFolder'), icon: 'folder' },
      { key: 'copy', label: t('r2Objects.menu.copyPrefix'), icon: 'copy' },
      {
        key: 'delete-folder',
        label: t('r2Objects.menu.deleteFolder'),
        icon: 'trash',
        danger: true,
      },
    ]
  return [
    { key: 'view', label: t('r2Objects.menu.viewDetails'), icon: 'file' },
    { key: 'download', label: t('common.download'), icon: 'download' },
    { key: 'copy', label: t('r2Objects.menu.copyKey'), icon: 'copy' },
    ...(publicDomains.value.length
      ? [{ key: 'copy-public', label: t('r2Objects.menu.copyPublicUrl'), icon: 'globe' }]
      : []),
    { key: 'delete', label: t('common.delete'), icon: 'trash', danger: true },
  ]
})
function pickRowAction(key: string) {
  const { row, folder } = rowMenu
  rowMenu.open = false
  if (folder) {
    if (key === 'open') void router.push(folderTo(folder))
    else if (key === 'copy') void copy(folder)
    else if (key === 'delete-folder') void requestFolderDelete(folder)
    return
  }
  if (!row) return
  if (key === 'view') void viewObject(row.key)
  else if (key === 'download') void downloadKey(row)
  else if (key === 'copy') void copy(row.key)
  else if (key === 'copy-public' && publicDomains.value[0])
    void copy(publicR2ObjectUrl(publicDomains.value[0], row.key))
  else if (key === 'delete') confirmDelete.value = { keys: [row.key] }
}

/* ---------- bucket-level public access + lifecycle ---------- */
const publicAccessOpen = ref(false)
const confirmBucketDelete = ref(false)
const bucketDeleteTyped = ref('')
const bucketIsRemote = computed(() => !!bucketInfo.value?.backend)
const bucketDeleteLabel = computed(() =>
  bucketIsRemote.value ? t('r2Objects.detachBucket') : t('r2Objects.deleteBucket')
)
function syncBucketInfo(updated: R2BucketInfo) {
  bucketInfo.value = { ...updated }
}
function openBucketDelete() {
  bucketDeleteTyped.value = ''
  confirmBucketDelete.value = true
}
async function submitBucketDelete() {
  if (bucketDeleteTyped.value !== bucket.value) return
  const remote = bucketIsRemote.value
  const done = await bucketAction.run(() => apiDeleteR2(activeCell.value, bucket.value), {
    success: () => (remote ? t('r2.detachRequested') : t('r2.bucketDeleted')),
  })
  if (done !== undefined) {
    confirmBucketDelete.value = false
    await router.push('/r2')
  }
}

const publicObjectLinks = computed(() => {
  const key = viewing.value?.key
  // Domains only serve objects while the bucket's public-access Worker runs,
  // so a link shown before that would 404.
  if (!key) return []
  return publicDomains.value.map((hostname) => ({
    hostname,
    url: publicR2ObjectUrl(hostname, key),
  }))
})
</script>

<template>
  <div class="wrap pg-r2objects" style="display: flex; flex-direction: column; gap: 18px">
    <div class="r2o-head">
      <div style="min-width: 0">
        <div class="gl" style="margin-bottom: 6px; display: flex; gap: 8px; align-items: center"
          ><ResourceBindingChip kind="r2" />{{ t('r2Objects.eyebrow') }}</div
        >
        <h1 class="r2o-title"
          >{{ bucket
          }}<UiBadge
            v-if="backendBadge"
            :tone="backendBadge.tone"
            dot
            :title="bucketInfo?.last_probe ?? undefined"
            >{{ backendBadge.label }}</UiBadge
          ></h1
        >
        <p class="muted r2o-crumbs">
          <NuxtLink class="lnk" :to="folderTo('')">{{ t('r2Objects.root') }}</NuxtLink>
          <template v-for="c in crumbsPath" :key="c.to"
            >/ <NuxtLink class="lnk" :to="c.to">{{ c.label }}</NuxtLink></template
          >
        </p>
      </div>
      <div class="r2o-acts">
        <UiButton
          variant="secondary"
          :disabled="!bucketInfo"
          :title="bucketInfoError ? t('r2Objects.bucketInfoUnavailable') : undefined"
          @click="publicAccessOpen = true"
          ><UiIcon name="globe" />{{ t('r2.publicAccess') }}</UiButton
        >
        <UiButton
          variant="secondary"
          :disabled="!bucketInfo"
          :title="bucketInfoError ? t('r2Objects.bucketInfoUnavailable') : undefined"
          @click="openBucketDelete"
          ><UiIcon name="trash" />{{ bucketDeleteLabel }}</UiButton
        >
        <UiButton variant="primary" @click="openUpload"
          ><UiIcon name="upload" />{{ t('r2Objects.uploadObject') }}</UiButton
        >
      </div>
    </div>

    <p v-if="bucketInfoError" role="alert" style="color: var(--err); font-size: 13px; margin: 0"
      >{{ t('r2Objects.bucketInfoLoadFailed', { error: bucketInfoError })
      }}<UiButton
        variant="secondary"
        size="sm"
        style="margin-left: 10px"
        @click="loadBucketInfo()"
        >{{ t('common.retry') }}</UiButton
      ></p
    >

    <R2BucketStats
      v-if="activeCell"
      :key="activeCell + ':' + bucket"
      :cell="activeCell"
      :bucket="bucket"
      :changed-at="statsChangedAt"
    />

    <section class="card" style="padding: 0">
      <div class="r2o-bar">
        <span class="mono dim r2o-prefix">/{{ prefixPath }}</span>
        <div class="r2o-search">
          <UiIcon name="search" :size="13" />
          <input
            v-model="search"
            type="search"
            :placeholder="t('r2Objects.filterPlaceholder')"
            :aria-label="t('r2Objects.filterAria')"
            @keydown.enter="applySearch"
          />
        </div>
        <UiButton variant="secondary" size="sm" @click="applySearch">{{
          t('common.search')
        }}</UiButton>
        <span class="muted" style="font-size: 12px">{{ t('r2Objects.searchHint') }}</span>
        <div style="flex: 1"></div>
        <UiButton
          v-if="selected.length"
          variant="secondary"
          size="sm"
          style="color: var(--err)"
          @click="confirmDelete = { keys: [...selected] }"
          ><UiIcon name="trash" :size="12" />{{
            t('r2Objects.deleteSelected', { count: selected.length })
          }}</UiButton
        >
        <UiButton variant="secondary" size="sm" :loading="listState === 'pending'" @click="load()"
          ><UiIcon name="redo" :size="12" />{{ t('common.refresh') }}</UiButton
        >
      </div>
      <div class="r2o-scroll">
        <table class="tbl r2o-tbl">
          <thead>
            <tr>
              <th style="width: 34px"
                ><input
                  type="checkbox"
                  :checked="allSelected"
                  :disabled="!objects.length"
                  :aria-label="t('r2Objects.selectAll')"
                  @change="toggleAll(($event.target as HTMLInputElement).checked)"
              /></th>
              <th>{{ t('r2Objects.table.object') }}</th>
              <th style="text-align: right">{{ t('r2Objects.table.size') }}</th>
              <th>{{ t('r2Objects.table.type') }}</th>
              <th>{{ t('r2Objects.table.uploaded') }}</th>
              <th style="width: 120px"></th>
            </tr>
          </thead>
          <tbody>
            <UiSkeletonRows
              v-if="listState === 'pending' && !objects.length && !folders.length"
              :cols="6"
              :rows="3"
              :label="t('r2Objects.listingObjects')"
            />
            <tr v-if="listState === 'error'"
              ><td colspan="6" role="alert" style="padding: 16px; color: var(--err)">{{
                listNote
              }}</td></tr
            >
            <tr v-else-if="listState === 'idle' && objects.length === 0 && folders.length === 0">
              <td colspan="6" class="muted" style="padding: 16px">{{
                appliedSearch
                  ? t('r2Objects.noObjectsPrefix', { prefix: prefixPath + appliedSearch })
                  : t('r2Objects.empty')
              }}</td>
            </tr>
            <tr v-for="f in folders" :key="f" @contextmenu="openRowMenu($event, null, f)">
              <td></td>
              <td colspan="4" class="r2o-key">
                <NuxtLink :to="folderTo(f)" class="row-link"
                  ><UiIcon name="folder" :size="14" />{{ r2RelativeName(f, prefixPath) }}</NuxtLink
                >
              </td>
              <td style="text-align: right"
                ><UiIconButton
                  icon="more"
                  :size="15"
                  :label="t('r2Objects.moreFolderActions', { folder: f })"
                  @click="openRowMenu($event, null, f)"
              /></td>
            </tr>
            <tr v-for="o in objects" :key="o.key" @contextmenu="openRowMenu($event, o)">
              <td
                ><input
                  type="checkbox"
                  :checked="selected.includes(o.key)"
                  :aria-label="t('r2Objects.selectObject', { key: o.key })"
                  @change="toggleSelected(o.key, ($event.target as HTMLInputElement).checked)"
              /></td>
              <td class="r2o-key"
                ><a href="#" class="row-link" :title="o.key" @click.prevent="viewObject(o.key)"
                  ><UiIcon name="file" :size="14" />{{ r2RelativeName(o.key, prefixPath) }}</a
                ></td
              >
              <td class="num dim" style="text-align: right"
                ><UiNum :value="o.size" kind="bytes"
              /></td>
              <td class="sm">{{ rowType(o) ?? '—' }}</td>
              <td class="sm dim"
                ><time
                  v-if="o.uploaded"
                  :datetime="o.uploaded"
                  :title="new Date(o.uploaded).toLocaleString()"
                  >{{ relativeAge(o.uploaded) }}</time
                ><span v-else>—</span></td
              >
              <td
                ><div class="tbl-acts">
                  <UiButton
                    variant="secondary"
                    size="sm"
                    :aria-label="t('r2Objects.deleteObjectAria', { key: o.key })"
                    @click="confirmDelete = { keys: [o.key] }"
                    >{{ t('common.delete') }}</UiButton
                  >
                  <UiIconButton
                    icon="more"
                    :size="15"
                    :label="t('r2Objects.moreObjectActions', { key: o.key })"
                    @click="openRowMenu($event, o)"
                  /> </div
              ></td>
            </tr>
          </tbody>
        </table>
      </div>
      <div v-if="nextCursor" style="padding: 10px 14px">
        <UiButton
          :disabled="loadingMore || listState === 'pending'"
          :loading="loadingMore"
          @click="load(true)"
          >{{ t('r2Objects.loadMore') }}</UiButton
        >
      </div>
    </section>

    <RowMenu
      v-if="rowMenu.open"
      :actions="rowActions"
      :x="rowMenu.x"
      :y="rowMenu.y"
      @pick="pickRowAction"
      @close="rowMenu.open = false"
    />

    <!-- upload dialog -->
    <UiDialog :open="uploadOpen" width="520px" @close="uploadOpen = false">
      <template #title>{{ t('r2Objects.uploadObject') }}</template>
      <form class="dlg-body" @submit.prevent="submitUpload">
        <label v-if="!multiUpload">
          {{ t('r2Objects.upload.key') }}
          <input
            v-model="uploadKey"
            placeholder="notes/hello.txt"
            autofocus
            class="inp mono"
            @input="markUploadKeyCustom"
          />
          <span v-if="prefixPath" class="dlg-hint"
            >{{ t('r2Objects.upload.storedUnder') }}
            <span class="mono">/{{ prefixPath }}</span></span
          >
          <span v-if="uploadKey && uploadKey !== trimmedKey" class="dlg-hint">{{
            t('r2Objects.upload.trimmedHint')
          }}</span>
        </label>
        <p v-else class="dlg-hint" style="margin: 0"
          >{{ t('r2Objects.upload.multiBefore') }} <span class="mono">/{{ prefixPath }}</span>
          {{ t('r2Objects.upload.multiAfter') }}</p
        >
        <label>
          {{ t('r2Objects.upload.files') }}
          <div
            class="r2o-drop"
            :class="{ over: dragOver }"
            @dragover.prevent="dragOver = true"
            @dragleave="dragOver = false"
            @drop.prevent="dropFiles"
          >
            <input type="file" multiple class="file-inp" @change="chooseFiles" />
            <span class="dlg-hint">{{ t('r2Objects.upload.dropHint') }}</span>
          </div>
        </label>
        <ul
          v-if="uploadItems.length"
          class="r2o-files"
          :aria-label="t('r2Objects.upload.filesAria')"
        >
          <li v-for="(item, i) in uploadItems" :key="i + ':' + item.file.name">
            <span class="mono r2o-fname">{{
              multiUpload ? prefixPath + item.file.name : item.file.name
            }}</span>
            <span class="dim"><UiNum :value="item.file.size" kind="bytes" /></span>
            <span class="r2o-fstate" :class="item.status">{{
              item.status === 'too-large'
                ? t('r2Objects.upload.overLimit')
                : item.status === 'uploading'
                  ? t('r2Objects.upload.uploading')
                  : item.status === 'done'
                    ? t('r2Objects.upload.written')
                    : item.status === 'pending'
                      ? t('r2Objects.upload.waitingForCell')
                      : item.status === 'unknown'
                        ? (item.error ?? t('r2Objects.upload.outcomeUnknown'))
                        : item.status === 'error'
                          ? item.error
                          : ''
            }}</span>
            <UiIconButton
              v-if="item.status !== 'uploading'"
              icon="x"
              :size="12"
              :label="t('r2Objects.upload.removeFile', { name: item.file.name })"
              style="width: 22px; height: 22px; flex: none"
              @click="removeUploadItem(item)"
            />
          </li>
        </ul>
        <p
          v-if="tooLarge.length"
          class="dlg-hint"
          role="alert"
          style="color: var(--err); margin: 0"
          >{{ t('r2Objects.upload.tooLargeHint') }}</p
        >
        <label v-if="!uploadItems.length">
          {{ t('r2Objects.upload.textContent') }}
          <textarea v-model="uploadText" rows="6" class="inp mono" />
        </label>
        <label v-if="!multiUpload">
          {{ t('common.contentType') }}
          <input
            v-model="uploadContentType"
            class="inp mono"
            placeholder="application/octet-stream"
          />
        </label>
        <label>
          {{ t('r2Objects.upload.customMetadata') }}
          <textarea
            v-model="customMetadata"
            class="inp mono"
            rows="3"
            placeholder='{"owner": "team-a"}'
            :aria-invalid="!!metadataError"
          />
          <span v-if="metadataError" class="dlg-hint" role="alert" style="color: var(--err)">{{
            metadataError
          }}</span>
        </label>
        <p v-if="!activeCell" class="dlg-hint" style="margin: 0">{{
          t('r2Objects.upload.selectCell')
        }}</p>
        <div class="dlg-acts">
          <UiButton variant="secondary" type="button" @click="uploadOpen = false">{{
            t('common.cancel')
          }}</UiButton>
          <UiButton
            variant="primary"
            type="submit"
            :disabled="uploadBlocked"
            :loading="uploading"
            >{{
              uploading ? t('r2Objects.upload.uploading') : t('r2Objects.upload.submit')
            }}</UiButton
          >
        </div>
      </form>
    </UiDialog>

    <!-- viewer -->
    <UiDialog :open="viewing" width="560px" @close="closeViewer">
      <template #title>{{ viewing!.key.split('/').pop() || viewing!.key }}</template>
      <div v-if="viewing" class="dlg-body">
        <UiSkeleton
          v-if="viewing.state === 'loading'"
          :lines="4"
          :label="t('r2Objects.viewer.loadingObject')"
        />
        <p
          v-else-if="viewing.state === 'error'"
          role="alert"
          style="margin: 0; color: var(--err); font-size: 13px"
          >{{ viewing.error }}</p
        >
        <template v-else>
          <UiSkeleton
            v-if="viewing.preview === 'loading'"
            :lines="3"
            :label="t('r2Objects.viewer.loadingPreview')"
          />
          <img
            v-else-if="viewing.preview === 'image' && viewing.imageUrl"
            :src="viewing.imageUrl"
            :alt="viewing.key"
            class="obj-img"
          />
          <template v-else-if="viewing.preview === 'text'">
            <pre :aria-label="t('r2Objects.viewer.textPreviewAria')" class="dlg-pre mono">{{
              viewing.text
            }}</pre>
            <p v-if="viewing.truncated" class="dlg-hint" style="margin: 0">{{
              t('r2Objects.viewer.truncated')
            }}</p>
          </template>
          <p v-else-if="viewing.preview === 'too-large'" class="dlg-hint" style="margin: 0">{{
            t('r2Objects.viewer.tooLarge')
          }}</p>
          <p v-else-if="viewing.preview === 'skipped'" class="dlg-hint" style="margin: 0">{{
            t('r2Objects.viewer.noPreviewType')
          }}</p>
          <p v-else class="dlg-hint" style="margin: 0">{{ t('r2Objects.viewer.binary') }}</p>
        </template>
        <div v-if="publicObjectLinks.length && viewing.state !== 'error'" class="public-links">
          <div class="public-links-head"
            ><span>{{ t('r2Objects.viewer.publicLinks') }}</span></div
          >
          <div v-for="link in publicObjectLinks" :key="link.url" class="public-link-row">
            <a :href="link.url" target="_blank" rel="noopener" class="mono">{{ link.url }}</a>
            <UiIconButton
              icon="copy"
              :size="13"
              :label="t('r2Objects.viewer.copyPublicUrl', { hostname: link.hostname })"
              style="width: 24px; height: 24px; flex: none"
              @click="copy(link.url)"
            />
          </div>
        </div>
        <dl v-if="viewing.state === 'ready'" class="dlg-meta">
          <dt>{{ t('r2Objects.viewer.key') }}</dt><dd
            class="mono"
            style="overflow-wrap: anywhere"
            >{{ viewing.key }}</dd
          >
          <dt>{{ t('r2Objects.viewer.size') }}</dt><dd><UiNum :value="viewSize" kind="bytes" /></dd>
          <dt>{{ t('common.contentType') }}</dt><dd class="mono">{{ viewType || '—' }}</dd>
          <template v-if="viewing.meta?.etag ?? viewing.meta?.httpEtag"
            ><dt>{{ t('r2Objects.viewer.etag') }}</dt
            ><dd class="mono">{{ viewing.meta?.etag ?? viewing.meta?.httpEtag }}</dd></template
          >
          <template v-if="viewing.meta?.uploaded"
            ><dt>{{ t('r2Objects.viewer.uploaded') }}</dt
            ><dd>{{ new Date(viewing.meta.uploaded).toLocaleString() }}</dd></template
          >
          <template v-for="[k, v] in viewHttpMeta" :key="'h:' + k"
            ><dt>{{ k }}</dt
            ><dd class="mono">{{ v }}</dd></template
          >
          <template v-for="(v, k) in viewing.meta?.customMetadata ?? {}" :key="'c:' + k"
            ><dt>{{ k }}</dt
            ><dd class="mono">{{ v }}</dd></template
          >
        </dl>
        <div class="dlg-acts">
          <UiButton variant="secondary" @click="closeViewer">{{ t('common.close') }}</UiButton>
          <UiButton
            variant="primary"
            :disabled="
              viewing.state !== 'ready' ||
              viewing.preview === 'too-large' ||
              viewing.preview === 'loading'
            "
            :loading="downloadAction.pending.value"
            @click="downloadViewing"
            ><UiIcon name="download" :size="13" />{{ t('common.download') }}</UiButton
          >
        </div>
      </div>
    </UiDialog>

    <!-- delete confirm -->
    <UiDialog :open="confirmDelete" width="420px" alert @close="closeDelete">
      <template #title>{{ deleteTitle }}</template>
      <div v-if="confirmDelete" class="dlg-body">
        <p v-if="confirmDelete.counting" class="muted" style="font-size: 13px; margin: 0"
          >{{ t('r2Objects.delete.countingBefore') }}
          <span class="mono">{{ confirmDelete.folder }}</span>{{
            t('r2Objects.delete.countingAfter')
          }}</p
        >
        <p
          v-else-if="confirmDelete.error"
          role="alert"
          style="font-size: 13px; margin: 0; color: var(--err)"
          >{{ confirmDelete.error }}</p
        >
        <template v-else-if="confirmDelete.folder">
          <p class="muted" style="font-size: 13px; margin: 0">
            {{
              confirmDelete.keys.length
                ? t(
                    confirmDelete.capped
                      ? confirmDelete.keys.length === 1
                        ? 'r2Objects.delete.folderFirstOne'
                        : 'r2Objects.delete.folderFirstMany'
                      : confirmDelete.keys.length === 1
                        ? 'r2Objects.delete.folderCountOne'
                        : 'r2Objects.delete.folderCountMany',
                    { count: confirmDelete.keys.length }
                  )
                : t('r2Objects.delete.folderNoneBefore')
            }}
            <span class="mono" style="word-break: break-all">{{ confirmDelete.folder }}</span>{{
              confirmDelete.keys.length
                ? t('r2Objects.delete.folderAfter')
                : t('r2Objects.delete.folderNoneAfter')
            }}
          </p>
          <p v-if="confirmDelete.capped" class="dlg-hint" style="margin: 0">{{
            t('r2Objects.delete.folderCappedHint')
          }}</p>
        </template>
        <p
          v-else-if="confirmDelete.keys.length === 1"
          class="mono"
          style="font-size: 12.5px; margin: 0; word-break: break-all"
          >{{ confirmDelete.keys[0] }}</p
        >
        <ul v-else class="mono r2o-delkeys">
          <li v-for="k in confirmDelete.keys.slice(0, 8)" :key="k">{{ k }}</li>
          <li v-if="confirmDelete.keys.length > 8" class="muted">{{
            t('r2Objects.delete.andMore', { count: confirmDelete.keys.length - 8 })
          }}</li>
        </ul>
        <div class="dlg-acts">
          <UiButton variant="secondary" @click="closeDelete">{{ t('common.cancel') }}</UiButton>
          <UiButton
            variant="primary"
            style="background: var(--err)"
            :disabled="
              deleteAction.pending.value || !!confirmDelete.counting || !confirmDelete.keys.length
            "
            :loading="deleteAction.pending.value"
            @click="submitDelete"
            >{{ t('common.delete') }}</UiButton
          >
        </div>
      </div>
    </UiDialog>

    <R2PublicAccessDialog
      v-if="publicAccessOpen && bucketInfo"
      :cell="activeCell"
      :bucket="bucketInfo"
      @close="publicAccessOpen = false"
      @updated="syncBucketInfo"
    />

    <!-- bucket delete confirm -->
    <UiDialog :open="confirmBucketDelete" width="420px" alert @close="confirmBucketDelete = false">
      <template #title>{{
        t(bucketIsRemote ? 'r2.detachTitle' : 'r2.deleteTitle', { name: bucket })
      }}</template>
      <form class="dlg-body" @submit.prevent="submitBucketDelete">
        <p class="muted" style="font-size: 13px; margin: 0">{{
          bucketIsRemote ? t('r2.detachBody') : t('r2Objects.deleteBucketBody')
        }}</p>
        <label>
          {{ t('r2Objects.typeBucketBefore') }} <span class="mono">{{ bucket }}</span>
          {{ t('r2Objects.typeBucketAfter') }}
          <input
            v-model="bucketDeleteTyped"
            class="inp mono"
            autocomplete="off"
            spellcheck="false"
            :aria-label="t('r2Objects.bucketNameAria')"
          />
        </label>
        <div class="dlg-acts">
          <UiButton variant="secondary" type="button" @click="confirmBucketDelete = false">{{
            t('common.cancel')
          }}</UiButton>
          <UiButton
            variant="primary"
            type="submit"
            style="background: var(--err)"
            :disabled="bucketAction.pending.value || bucketDeleteTyped !== bucket"
            :loading="bucketAction.pending.value"
            >{{ bucketDeleteLabel }}</UiButton
          >
        </div>
      </form>
    </UiDialog>
  </div>
</template>

<style scoped>
.r2o-head {
  display: flex;
  flex-wrap: wrap;
  align-items: flex-end;
  justify-content: space-between;
  gap: 16px;
}
.r2o-title {
  margin: 0;
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 10px;
  font-size: 26px;
  font-weight: 600;
  letter-spacing: -0.03em;
  font-family: 'Geist Mono', monospace;
  overflow-wrap: anywhere;
}
.r2o-title :deep(.badge) {
  font-family: inherit;
  letter-spacing: 0;
}
.r2o-crumbs {
  margin: 6px 0 0;
  font-size: 13px;
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  align-items: center;
  overflow-wrap: anywhere;
}
.r2o-acts {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  align-items: center;
}
.r2o-bar {
  display: flex;
  flex-wrap: wrap;
  gap: 10px;
  align-items: center;
  padding: 12px 14px;
  border-bottom: 1px solid var(--b1);
}
.r2o-prefix {
  font-size: 12px;
  overflow-wrap: anywhere;
  min-width: 0;
}
.r2o-search {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 180px;
  flex: 0 1 260px;
  padding: 0 9px;
  border: 1px solid var(--b1);
  border-radius: 7px;
  color: var(--t3);
}
.r2o-search input {
  background: none;
  border: none;
  outline: none;
  color: var(--t1);
  font: inherit;
  font-size: 12.5px;
  width: 100%;
  padding: 6px 0;
}
.r2o-scroll {
  overflow-x: auto;
}
.r2o-key {
  max-width: 420px;
  white-space: normal;
  overflow-wrap: anywhere;
}
.r2o-key .row-link {
  overflow-wrap: anywhere;
}
.r2o-drop {
  display: grid;
  gap: 6px;
  padding: 12px;
  border: 1px dashed var(--b2, var(--b1));
  border-radius: 8px;
}
.r2o-drop.over {
  border-color: var(--link);
  background: var(--s2);
}
.r2o-files {
  list-style: none;
  margin: 0;
  padding: 0;
  display: grid;
  gap: 4px;
  max-height: 180px;
  overflow-y: auto;
  font-size: 12.5px;
}
.r2o-files li {
  display: flex;
  align-items: center;
  gap: 8px;
}
.r2o-fname {
  flex: 1;
  min-width: 0;
  overflow-wrap: anywhere;
}
.r2o-fstate {
  color: var(--t3);
}
.r2o-fstate.too-large,
.r2o-fstate.unknown,
.r2o-fstate.error {
  color: var(--err);
}
.r2o-fstate.done {
  color: var(--ok, var(--t2));
}
.r2o-delkeys {
  margin: 0;
  padding-left: 18px;
  font-size: 12.5px;
  overflow-wrap: anywhere;
}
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
  color: var(--t1);
  text-decoration: underline;
  text-decoration-color: var(--b2);
  text-underline-offset: 3px;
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
