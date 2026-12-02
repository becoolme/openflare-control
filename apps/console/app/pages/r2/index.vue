<script setup lang="ts">
definePageMeta({
  nav: 'R2',
  crumbs: () => [{ label: 'storage', to: '/storage' }, { label: 'r2' }],
})
const { activeCell } = useCellSelection()
const { activeTeam, teams, refresh: refreshTeams } = useTeamSelection()
const action = useAction()
onMounted(() => {
  if (teams.value.length === 0) void refreshTeams()
})

const { data, pending, error, refresh } = await useAsyncData(
  () => `r2:${activeCell.value}`,
  () =>
    activeCell.value
      ? consoleApi<{ buckets: R2BucketInfo[] }>(
          `/api/v1/cells/${encodeURIComponent(activeCell.value)}/r2/buckets`
        )
      : Promise.resolve({ buckets: [] }),
  { watch: [activeCell] }
)
const items = computed(() => data.value?.buckets ?? [])

const query = ref('')
const filtered = computed(() => {
  const q = query.value.trim().toLowerCase()
  if (!q) return items.value
  return items.value.filter(
    (it) =>
      String(it.bucket_name).toLowerCase().includes(q) ||
      it.backend?.bucket.toLowerCase().includes(q)
  )
})

const createOpen = ref(false)
const createName = ref('')
const backendType = ref<'default' | 'cloudflare-r2' | 's3'>('default')
const remote = reactive({
  bucket: '',
  prefix: '',
  accountId: '',
  region: 'us-east-1',
  jurisdiction: 'default',
  accessKeyId: '',
  secretAccessKey: '',
})
const rotate = ref<R2BucketInfo | null>(null)
const clearCredentials = () => {
  remote.accessKeyId = ''
  remote.secretAccessKey = ''
}
watch(createOpen, (open) => {
  if (!open) clearCredentials()
})
watch(rotate, (item) => {
  if (!item) clearCredentials()
})
let poll: ReturnType<typeof setInterval>
onMounted(() => {
  poll = setInterval(() => {
    if (
      items.value.some(
        (b) =>
          b.backend_state === 'pending' ||
          b.backend_state === 'detaching' ||
          (b.backend && !b.checked_at)
      )
    )
      void refresh()
  }, 3000)
})
onBeforeUnmount(() => clearInterval(poll))
async function probe(it: R2BucketInfo, update = false) {
  const result = await action.run(
    () =>
      consoleApi(
        `/api/v1/cells/${encodeURIComponent(activeCell.value)}/r2/buckets/${encodeURIComponent(it.bucket_name)}/probe`,
        {
          method: 'POST',
          body: update
            ? {
                credentials: {
                  accessKeyId: remote.accessKeyId,
                  secretAccessKey: remote.secretAccessKey,
                },
              }
            : {},
        }
      ),
    { success: 'Connection test queued' }
  )
  if (result !== undefined) {
    rotate.value = null
    await refresh()
  }
}

