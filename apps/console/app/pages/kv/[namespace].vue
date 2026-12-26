<script setup lang="ts">
import { formatDate } from '~/utils/format'
import I18nText from '~/components/I18nText.vue'
import ConfirmDeleteDialog from '~/components/ConfirmDeleteDialog.vue'
import { usePendingPurges } from '~/composables/usePendingPurges'
import { useI18n } from '~/composables/useI18n'
import { useCopy } from '~/composables/useCopy'
import { useDirtyGuard } from '~/composables/useDirtyGuard'
import { paramText, queryText } from '~/utils/routeParam'
import { statusLabel } from '~/utils/statusLabel'
/** Real KV namespace detail: keys are listed/read/written/deleted through
 *  cell ops (KV_LIST/KV_GET/KV_PUT/KV_DELETE/KV_BULK_*). Ops execute on the
 *  cell — an op that is still PENDING after the wait was submitted and will
 *  run when a cell picks it up, so the page says "still running", not
 *  "failed". */
definePageMeta({
  nav: 'KV',
  crumbs: (r) => [{ label: 'storage', to: '/storage' }, { label: 'kv', to: '/kv' }, { label: paramText(r.params.namespace), dynamic: true }],
})
const { t, plural } = useI18n()
const route = useRoute()
const router = useRouter()
const nsId = computed(() => String((route.params as { namespace?: string }).namespace))
const { activeCell } = useCellSelection()
const toasts = useToasts()
const { copy } = useCopy()
/* one runner per operation kind: useAction drops a run while its own
 * previous run is pending, so a shared runner silently swallowed e.g. a
 * second delete while a write was in flight */
const writeAction = useAction()
const deleteAction = useAction()
const bulkAction = useAction()
const nsDeleteAction = useAction()

/* resolve the namespace row from the cell list */
const ns = ref<KvNamespaceInfo | null>(null)
const nsState = ref<'pending' | 'ready' | 'notfound' | 'error'>('pending')
const nsError = ref('')
let namespaceSeq = 0
async function resolveNs() {
  const request = ++namespaceSeq
  ns.value = null
  nsState.value = 'pending'
  nsError.value = ''
  if (!activeCell.value) return
  try {
    const data = await consoleApi<{ namespaces: KvNamespaceInfo[] }>(
      `/api/v1/cells/${encodeURIComponent(activeCell.value)}/kv/namespaces`
    )
    if (request !== namespaceSeq) return
    ns.value = data.namespaces.find((n) => n.namespaceId === nsId.value) ?? null
    nsState.value = ns.value ? 'ready' : 'notfound'
  } catch (error) {
    if (request !== namespaceSeq) return
    nsState.value = 'error'
    nsError.value = error instanceof Error ? error.message : String(error)
  }
}
watch([activeCell, nsId], () => void resolveNs(), { immediate: true })
const createdAt = computed(() => {
  const at = ns.value?.createdAt ? new Date(ns.value.createdAt) : null
  return at && !Number.isNaN(at.getTime()) ? formatDate(at) : null
})

/* op runner: submit + poll, surface the real terminal state */
interface OpResult {
  status: string
  result?: unknown
  error?: string | null
}
function opsPath() {
  return `/api/v1/cells/${encodeURIComponent(activeCell.value)}/kv/namespaces/${encodeURIComponent(nsId.value)}/ops`
}
async function submitOp(kind: string, payload: Record<string, unknown>): Promise<OpResult> {
  const cell = activeCell.value
  const submitted = await consoleApi<{ opId: string }>(opsPath(), { method: 'POST', body: { kind, payload } })
  return waitForOp(cell, submitted.opId, 12_000)
}
function stillRunning(label: string) {
  return t('kvDetail.opStillRunning', { label })
}
/** Toast the non-DONE outcomes. `undefined` means the op was never
 *  submitted (or the submit threw and useAction already toasted it), so
 *  there is nothing more to say. */
function reportOp(op: OpResult | undefined, label: string, opts: { inlineErrors?: boolean } = {}) {
  if (!op) return op
  if (op.status === 'PENDING') toasts.ok(stillRunning(label))
  else if (op.status !== 'DONE' && !opts.inlineErrors)
    toasts.err(
      t('kvDetail.opFailed', {
        label,
        status: op.status.toLowerCase(),
        error: op.error ?? t('kvDetail.noCellDetail'),
      })
    )
  if (opsOpen.value) void loadOps()
  return op
}
async function runOp(
  action: ReturnType<typeof useAction>,
  label: string,
  kind: string,
  payload: Record<string, unknown>,
  opts: { inlineErrors?: boolean } = {}
) {
  return reportOp(await action.run(() => submitOp(kind, payload), { silent: true }), label, opts)
}

/* key listing with prefix filter */
interface KvKey {
  name: string
  metadata?: unknown
  expiration?: number | null
}
const prefix = ref('')
const keys = ref<KvKey[]>([])
const listState = ref<'idle' | 'pending' | 'stalled' | 'error'>('pending')
const listNote = ref('')
const loadingMore = ref(false)
const nextCursor = ref<string | null>(null)
const appliedPrefix = ref('')
let listSeq = 0
async function loadKeys(more = false) {
  if (!ns.value) return
  const cursor = more ? nextCursor.value : null
  if (!more) {
    keys.value = []
    selected.value = []
    nextCursor.value = null
    appliedPrefix.value = prefix.value
  }
  const seq = ++listSeq
  listState.value = 'pending'
  loadingMore.value = more
  let op: OpResult
  try {
    op = await submitOp('KV_LIST', { prefix: appliedPrefix.value || undefined, cursor: cursor ?? undefined, limit: 200 })
  } catch (error) {
    if (seq !== listSeq) return
    listState.value = 'error'
    listNote.value = error instanceof Error ? error.message : t('kvDetail.listingFailed')
    return
  }
  if (seq !== listSeq) return
  if (op.status === 'PENDING') {
    listState.value = 'stalled'
    listNote.value = t('kvDetail.listingStalled')
    return
  }
  if (op.status !== 'DONE') {
    listState.value = 'error'
    listNote.value = op.error ?? t('kvDetail.listingStatus', { status: op.status.toLowerCase() })
    return
  }
  const result = op.result as { keys?: KvKey[]; complete?: boolean; cursor?: string | null }
  keys.value = [...new Map([...keys.value, ...(result?.keys ?? [])].map((key) => [key.name, key])).values()]
  nextCursor.value = !result?.complete && result?.cursor !== cursor ? result?.cursor ?? null : null
  listState.value = 'idle'
  listNote.value = ''
}
function retryList() {
  void loadKeys(loadingMore.value && keys.value.length > 0)
}
watch([activeCell, ns], () => {
  listSeq++
  keys.value = []
  selected.value = []
  nextCursor.value = null
  listState.value = 'pending'
  if (ns.value) void loadKeys()
})
/** Put/edit result applied in place, so loaded pages and selection survive.
 *  A new key is only inserted when it falls inside the loaded, filtered range. */
