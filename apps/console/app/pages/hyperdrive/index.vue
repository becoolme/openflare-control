<script setup lang="ts">
interface HyperdriveRow {
  hyperdrive_id: string
  team_id: string
  cluster_id: string
  name: string
  origin: string
  caching: boolean
  credentialConfigured?: boolean
}

definePageMeta({
  nav: 'Hyperdrive',
  crumbs: () => [{ label: 'storage', to: '/storage' }, { label: 'hyperdrive' }],
})
const { activeCell } = useCellSelection()
const { activeTeam, teams, refresh: refreshTeams } = useTeamSelection()
const action = useAction()
onMounted(() => { if (teams.value.length === 0) void refreshTeams() })

const { data, pending, error, refresh } = useLazyAsyncData(
  () => `hyperdrive:${activeCell.value}`,
  () =>
    activeCell.value
      ? consoleApi<{ hyperdrives: HyperdriveRow[] }>(`/api/v1/cells/${encodeURIComponent(activeCell.value)}/hyperdrive`)
      : Promise.resolve({ hyperdrives: [] }),
  { watch: [activeCell] }
)
const items = computed(() => data.value?.hyperdrives ?? [])

const hyperdrivePath = (h: HyperdriveRow) => `/hyperdrive/${encodeURIComponent(h.name)}?id=${encodeURIComponent(h.hyperdrive_id)}`

const query = ref('')
const filtered = computed(() => {
  const q = query.value.trim().toLowerCase()
  if (!q) return items.value
  return items.value.filter((it) => String(it.name).toLowerCase().includes(q) || String(it.hyperdrive_id).toLowerCase().includes(q))
})

const createOpen = ref(false)
const createName = ref('')
const createOrigin = ref('')
const createUser = ref('')
const createPassword = ref('')
const createError = ref<string | null>(null)
// Live notice while typing: provider connection strings carry ?sslmode=... —
// those parameters are stripped because the runtime does not apply them, and
// the user must know rather than assume verify-full is in effect.
const strippedQueryNotice = computed(() => {
  const parsed = parseHyperdriveOrigin(createOrigin.value.trim())
  return parsed?.strippedQuery ?? ''
})
async function submitCreate() {
  createError.value = null
  const name = createName.value.trim()
  if (!/^[a-z0-9][a-z0-9-]{0,62}$/.test(name)) {
    createError.value = 'Lowercase letters, digits and dashes.'
    return
  }
  // A connection URI may embed credentials (postgres://user:pass@host/db) —
  // they are split out here because the plane stores them write-only and never
  // in the origin. Fields already filled win over the URI.
  const parsed = parseHyperdriveOrigin(createOrigin.value.trim())
  if (!parsed) {
    createError.value = 'Origin must be a postgres URL, like postgres://user:pass@host:5432/dbname.'
    return
  }
  if (parsed.user || parsed.password) {
    createOrigin.value = parsed.origin
    if (!createUser.value.trim() && parsed.user) createUser.value = parsed.user
    if (!createPassword.value && parsed.password) createPassword.value = parsed.password
  }
  const user = createUser.value.trim()
  const password = createPassword.value
  if (!user || !password) {
    createError.value = 'Database credentials are required — embed user:password in the URI or fill the fields below.'
    return
  }
  const done = await action.run(() => apiCreateHyperdrive(activeCell.value, activeTeam.value, name, parsed.origin, { user, password }), { success: `config created` })
  if (done !== undefined) {
    createOpen.value = false
    createName.value = ''
    createOrigin.value = ''
    createUser.value = ''
    createPassword.value = ''
    await refresh()
  } else createError.value = action.error.value ?? 'Create failed'
}