const writeTest = ref(false)
const probeMessage = ref('')
const testing = ref(false)
let testGeneration = 0
watch(
  [remote, backendType, writeTest, createOpen, activeCell, activeTeam],
  () => {
    testGeneration++
    probeMessage.value = ''
    testing.value = false
  },
  { deep: true }
)
function backendInput() {
  return backendType.value === 'default'
    ? undefined
    : {
        type: backendType.value,
        bucket: remote.bucket.trim(),
        prefix: remote.prefix.trim() || undefined,
        ...(backendType.value === 's3'
          ? { region: remote.region.trim() }
          : { accountId: remote.accountId.trim(), jurisdiction: remote.jurisdiction }),
        credentials: {
          accessKeyId: remote.accessKeyId.trim(),
          secretAccessKey: remote.secretAccessKey,
        },
      }
}
async function testDraft() {
  const backend = backendInput()
  if (!backend || !remote.bucket || !remote.accessKeyId || !remote.secretAccessKey) return
  const generation = ++testGeneration
  const cell = activeCell.value
  probeMessage.value = 'Testing…'
  testing.value = true
  try {
    const { opId } = await consoleApi<{ opId: string }>(
      `/api/v1/cells/${encodeURIComponent(cell)}/r2/backend-tests`,
      { method: 'POST', body: { backend, teamId: activeTeam.value, writeTest: writeTest.value } }
    )
    const result = await waitForOp(cell, opId, 45000)
    if (generation === testGeneration)
      probeMessage.value =
        result.status === 'DONE'
          ? (result.result as { empty?: boolean } | null)?.empty === false
            ? 'Prefix already contains objects'
            : writeTest.value
            ? 'Read/write verified'
            : 'List verified'
          : (result.error ?? result.status)
  } catch (e) {
    if (generation === testGeneration)
      probeMessage.value = e instanceof Error ? e.message : String(e)
  } finally {
    if (generation === testGeneration) testing.value = false
  }
}
const createError = ref<string | null>(null)
async function submitCreate() {
  createError.value = null
  const name = createName.value.trim()
  if (!/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/.test(name)) {
    createError.value = 'Invalid bucket name (3-63 chars: lowercase, digits, dots, dashes).'
    return
  }
  const backend = backendInput()
  const done = await action.run(
    () => apiCreateR2(activeCell.value, activeTeam.value, name, backend),
    { success: `bucket created` }
  )
  if (done !== undefined) {
    createOpen.value = false
    createName.value = ''

    await refresh()
  } else createError.value = action.error.value ?? 'Create failed'
}

const rowMenu = reactive<{ open: boolean; x: number; y: number; item: R2BucketInfo | null }>({
  open: false,
  x: 0,
  y: 0,
  item: null,
})
function openRowMenu(event: MouseEvent, it: R2BucketInfo) {
  event.preventDefault()
  event.stopPropagation()
  rowMenu.x = Math.min(event.clientX, window.innerWidth - 200)
  rowMenu.y = Math.min(event.clientY, window.innerHeight - 150)
  rowMenu.item = it
  rowMenu.open = true
}
const rowActions = computed(() => [
  { key: 'open', label: 'Open', icon: 'chev' },
  ...(rowMenu.item?.backend
    ? [
        { key: 'probe', label: 'Test connection', icon: 'redo' },
        { key: 'rotate', label: 'Rotate credentials', icon: 'key' },
      ]
    : []),
  { key: 'public', label: 'Public access', icon: 'globe' },
  { key: 'delete', label: rowMenu.item?.backend ? 'Detach' : 'Delete', icon: 'trash', danger: true },
])
const router = useRouter()
const confirmDelete = ref(false)
function pickRowAction(key: string) {
  const it = rowMenu.item
  rowMenu.open = false
  if (!it) return
  if (key === 'open') void router.push(`/r2/${encodeURIComponent(it.bucket_name)}/objects`)
  if (key === 'probe') void probe(it)
  if (key === 'rotate') {
    clearCredentials()
    rotate.value = it
  }
  if (key === 'delete') confirmDelete.value = true
  if (key === 'public') {
    newDomain.value = ''
    publicAccess.value = { ...it }
  }
}
async function submitDelete() {
  const it = rowMenu.item
  if (!it) return
  const done = await action.run(() => apiDeleteR2(activeCell.value, rowMenu.item!.bucket_name), {
    success: it.backend ? 'Detach requested' : 'Bucket deleted',
  })
  if (done !== undefined) {
    confirmDelete.value = false
    await refresh()
  }
}