function upsertLocally(entry: KvKey) {
  const at = keys.value.findIndex((k) => k.name === entry.name)
  if (at >= 0) {
    keys.value = keys.value.map((k, i) => (i === at ? entry : k))
    return
  }
  if (!entry.name.startsWith(appliedPrefix.value)) return
  const last = keys.value.at(-1)
  if (nextCursor.value && last && entry.name > last.name) return
  const next = [...keys.value]
  const pos = next.findIndex((k) => k.name > entry.name)
  next.splice(pos < 0 ? next.length : pos, 0, entry)
  keys.value = next
}
function removeLocally(names: Iterable<string>) {
  const gone = new Set(names)
  keys.value = keys.value.filter((k) => !gone.has(k.name))
  selected.value = selected.value.filter((k) => !gone.has(k))
}
function formatMetadata(value: unknown) {
  return value === undefined || value === null ? null : JSON.stringify(value)
}
function formatExpiration(seconds?: number | null) {
  return seconds ? formatDate(seconds * 1000) : '—'
}

/* selection + delete selected */
const selected = ref<string[]>([])
const allSelected = computed(() => keys.value.length > 0 && keys.value.every((k) => selected.value.includes(k.name)))
function toggleKey(name: string, on: boolean) {
  selected.value = on ? [...new Set([...selected.value, name])] : selected.value.filter((k) => k !== name)
}
function toggleAll(on: boolean) {
  selected.value = on ? keys.value.map((k) => k.name) : []
}
const confirmSelected = ref(false)
function keyCount(n: number, verb: 'written' | 'deleted') {
  return plural(`kvDetail.count.${verb}`, n)
}
const BULK_LIMIT = 1000
async function submitDeleteSelected() {
  const names = [...selected.value]
  if (!names.length) return
  /** keys of chunks the cell confirmed — removed even when a later chunk fails */
  const removed: string[] = []
  const op = reportOp(
    await bulkAction.run(
      async (): Promise<OpResult> => {
        let deleted = 0
        for (let i = 0; i < names.length; i += BULK_LIMIT) {
          const chunkKeys = names.slice(i, i + BULK_LIMIT)
          const chunk = await submitOp('KV_BULK_DELETE', { keys: chunkKeys })
          if (chunk.status !== 'DONE') return chunk
          removed.push(...chunkKeys)
          deleted += (chunk.result as { deleted?: number })?.deleted ?? 0
        }
        return { status: 'DONE', result: { deleted } }
      },
      { silent: true }
    ),
    t('kvDetail.op.delete')
  )
  removeLocally(removed)
  if (!op) return
  confirmSelected.value = false
  if (op.status === 'DONE') toasts.ok(keyCount((op.result as { deleted?: number }).deleted ?? names.length, 'deleted'))
}

/* key viewer: opens at once with a loading state, then fills in */
interface Viewing {
  key: string
  state: 'loading' | 'ready' | 'stalled' | 'error'
  error?: string
  /** UTF-8 text, or null when the value is not valid UTF-8 */
  text?: string | null
  /** why the value cannot be edited as text without changing its bytes */
  editBlocked?: string | null
  bytes?: Uint8Array
  base64?: string
  metadata?: unknown
  hasMetadata?: boolean
  expiresAtMs?: number
}
const viewing = ref<Viewing | null>(null)
const viewerKey = computed(() => queryText(route.query.key))
let viewSeq = 0
function base64ToBytes(value: string) {
  const raw = atob(value)
  const out = new Uint8Array(raw.length)
  for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i)
  return out
}
function bytesToBase64(bytes: Uint8Array) {
  let raw = ''
  for (let i = 0; i < bytes.length; i += 0x8000) raw += String.fromCharCode(...bytes.subarray(i, i + 0x8000))
  return btoa(raw)
}
async function viewKey(key: string) {
  const seq = ++viewSeq
  viewing.value = { key, state: 'loading' }
  let op: OpResult
  try {
    op = await submitOp('KV_GET', { key })
  } catch (error) {
    if (seq !== viewSeq) return
    viewing.value = { key, state: 'error', error: error instanceof Error ? error.message : String(error) }
    return
  }
  if (seq !== viewSeq) return
  if (opsOpen.value) void loadOps()
  if (op.status === 'PENDING') {
    viewing.value = { key, state: 'stalled' }
    return
  }
  if (op.status !== 'DONE') {
    viewing.value = { key, state: 'error', error: op.error ?? t('kvDetail.readStatus', { status: op.status.toLowerCase() }) }
    return
  }
  const result = op.result as { found?: boolean; value?: string; valueBase64?: string; metadata?: unknown; expiresAtMs?: number }
  if (result?.found === false) {
    closeViewer()
    toasts.err(t('kvDetail.keyNoLongerExists', { key }))
    removeLocally([key])
    return
  }
  let bytes: Uint8Array
  let text: string | null
  if (typeof result?.valueBase64 === 'string') {
    bytes = base64ToBytes(result.valueBase64)
    try {
      text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes)
    } catch {
      text = null
    }
  } else {
    text = result?.value ?? ''
    bytes = new TextEncoder().encode(text)
  }
  viewing.value = {
    key,
    state: 'ready',
    text,
    editBlocked: editBlockReason(text, bytes),
    bytes,
    base64: result?.valueBase64 ?? bytesToBase64(bytes),
    metadata: result?.metadata,
    hasMetadata: result?.metadata !== undefined,
    expiresAtMs: result?.expiresAtMs,
  }
}
/** The editor textarea normalizes CRLF to LF, so only values whose text
 *  re-encodes to the exact same bytes (and has no CR) are editable. */