const rowMenu = reactive<{ open: boolean; x: number; y: number; item: HyperdriveRow | null }>({ open: false, x: 0, y: 0, item: null })
function openRowMenu(event: MouseEvent, it: HyperdriveRow) {
  event.preventDefault()
  event.stopPropagation()
  rowMenu.x = Math.min(event.clientX, window.innerWidth - 200)
  rowMenu.y = Math.min(event.clientY, window.innerHeight - 150)
  rowMenu.item = it
  rowMenu.open = true
}
const rotateOpen = ref(false)
const rotationUser = ref('')
const rotationPassword = ref('')
watch(rotateOpen, () => { rotationUser.value = ''; rotationPassword.value = '' })
watch(activeCell, () => { rotateOpen.value = false; rowMenu.open = false })
async function rotate() {
  const it = rowMenu.item
  if (!it || !rotationUser.value || !rotationPassword.value) return
  const result = await action.run(() => consoleApi(
    `/api/v1/cells/${encodeURIComponent(activeCell.value)}/hyperdrive/${encodeURIComponent(it.hyperdrive_id)}/credential`,
    { method: 'PUT', body: { user: rotationUser.value, password: rotationPassword.value } }
  ), { success: 'Credentials saved' })
  if (result !== undefined) { rotateOpen.value = false; await refresh() }
}
const rowActions = [{ key: 'open', label: 'Open', icon: 'chev' }, { key: 'rotate', label: 'Rotate credentials', icon: 'key' }, { key: 'delete', label: 'Delete', icon: 'trash', danger: true }]
const router = useRouter()
const confirmDelete = ref(false)
function pickRowAction(key: string) {
  const it = rowMenu.item
  rowMenu.open = false
  if (!it) return
  if (key === 'open') void router.push(hyperdrivePath(it))
  if (key === 'rotate') rotateOpen.value = true
  if (key === 'delete') confirmDelete.value = true
}
async function submitDelete() {
  const it = rowMenu.item
  if (!it) return
  const done = await action.run(() => apiDeleteHyperdrive(activeCell.value, rowMenu.item!.hyperdrive_id), { success: `config deleted` })
  if (done !== undefined) {
    confirmDelete.value = false
    await refresh()
  }
}
</script>