const publicAccess = ref<R2BucketInfo | null>(null)
const publicBusy = ref(false)
const newDomain = ref('')
function bucketApi<T = unknown>(path: string, init?: Record<string, unknown>) {
  return consoleApi<T>(
    `/api/v1/cells/${encodeURIComponent(activeCell.value)}/r2/buckets/${encodeURIComponent(publicAccess.value!.bucket_name)}${path}`,
    init
  )
}
async function togglePublic(enabled: boolean) {
  publicBusy.value = true
  try {
    await action.run(() => bucketApi('/public-access', { method: 'PUT', body: { enabled } }), {
      success: enabled ? 'Public access enabled' : 'Public access disabled',
    })
    await refresh()
    const updated = items.value.find((b) => b.bucket_name === publicAccess.value?.bucket_name)
    if (updated) publicAccess.value = { ...updated }
  } finally {
    publicBusy.value = false
  }
}
async function addDomain() {
  publicBusy.value = true
  try {
    const body = newDomain.value.trim() ? { hostname: newDomain.value.trim() } : {}
    const result = await action.run(
      () => bucketApi<{ hostname: string }>('/domains', { method: 'POST', body }),
      { success: 'Domain attached' }
    )
    if (result !== undefined) {
      newDomain.value = ''
      await refresh()
      const updated = items.value.find((b) => b.bucket_name === publicAccess.value?.bucket_name)
      if (updated) publicAccess.value = { ...updated }
    }
  } finally {
    publicBusy.value = false
  }
}
async function removeDomain(hostname: string) {
  publicBusy.value = true
  try {
    await action.run(
      () => bucketApi(`/domains/${encodeURIComponent(hostname)}`, { method: 'DELETE' }),
      { success: 'Domain removed' }
    )
    await refresh()
    const updated = items.value.find((b) => b.bucket_name === publicAccess.value?.bucket_name)
    if (updated) publicAccess.value = { ...updated }
  } finally {
    publicBusy.value = false
  }
}
</script>

