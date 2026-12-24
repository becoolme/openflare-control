<script setup lang="ts">
import { usePendingPurges } from '~/composables/usePendingPurges'
import { useVisiblePolling } from '~/composables/useVisiblePolling'
import { useI18n } from '~/composables/useI18n'
import { useResourceListFilter } from '~/composables/useResourceListFilter'

definePageMeta({
  nav: 'KV',
  crumbs: () => [{ label: 'storage', to: '/storage' }, { label: 'kv' }],
})
const { t } = useI18n()
const { activeCell, resolving: cellResolving } = useCellSelection()
const { activeTeam, teams, refresh: refreshTeams } = useTeamSelection()
const action = useAction()
onMounted(() => { if (teams.value.length === 0) void refreshTeams() })

const { data, pending, error, refresh } = useLazyAsyncData(
  () => `kv:${activeCell.value}`,
  () =>
    activeCell.value
      ? consoleApi<{ namespaces: KvNamespaceInfo[] }>(`/api/v1/cells/${encodeURIComponent(activeCell.value)}/kv/namespaces`)
      : Promise.resolve(null),
  { watch: [activeCell] }
)
const items = computed(() => data.value?.namespaces ?? [])
const purges = usePendingPurges('kv')
const purgePending = computed(() => purges.anyListed(items.value.map((n) => n.namespaceId)))
useVisiblePolling(() => refresh(), 3000, purgePending)

const query = useResourceListFilter('kv', activeCell)
const filtered = computed(() => {
  const q = query.value.trim().toLowerCase()
  if (!q) return items.value
  return items.value.filter((n) => n.title.toLowerCase().includes(q) || n.namespaceId.toLowerCase().includes(q))
})

/* create */
const createOpen = ref(false)
const createName = ref('')
const createError = ref<string | null>(null)
async function submitCreate() {
  createError.value = null
  const title = createName.value.trim()
  if (!title || title.length > 63) {
    createError.value = t('kv.nameHint')
    return
  }
  const done = await action.run(() => apiCreateKv(activeCell.value, activeTeam.value, title), { success: t('kv.created', { name: title }) })
  if (done !== undefined) {
    createOpen.value = false
    createName.value = ''
    await refresh()
  } else createError.value = action.error.value || t('kv.createFailed')
}

/* row menu + delete */
const rowMenu = reactive<{ open: boolean; x: number; y: number; item: KvNamespaceInfo | null }>({ open: false, x: 0, y: 0, item: null })
function openRowMenu(event: MouseEvent, it: KvNamespaceInfo) {
  event.preventDefault()
  event.stopPropagation()
  rowMenu.x = Math.min(event.clientX, window.innerWidth - 200)
  rowMenu.y = Math.min(event.clientY, window.innerHeight - 150)
  rowMenu.item = it
  rowMenu.open = true
}
const rowActions = computed(() => [
  { key: 'open', label: t('kv.open'), icon: 'chev' },
  { key: 'delete', label: t('kv.delete'), icon: 'trash', danger: true },
])
const router = useRouter()
const confirmDelete = ref(false)
function pickRowAction(key: string) {
  const it = rowMenu.item
  rowMenu.open = false
  if (!it) return
  if (key === 'open') void router.push(`/kv/${encodeURIComponent(it.namespaceId)}`)
  if (key === 'delete') confirmDelete.value = true
}
async function submitDelete() {
  const it = rowMenu.item
  if (!it) return
  const done = await action.run(() => apiDeleteKv(activeCell.value, it.namespaceId), { success: t('kv.deleteStarted') })
  if (done !== undefined) {
    confirmDelete.value = false
    purges.mark(it.namespaceId)
    await refresh()
  }
}
</script>

