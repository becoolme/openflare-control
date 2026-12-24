<script setup lang="ts">
import { formatDate, formatNumber } from '~/utils/format'
import I18nText from '~/components/I18nText.vue'
import ConfirmDeleteDialog from '~/components/ConfirmDeleteDialog.vue'
import { useDirtyGuard } from '~/composables/useDirtyGuard'
import { usePendingPurges } from '~/composables/usePendingPurges'
import { useI18n } from '~/composables/useI18n'
import { paramText, queryText } from '~/utils/routeParam'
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
  r2ObjectViewerLocation,
  r2Previewable,
  r2RelativeName,
  r2SafeDownloadContentType,
  r2VerifiedInlineImageType,
} from '~/utils/r2Object'
import {
  r2DeleteAccountingSummary,
  r2DeleteNeedsRecovery,
  r2FolderDeleteConfirmed,
  runR2DeleteBatches,
} from '~/utils/r2Delete'
import { relativeAge } from '~/utils/hostnames'
import { statusLabel } from '~/utils/statusLabel'
import { OpOutcomeUnknownError } from '~/composables/useConsoleApi'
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
const { t, plural, locale } = useI18n()
const route = useRoute()
const bucket = computed(() => String((route.params as { bucket?: string }).bucket))
/** Folder prefix. Keys may hold empty segments (`a//b`, a leading `/`) that
 *  the path form cannot carry, so those travel in `?prefix=`. */
