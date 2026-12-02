<script setup lang="ts">
/** Real KV namespace detail: keys are listed/read/written/deleted through
 *  cell ops (KV_LIST/KV_GET/KV_PUT/KV_DELETE). Ops execute on the cell —
 *  when no cell is connected they stay PENDING and the page says so. */
definePageMeta({
  nav: 'KV',
  crumbs: () => [{ label: 'storage', to: '/storage' }, { label: 'kv', to: '/kv' }, { label: 'namespace' }],
})
const route = useRoute()
const nsId = computed(() => String((route.params as { namespace?: string }).namespace))
const { activeCell } = useCellSelection()
const action = useAction()

/* resolve the namespace row from the cell list */
const ns = ref<KvNamespaceInfo | null>(null)
const notFound = ref(false)
let namespaceSeq = 0
async function resolveNs() {
  const request = ++namespaceSeq
  ns.value = null
  notFound.value = false
  if (!activeCell.value) return
  const data = await consoleApi<{ namespaces: KvNamespaceInfo[] }>(
    `/api/v1/cells/${encodeURIComponent(activeCell.value)}/kv/namespaces`
  )
  if (request !== namespaceSeq) return
  ns.value = data.namespaces.find((n) => n.namespace_id === nsId.value) ?? null
  notFound.value = !ns.value
}
watch([activeCell, nsId], () => void resolveNs().catch((error) => useToasts().err(error.message)), { immediate: true })

/* op runner: submit + poll, surface the real terminal state */
interface OpResult {
  status: string
  result?: unknown
  error?: string | null
}
async function submitOp(kind: string, payload: Record<string, unknown>): Promise<OpResult> {
  const cell = activeCell.value
  const submitted = await consoleApi<{ opId: string }>(
    `/api/v1/cells/${encodeURIComponent(activeCell.value)}/kv/namespaces/${encodeURIComponent(nsId.value)}/ops`,
    { method: 'POST', body: { kind, payload } }
  )
  return waitForOp(cell, submitted.opId, 12_000)
}
async function runOp(kind: string, payload: Record<string, unknown>): Promise<OpResult | undefined> {
  return action.run(() => submitOp(kind, payload), { silent: true })
}

/* key listing with prefix filter */
const prefix = ref('')
const keys = ref<{ name: string; bytes?: number; expiration?: number | null }[]>([])
const listState = ref<'idle' | 'pending' | 'error'>('idle')
const listNote = ref('')
const nextCursor = ref<string | null>(null)
const appliedPrefix = ref('')
let listSeq = 0
async function loadKeys(more = false) {
  const cursor = more ? nextCursor.value : null
  if (!more) {
    keys.value = []
    nextCursor.value = null
    appliedPrefix.value = prefix.value
  }
  const seq = ++listSeq
  listState.value = 'pending'
  const op = await submitOp('KV_LIST', { prefix: appliedPrefix.value || undefined, cursor: cursor ?? undefined, limit: 200 }).catch(
    () => undefined
  )
  if (seq !== listSeq) return
  if (!op) {
    listState.value = 'error'
    listNote.value = 'op submit failed'
    return
  }
  if (op.status !== 'DONE') {
    listState.value = 'error'
    listNote.value =
      op.status === 'PENDING'
        ? 'op is still PENDING — no cell is connected to execute it'
        : op.error ?? `op ${op.status}`
    return
  }
  const result = op.result as { keys?: { name: string; bytes?: number; expiration?: number | null }[]; complete?: boolean; cursor?: string | null }
  keys.value = [...new Map([...keys.value, ...(result?.keys ?? [])].map((key) => [key.name, key])).values()]
  nextCursor.value = !result?.complete && result?.cursor !== cursor ? result?.cursor ?? null : null
  listState.value = 'idle'
  listNote.value = ''
}
watch([activeCell, ns], () => {
  listSeq++
  keys.value = []
  nextCursor.value = null
  if (ns.value) void loadKeys()
})

/* key viewer */
const viewing = ref<{ key: string; value: string; metadata?: unknown; expiresAtMs?: number } | null>(null)
async function viewKey(key: string) {
  const op = await runOp('KV_GET', { key })
  if (op?.status === 'DONE') {
    const result = op.result as { found?: boolean; value?: string; metadata?: unknown; expiresAtMs?: number }
    if (result?.found === false) { useToasts().err('Key no longer exists'); return }
    viewing.value = { ...result, key, value: result?.value ?? '' }
  } else {
    useToasts().err(`read ${op?.status ?? 'failed'}: ${op?.error ?? 'op did not complete'}`)
  }
}