<template><div class="wrap pg-hyperdrive-list" style="display: flex; flex-direction: column; gap: 20px">
    <div style="display: flex; align-items: flex-end; justify-content: space-between; gap: 16px">
      <div>
        <div class="gl" style="margin-bottom: 6px">Storage &amp; Databases</div>
        <h1 style="margin: 0; font-size: 26px; font-weight: 600; letter-spacing: -0.03em">Hyperdrive</h1>
        <p class="muted" style="margin: 6px 0 0; font-size: 13.5px">PostgreSQL connection pools.</p>
      </div>
      <UiButton variant="primary" @click="createOpen = true"><UiIcon name="plus" />Create config</UiButton>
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
        <thead><tr><th>Config</th><th>Origin</th><th>Team</th><th>Credentials</th><th>Cache setting</th><th></th></tr></thead>
        <tbody>
          <UiSkeletonRows v-if="pending && !data" :cols="8" />
          <tr v-else-if="error"><td colspan="8" style="padding: 18px; color: var(--err)">{{ error.message }}</td></tr>
          <tr v-else-if="filtered.length === 0"><td colspan="8" class="muted" style="padding: 18px">No hyperdrive configs — create one above.</td></tr>
          <UiLinkRow v-for="h in filtered" :key="h.hyperdrive_id" :to="hyperdrivePath(h)" @contextmenu="openRowMenu($event, h)">
            <td><div class="nm"><NuxtLink :to="hyperdrivePath(h)">{{ h.name }}</NuxtLink></div><div class="sm">{{ h.hyperdrive_id }}</div></td>
            <td class="mono sm">{{ h.origin }}</td>
            <td><span class="wk">{{ h.team_id }}</span></td>
            <td><UiBadge :tone="h.credentialConfigured ? 'ok' : 'warn'">{{ h.credentialConfigured ? 'configured' : 'missing' }}</UiBadge></td>
            <td><UiBadge :tone="h.caching ? 'ok' : 'neu'">{{ h.caching ? 'requested' : 'off' }}</UiBadge></td>
            <td style="text-align: right"><UiIconButton icon="more" :size="15" label="More" @click.stop="openRowMenu($event, h)" /></td>
          </UiLinkRow>
        </tbody>
      </table>
    </section>

    <Teleport to="body">
      <div v-if="createOpen" class="dlg-backdrop" @click.self="createOpen = false">
        <div class="dlg" role="dialog" style="width: 420px">
          <div class="dlg-h">Create config</div>
          <form class="dlg-body" @submit.prevent="submitCreate">
            <label>Name <input v-model="createName" class="inp" placeholder="config name" autofocus /></label>
            <label>Connection string <input v-model="createOrigin" class="inp mono" placeholder="postgres://user:pass@host:5432/dbname" /></label>
            <p v-if="strippedQueryNotice" style="color: var(--warn); font-size: 12.5px; margin: 0">
              Connection parameters (?{{ strippedQueryNotice }}) will be removed — the runtime does not apply them yet, so TLS verification follows the platform default rather than sslmode.
            </p>
            <div class="dlg-row">
              <label class="dlg-field">Username <input v-model="createUser" class="inp" placeholder="if not in URI" autocomplete="off" /></label>
              <label class="dlg-field">Password <input v-model="createPassword" class="inp" placeholder="if not in URI" type="password" autocomplete="new-password" /></label>
            </div>
            <p v-if="createError" style="color: var(--err); font-size: 12.5px; margin: 0">{{ createError }}</p>
            <div class="dlg-acts">
              <UiButton variant="secondary" type="button" @click="createOpen = false">Cancel</UiButton>
              <UiButton variant="primary" type="submit" :disabled="action.pending.value">Create</UiButton>
            </div>
          </form>
        </div>
      </div>
    </Teleport>
    <Teleport to="body">
      <div v-if="confirmDelete" class="dlg-backdrop" @click.self="confirmDelete = false">
        <div class="dlg" role="alertdialog" style="width: 400px">
          <div class="dlg-h">Delete {{ rowMenu.item?.name }}?</div>
          <div class="dlg-body">
            <p class="muted" style="font-size: 13px; margin: 0">Workers bound to this config lose database connectivity. This cannot be undone.</p>
            <div class="dlg-acts">
              <UiButton variant="secondary" @click="confirmDelete = false">Cancel</UiButton>
              <UiButton variant="primary" style="background: var(--err)" :disabled="action.pending.value" @click="submitDelete">Delete</UiButton>
            </div>
          </div>
        </div>
      </div>
    </Teleport>
    <Teleport to="body">
      <div v-if="rotateOpen" class="dlg-backdrop" @click.self="rotateOpen = false">
        <div class="dlg" role="dialog" style="width: 420px">
          <div class="dlg-h">Rotate credentials · {{ rowMenu.item?.name }}</div>
          <form class="dlg-body" @submit.prevent="rotate">
            <label>Database username <input v-model="rotationUser" class="inp" autocomplete="off" required maxlength="128"></label>
            <label>Database password <input v-model="rotationPassword" class="inp" type="password" autocomplete="new-password" required maxlength="1024"></label>
            <p class="dlg-hint">Replaces the stored credentials. Bound Workers pick them up on the next render.</p>
            <div class="dlg-acts">
              <UiButton variant="secondary" type="button" @click="rotateOpen = false">Cancel</UiButton>
              <UiButton type="submit" variant="primary" :disabled="action.pending.value">Save credentials</UiButton>
            </div>
          </form>
        </div>
      </div>
    </Teleport>
    <RowMenu v-if="rowMenu.open" :actions="rowActions" :x="rowMenu.x" :y="rowMenu.y" @pick="pickRowAction" @close="rowMenu.open = false" />
  </div></template>