const prefixPath = computed(() =>
  r2PrefixFromRoute((route.params as { path?: string[] | string }).path, route.query.prefix)
)
const { activeCell, resolving: cellResolving } = useCellSelection()
const features = useFeatures()
void features.resolve()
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
  if (!state || state === 'ready') return null
  return statusLabel('r2Backend', state)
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
const uploadDirty = computed(
  () =>
    uploadOpen.value &&
    (uploadText.value !== '' ||
      customMetadata.value !== '' ||
      uploadItems.value.some((item) => item.status !== 'done'))
)
useDirtyGuard(uploadDirty)
const dragOver = ref(false)
watch([activeCell, bucket, prefixPath], () => {
  uploadOpen.value = false
  dragOver.value = false
})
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
      plural('r2Objects.objectWritten', written.length, {
        key: written[0] ?? '',
      })
    )
  }
  if (pending.length)
    toasts.ok(
      plural('r2Objects.uploadPending', pending.length, {
        key: pending[0] ?? '',
      })
    )
  if (unknown.length)
    toasts.err(
      plural('r2Objects.uploadUnknown', unknown.length, {
        key: unknown[0] ?? '',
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
const viewerObjectKey = computed(() => queryText(route.query.key))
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
function objectViewerLocation(key: string) {
  return r2ObjectViewerLocation(bucket.value, prefixPath.value, key)
}
function clearViewerQuery() {
  if (!Object.hasOwn(route.query, 'key')) return
  const { key: _key, ...query } = route.query
  if (typeof router.replace === 'function') void router.replace({ path: route.path, query })
}
function closeViewer() {
  viewSeq++
  viewing.value = null
  clearViewerQuery()
}
function onObjectViewerClick(event: MouseEvent, key: string) {
  if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey)
    return
  // Start immediately; the link still updates the URL for reload and sharing,
  // and the route watcher skips the duplicate request.
  void viewObject(key)
}
function openObjectViewer(key: string) {
  // Start the request before the URL update so the route watcher sees the
  // open viewer and skips a duplicate fetch.
  void viewObject(key)
  if (viewerObjectKey.value !== key) void router.push(objectViewerLocation(key))
}
watch(
  [activeCell, bucket, viewerObjectKey],
  ([cell, currentBucket, key], previous) => {
    const hadCell = Boolean(previous?.[0]) && Boolean(previous?.[1])
    const contextChanged =
      Boolean(previous) &&
      hadCell &&
      (previous[0] !== cell || previous[1] !== currentBucket)
    if (contextChanged) {
      if (viewing.value) closeViewer()
      else clearViewerQuery()
      return
    }
    if (!key) {
      if (viewing.value) closeViewer()
      return
    }
    if (!cell) return
    if (viewing.value?.key === key) return
    void viewObject(key)
  },
  { immediate: true }
)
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
const deleteFolderKeypath = computed(() => {
  const req = confirmDelete.value
  if (!req?.keys.length) return 'r2Objects.delete.folderNone'
  if (req.capped) {
    return req.keys.length === 1
      ? 'r2Objects.delete.folderFirstOne'
      : 'r2Objects.delete.folderFirstMany'
  }
  return req.keys.length === 1
    ? 'r2Objects.delete.folderCountOne'
    : 'r2Objects.delete.folderCountMany'
})
/** Typed folder confirmation, reset whenever a confirmation is armed or
 *  invalidated so a previous typing can never arm a new folder delete. */
const folderDeleteTyped = ref('')
const folderScanCap = 10_000
let folderScanSeq = 0

/* A submitted batch whose outcome is pending/unknown blocks every further
 * delete in this bucket until it is reconciled (check the op, or re-list).
 * The banner is persistent — not a toast — and the state is kept for the tab
 * session, so navigating away and back cannot quietly re-arm a delete. Only
 * counts and op ids are kept, never the stale key list. */
interface DeleteRecovery {
  cell: string
  bucket: string
  folder?: string
  total: number
  confirmed: number
  unknown: number
  pending: number
  failed: number
  rejected: number
  notSubmitted: number
  pendingOpId?: string
  unknownOpId?: string
  summary: string
}
const deleteRecovery = ref<DeleteRecovery | null>(null)
const checkingRecoveryOp = ref(false)
const reconcilingDelete = ref(false)
function deleteRecoveryKey(cell: string, bucketName: string): string {
  return `openflare-r2-delete-recovery:${cell}:${bucketName}`
}
function storeDeleteRecovery(recovery: DeleteRecovery) {
  // Persist always, but only surface the banner for the cell/bucket being
  // viewed: a delete that lands after the operator switched cells must not
  // block (or be reconciled against) the new cell's listing. Switching back
  // restores it from storage.
  if (recovery.cell === activeCell.value && recovery.bucket === bucket.value)
    deleteRecovery.value = recovery
  try {
    sessionStorage.setItem(deleteRecoveryKey(recovery.cell, recovery.bucket), JSON.stringify(recovery))
  } catch {
    /* storage unavailable: the in-page banner still blocks further deletes */
  }
}
function clearDeleteRecovery() {
  const recovery = deleteRecovery.value
  deleteRecovery.value = null
  if (!recovery) return
  try {
    sessionStorage.removeItem(deleteRecoveryKey(recovery.cell, recovery.bucket))
  } catch {
    /* ignore */
  }
}
function restoreDeleteRecovery() {
  const cell = activeCell.value
  if (!cell) {
    deleteRecovery.value = null
    return
  }
  const key = deleteRecoveryKey(cell, bucket.value)
  try {
    const raw = sessionStorage.getItem(key)
    if (!raw) {
      if (
        deleteRecovery.value &&
        (deleteRecovery.value.cell !== cell || deleteRecovery.value.bucket !== bucket.value)
      )
        deleteRecovery.value = null
      return
    }
    const parsed = JSON.parse(raw) as Partial<DeleteRecovery>
    if (parsed.cell !== cell || parsed.bucket !== bucket.value || typeof parsed.total !== 'number')
      throw new Error('stale recovery state')
    const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : 0)
    deleteRecovery.value = {
      cell,
      bucket: bucket.value,
      folder: typeof parsed.folder === 'string' ? parsed.folder : undefined,
      total: parsed.total,
      confirmed: num(parsed.confirmed),
      unknown: num(parsed.unknown),
      pending: num(parsed.pending),
      failed: num(parsed.failed),
      rejected: num(parsed.rejected),
      notSubmitted: num(parsed.notSubmitted),
      pendingOpId: typeof parsed.pendingOpId === 'string' ? parsed.pendingOpId : undefined,
      unknownOpId: typeof parsed.unknownOpId === 'string' ? parsed.unknownOpId : undefined,
      summary:
        typeof parsed.summary === 'string'
          ? parsed.summary
          : t('r2Objects.deleteRecovery.fallbackSummary'),
    }
  } catch {
    deleteRecovery.value = null
    try {
      sessionStorage.removeItem(key)
    } catch {
      /* ignore */
    }
  }
}
watch([activeCell, bucket], restoreDeleteRecovery, { immediate: true })
/** A recovery recorded for another cell/bucket must be reconciled there,
 *  never against this listing (which a scan/refresh would silently credit). */
function deleteRecoveryMismatch(recovery: DeleteRecovery): boolean {
  if (recovery.cell === activeCell.value && recovery.bucket === bucket.value) return false
  toasts.err(
    t('r2Objects.deleteRecovery.otherBucket', { cell: recovery.cell, bucket: recovery.bucket })
  )
  return true
}
function deleteBlockedByRecovery(): boolean {
  if (!deleteRecovery.value) return false
  toasts.err(t('r2Objects.deleteRecovery.blocked'))
  return true
}
function openDeleteRequest(req: DeleteRequest) {
  if (deleteBlockedByRecovery()) return
  folderDeleteTyped.value = ''
  confirmDelete.value = req
}
/** Drop the armed confirmation (and sweep any in-flight folder scan) so its
 *  key list can never be submitted again. The next attempt must be built
 *  from a fresh listing/scan — and, for a folder, freshly typed. */
function invalidateDeleteConfirmation() {
  folderScanSeq++
  folderDeleteTyped.value = ''
  confirmDelete.value = null
}
async function requestFolderDelete(folder: string): Promise<boolean> {
  if (deleteBlockedByRecovery()) return false
  return scanFolderDelete(folder)
}
/** Scan `folder` and arm a fresh confirmation from what is there now.
 *  Resolves true only when the scan completed and armed that confirmation. */
async function scanFolderDelete(folder: string): Promise<boolean> {
  const seq = ++folderScanSeq
  const cell = activeCell.value
  folderDeleteTyped.value = ''
  confirmDelete.value = { keys: [], folder, counting: true }
  const keys: string[] = []
  let cursor: string | undefined
  try {
    for (;;) {
      const op = await submitOp('R2_LIST', { prefix: folder, cursor, limit: 1000 }, cell)
      if (seq !== folderScanSeq) return false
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
        folderDeleteTyped.value = ''
        return true
      }
      cursor = r.cursor
    }
    confirmDelete.value = { keys, folder }
    folderDeleteTyped.value = ''
    return true
  } catch (e) {
    if (seq === folderScanSeq) confirmDelete.value = { keys: [], folder, error: errorMessage(e) }
    return false
  }
}
function closeDelete() {
  invalidateDeleteConfirmation()
}
/** Reconcile an unresolved delete outcome against current reality: a fresh
 *  folder scan (which opens a new, freshly typed confirmation) or a fresh
 *  listing. The recovery gate lifts only once that succeeded. */