/* add key */
const addOpen = ref(false)
const addKey = ref('')
const addValue = ref('')
const ttl = ref('')
const metadata = ref('')
const bulkMode = ref<'write' | 'delete' | null>(null)
const bulkText = ref('')
async function submitBulk() {
  let items: unknown
  try { items = JSON.parse(bulkText.value) } catch { useToasts().err('Enter a valid JSON array'); return }
  if (!Array.isArray(items) || !items.length) { useToasts().err('Enter a nonempty array'); return }
  const write = bulkMode.value === 'write'
  const op = await runOp(write ? 'KV_BULK_PUT' : 'KV_BULK_DELETE', write ? { entries: items } : { keys: items })
  if (op?.status === 'DONE') {
    const result = op.result as { stored?: number; deleted?: number }
    useToasts().ok(write ? `${result.stored} keys written` : `${result.deleted} keys deleted`)
    bulkMode.value = null
    bulkText.value = ''
    await loadKeys()
  } else if (op) useToasts().err(op.error ?? `Batch ${op.status}`)
}
async function submitAdd() {
  if (!addKey.value.trim()) return
  let meta: unknown
  try { if (metadata.value.trim()) meta = JSON.parse(metadata.value) } catch { useToasts().err('Invalid metadata JSON'); return }
  const op = await runOp('KV_PUT', { key: addKey.value, value: addValue.value, expirationTtl: ttl.value ? Number(ttl.value) : undefined, metadata: meta })
  if (op?.status === 'DONE') {
    useToasts().ok(`key ${addKey.value} written`)
    addOpen.value = false
    addKey.value = ''
    addValue.value = ''
    ttl.value = ''
    metadata.value = ''
    await loadKeys()
  } else {
    useToasts().err(`write ${op?.status ?? 'failed'}: ${op?.error ?? 'op did not complete (no cell?)'}`)
  }
}

/* delete key */
const deleting = ref<string | null>(null)
async function deleteKey(key: string) {
  deleting.value = key
  const op = await runOp('KV_DELETE', { key })
  deleting.value = null
  if (op?.status === 'DONE') {
    useToasts().ok(`key ${key} deleted`)
    await loadKeys()
  } else {
    useToasts().err(`delete ${op?.status ?? 'failed'}: ${op?.error ?? 'op did not complete'}`)
  }
}

async function copyId() {
  if (!ns.value) return
  await navigator.clipboard.writeText(ns.value.namespace_id)
  useToasts().ok('namespace id copied')
}
const fmtBytes = (n?: number) => (n === undefined ? '—' : n < 1024 ? `${n} B` : `${(n / 1024).toFixed(1)} KiB`)
</script>