<template><div class="wrap pg-r2-list" style="display: flex; flex-direction: column; gap: 20px">
    <div style="display: flex; align-items: flex-end; justify-content: space-between; gap: 16px">
      <div>
        <div class="gl" style="margin-bottom: 6px">Storage &amp; Databases</div>
        <h1 style="margin: 0; font-size: 26px; font-weight: 600; letter-spacing: -0.03em">R2 buckets</h1>
        <p class="muted" style="margin: 6px 0 0; font-size: 13.5px">S3-compatible object storage bound with <span class="mono" style="color: var(--t2)">[[r2_buckets]]</span>.</p>
      </div>
      <UiButton variant="primary" @click="createOpen = true"><UiIcon name="plus" />Create bucket</UiButton>
    </div>

    <section class="card" style="padding: 0">
      <div style="display: flex; gap: 10px; align-items: center; padding: 12px 14px; border-bottom: 1px solid var(--b1)">
        <div class="inp" style="width: 280px; display: flex; align-items: center; gap: 8px; padding: 0 10px">
          <UiIcon name="search" />
          <input v-model="query" type="search" placeholder="Filter…" aria-label="Filter" style="background: none; border: none; outline: none; color: inherit; font: inherit; width: 100%; padding: 7px 0" />
        </div>
        <div style="flex: 1"></div>
        <span class="muted" style="font-size: 12.5px">{{ filtered.length }} of {{ items.length }}</span>
      </div>
      <table class="tbl">
        <thead><tr><th>Bucket</th><th>Backend</th><th>Team</th><th></th></tr></thead>
        <tbody>
          <tr v-if="pending && !data"><td colspan="4" class="muted" style="padding: 18px">Loading…</td></tr>
          <tr v-else-if="error"><td colspan="4" style="padding: 18px; color: var(--err)">{{ error.message }}</td></tr>
          <tr v-else-if="filtered.length === 0"><td colspan="4" class="muted" style="padding: 18px">No R2 buckets — create one above.</td></tr>
          <UiLinkRow v-for="b in filtered" :key="b.bucket_name" :to="`/r2/${encodeURIComponent(b.bucket_name)}/objects`" @contextmenu="openRowMenu($event, b)">
            <td><div class="nm"><NuxtLink :to="`/r2/${encodeURIComponent(b.bucket_name)}/objects`">{{ b.bucket_name }}</NuxtLink></div><div class="sm">{{ b.bucket_id }}</div><div v-if="b.shared_storage === false" class="sm">Legacy bucket. Name-based Worker bindings use separate storage.</div></td>
            <td><span>{{ b.backend?.type === 's3' ? 'Amazon S3' : b.backend ? 'Cloudflare R2' : 'Cell default' }}</span><div v-if="b.backend" class="sm" :title="b.checked_at ? new Date(b.checked_at).toLocaleString() : undefined">{{ b.backend.bucket }}/{{ b.backend.prefix }} · {{ b.backend_state }}<span v-if="b.last_probe && b.last_probe!=='connected'"> · {{ b.last_probe }}</span></div></td>
            <td><span class="wk">{{ b.team_id }}</span></td>
            <td style="text-align: right"><UiIconButton icon="more" :size="15" label="More" @click.stop="openRowMenu($event, b)" /></td>
          </UiLinkRow>
        </tbody>
      </table>
    </section>

    <Teleport to="body">
      <div v-if="createOpen" class="dlg-backdrop" @click.self="createOpen = false">
        <div class="dlg" role="dialog" aria-label="Create bucket" style="width: min(420px, 100%)">
          <div style="padding: 16px 18px; border-bottom: 1px solid var(--b1); font-weight: 600">Create bucket</div>
          <form style="padding: 16px 18px; display: flex; flex-direction: column; gap: 12px" @submit.prevent="submitCreate">
            <label class="control-field">Bucket name <input v-model="createName" placeholder="my-bucket" autofocus required /></label>

            <label class="control-field">Backend <select v-model="backendType" aria-label="Backend"><option value="default">Cell default</option><option value="cloudflare-r2">Cloudflare R2</option><option value="s3">Amazon S3</option></select></label>
            <template v-if="backendType!=='default'">
              <label class="control-field">Remote bucket <input v-model.trim="remote.bucket" required></label>
              <label class="control-field">Prefix <input v-model.trim="remote.prefix" placeholder="Automatic"></label>
              <label v-if="backendType==='s3'">AWS region <input v-model.trim="remote.region" required></label>
              <template v-else>
                <label class="control-field">Account ID <input v-model.trim="remote.accountId" pattern="[0-9a-f]{32}" required></label>
                <label class="control-field">Jurisdiction <select v-model="remote.jurisdiction"><option v-for="j in ['default','eu','us','fedramp']" :key="j">{{ j }}</option></select></label>
              </template>
              <label class="control-field">Access Key ID <input v-model="remote.accessKeyId" autocomplete="off" required></label>
              <label class="control-field">Secret Access Key <input v-model="remote.secretAccessKey" type="password" autocomplete="new-password" required></label>
              <label class="chk"><input v-model="writeTest" type="checkbox">Test write and cleanup</label>
              <UiButton type="button" :disabled="testing || !remote.bucket || !remote.accessKeyId || !remote.secretAccessKey" @click="testDraft">Test connection</UiButton>
              <output v-if="probeMessage" role="status">{{ probeMessage }}</output>
            </template>
            <p v-if="createError" style="color: var(--err); font-size: 12.5px; margin: 0">{{ createError }}</p>
            <div style="display: flex; justify-content: flex-end; gap: 8px">
              <UiButton variant="secondary" type="button" @click="createOpen = false">Cancel</UiButton>
              <UiButton variant="primary" type="submit" :disabled="action.pending.value || testing">Create</UiButton>
            </div>
          </form>
        </div>
      </div>
    </Teleport>
    <Teleport to="body">
      <div v-if="confirmDelete" class="dlg-backdrop" @click.self="confirmDelete = false">
        <div class="dlg" role="alertdialog" style="width: 400px">
          <div style="padding: 16px 18px; border-bottom: 1px solid var(--b1); font-weight: 600">{{ rowMenu.item?.backend ? 'Detach' : 'Delete' }} {{ rowMenu.item?.bucket_name }}?</div>
          <div style="padding: 16px 18px; display: flex; flex-direction: column; gap: 12px">
            <p class="muted" style="font-size: 13px; margin: 0">{{ rowMenu.item?.backend ? 'Detach this bucket and keep the remote objects.' : 'Delete this bucket?' }}</p>
            <div style="display: flex; justify-content: flex-end; gap: 8px">
              <UiButton variant="secondary" @click="confirmDelete = false">Cancel</UiButton>
              <UiButton variant="primary" style="background: var(--err)" :disabled="action.pending.value" @click="submitDelete">{{ rowMenu.item?.backend ? 'Detach' : 'Delete' }}</UiButton>
            </div>
          </div>
        </div>
      </div>
    </Teleport>
    <Teleport to="body"><div v-if="rotate" class="dlg-backdrop"><form class="dlg proxy-rotate" role="dialog" @submit.prevent="probe(rotate,true)">
      <strong>Rotate credentials · {{ rotate.bucket_name }}</strong>
      <label class="control-field">Access Key ID <input v-model="remote.accessKeyId" required autocomplete="off"></label>
      <label class="control-field">Secret Access Key <input v-model="remote.secretAccessKey" required type="password" autocomplete="new-password"></label>
      <p v-if="action.error.value">{{ action.error.value }}</p>
      <UiButton type="button" @click="rotate=null">Cancel</UiButton><UiButton type="submit" :disabled="action.pending.value">Test and rotate</UiButton>
    </form></div></Teleport>
    <Teleport to="body">
      <div v-if="publicAccess" class="dlg-backdrop" @click.self="publicAccess = null">
        <div class="dlg" role="dialog" aria-label="Public access" style="width: min(480px, 100%)">
          <div style="padding: 16px 18px; border-bottom: 1px solid var(--b1); font-weight: 600">Public access · {{ publicAccess.bucket_name }}</div>
          <div style="padding: 16px 18px; display: flex; flex-direction: column; gap: 14px">
            <label class="chk" style="display: flex; align-items: center; gap: 8px"><input type="checkbox" :checked="publicAccess.public_access" :disabled="publicBusy" @change="togglePublic(($event.target as HTMLInputElement).checked)">Public access</label>
            <div>
              <div class="muted" style="font-size: 12.5px; margin-bottom: 8px">Domains</div>
              <div v-if="!publicAccess.domains?.length" class="muted" style="font-size: 13px; padding: 6px 0">No domains attached.</div>
              <div v-for="d in publicAccess.domains ?? []" :key="d" style="display: flex; align-items: center; gap: 8px; padding: 6px 0; border-bottom: 1px solid var(--b1)">
                <span class="mono" style="flex: 1; font-size: 13px">{{ d }}</span>
                <UiIconButton icon="trash" :size="14" label="Remove" :disabled="publicBusy" @click="removeDomain(d)" />
              </div>
              <form style="display: flex; gap: 8px; margin-top: 10px" @submit.prevent="addDomain">
                <input v-model="newDomain" class="inp" style="flex: 1" placeholder="Automatic hostname" :disabled="publicBusy" />
                <UiButton type="submit" variant="secondary" :disabled="publicBusy">Add</UiButton>
              </form>
            </div>
            <div style="display: flex; justify-content: flex-end"><UiButton variant="secondary" @click="publicAccess = null">Close</UiButton></div>
          </div>
        </div>
      </div>
    </Teleport>
    <RowMenu v-if="rowMenu.open" :actions="rowActions" :x="rowMenu.x" :y="rowMenu.y" @pick="pickRowAction" @close="rowMenu.open = false" />
  </div></template>

<style scoped>
.dlg { max-height: calc(100dvh - 32px); overflow-y: auto; }
.proxy-rotate {display:grid;gap:12px;padding:18px}
</style>