async function reconcileDeleteRecovery() {
  const recovery = deleteRecovery.value
  if (!recovery || reconcilingDelete.value || deleteRecoveryMismatch(recovery)) return
  reconcilingDelete.value = true
  try {
    if (recovery.folder) {
      const scanned = await scanFolderDelete(recovery.folder)
      if (scanned) clearDeleteRecovery()
      return
    }
    await load()
    if (listState.value !== 'error') clearDeleteRecovery()
  } finally {
    reconcilingDelete.value = false
  }
}
/** Resolve a pending/unknown op we hold the id for, instead of guessing. */
async function checkDeleteRecoveryOp() {
  const recovery = deleteRecovery.value
  const opId = recovery?.pendingOpId ?? recovery?.unknownOpId
  if (!recovery || !opId || checkingRecoveryOp.value || deleteRecoveryMismatch(recovery)) return
  checkingRecoveryOp.value = true
  try {
    const op = await waitForOp(recovery.cell, opId, 15_000)
    if (op.status === 'PENDING') {
      toasts.ok(t('r2Objects.deleteRecovery.opStillPending', { id: op.id }))
      return
    }
    await load()
    // The outcome is known now, but only lift the gate once the listing
    // actually refreshed; otherwise the banner stays for another attempt.
    if (listState.value !== 'error') clearDeleteRecovery()
    const refreshed =
      listState.value !== 'error'
        ? t('r2Objects.deleteRecovery.listingRefreshed')
        : t('r2Objects.deleteRecovery.listingNotRefreshed')
    if (op.status === 'DONE')
      toasts.ok(t('r2Objects.deleteRecovery.opDone', { id: op.id, refreshed }))
    else
      toasts.err(
        t('r2Objects.deleteRecovery.opFailed', {
          id: op.id,
          status: op.status,
          error: op.error ?? t('r2Objects.deleteRecovery.didNotComplete'),
          refreshed,
        })
      )
  } catch (e) {
    toasts.err(t('r2Objects.deleteRecovery.checkFailed', { id: opId, error: errorMessage(e) }))
  } finally {
    checkingRecoveryOp.value = false
  }
}
/** One delete batch: submit, then poll. The phases must stay distinguishable
 *  for the accounting in `runR2DeleteBatches`: a refusal from the submit
 *  POST itself proves non-acceptance, but any failure while polling an
 *  already-accepted op is outcome-unknown with the op id preserved — never
 *  a "refused" verdict. */