<template><div class="wrap pg-kv" style="display: flex; flex-direction: column; gap: 18px">
    <div v-if="notFound" style="padding: 30px 0">
      <h1 style="font-size: 20px; margin: 0 0 8px">Namespace not found</h1>
      <p class="muted" style="font-size: 13.5px">No KV namespace <span class="mono">{{ nsId }}</span> on this cell.</p>
      <NuxtLink to="/kv" style="color: var(--accent); font-size: 13.5px">← Back to KV</NuxtLink>
    </div>
    <template v-else>
    <div style="display: flex; align-items: flex-end; justify-content: space-between; gap: 16px">
      <div>
        <div class="gl" style="margin-bottom: 6px; display: flex; gap: 8px; align-items: center"><ResourceBindingChip kind="kv" />KV namespace</div>
        <h1 style="margin: 0; font-size: 26px; font-weight: 600; letter-spacing: -0.03em; font-family: 'Geist Mono', monospace">{{ ns?.title ?? nsId }}</h1>
        <p class="muted" style="margin: 6px 0 0; font-size: 13.5px; display: flex; gap: 10px; align-items: center">
          <span class="mono">{{ nsId }}</span>
          <UiIconButton icon="copy" :size="12" label="Copy ID" style="width: 22px; height: 22px" @click="copyId" />
          <span v-if="ns">team <span class="mono" style="color: var(--t2)">{{ ns.team_id }}</span></span>
        </p>
      </div>
      <div style="display:flex;gap:8px">
      <UiButton @click="bulkText = ''; bulkMode = 'write'">Bulk write</UiButton>
      <UiButton @click="bulkText = ''; bulkMode = 'delete'">Bulk delete</UiButton>
      <UiButton variant="primary" @click="addOpen = true"><UiIcon name="plus" />Add key</UiButton></div>
    </div>

    <p v-if="ns?.shared_storage === false" role="status">Legacy namespace. Worker bindings using the logical ID and this key browser use separate storage.</p>
    <section class="card" style="padding: 0">
      <div style="display: flex; gap: 10px; align-items: center; padding: 12px 14px; border-bottom: 1px solid var(--b1)">
        <div class="inp" style="flex: 1; max-width: 360px; display: flex; align-items: center; gap: 8px; padding: 0 10px">
          <UiIcon name="search" />
          <input v-model="prefix" type="search" placeholder="prefix filter…" aria-label="Filter keys by prefix" style="background: none; border: none; outline: none; color: inherit; font: inherit; width: 100%; padding: 7px 0" @keydown.enter="loadKeys()" />
        </div>
        <div style="flex: 1"></div>
        <UiButton variant="secondary" size="sm" @click="loadKeys()"><UiIcon name="redo" :size="12" />Refresh</UiButton>
      </div>
      <table class="tbl">
        <thead><tr><th>Key</th><th style="text-align: right">Size</th><th>Expiration</th><th style="width: 130px"></th></tr></thead>
        <tbody>
          <tr v-if="listState === 'pending'"><td colspan="4" class="muted" style="padding: 16px">Listing keys…</td></tr>
          <tr v-else-if="listState === 'error'"><td colspan="4" style="padding: 16px; color: var(--err)">{{ listNote }}</td></tr>
          <tr v-else-if="keys.length === 0"><td colspan="4" class="muted" style="padding: 16px">No keys{{ prefix ? ` with prefix "${prefix}"` : '' }}.</td></tr>
          <tr v-for="k in keys" :key="k.name">
            <td><a href="#" class="mono" style="color: var(--accent)" @click.prevent="viewKey(k.name)">{{ k.name }}</a></td>
            <td class="num dim" style="text-align: right">{{ fmtBytes(k.bytes) }}</td>
            <td class="sm">{{ k.expiration ? new Date(k.expiration * 1000).toLocaleString() : '—' }}</td>
            <td style="text-align: right">
              <UiButton variant="secondary" size="sm" :disabled="deleting === k.name" @click="deleteKey(k.name)">{{ deleting === k.name ? 'Deleting…' : 'Delete' }}</UiButton>
            </td>
          </tr>
        </tbody>
      </table>
      <UiButton v-if="nextCursor" :disabled="listState === 'pending'" @click="loadKeys(true)">Load more keys</UiButton>
    </section>

    <!-- key viewer drawer -->
    <Teleport to="body">
      <div v-if="viewing" class="dlg-backdrop" @click.self="viewing = null">
        <div class="dlg" role="dialog" style="width: 520px">
          <div style="padding: 16px 18px; border-bottom: 1px solid var(--b1); font-weight: 600" class="mono">{{ viewing.key }}</div>
          <div style="padding: 16px 18px">
            <p v-if="viewing.expiresAtMs">Expires {{ new Date(viewing.expiresAtMs).toLocaleString() }}</p>
            <pre v-if="viewing.metadata !== undefined">Metadata {{ JSON.stringify(viewing.metadata, null, 2) }}</pre>
            <pre class="mono" style="background: var(--s2); padding: 12px; border-radius: 6px; font-size: 12px; white-space: pre-wrap; word-break: break-all; margin: 0; max-height: 320px; overflow-y: auto">{{ viewing.value }}</pre>
            <div style="display: flex; justify-content: flex-end; margin-top: 12px">
              <UiButton variant="secondary" @click="viewing = null">Close</UiButton>
            </div>
          </div>
        </div>
      </div>
    </Teleport>

    <Teleport to="body">
      <div v-if="bulkMode" class="dlg-backdrop" @click.self="bulkMode = null">
        <form class="dlg" role="dialog" style="display:grid;gap:12px;padding:18px" @submit.prevent="submitBulk">
          <strong>{{ bulkMode === 'write' ? 'Write keys' : 'Delete keys' }}</strong>
          <label>{{ bulkMode === 'write' ? 'Entries (JSON)' : 'Keys to delete (JSON)' }}
            <textarea v-model="bulkText" class="inp mono" rows="6" required :placeholder="bulkMode === 'write' ? '[{&quot;key&quot;:&quot;name&quot;,&quot;value&quot;:&quot;text&quot;}]' : '[&quot;name&quot;]'" />
          </label>
          <div><UiButton type="button" @click="bulkMode = null">Cancel</UiButton>
            <UiButton type="submit" variant="primary" :disabled="action.pending.value">{{ bulkMode === 'write' ? 'Write keys' : 'Delete keys' }}</UiButton></div>
        </form>
      </div>
    </Teleport>
    <!-- add key dialog -->
    <Teleport to="body">
      <div v-if="addOpen" class="dlg-backdrop" @click.self="addOpen = false">
        <div class="dlg" role="dialog" style="width: 480px">
          <div style="padding: 16px 18px; border-bottom: 1px solid var(--b1); font-weight: 600">Add key</div>
          <form style="padding: 16px 18px; display: flex; flex-direction: column; gap: 12px" @submit.prevent="submitAdd">
            <input v-model="addKey" placeholder="key name" autofocus class="mono" style="padding: 8px 10px; background: var(--s2); border: 1px solid var(--b1); border-radius: 6px; color: inherit; font: inherit; outline: none" />
            <label>TTL (seconds) <input v-model="ttl" type="number" min="60" step="1" class="inp"></label>
            <label>Metadata (JSON) <textarea v-model="metadata" class="inp" /></label>
            <textarea v-model="addValue" placeholder="value" rows="6" class="mono" style="padding: 10px; background: var(--s2); border: 1px solid var(--b1); border-radius: 6px; color: inherit; font-size: 12px; resize: vertical" />
            <div style="display: flex; justify-content: flex-end; gap: 8px">
              <UiButton variant="secondary" type="button" @click="addOpen = false">Cancel</UiButton>
              <UiButton variant="primary" type="submit" :disabled="action.pending.value">Write key</UiButton>
            </div>
          </form>
        </div>
      </div>
    </Teleport>
    </template>
  </div></template>