function editBlockReason(text: string | null, bytes: Uint8Array) {
  if (text === null) return t('kvDetail.editBlocked.binary')
  if (text.includes('\r')) return t('kvDetail.editBlocked.crlf')
  const encoded = new TextEncoder().encode(text)
  if (encoded.length !== bytes.length || encoded.some((b, i) => b !== bytes[i]))
    return t('kvDetail.editBlocked.roundTrip')
  return null
}
function viewerLocation(key: string) {
  return { path: route.path, query: { ...route.query, key } }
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
function onKeyLinkClick(event: MouseEvent, key: string) {
  if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey)
    return
  // Start immediately; the link still updates the URL for reload and sharing,
  // and the route watcher skips the duplicate request.
  void viewKey(key)
}
/** valid JSON objects/arrays render pretty-printed; copy keeps the raw text */
const prettyJson = computed(() => {
  const text = viewing.value?.text
  if (!text || !/^\s*[[{]/.test(text)) return null
  try {
    return JSON.stringify(JSON.parse(text), null, 2)
  } catch {
    return null
  }
})
async function copyText(text: string, base64 = false) {
  await copy(text, {
    success: t(base64 ? 'kvDetail.base64Copied' : 'kvDetail.valueCopied'),
  })
}
function downloadValue() {
  const v = viewing.value
  if (!v?.bytes) return
  const link = document.createElement('a')
  link.href = URL.createObjectURL(new Blob([new Uint8Array(v.bytes)], { type: 'application/octet-stream' }))
  link.download = v.key.split('/').pop() || 'value'
  link.click()
  setTimeout(() => URL.revokeObjectURL(link.href), 1000)
}

/* add / edit key */
const editorOpen = ref(false)
function closeEditor() {
  if (!writeAction.pending.value) editorOpen.value = false
}
const editMode = ref<'add' | 'edit'>('add')
const addKey = ref('')
const addValue = ref('')
const ttl = ref('')
const expiresAt = ref('')
const metadata = ref('')
const editorError = ref('')
interface EditorSnapshot {
  key: string
  value: string
  ttl: string
  expiresAt: string
  metadata: string
}
const editorBaseline = ref<EditorSnapshot | null>(null)
function editorSnapshot(): EditorSnapshot {
  return {
    key: addKey.value,
    value: addValue.value,
    ttl: ttl.value,
    expiresAt: expiresAt.value,
    metadata: metadata.value,
  }
}
function captureEditorBaseline() {
  editorBaseline.value = editorSnapshot()
}
/** the edited key's expiration as loaded, and its minute-floored input form —
 *  sent verbatim when the user leaves "Expires at" untouched */
const origExpiresAtMs = ref<number | null>(null)
const origExpiresInput = ref('')
function toLocalInput(ms: number) {
  const d = new Date(ms)
  return new Date(ms - d.getTimezoneOffset() * 60_000).toISOString().slice(0, 16)
}
function openAdd() {
  editMode.value = 'add'
  addKey.value = ''
  addValue.value = ''
  ttl.value = ''
  expiresAt.value = ''
  origExpiresAtMs.value = null
  origExpiresInput.value = ''
  metadata.value = ''
  editorError.value = ''
  captureEditorBaseline()
  editorOpen.value = true
}
function openEdit() {
  const v = viewing.value
  if (!v || v.state !== 'ready' || v.text == null || v.editBlocked) return
  editMode.value = 'edit'
  addKey.value = v.key
  addValue.value = v.text ?? ''
  ttl.value = ''
  expiresAt.value = v.expiresAtMs ? toLocalInput(v.expiresAtMs) : ''
  origExpiresAtMs.value = v.expiresAtMs ?? null
  origExpiresInput.value = expiresAt.value
  metadata.value = v.hasMetadata ? JSON.stringify(v.metadata, null, 2) : ''
  editorError.value = ''
  captureEditorBaseline()
  closeViewer()
  editorOpen.value = true
}
const keyExists = computed(() => editMode.value === 'add' && keys.value.some((k) => k.name === addKey.value))
async function submitEditor() {
  editorError.value = ''
  const key = addKey.value
  if (!key.length) return
  let meta: unknown
  try {
    if (metadata.value.trim()) meta = JSON.parse(metadata.value)
  } catch {
    editorError.value = t('kvDetail.error.metadataJson')
    return
  }
  const payload: Record<string, unknown> = { key, value: addValue.value, metadata: meta }
  if (ttl.value && expiresAt.value) {
    editorError.value = t('kvDetail.error.ttlOrExpiration')
    return
  }
  if (ttl.value) {
    const seconds = Number(ttl.value)
    if (!Number.isInteger(seconds) || seconds < 60) {
      editorError.value = t('kvDetail.error.ttlRange')
      return
    }
    payload.expirationTtl = seconds
  }
  if (expiresAt.value && origExpiresAtMs.value && expiresAt.value === origExpiresInput.value) {
    payload.expiration = Math.floor(origExpiresAtMs.value / 1000)
  } else if (expiresAt.value) {
    const at = Math.floor(new Date(expiresAt.value).getTime() / 1000)
    if (!Number.isFinite(at) || at < Date.now() / 1000 + 60) {
      editorError.value = t('kvDetail.error.expirationFuture')
      return
    }
    payload.expiration = at
  }
  const op = await runOp(writeAction, t('kvDetail.op.write'), 'KV_PUT', payload, { inlineErrors: true })
  if (!op) return
  if (op.status === 'DONE') {
    toasts.ok(t('kvDetail.keyWritten', { key }))
    editorOpen.value = false
    const expiration =
      (payload.expiration as number | undefined) ??
      (payload.expirationTtl ? Math.floor(Date.now() / 1000) + (payload.expirationTtl as number) : null)
    upsertLocally({ name: key, metadata: meta, expiration })
  } else if (op.status === 'PENDING') editorOpen.value = false
  else editorError.value = op.error ?? t('kvDetail.writeStatus', { status: op.status.toLowerCase() })
}

/* bulk write / delete from JSON */
const bulkMode = ref<'write' | 'delete' | null>(null)
const bulkText = ref('')
const bulkError = ref('')
const bulkFile = ref<HTMLInputElement | null>(null)
const confirmBulkDelete = ref(false)
const bulkDeleteCount = ref(0)
/** The exact distinct keys previewed at arm time; the confirmed submit
 *  executes this snapshot, never a re-parse of possibly-changed text. */
const bulkDeleteKeys = ref<string[]>([])
/** True while a replacement file's text is being read; submit/preview stays
 *  off until the read settles so it cannot arm against the previous text. */
const bulkReading = ref(false)
/** Invalidates in-flight file reads on another selection, close or scope change. */
let bulkReadSeq = 0
function clearBulkConfirmation() {
  confirmBulkDelete.value = false
  bulkDeleteCount.value = 0
  bulkDeleteKeys.value = []
}
function cancelBulkRead() {
  bulkReadSeq++
  bulkReading.value = false
}
// Every content change, including a programmatic file replacement, invalidates
// a preview/confirmation that was armed against the previous text.
watch(bulkText, clearBulkConfirmation, { flush: 'sync' })
const kvEditorDirty = computed(() => {
  const baseline = editorBaseline.value
  if (!editorOpen.value || !baseline) return false
  const current = editorSnapshot()
  return (
    current.key !== baseline.key ||
    current.value !== baseline.value ||
    current.ttl !== baseline.ttl ||
    current.expiresAt !== baseline.expiresAt ||
    current.metadata !== baseline.metadata
  )
})
const kvBulkDirty = computed(() => bulkMode.value !== null && bulkText.value !== '')
useDirtyGuard(computed(() => kvEditorDirty.value || kvBulkDirty.value))
function closeBulk() {
  if (bulkAction.pending.value) return
  cancelBulkRead()
  bulkMode.value = null
  clearBulkConfirmation()
}
function openBulk(mode: 'write' | 'delete') {
  cancelBulkRead()
  bulkText.value = ''
  bulkError.value = ''
  clearBulkConfirmation()
  bulkMode.value = mode
}
function onBulkTextInput() {
  // Manual editing supersedes a pending replacement file read.
  cancelBulkRead()
  clearBulkConfirmation()
}
async function chooseBulkFile(event: Event) {
  const input = event.target as HTMLInputElement
  const file = input.files?.[0]
  input.value = ''
  if (!file) return
  const seq = ++bulkReadSeq
  // Disarm before the async read and hold submit/preview until it settles.
  clearBulkConfirmation()
  bulkReading.value = true
  bulkError.value = ''
  let text: string
  try {
    text = await file.text()
  } catch {
    if (seq !== bulkReadSeq) return
    bulkReading.value = false
    clearBulkConfirmation()
    bulkError.value = t('kvDetail.error.bulkFileRead')
    return
  }
  if (seq !== bulkReadSeq) return
  bulkReading.value = false
  bulkText.value = text
}
const BULK_WRITE_OPTIONS = new Set([
  'key',
  'value',
  'expiration',
  'expirationTtl',
  'expiration_ttl',
  'metadata',
])
function normalizeBulkWriteEntries(
  items: unknown[]
): { entries: Record<string, unknown>[] } | { error: string } {
  const entries: Record<string, unknown>[] = []
  for (const [index, item] of items.entries()) {
    if (item === null || typeof item !== 'object' || Array.isArray(item)) {
      return { error: t('kvDetail.error.bulkEntryObject', { index }) }
    }
    const raw = item as Record<string, unknown>
    for (const option of Object.keys(raw)) {
      // `base64: false` is a no-op (Cloudflare bulk files, CLI); drop it.
      if (option === 'base64') {
        if (raw.base64 === false) continue
        return { error: t('kvDetail.error.bulkBase64', { index }) }
      }
      if (!BULK_WRITE_OPTIONS.has(option)) {
        return { error: t('kvDetail.error.bulkEntryUnknown', { index, option }) }
      }
    }
    const entry: Record<string, unknown> = { ...raw }
    delete entry.base64
    if (Object.hasOwn(entry, 'expiration_ttl')) {
      if (Object.hasOwn(entry, 'expirationTtl')) {
        return { error: t('kvDetail.error.bulkEntryAliasConflict', { index }) }
      }
      entry.expirationTtl = entry.expiration_ttl
      delete entry.expiration_ttl
    }
    if (entry.expiration !== undefined && entry.expirationTtl !== undefined) {
      return { error: t('kvDetail.error.bulkEntryTtlConflict', { index }) }
    }
    if (entry.expirationTtl !== undefined) {
      const ttl = entry.expirationTtl
      if (typeof ttl !== 'number' || !Number.isSafeInteger(ttl) || ttl < 60) {
        return { error: t('kvDetail.error.bulkEntryTtl', { index }) }
      }
    }
    if (entry.expiration !== undefined) {
      const expiration = entry.expiration
      if (
        typeof expiration !== 'number' ||
        !Number.isSafeInteger(expiration) ||
        expiration <= 0 ||
        expiration < Math.ceil((Date.now() + 60_000) / 1000)
      ) {
        return { error: t('kvDetail.error.bulkEntryExpiration', { index }) }
      }
    }
    entries.push(entry)
  }
  return { entries }
}
async function submitBulk() {
  if (bulkReading.value) return
  bulkError.value = ''
  let items: unknown
  try {
    items = JSON.parse(bulkText.value)
  } catch {
    bulkError.value = t('kvDetail.error.bulkJson')
    return
  }
  if (!Array.isArray(items) || !items.length) {
    bulkError.value = t('kvDetail.error.bulkNonempty')
    return
  }
  if (items.length > BULK_LIMIT) {
    bulkError.value = t('kvDetail.error.bulkLimit', { count: BULK_LIMIT })
    return
  }
  const write = bulkMode.value === 'write'
  let writeEntries: Record<string, unknown>[] = []
  if (write) {
    const normalized = normalizeBulkWriteEntries(items)
    if ('error' in normalized) {
      bulkError.value = normalized.error
      return
    }
    writeEntries = normalized.entries
  }
  // Mirror the plane's KV key rules so the preview never promises deletions
  // the server would reject wholesale: non-empty strings, not "." or "..",
  // at most 512 UTF-8 bytes.
  const encoder = new TextEncoder()
  if (
    !write &&
    items.some(
      (item) =>
        typeof item !== 'string' ||
        item === '' ||
        item === '.' ||
        item === '..' ||
        encoder.encode(item).byteLength > 512
    )
  ) {
    bulkError.value = t('kvDetail.error.bulkKeyNames')
    return
  }
  if (!write && !confirmBulkDelete.value) {
    bulkDeleteKeys.value = [...new Set(items as string[])]
    bulkDeleteCount.value = bulkDeleteKeys.value.length
    confirmBulkDelete.value = true
    return
  }
  const deleteKeys = write ? null : [...bulkDeleteKeys.value]
  const op = await runOp(bulkAction, write ? t('kvDetail.op.write') : t('kvDetail.op.delete'), write ? 'KV_BULK_PUT' : 'KV_BULK_DELETE', write ? { entries: writeEntries } : { keys: deleteKeys }, { inlineErrors: true })
  if (!op) return
  if (op.status === 'DONE') {
    const result = op.result as { stored?: number; deleted?: number }
    toasts.ok(write ? keyCount(result.stored ?? items.length, 'written') : keyCount(result.deleted ?? 0, 'deleted'))
    cancelBulkRead()
    bulkMode.value = null
    bulkText.value = ''
    clearBulkConfirmation()
    if (write) await loadKeys()
    else removeLocally(deleteKeys ?? [])
  } else if (op.status === 'PENDING') {
    cancelBulkRead()
    bulkMode.value = null
    clearBulkConfirmation()
  }
  else bulkError.value = op.error ?? t('kvDetail.batchStatus', { status: op.status.toLowerCase() })
}

/* delete one key (confirmed) — removed locally so loaded pages stay put */
const confirmKey = ref<string | null>(null)
async function submitDeleteKey() {
  const key = confirmKey.value
  if (!key) return
  const op = await runOp(deleteAction, t('kvDetail.op.delete'), 'KV_DELETE', { key })
  if (!op) return
  confirmKey.value = null
  if (op.status === 'DONE') {
    toasts.ok(t('kvDetail.keyDeleted', { key }))
    removeLocally([key])
  }
}

/* namespace */
async function copyId() {
  if (!ns.value) return
  await copy(ns.value.namespaceId, { success: t('kvDetail.namespaceIdCopied') })
}
const confirmNsDelete = ref(false)
const purges = usePendingPurges('kv')
async function submitNsDelete() {
  const done = await nsDeleteAction.run(() => apiDeleteKv(activeCell.value, nsId.value), {
    success: () => t('kv.deleteStarted'),
  })
  if (done !== undefined) {
    confirmNsDelete.value = false
    purges.mark(nsId.value)
    await router.push('/kv')
  }
}

/* recent operations */
interface RecentOp {
  id: string
  kind: string
  status: string
  error: string | null
  createdAt: string
}
const opsOpen = ref(false)
const recentOps = ref<RecentOp[]>([])
const opsState = ref<'idle' | 'pending' | 'error'>('idle')
const opsError = ref('')
let opsSeq = 0
async function loadOps() {
  if (!activeCell.value) return
  const seq = ++opsSeq
  opsState.value = 'pending'
  try {
    const data = await consoleApi<{ ops: RecentOp[] }>(opsPath())
    if (seq !== opsSeq) return
    recentOps.value = data.ops ?? []
    opsState.value = 'idle'
  } catch (error) {
    if (seq !== opsSeq) return
    opsState.value = 'error'
    opsError.value = error instanceof Error ? error.message : String(error)
  }
}
function toggleOps(event: Event) {
  opsOpen.value = (event.target as HTMLDetailsElement).open
  if (opsOpen.value) void loadOps()
}

/* dialogs bound to the previous namespace/cell must not act on the new one;
 * the viewer's ?key= watcher below also closes its dialog and query. */
watch([activeCell, nsId], () => {
  recentOps.value = []
  if (opsOpen.value) void loadOps()
  editorOpen.value = false
  cancelBulkRead()
  bulkMode.value = null
  clearBulkConfirmation()
  confirmKey.value = null
  confirmSelected.value = false
  confirmNsDelete.value = false
})
/* The open key lives in `?key=` so it can be shared and reloaded. */
watch(
  [activeCell, nsId, viewerKey],
  ([cell, namespace, key], previous) => {
    const hadCell = Boolean(previous?.[0])
    const contextChanged =
      Boolean(previous) && hadCell && (previous[0] !== cell || previous[1] !== namespace)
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
    void viewKey(key)
  },
  { immediate: true }
)
</script>

<template><div class="wrap pg-kv" style="display: flex; flex-direction: column; gap: 18px">
    <div v-if="nsState === 'notfound'" style="padding: 30px 0">
      <h1 style="font-size: 20px; margin: 0 0 8px">{{ t('kvDetail.notFoundTitle') }}</h1>
      <p class="muted" style="font-size: 13.5px">{{ t('kvDetail.notFoundBody', { name: nsId }) }}</p>
      <NuxtLink class="lnk" to="/kv" style="font-size: 13.5px">{{ t('kvDetail.back') }}</NuxtLink>
    </div>
    <template v-else>
    <div style="display: flex; align-items: flex-end; justify-content: space-between; gap: 16px; flex-wrap: wrap">
      <div style="min-width: 0">
        <div class="gl" style="margin-bottom: 6px; display: flex; gap: 8px; align-items: center"><ResourceBindingChip kind="kv" />{{ t('kvDetail.eyebrow') }}</div>
        <h1 style="margin: 0; font-size: 26px; font-weight: 600; letter-spacing: -0.03em; font-family: 'Geist Mono', monospace; overflow-wrap: anywhere">{{ ns?.title ?? nsId }}</h1>
        <p class="muted" style="margin: 6px 0 0; font-size: 13.5px; display: flex; gap: 10px; align-items: center; flex-wrap: wrap">
          <span class="mono">{{ nsId }}</span>
          <UiIconButton icon="copy" :label="t('kvDetail.copyId')" @click="copyId" />
          <span v-if="ns">{{ t('kvDetail.team') }} <span class="mono" style="color: var(--t2)">{{ ns.teamId }}</span></span>
          <span v-if="createdAt">{{ t('kvDetail.created', { at: createdAt }) }}</span>
        </p>
      </div>
      <div style="display: flex; gap: 8px; flex-wrap: wrap">
        <UiButton variant="danger" :disabled="!ns" @click="confirmNsDelete = true"><UiIcon name="trash" :size="13" />{{ t('kv.delete') }}</UiButton>
        <UiButton :disabled="!ns" @click="openBulk('write')">{{ t('kvDetail.bulkWrite') }}</UiButton>
        <UiButton :disabled="!ns" @click="openBulk('delete')">{{ t('kvDetail.bulkDelete') }}</UiButton>
        <UiButton variant="primary" :disabled="!ns" @click="openAdd"><UiIcon name="plus" />{{ t('kvDetail.addKey') }}</UiButton>
      </div>
    </div>

    <p v-if="ns?.sharedStorage === false" role="status">{{ t('kvDetail.legacy') }}</p>
    <section class="card" style="padding: 0">
      <div style="display: flex; gap: 10px; align-items: center; padding: 12px 14px; border-bottom: 1px solid var(--b1); flex-wrap: wrap">
        <div class="inp" style="flex: 1; max-width: 360px; display: flex; align-items: center; gap: 8px; padding: 0 10px">
          <UiIcon name="search" />
          <input v-model="prefix" type="search" :placeholder="t('kvDetail.filterPlaceholder')" :aria-label="t('kvDetail.filterAria')" style="background: none; border: none; outline: none; color: inherit; font: inherit; width: 100%; padding: 7px 0" @keydown.enter="loadKeys()" />
        </div>
        <div style="flex: 1"></div>
        <UiButton v-if="selected.length" size="sm" :disabled="bulkAction.pending.value" @click="confirmSelected = true"><UiIcon name="trash" :size="12" />{{ t('kvDetail.deleteSelected', { count: selected.length }) }}</UiButton>
        <UiButton variant="secondary" size="sm" :disabled="!ns" @click="loadKeys()"><UiIcon name="redo" :size="12" />{{ t('common.refresh') }}</UiButton>
      </div>
      <table class="tbl">
        <thead>
          <tr>
            <th style="width: 32px"><input type="checkbox" :aria-label="t('kvDetail.selectAllLoaded')" :checked="allSelected" :disabled="!keys.length" @change="toggleAll(($event.target as HTMLInputElement).checked)" /></th>
            <th>{{ t('kvDetail.table.key') }}</th><th>{{ t('kvDetail.table.metadata') }}</th><th>{{ t('kvDetail.table.expiration') }}</th><th style="width: 110px"></th>
          </tr>
        </thead>
        <tbody>
          <tr v-if="nsState === 'error'">
            <td colspan="5" style="padding: 16px; color: var(--err)">
              {{ t('kvDetail.namespaceLoadFailed', { error: nsError }) }}
              <UiButton variant="secondary" size="sm" style="margin-left: 10px" @click="resolveNs()">{{ t('common.retry') }}</UiButton>
            </td>
          </tr>
          <template v-else-if="!keys.length">
            <UiSkeletonRows v-if="listState === 'pending'" :cols="5" :rows="3" :label="t('kvDetail.listingKeys')" />
            <tr v-else-if="listState === 'error' || listState === 'stalled'">
              <td colspan="5" style="padding: 16px" :style="{ color: listState === 'error' ? 'var(--err)' : 'var(--t2)' }">
                {{ listNote }}
                <UiButton variant="secondary" size="sm" style="margin-left: 10px" @click="retryList">{{ t('common.retry') }}</UiButton>
              </td>
            </tr>
            <tr v-else-if="!nextCursor"><td colspan="5" class="muted" style="padding: 16px">{{ appliedPrefix ? t('kvDetail.noKeysPrefix', { prefix: appliedPrefix }) : t('kvDetail.noKeys') }}</td></tr>
          </template>
          <tr v-for="k in keys" :key="k.name">
            <td><input type="checkbox" :aria-label="t('kvDetail.selectKey', { key: k.name })" :checked="selected.includes(k.name)" @change="toggleKey(k.name, ($event.target as HTMLInputElement).checked)" /></td>
            <td class="kv-key-cell"><NuxtLink class="row-link" :to="viewerLocation(k.name)" @click="onKeyLinkClick($event, k.name)">{{ k.name }}</NuxtLink></td>
            <td><span v-if="formatMetadata(k.metadata)" class="mt" :title="formatMetadata(k.metadata)!">{{ formatMetadata(k.metadata) }}</span><span v-else class="dim">—</span></td>
            <td class="sm">{{ formatExpiration(k.expiration) }}</td>
            <td style="text-align: right">
              <UiButton variant="secondary" size="sm" :aria-label="t('kvDetail.deleteKeyAria', { key: k.name })" :disabled="deleteAction.pending.value" @click="confirmKey = k.name">{{ t('common.delete') }}</UiButton>
            </td>
          </tr>
        </tbody>
      </table>
      <div v-if="keys.length && (nextCursor || listState !== 'idle')" class="kv-list-foot">
        <span v-if="listState === 'error' || listState === 'stalled'" :style="{ color: listState === 'error' ? 'var(--err)' : 'var(--t2)' }">{{ listNote }}</span>
        <UiButton v-if="listState === 'error' || listState === 'stalled'" variant="secondary" size="sm" @click="retryList">{{ t('common.retry') }}</UiButton>
        <UiButton v-else-if="nextCursor" :disabled="listState === 'pending'" :aria-busy="listState === 'pending'" @click="loadKeys(true)">{{ t('kvDetail.loadMoreKeys') }}</UiButton>
        <span v-if="listState === 'pending'" class="muted">{{ t('common.loading') }}</span>
      </div>
    </section>

    <details class="card kv-ops" @toggle="toggleOps">
      <summary>{{ t('kvDetail.recentOperations') }}</summary>
      <div class="kv-ops-body">
        <div style="display: flex; justify-content: flex-end; margin-bottom: 8px">
          <UiButton variant="secondary" size="sm" :disabled="opsState === 'pending'" @click="loadOps()"><UiIcon name="redo" :size="12" />{{ t('common.refresh') }}</UiButton>
        </div>
        <p v-if="opsState === 'error'" style="color: var(--err); margin: 0">{{ opsError }}</p>
        <p v-else-if="opsState === 'pending' && !recentOps.length" class="muted" style="margin: 0">{{ t('common.loading') }}</p>
        <p v-else-if="!recentOps.length" class="muted" style="margin: 0">{{ t('kvDetail.noOperations') }}</p>
        <table v-else class="tbl">
          <thead><tr><th>{{ t('kvDetail.table.operation') }}</th><th>{{ t('common.status') }}</th><th>{{ t('kvDetail.table.submitted') }}</th><th>{{ t('kvDetail.table.error') }}</th></tr></thead>
          <tbody>
            <tr v-for="o in recentOps" :key="o.id">
              <td class="sm">{{ statusLabel('operationKind', o.kind).label }}</td>
              <td>
                <UiBadge :tone="statusLabel('operation', o.status).tone" dot>{{
                  statusLabel('operation', o.status).label
                }}</UiBadge>
              </td>
              <td class="sm">{{ formatDate(o.createdAt) }}</td>
              <td class="sm" style="overflow-wrap: anywhere">{{ o.error ?? '—' }}</td>
            </tr>
          </tbody>
        </table>
      </div>
    </details>

    <!-- key viewer -->
    <UiDialog :open="viewing" :label="viewing ? t('kvDetail.viewerLabel', { key: viewing.key }) : undefined" width="560px" @close="closeViewer">
      <template #title><span class="mono kv-key-title">{{ viewing?.key }}</span></template>
      <div v-if="viewing" class="dlg-body">
        <p v-if="viewing.state === 'loading'" class="muted" role="status" style="margin: 0">{{ t('kvDetail.viewer.reading') }}</p>
        <p v-else-if="viewing.state === 'stalled'" role="status" style="margin: 0; color: var(--t2)">{{ t('kvDetail.viewer.stalled') }}</p>
        <p v-else-if="viewing.state === 'error'" style="margin: 0; color: var(--err)">{{ viewing.error }}</p>
        <template v-else>
          <p v-if="viewing.text !== null && viewing.editBlocked" class="dlg-hint" role="note" style="margin: 0; color: var(--warn)">{{ viewing.editBlocked }}</p>
          <p v-if="viewing.text === null" class="dlg-hint" style="margin: 0">
            <I18nText keypath="kvDetail.viewer.binary">
              <template #size
                ><UiNum :value="viewing.bytes?.length" kind="bytes"
              /></template>
            </I18nText>
          </p>
          <template v-else>
            <p v-if="prettyJson" class="dlg-hint" style="margin: 0">{{ t('kvDetail.viewer.jsonFormatted') }}</p>
            <pre class="dlg-pre mono" :aria-label="t('kvDetail.viewer.valueAria')">{{ prettyJson ?? viewing.text }}</pre>
          </template>
          <dl class="dlg-meta">
            <dt>{{ t('kvDetail.viewer.size') }}</dt><dd><UiNum :value="viewing.bytes?.length" kind="bytes" /></dd>
            <dt>{{ t('kvDetail.viewer.expires') }}</dt><dd>{{ viewing.expiresAtMs ? formatDate(viewing.expiresAtMs) : t('kvDetail.viewer.never') }}</dd>
            <template v-if="viewing.hasMetadata"><dt>{{ t('kvDetail.viewer.metadata') }}</dt><dd><pre class="mono" style="margin: 0; white-space: pre-wrap">{{ JSON.stringify(viewing.metadata, null, 2) }}</pre></dd></template>
          </dl>
        </template>
        <div class="dlg-acts" style="flex-wrap: wrap">
          <UiButton v-if="viewing.state === 'stalled' || viewing.state === 'error'" variant="secondary" @click="viewKey(viewing.key)">{{ t('common.retry') }}</UiButton>
          <template v-if="viewing.state === 'ready'">
            <UiButton v-if="viewing.text !== null" variant="secondary" @click="copyText(viewing.text!)"><UiIcon name="copy" :size="13" />{{ t('kvDetail.viewer.copyValue') }}</UiButton>
            <template v-else>
              <UiButton variant="secondary" @click="copyText(viewing.base64!, true)"><UiIcon name="copy" :size="13" />{{ t('kvDetail.viewer.copyBase64') }}</UiButton>
              <UiButton variant="secondary" @click="downloadValue"><UiIcon name="download" :size="13" />{{ t('common.download') }}</UiButton>
            </template>
            <UiButton v-if="viewing.text !== null" variant="secondary" :disabled="!!viewing.editBlocked" :title="viewing.editBlocked ?? undefined" @click="openEdit">{{ t('common.edit') }}</UiButton>
          </template>
          <UiButton variant="secondary" @click="closeViewer">{{ t('common.close') }}</UiButton>
        </div>
      </div>
    </UiDialog>

    <UiDialog :open="bulkMode" :label="bulkMode === 'write' ? t('kvDetail.bulk.writeTitle') : t('kvDetail.bulk.deleteTitle')" width="520px" :static="bulkAction.pending.value" @close="closeBulk">
      <template #title>{{ bulkMode === 'write' ? t('kvDetail.bulk.writeTitle') : t('kvDetail.bulk.deleteTitle') }}</template>
      <form class="dlg-body" @submit.prevent="submitBulk">
        <label>{{ bulkMode === 'write' ? t('kvDetail.bulk.entriesJson') : t('kvDetail.bulk.keysToDeleteJson') }}
          <textarea v-model="bulkText" class="inp mono" rows="8" required :disabled="bulkReading" :placeholder="bulkMode === 'write' ? '[{&quot;key&quot;:&quot;name&quot;,&quot;value&quot;:&quot;text&quot;}]' : '[&quot;name&quot;]'" @input="onBulkTextInput" />
        </label>
        <div style="display: flex; gap: 8px; align-items: center">
          <input ref="bulkFile" type="file" accept=".json,application/json" hidden @change="chooseBulkFile" />
          <UiButton variant="secondary" type="button" size="sm" :disabled="bulkAction.pending.value" @click="bulkFile?.click()">{{ t('kvDetail.bulk.loadFile') }}</UiButton>
          <span class="dlg-hint">{{ t('kvDetail.bulk.limit', { count: BULK_LIMIT }) }}</span>
        </div>
        <p v-if="bulkError" style="color: var(--err); font-size: 12.5px; margin: 0">{{ bulkError }}</p>
        <div
          v-if="confirmBulkDelete && bulkMode === 'delete'"
          role="alertdialog"
          :aria-label="t('kvDetail.bulk.confirmLabel')"
          style="font-size: 12.5px"
        >
          {{ plural('kvDetail.bulk.confirm', bulkDeleteCount) }}
        </div>
        <div class="dlg-acts">
          <template v-if="confirmBulkDelete && bulkMode === 'delete'">
            <UiButton variant="secondary" type="button" :disabled="bulkAction.pending.value" @click="confirmBulkDelete = false">{{ t('common.back') }}</UiButton>
            <UiButton type="submit" variant="danger" :disabled="bulkAction.pending.value || bulkReading">{{ t('kvDetail.bulk.confirmDelete') }}</UiButton>
          </template>
          <template v-else>
            <UiButton variant="secondary" type="button" :disabled="bulkAction.pending.value" @click="closeBulk">{{ t('common.cancel') }}</UiButton>
            <UiButton type="submit" variant="primary" :disabled="bulkAction.pending.value || bulkReading">{{ bulkMode === 'write' ? t('kvDetail.bulk.writeTitle') : t('kvDetail.bulk.deleteTitle') }}</UiButton>
          </template>
        </div>
      </form>
    </UiDialog>

    <!-- add / edit key dialog -->
    <UiDialog :open="editorOpen" :label="editMode === 'edit' ? t('kvDetail.editor.editTitle') : t('kvDetail.editor.addTitle')" width="480px" :static="writeAction.pending.value" @close="closeEditor">
      <template #title>{{ editMode === 'edit' ? t('kvDetail.editor.editTitle') : t('kvDetail.editor.addTitle') }}</template>
      <form class="dlg-body" @submit.prevent="submitEditor">
        <label>{{ t('kvDetail.editor.key') }} <input v-model="addKey" required :placeholder="t('kvDetail.editor.keyPlaceholder')" autofocus class="inp mono" :readonly="editMode === 'edit'" /></label>
        <p v-if="keyExists" class="dlg-hint" role="status" style="margin: 0; color: var(--warn, var(--t2))">{{ t('kvDetail.editor.existsWarning') }}</p>
        <p v-else-if="editMode === 'edit'" class="dlg-hint" style="margin: 0">{{ t('kvDetail.editor.replaceWarning') }}</p>
        <label>{{ t('kvDetail.editor.value') }} <textarea v-model="addValue" :placeholder="t('kvDetail.editor.valuePlaceholder')" rows="6" class="inp mono" /></label>
        <label>{{ t('kvDetail.editor.ttl') }} <input v-model="ttl" type="number" min="60" step="1" class="inp" :placeholder="t('kvDetail.editor.noExpiry')" @input="ttl && (expiresAt = '')"></label>
        <label>{{ t('kvDetail.editor.expiresAt') }} <input v-model="expiresAt" type="datetime-local" class="inp" :aria-label="t('kvDetail.editor.expiresAt')" @input="expiresAt && (ttl = '')"></label>
        <p class="dlg-hint" style="margin: -4px 0 0">{{ t('kvDetail.editor.expirationHint') }}</p>
        <label>{{ t('kvDetail.editor.metadataJson') }} <textarea v-model="metadata" class="inp mono" rows="2" placeholder='{"owner": "team-a"}' /></label>
        <p v-if="editorError" style="color: var(--err); font-size: 12.5px; margin: 0">{{ editorError }}</p>
        <div class="dlg-acts">
          <UiButton variant="secondary" type="button" :disabled="writeAction.pending.value" @click="closeEditor">{{ t('common.cancel') }}</UiButton>
          <UiButton variant="primary" type="submit" :disabled="writeAction.pending.value">{{ t('kvDetail.editor.writeKey') }}</UiButton>
        </div>
      </form>
    </UiDialog>

    <!-- delete key confirm -->
    <UiDialog :open="confirmKey" :label="t('kvDetail.deleteKey.title')" width="400px" alert :static="deleteAction.pending.value" @close="!deleteAction.pending.value && (confirmKey = null)">
      <template #title>{{ t('kvDetail.deleteKey.title') }}</template>
      <div class="dlg-body">
        <p class="mono" style="font-size: 12.5px; margin: 0; word-break: break-all">{{ confirmKey }}</p>
        <p class="muted" style="font-size: 13px; margin: 0">{{ t('kvDetail.deleteKey.body') }}</p>
        <div class="dlg-acts">
          <UiButton variant="secondary" :disabled="deleteAction.pending.value" @click="!deleteAction.pending.value && (confirmKey = null)">{{ t('common.cancel') }}</UiButton>
          <UiButton variant="danger" :disabled="deleteAction.pending.value" @click="submitDeleteKey">{{ t('common.delete') }}</UiButton>
        </div>
      </div>
    </UiDialog>

    <!-- delete selected confirm -->
    <UiDialog :open="confirmSelected" width="400px" alert :static="bulkAction.pending.value" @close="!bulkAction.pending.value && (confirmSelected = false)">
      <template #title>{{ plural('kvDetail.deleteSelected.title', selected.length) }}</template>
      <div class="dlg-body">
        <p class="muted" style="font-size: 13px; margin: 0">{{ t('kvDetail.deleteSelected.body') }}</p>
        <div class="dlg-acts">
          <UiButton variant="secondary" :disabled="bulkAction.pending.value" @click="!bulkAction.pending.value && (confirmSelected = false)">{{ t('common.cancel') }}</UiButton>
          <UiButton variant="danger" :disabled="bulkAction.pending.value" @click="submitDeleteSelected">{{ t('kvDetail.deleteSelected.confirm') }}</UiButton>
        </div>
      </div>
    </UiDialog>

    <!-- delete namespace confirm -->
    <ConfirmDeleteDialog
      :open="confirmNsDelete"
      :name="ns?.title ?? nsId"
      :title="t('kv.deleteTitle', { name: ns?.title ?? nsId })"
      :body="t('kvDetail.deleteNamespace.body')"
      :confirm-label="t('kv.delete')"
      :pending="nsDeleteAction.pending.value"
      :error="nsDeleteAction.error.value"
      width="400px"
      @close="confirmNsDelete = false"
      @confirm="submitNsDelete"
    />
    </template>
  </div></template>

<style scoped>
.kv-key-cell {
  max-width: 420px;
  overflow-wrap: anywhere;
}
.kv-key-title {
  overflow-wrap: anywhere;
  word-break: break-all;
}
.kv-list-foot {
  display: flex;
  gap: 10px;
  align-items: center;
  padding: 12px 14px;
  border-top: 1px solid var(--b1);
  font-size: 13px;
}
</style>