async function submitDeleteBatch(batch: string[], cell: string): Promise<OpInfo> {
  const submitted = await consoleApi<{ opId: string }>(
    `/api/v1/cells/${encodeURIComponent(cell)}/r2/buckets/${encodeURIComponent(bucket.value)}/ops`,
    { method: 'POST', body: { kind: 'R2_DELETE', payload: { keys: batch } } }
  )
  try {
    return await waitForOp(cell, submitted.opId, 15_000)
  } catch (e) {
    if (e instanceof OpOutcomeUnknownError) throw e
    throw new OpOutcomeUnknownError(cell, submitted.opId, e)
  }
}
async function submitDelete() {
  const req = confirmDelete.value
  if (!req?.keys.length || req.counting || deleteAction.pending.value) return
  if (deleteRecovery.value) {
    toasts.err(t('r2Objects.deleteRecovery.submitBlocked'))
    return
  }
  if (req.folder && !r2FolderDeleteConfirmed(req.folder, folderDeleteTyped.value)) return
  const cell = activeCell.value
  const keys = [...req.keys]
  const folder = req.folder
  const accounting = await deleteAction.run(
    () => runR2DeleteBatches(keys, (batch) => submitDeleteBatch(batch, cell)),
    { silent: true }
  )
  // The runner comes back empty only on a concurrent-run guard or an
  // unexpected throw outside the per-batch accounting. Either way the safe
  // move after a submit was entered is to drop the armed confirmation: the
  // operator reopens a fresh one, and no stale key list can be replayed.
  // (A plain double-click never reaches here — the pending guard above
  // returns first.)
  if (!accounting) {
    invalidateDeleteConfirmation()
    return
  }
  // A submission was attempted (possibly several batches): the armed
  // confirmation is stale from here on, whatever each batch's outcome was.
  // In particular a thrown/lost response must never leave the original key
  // list armed for a retry — objects recreated under those keys after a
  // completed-but-unseen delete would be destroyed by the replay.
  invalidateDeleteConfirmation()
  const allConfirmed = accounting.confirmed.length === keys.length
  if (accounting.confirmed.length) {
    // a capped folder delete leaves objects behind, so the folder row stays
    removeLocal(accounting.confirmed, allConfirmed && !req.capped ? folder : undefined)
    statsChangedAt.value = Date.now()
  }
  if (allConfirmed) {
    toasts.ok(
      plural('r2Objects.objectDeleted', keys.length, {
        key: keys[0] ?? '',
      })
    )
    return
  }
  const summary = r2DeleteAccountingSummary(accounting, t, locale.value)
  if (r2DeleteNeedsRecovery(accounting)) {
    storeDeleteRecovery({
      cell,
      bucket: bucket.value,
      folder,
      total: keys.length,
      confirmed: accounting.confirmed.length,
      unknown: accounting.unknown.length,
      pending: accounting.pending.length,
      failed: accounting.failed.length,
      rejected: accounting.rejected.length,
      notSubmitted: accounting.notSubmitted.length,
      pendingOpId: accounting.pendingOp?.id,
      unknownOpId: accounting.unknownOpId,
      summary,
    })
  }
  if (accounting.unknown.length) {
    // The batch may have been accepted (e.g. its 202 was lost on the way
    // back): say exactly that — never that the objects survived.
    toasts.err(
      accounting.errorMessage
        ? t('r2Objects.deleteResult.unknownWithError', {
            summary,
            error: accounting.errorMessage,
          })
        : t('r2Objects.deleteResult.unknown', { summary })
    )
    await load()
    return
  }
  if (accounting.pending.length) {
    toasts.ok(
      keys.length === 1 && !accounting.confirmed.length
        ? t('r2Objects.deletePendingOne')
        : t('r2Objects.deleteResult.pending', { summary })
    )
    if (accounting.pendingOp)
      followPendingOp(accounting.pendingOp, cell, {
        terminal: (op) => {
          if (deleteRecovery.value?.pendingOpId === op.id) clearDeleteRecovery()
        },
      })
    return
  }
  if (accounting.failed.length) {
    toasts.err(t('r2Objects.deleteResult.failed', { summary }))
    await load()
    return
  }
  toasts.err(
    accounting.errorMessage
      ? t('r2Objects.deleteResult.rejectedWithError', {
          summary,
          error: accounting.errorMessage,
        })
      : t('r2Objects.deleteResult.rejected', { summary })
  )
  await load()
}
const deleteTitle = computed(() => {
  const req = confirmDelete.value
  if (!req) return ''
  if (req.folder)
    return t('r2Objects.deleteFolderTitle', {
      folder: r2RelativeName(req.folder, prefixPath.value),
    })
  return plural(
    { one: 'r2Objects.deleteObjectTitle', other: 'r2Objects.deleteObjectsTitle' },
    req.keys.length
  )
})
/** The destructive action is named on the button, not a bare "Delete":
 *  a folder delete wipes every key under the prefix. Single-object deletes
 *  stay one-click lightweight. */
