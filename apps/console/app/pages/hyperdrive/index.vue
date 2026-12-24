<script setup lang="ts">
import { useI18n } from '~/composables/useI18n'
import { useDirtyGuard } from '~/composables/useDirtyGuard'
import { useResourceListFilter } from '~/composables/useResourceListFilter'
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
const { t } = useI18n()
const { activeCell, resolving: cellResolving } = useCellSelection()
const { activeTeam, teams, refresh: refreshTeams } = useTeamSelection()
const action = useAction()
onMounted(() => { if (teams.value.length === 0) void refreshTeams() })

const { data, pending, error, refresh } = useLazyAsyncData(
  () => `hyperdrive:${activeCell.value}`,
  () =>
    activeCell.value
      ? consoleApi<{ hyperdrives: HyperdriveRow[] }>(`/api/v1/cells/${encodeURIComponent(activeCell.value)}/hyperdrive`)
      : Promise.resolve(null),
  { watch: [activeCell] }
)
const items = computed(() => data.value?.hyperdrives ?? [])

const hyperdrivePath = (h: HyperdriveRow) => `/hyperdrive/${encodeURIComponent(h.name)}?id=${encodeURIComponent(h.hyperdrive_id)}`

const query = useResourceListFilter('hyperdrive', activeCell)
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
const createDirty = computed(
  () =>
    createOpen.value &&
    (createName.value !== '' ||
      createOrigin.value !== '' ||
      createUser.value !== '' ||
      createPassword.value !== '')
)
useDirtyGuard(createDirty)
// Live feedback while typing: connection parameters the runtime applies
// (?sslmode=…) stay on the origin, but ones it does not understand are a
// certain plane rejection — surface that before the round trip.
const paramIssues = computed(() => {
  const raw = createOrigin.value.trim()
  const encoding = userinfoEncodingProblem(raw, t)
  if (encoding) return [encoding]
  return (parseHyperdriveOrigin(raw)?.paramIssueDetails ?? []).map((issue) =>
    hyperdriveParamIssueText(issue, t)
  )
})
const showCreatePassword = ref(false)
/** Move credentials embedded in the connection string into the separate
 *  (masked) fields as soon as a URL is pasted or the field is left, so the
 *  password does not sit in a plain-text input. */
function splitOriginCredentials() {
  const raw = createOrigin.value.trim()
  if (!raw || userinfoEncodingProblem(raw)) return
  const parsed = parseHyperdriveOrigin(raw)
  if (!parsed || (!parsed.user && !parsed.password)) return
  createOrigin.value = parsed.origin
  if (!createUser.value.trim() && parsed.user) createUser.value = parsed.user
  if (!createPassword.value && parsed.password) createPassword.value = parsed.password
}
/** Take the pasted text straight from the clipboard event so credentials
 *  are split out before the URL ever renders in the plain-text input. */