<template><div class="wrap pg-kv-list" style="display: flex; flex-direction: column; gap: 20px">
    <div style="display: flex; align-items: flex-end; justify-content: space-between; gap: 16px">
      <div>
        <div class="gl" style="margin-bottom: 6px">{{ t('nav.group.storage') }}</div>
        <h1 style="margin: 0; font-size: 26px; font-weight: 600; letter-spacing: -0.03em">{{ t('kv.title') }}</h1>
        <p class="muted" style="margin: 6px 0 0; font-size: 13.5px">{{ t('kv.subtitle') }}</p>
      </div>
      <UiButton variant="primary" @click="createOpen = true"><UiIcon name="plus" />{{ t('kv.create') }}</UiButton>
    </div>

    <section class="card" style="padding: 0">
      <div style="display: flex; gap: 10px; align-items: center; padding: 12px 14px; border-bottom: 1px solid var(--b1)">
        <div class="inp" style="width: 280px; display: flex; align-items: center; gap: 8px; padding: 0 10px">
          <UiIcon name="search" />
          <input v-model="query" type="search" :placeholder="t('kv.filterPlaceholder')" :aria-label="t('kv.filterAria')" style="background: none; border: none; outline: none; color: inherit; font: inherit; width: 100%; padding: 7px 0" />
        </div>
        <div style="flex: 1"></div>
        <span v-if="data && !cellResolving" class="muted" style="font-size: 12.5px">{{ t('kv.filteredCount', { filtered: filtered.length, total: items.length }) }}</span>
      </div>
      <table class="tbl">
        <thead><tr><th>{{ t('kv.table.namespace') }}</th><th>{{ t('common.team') }}</th><th></th></tr></thead>
        <tbody>
          <UiSkeletonRows v-if="cellResolving || (pending && !data)" :cols="3" />
          <tr v-else-if="error"><td colspan="3" style="padding: 18px; color: var(--err)"><span role="alert">{{ error.message }}</span><UiButton variant="secondary" size="sm" style="margin-left: 10px" @click="refresh()">{{ t('common.retry') }}</UiButton></td></tr>
          <tr v-else-if="filtered.length === 0"><td colspan="3" class="muted" style="padding: 18px">{{ items.length === 0 ? t('kv.empty') : t('kv.noMatches') }}</td></tr>
          <UiLinkRow v-for="n in (error ? [] : filtered)" :key="n.namespaceId" :to="`/kv/${encodeURIComponent(n.namespaceId)}`" @contextmenu="openRowMenu($event, n)">
            <td><div class="nm"><NuxtLink :to="`/kv/${encodeURIComponent(n.namespaceId)}`">{{ n.title }}</NuxtLink></div><div class="sm">{{ n.namespaceId }}</div></td>
            <td><span class="wk">{{ n.teamId }}</span></td>
            <td style="text-align: right"><UiIconButton icon="more" :size="15" :label="t('common.moreActionsFor', { name: n.title || n.namespaceId })" @click.stop="openRowMenu($event, n)" /></td>
          </UiLinkRow>
        </tbody>
      </table>
    </section>

    <UiDialog :open="createOpen" width="420px" @close="createOpen = false">
      <template #title>{{ t('kv.createTitle') }}</template>
      <form class="dlg-body" @submit.prevent="submitCreate">
            <label>{{ t('kv.titleLabel') }} <input v-model="createName" class="inp" :placeholder="t('kv.titlePlaceholder')" autofocus /></label>
            <p v-if="createError" style="color: var(--err); font-size: 12.5px; margin: 0">{{ createError }}</p>
            <div class="dlg-acts">
              <UiButton variant="secondary" type="button" @click="createOpen = false">{{ t('common.cancel') }}</UiButton>
              <UiButton variant="primary" type="submit" :disabled="action.pending.value">{{ t('common.create') }}</UiButton>
            </div>
          </form>
    </UiDialog>
    <UiDialog :open="confirmDelete" width="400px" alert @close="confirmDelete = false">
      <template #title>{{ t('kv.deleteTitle', { name: rowMenu.item?.title ?? '' }) }}</template>
      <div class="dlg-body">
            <p class="muted" style="font-size: 13px; margin: 0">{{ t('kv.deleteBody') }}</p>
            <div class="dlg-acts">
              <UiButton variant="secondary" @click="confirmDelete = false">{{ t('common.cancel') }}</UiButton>
              <UiButton variant="primary" style="background: var(--err)" :disabled="action.pending.value" @click="submitDelete">{{ t('common.delete') }}</UiButton>
            </div>
          </div>
    </UiDialog>
    <RowMenu v-if="rowMenu.open" :actions="rowActions" :x="rowMenu.x" :y="rowMenu.y" @pick="pickRowAction" @close="rowMenu.open = false" />
  </div></template>