const deleteButtonLabel = computed(() =>
  confirmDelete.value?.folder ? t('r2Objects.deleteFolderButton') : t('common.delete')
)
const folderTypedReady = computed(() => {
  const req = confirmDelete.value
  return !req?.folder || r2FolderDeleteConfirmed(req.folder, folderDeleteTyped.value)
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
  if (key === 'view') openObjectViewer(row.key)
  else if (key === 'download') void downloadKey(row)
  else if (key === 'copy') void copy(row.key)
  else if (key === 'copy-public' && publicDomains.value[0])
    void copy(publicR2ObjectUrl(publicDomains.value[0], row.key))
  else if (key === 'delete') openDeleteRequest({ keys: [row.key] })
}

/* ---------- bucket-level public access + lifecycle ---------- */
const publicAccessOpen = ref(false)
const confirmBucketDelete = ref(false)
const bucketIsRemote = computed(() => !!bucketInfo.value?.backend)
const bucketDeleteLabel = computed(() =>
  bucketIsRemote.value ? t('r2Objects.detachBucket') : t('r2Objects.deleteBucket')
)
function syncBucketInfo(updated: R2BucketInfo) {
  bucketInfo.value = { ...updated }
}
const purges = usePendingPurges('r2')
function openBucketDelete() {
  confirmBucketDelete.value = true
}
async function submitBucketDelete() {
  const remote = bucketIsRemote.value
  const done = await bucketAction.run(() => apiDeleteR2(activeCell.value, bucket.value), {
    success: (result) =>
      remote ? t('r2.detachRequested') : result?.opId ? t('r2.deleteStarted') : t('r2.bucketDeleted'),
  })
  if (done !== undefined) {
    confirmBucketDelete.value = false
    if (!remote && done?.opId) purges.mark(bucket.value)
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
          v-if="features.on('r2PublicAccess')"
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

    <section v-if="deleteRecovery" class="card del-recovery" role="alert">
      <p class="del-recovery-title"
        ><strong>{{ t('r2Objects.deleteRecovery.title') }}</strong>
        {{ t('r2Objects.deleteRecovery.summaryLine', { summary: deleteRecovery.summary }) }}</p
      >
      <p class="muted del-recovery-text">{{ t('r2Objects.deleteRecovery.body') }}</p>
      <div class="dlg-acts del-recovery-acts">
        <UiButton
          v-if="deleteRecovery.pendingOpId || deleteRecovery.unknownOpId"
          variant="secondary"
          :loading="checkingRecoveryOp"
          :disabled="checkingRecoveryOp || reconcilingDelete"
          @click="checkDeleteRecoveryOp"
          >{{ t('r2Objects.deleteRecovery.checkOp') }}</UiButton
        >
        <UiButton
          variant="primary"
          :loading="reconcilingDelete"
          :disabled="reconcilingDelete || checkingRecoveryOp"
          @click="reconcileDeleteRecovery"
          >{{
            deleteRecovery.folder
              ? t('r2Objects.deleteRecovery.relistFolder')
              : t('r2Objects.deleteRecovery.refreshListing')
          }}</UiButton
        >
      </div>
    </section>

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
        <UiButton variant="secondary" @click="applySearch">{{
          t('common.search')
        }}</UiButton>
        <span class="muted" style="font-size: 12px">{{ t('r2Objects.searchHint') }}</span>
        <div style="flex: 1"></div>
        <UiButton
          v-if="selected.length"
          variant="secondary"
          size="sm"
          style="color: var(--err)"
          :disabled="!!deleteRecovery"
          @click="openDeleteRequest({ keys: [...selected] })"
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
              v-if="
                cellResolving || (listState === 'pending' && !objects.length && !folders.length)
              "
              :cols="6"
              :rows="3"
              :label="t('r2Objects.listingObjects')"
            />
            <tr v-else-if="listState === 'error'"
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
                ><NuxtLink
                  class="row-link"
                  :to="objectViewerLocation(o.key)"
                  :title="o.key"
                  @click="onObjectViewerClick($event, o.key)"
                  ><UiIcon name="file" :size="14" />{{ r2RelativeName(o.key, prefixPath) }}</NuxtLink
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
                  :title="formatDate(o.uploaded)"
                  >{{ relativeAge(o.uploaded) }}</time
                ><span v-else>—</span></td
              >
              <td
                ><div class="tbl-acts">
                  <UiButton
                    variant="secondary"
                    size="sm"
                    :aria-label="t('r2Objects.deleteObjectAria', { key: o.key })"
                    :disabled="!!deleteRecovery"
                    @click="openDeleteRequest({ keys: [o.key] })"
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
        <p v-else class="dlg-hint" style="margin: 0">
          <I18nText keypath="r2Objects.upload.multi">
            <template #prefix><span class="mono">/{{ prefixPath }}</span></template>
          </I18nText>
        </p>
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
            ><dd>{{ formatDate(viewing.meta.uploaded) }}</dd></template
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
        <p v-if="confirmDelete.counting" class="muted" style="font-size: 13px; margin: 0">
          <I18nText keypath="r2Objects.delete.counting">
            <template #folder
              ><span class="mono">{{ confirmDelete.folder }}</span></template
            >
          </I18nText>
        </p>
        <p
          v-else-if="confirmDelete.error"
          role="alert"
          style="font-size: 13px; margin: 0; color: var(--err)"
          >{{ confirmDelete.error }}</p
        >
        <template v-else-if="confirmDelete.folder">
          <p class="muted" style="font-size: 13px; margin: 0">
            <I18nText
              v-if="deleteFolderKeypath === 'r2Objects.delete.folderFirstOne'" keypath="r2Objects.delete.folderFirstOne"
              :params="{ count: formatNumber(confirmDelete.keys.length) }"
            >
              <template #folder
                ><span class="mono" style="word-break: break-all">{{
                  confirmDelete.folder
                }}</span></template
              >
            </I18nText>
            <I18nText
              v-else-if="deleteFolderKeypath === 'r2Objects.delete.folderFirstMany'" keypath="r2Objects.delete.folderFirstMany"
              :params="{ count: formatNumber(confirmDelete.keys.length) }"
            >
              <template #folder
                ><span class="mono" style="word-break: break-all">{{
                  confirmDelete.folder
                }}</span></template
              >
            </I18nText>
            <I18nText
              v-else-if="deleteFolderKeypath === 'r2Objects.delete.folderCountOne'" keypath="r2Objects.delete.folderCountOne"
              :params="{ count: formatNumber(confirmDelete.keys.length) }"
            >
              <template #folder
                ><span class="mono" style="word-break: break-all">{{
                  confirmDelete.folder
                }}</span></template
              >
            </I18nText>
            <I18nText
              v-else-if="deleteFolderKeypath === 'r2Objects.delete.folderCountMany'" keypath="r2Objects.delete.folderCountMany"
              :params="{ count: formatNumber(confirmDelete.keys.length) }"
            >
              <template #folder
                ><span class="mono" style="word-break: break-all">{{
                  confirmDelete.folder
                }}</span></template
              >
            </I18nText>
            <I18nText
              v-else keypath="r2Objects.delete.folderNone"
              :params="{ count: formatNumber(confirmDelete.keys.length) }"
            >
              <template #folder
                ><span class="mono" style="word-break: break-all">{{
                  confirmDelete.folder
                }}</span></template
              >
            </I18nText>
          </p>
          <p v-if="confirmDelete.capped" class="dlg-hint" style="margin: 0">{{
            t('r2Objects.delete.folderCappedHint')
          }}</p>
          <p v-if="confirmDelete.keys.length" class="dlg-hint" style="margin: 0">{{
            t('r2Objects.delete.permanentHint')
          }}</p>
          <label v-if="confirmDelete.keys.length">
            <I18nText keypath="r2Objects.delete.typeFolder">
              <template #folder
                ><span class="mono">{{ confirmDelete.folder }}</span></template
              >
            </I18nText>
            <input
              v-model="folderDeleteTyped"
              class="inp mono"
              autocomplete="off"
              spellcheck="false"
              :aria-label="t('r2Objects.delete.folderPrefixAria')"
              @keydown.enter="submitDelete"
            />
          </label>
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
        <p
          v-if="!confirmDelete.folder && confirmDelete.keys.length"
          class="dlg-hint"
          style="margin: 0"
        >{{
          plural(
            {
              one: 'r2Objects.delete.permanentHintOne',
              other: 'r2Objects.delete.permanentHint',
            },
            confirmDelete.keys.length
          )
        }}</p>
        <div class="dlg-acts">
          <UiButton variant="secondary" @click="closeDelete">{{ t('common.cancel') }}</UiButton>
          <UiButton
            variant="danger"
            :disabled="
              deleteAction.pending.value ||
              !!confirmDelete.counting ||
              !confirmDelete.keys.length ||
              !folderTypedReady
            "
            :loading="deleteAction.pending.value"
            @click="submitDelete"
            >{{ deleteButtonLabel }}</UiButton
          >
        </div>
      </div>
    </UiDialog>

    <R2PublicAccessDialog
      v-if="publicAccessOpen && bucketInfo && features.on('r2PublicAccess')"
      :cell="activeCell"
      :bucket="bucketInfo"
      @close="publicAccessOpen = false"
      @updated="syncBucketInfo"
    />

    <!-- bucket delete confirm -->
    <ConfirmDeleteDialog
      :open="confirmBucketDelete"
      :name="bucket"
      :title="t(bucketIsRemote ? 'r2.detachTitle' : 'r2.deleteTitle', { name: bucket })"
      :body="bucketIsRemote ? t('r2.detachBody') : t('r2Objects.deleteBucketBody')"
      :confirm-label="bucketDeleteLabel"
      :pending="bucketAction.pending.value"
      :error="bucketAction.error.value"
      :input-aria-label="t('r2Objects.bucketNameAria')"
      width="420px"
      @close="confirmBucketDelete = false"
      @confirm="submitBucketDelete"
    />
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
.del-recovery {
  display: grid;
  gap: 8px;
  padding: 14px;
  border-color: var(--err);
}
.del-recovery-title {
  margin: 0;
  font-size: 13px;
}
.del-recovery-text {
  margin: 0;
  font-size: 12.5px;
}
.del-recovery-acts {
  margin-top: 2px;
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