function onOriginPaste(e: ClipboardEvent) {
  const text = e.clipboardData?.getData('text')?.trim()
  if (!text || !/^postgres(ql)?:\/\//i.test(text)) return
  e.preventDefault()
  createOrigin.value = text
  splitOriginCredentials()
}
async function submitCreate() {
  createError.value = null
  const name = createName.value.trim()
  if (!/^[a-z0-9][a-z0-9-]{0,62}$/.test(name)) {
    createError.value = t('hyperdrive.error.nameInvalid')
    return
  }
  // A connection URI may embed credentials (postgres://user:pass@host/db) —
  // they are split out here because the plane stores them write-only and never
  // in the origin. Fields already filled win over the URI.
  const encoding = userinfoEncodingProblem(createOrigin.value.trim(), t)
  if (encoding) {
    createError.value = encoding
    return
  }
  const parsed = parseHyperdriveOrigin(createOrigin.value.trim())
  if (!parsed) {
    createError.value = t('hyperdrive.error.originInvalid')
    return
  }
  if (parsed.paramIssues.length > 0) {
    createError.value = t('hyperdrive.error.connectionParameters', {
      issues: parsed.paramIssueDetails.map((issue) => hyperdriveParamIssueText(issue, t)).join('; '),
    })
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
    createError.value = t('hyperdrive.error.credentialsRequired')
    return
  }
  let created = false
  await action.run(async () => {
    await apiCreateHyperdrive(activeCell.value, activeTeam.value, name, parsed.origin, { user, password })
    created = true
  }, { success: t('hyperdrive.created') })
  if (created) {
    createOpen.value = false
    createName.value = ''
    createOrigin.value = ''
    createUser.value = ''
    createPassword.value = ''
    await refresh()
  } else createError.value = action.error.value ?? t('hyperdrive.error.createFailed')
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
const connectionOpen = ref(false)
watch(activeCell, () => { connectionOpen.value = false; rowMenu.open = false })
async function onConnectionSaved() {
  connectionOpen.value = false
  await refresh()
}
const rowActions = computed(() => [{ key: 'open', label: t('hyperdrive.open'), icon: 'chev' }, { key: 'connection', label: t('hyperdrive.editConnection'), icon: 'key' }, { key: 'delete', label: t('common.delete'), icon: 'trash', danger: true }])
const router = useRouter()
const confirmDelete = ref(false)
/** Workers whose versions bind the config being deleted — the plane refuses
 *  the delete (409) while any exist, so the dialog lists them instead. */
const deleteBound = ref<{ workerId: string; name: string; teamId: string; active: boolean }[] | null>(null)
const deleteBoundError = ref('')
const deleteBoundLoading = computed(() => deleteBound.value === null && !deleteBoundError.value)
async function loadDeleteBound(it: HyperdriveRow) {
  deleteBound.value = null
  deleteBoundError.value = ''
  try {
    const data = await consoleApi<{ workers: { workerId: string; name: string; teamId: string; active: boolean }[] }>(
      `/api/v1/cells/${encodeURIComponent(activeCell.value)}/hyperdrive/${encodeURIComponent(it.hyperdrive_id)}/workers`
    )
    if (rowMenu.item === it) deleteBound.value = data.workers
  } catch (e) {
    if (rowMenu.item === it) deleteBoundError.value = e instanceof Error ? e.message : String(e)
  }
}
function pickRowAction(key: string) {
  const it = rowMenu.item
  rowMenu.open = false
  if (!it) return
  if (key === 'open') void router.push(hyperdrivePath(it))
  if (key === 'connection') connectionOpen.value = true
  if (key === 'delete') {
    confirmDelete.value = true
    void loadDeleteBound(it)
  }
}
async function submitDelete() {
  const it = rowMenu.item
  if (!it) return
  if (deleteBoundLoading.value || (deleteBound.value && deleteBound.value.length > 0)) return
  let deleted = false
  await action.run(async () => {
    await apiDeleteHyperdrive(activeCell.value, it.hyperdrive_id)
    deleted = true
  }, { success: t('hyperdrive.deleted') })
  if (deleted) {
    confirmDelete.value = false
    await refresh()
  }
}
</script>

<template><div class="wrap pg-hyperdrive-list" style="display: flex; flex-direction: column; gap: 20px">
    <div style="display: flex; align-items: flex-end; justify-content: space-between; gap: 16px">
      <div>
        <div class="gl" style="margin-bottom: 6px">{{ t('nav.group.storage') }}</div>
        <h1 style="margin: 0; font-size: 26px; font-weight: 600; letter-spacing: -0.03em">{{ t('hyperdrive.title') }}</h1>
        <p class="muted" style="margin: 6px 0 0; font-size: 13.5px">{{ t('hyperdrive.subtitle') }}</p>
      </div>
      <UiButton variant="primary" @click="createOpen = true"><UiIcon name="plus" />{{ t('hyperdrive.createConfig') }}</UiButton>
    </div>

    <section class="card" style="padding: 0">
      <div style="display: flex; gap: 10px; align-items: center; padding: 12px 14px; border-bottom: 1px solid var(--b1)">
        <div class="inp" style="width: 280px; display: flex; align-items: center; gap: 8px; padding: 0 10px">
          <UiIcon name="search" />
          <input v-model="query" type="search" :placeholder="t('hyperdrive.filterPlaceholder')" :aria-label="t('common.filter')" style="background: none; border: none; outline: none; color: inherit; font: inherit; width: 100%; padding: 7px 0" />
        </div>
        <div style="flex: 1"></div>
        <span v-if="data && !cellResolving" class="muted" style="font-size: 12.5px">{{ t('hyperdrive.ofCount', { from: filtered.length, total: items.length }) }}</span>
      </div>
      <table class="tbl">
        <thead><tr><th>{{ t('hyperdrive.table.config') }}</th><th>{{ t('hyperdrive.table.origin') }}</th><th>{{ t('common.team') }}</th><th>{{ t('hyperdrive.table.credentials') }}</th><th>{{ t('hyperdrive.table.cache') }}</th><th></th></tr></thead>
        <tbody>
          <UiSkeletonRows v-if="cellResolving || (pending && !data)" :cols="8" />
          <tr v-else-if="error"><td colspan="8" style="padding: 18px; color: var(--err)"><span role="alert">{{ error.message }}</span><UiButton variant="secondary" size="sm" style="margin-left: 10px" :disabled="pending" @click="refresh()">{{ t('common.retry') }}</UiButton></td></tr>
          <tr v-else-if="items.length === 0"><td colspan="8" class="muted" style="padding: 18px">{{ t('hyperdrive.empty') }}</td></tr>
          <UiNoMatchesRow v-else-if="filtered.length === 0" :colspan="8" @clear="query = ''" />
          <UiLinkRow v-for="h in filtered" :key="h.hyperdrive_id" :to="hyperdrivePath(h)" @contextmenu="openRowMenu($event, h)">
            <td><div class="nm"><NuxtLink :to="hyperdrivePath(h)">{{ h.name }}</NuxtLink></div><div class="sm">{{ h.hyperdrive_id }}</div></td>
            <td class="mono sm" :title="elideSslRootCert(h.origin)" style="overflow-wrap: anywhere; max-width: 360px">{{ elideSslRootCert(h.origin) }}</td>
            <td><span class="wk">{{ h.team_id }}</span></td>
            <td><UiBadge :tone="h.credentialConfigured ? 'ok' : 'warn'">{{ h.credentialConfigured ? t('hyperdrive.credential.configured') : t('hyperdrive.credential.missing') }}</UiBadge></td>
            <td><UiBadge tone="neu" :title="t('hyperdrive.cacheTitle')">{{ h.caching ? t('hyperdrive.cacheOn') : t('hyperdrive.cacheOff') }}</UiBadge></td>
            <td style="text-align: right"><UiIconButton icon="more" :size="15" :label="t('common.moreActionsFor', { name: h.name })" @click.stop="openRowMenu($event, h)" /></td>
          </UiLinkRow>
        </tbody>
      </table>
    </section>

    <UiDialog :open="createOpen" width="420px" @close="createOpen = false">
      <template #title>{{ t('hyperdrive.createConfig') }}</template>
      <form class="dlg-body" @submit.prevent="submitCreate">
            <label>{{ t('common.name') }} <input v-model="createName" class="inp" :placeholder="t('hyperdrive.namePlaceholder')" autofocus /></label>
            <label>{{ t('hyperdrive.connectionString') }} <input v-model="createOrigin" class="inp mono" placeholder="postgres://user:pass@host:5432/dbname?sslmode=require" autocomplete="off" spellcheck="false" @paste="onOriginPaste" @blur="splitOriginCredentials" /></label>
            <p class="dlg-hint" style="margin: 0">{{ t('hyperdrive.credentialsHint') }}</p>
            <p v-for="issue in paramIssues" :key="issue" style="color: var(--warn); font-size: 12.5px; margin: 0">
              {{ t('hyperdrive.paramProblem', { issue }) }}
            </p>
            <div class="dlg-row">
              <label class="dlg-field">{{ t('hyperdrive.username') }} <input v-model="createUser" class="inp" :placeholder="t('hyperdrive.ifNotInUri')" autocomplete="off" maxlength="128" /></label>
              <label class="dlg-field">{{ t('hyperdrive.password') }}
                <span style="display: flex; gap: 6px; align-items: center">
                  <input v-model="createPassword" class="inp" :placeholder="t('hyperdrive.ifNotInUri')" :type="showCreatePassword ? 'text' : 'password'" :aria-label="t('hyperdrive.password')" maxlength="1024" autocomplete="new-password" style="flex: 1; min-width: 0" />
                  <UiButton variant="secondary" type="button" :aria-label="showCreatePassword ? t('hyperdrive.hidePassword') : t('hyperdrive.showPassword')" @click="showCreatePassword = !showCreatePassword">{{ showCreatePassword ? t('hyperdrive.hide') : t('hyperdrive.show') }}</UiButton>
                </span>
              </label>
            </div>
            <p v-if="createError" style="color: var(--err); font-size: 12.5px; margin: 0">{{ createError }}</p>
            <div class="dlg-acts">
              <UiButton variant="secondary" type="button" @click="createOpen = false">{{ t('common.cancel') }}</UiButton>
              <UiButton variant="primary" type="submit" :disabled="action.pending.value">{{ t('common.create') }}</UiButton>
            </div>
          </form>
    </UiDialog>
    <UiDialog :open="confirmDelete" width="400px" alert @close="confirmDelete = false">
      <template #title>{{ t('hyperdrive.deleteTitle', { name: rowMenu.item?.name ?? '' }) }}</template>
      <div class="dlg-body">
            <template v-if="deleteBound && deleteBound.length > 0">
              <p class="muted" style="font-size: 13px; margin: 0">{{ t('hyperdrive.deleteBoundBody', { target: deleteBound.length === 1 ? t('hyperdrive.thisWorker') : t('hyperdrive.theseWorkers', { count: deleteBound.length }) }) }}</p>
              <ul style="margin: 0; padding-left: 18px; font-size: 13px; max-height: 180px; overflow-y: auto">
                <li v-for="w in deleteBound" :key="w.workerId"><NuxtLink :to="workerPath(w)" class="mono">{{ w.name }}</NuxtLink> <span class="muted">· {{ w.active ? t('hyperdrive.activeVersion') : t('hyperdrive.olderVersion') }}</span></li>
              </ul>
            </template>
            <p v-else class="muted" style="font-size: 13px; margin: 0">
              {{ deleteBound ? t('hyperdrive.noWorkerBinds') : deleteBoundError ? t('hyperdrive.boundWorkersUnknown', { error: deleteBoundError }) : t('hyperdrive.checkingBoundWorkers') }} {{ t('hyperdrive.cannotUndo') }}
            </p>
            <div class="dlg-acts">
              <UiButton variant="secondary" @click="confirmDelete = false">{{ t('common.cancel') }}</UiButton>
              <UiButton variant="primary" style="background: var(--err)" :disabled="action.pending.value || deleteBoundLoading || (!!deleteBound && deleteBound.length > 0)" @click="submitDelete">{{ t('common.delete') }}</UiButton>
            </div>
          </div>
    </UiDialog>
    <HyperdriveConnectionDialog v-if="connectionOpen && rowMenu.item" :cell="activeCell" :hyperdrive="rowMenu.item" @close="connectionOpen = false" @saved="onConnectionSaved" />
    <RowMenu v-if="rowMenu.open" :actions="rowActions" :x="rowMenu.x" :y="rowMenu.y" @pick="pickRowAction" @close="rowMenu.open = false" />
  </div></template>
