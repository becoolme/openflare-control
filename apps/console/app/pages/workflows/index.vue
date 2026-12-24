<script setup lang="ts">
import I18nText from '~/components/I18nText.vue'
import type { ServiceCatalog } from '../../composables/useConsoleApi'
import type { WorkflowStatsInfo } from '../../composables/workflowApiTypes'
import { useI18n } from '~/composables/useI18n'
definePageMeta({
  nav: 'Workflows',
  crumbs: () => [{ label: 'workers', to: '/workers' }, { label: 'workflows' }],
})
const { t } = useI18n()
const { activeCell, resolving: cellResolving } = useCellSelection()
const { data, pending, error, refresh } = useLazyAsyncData(
  () => `workflows:${activeCell.value}`,
  () =>
    activeCell.value
      ? consoleApi<ServiceCatalog>(
          `/api/v1/cells/${encodeURIComponent(activeCell.value)}/services`
        )
      : Promise.resolve(null),
  { watch: [activeCell] }
)
const workflows = computed(() => data.value?.workflows ?? [])
type WorkflowRow = ServiceCatalog['workflows'][number]
const STATS_BATCH_SIZE = 100
const statsById = ref<Record<string, WorkflowStatsInfo>>({})
/* Workflows whose stats request failed: their cells read "unavailable"
 * (not still-loading) and the header totals note them as excluded. */
const failedStats = ref<Record<string, boolean>>({})
const statsLoading = ref(false)
const statsLimit = ref(STATS_BATCH_SIZE)
let statsSeq = 0
const failedCount = computed(() => Object.keys(failedStats.value).length)
const statsCoveredCount = computed(() => Math.min(workflows.value.length, statsLimit.value))
const statsUnloadedCount = computed(() =>
  Math.max(0, workflows.value.length - statsCoveredCount.value)
)
const coveredStatsIds = computed(
  () =>
    new Set(workflows.value.slice(0, statsCoveredCount.value).map((w) => w.workflowId))
)
const listLoading = computed(() => (pending.value && !data.value) || Boolean(cellResolving?.value))
/** Sums over nothing are not zero: hold them back until stats answered. */
const totalsLoading = computed(
  () => listLoading.value || (statsLoading.value && Object.keys(statsById.value).length === 0)
)
const totalInstances = computed(() =>
  Object.values(statsById.value).reduce((n, s) => n + (s.instances ?? 0), 0)
)
const totalStorage = computed(() =>
  Object.values(statsById.value).reduce((n, s) => n + (s.storageBytes ?? 0), 0)
)
const totalOps = computed(() =>
  Object.values(statsById.value).reduce((n, s) => n + s.ops, 0)
)
const totalPending = computed(() =>
  Object.values(statsById.value).reduce((n, s) => n + s.pendingOps, 0)
)
async function fetchStats(cell: string, w: WorkflowRow) {
  const [teamId, ...nameParts] = w.workerId.split(':')
  const name = nameParts.join(':')
  try {
    const stats = await consoleApi<WorkflowStatsInfo>(
      `/api/v1/cells/${encodeURIComponent(cell)}/teams/${encodeURIComponent(teamId ?? '')}/workers/${encodeURIComponent(name)}/workflows/${encodeURIComponent(w.name)}/stats`
    )
    return [w.workflowId, stats] as const
  } catch {
    return [w.workflowId, null] as const
  }
}
async function loadStats() {
  const seq = ++statsSeq
  if (!activeCell.value) {
    statsById.value = {}
    failedStats.value = {}
    statsLoading.value = false
    return
  }
  statsLoading.value = true
  failedStats.value = {}
  const cell = activeCell.value
  const rowsToLoad = workflows.value.slice(0, statsCoveredCount.value)
  const entries: (readonly [string, WorkflowStatsInfo | null])[] = []
  for (let at = 0; at < rowsToLoad.length; at += STATS_BATCH_SIZE) {
    const batch = await Promise.all(
      rowsToLoad.slice(at, at + STATS_BATCH_SIZE).map((w) => fetchStats(cell, w))
    )
    if (seq !== statsSeq) return
    entries.push(...batch)
  }
  if (seq !== statsSeq) return
  statsLoading.value = false
  const ok: Record<string, WorkflowStatsInfo> = {}
  const failed: Record<string, boolean> = {}
  for (const [id, stats] of entries) {
    if (stats) ok[id] = stats
    else failed[id] = true
  }
  statsById.value = ok
  failedStats.value = failed
}
async function loadNextStatsBatch() {
  if (statsLoading.value || statsUnloadedCount.value === 0) return
  const seq = ++statsSeq
  const cell = activeCell.value
  const start = statsCoveredCount.value
  const end = Math.min(workflows.value.length, start + STATS_BATCH_SIZE)
  const rowsToLoad = workflows.value.slice(start, end)
  if (!cell || rowsToLoad.length === 0) return
  statsLimit.value = end
  statsLoading.value = true
  const entries = await Promise.all(rowsToLoad.map((w) => fetchStats(cell, w)))
  if (seq !== statsSeq) return
  statsLoading.value = false
  const ok = { ...statsById.value }
  const failed = { ...failedStats.value }
  for (const [id, stats] of entries) {
    if (stats) {
      ok[id] = stats
      delete failed[id]
    } else {
      delete ok[id]
      failed[id] = true
    }
  }
  statsById.value = ok
  failedStats.value = failed
}
function statsState(w: WorkflowRow): 'failed' | 'unloaded' | 'loaded' | 'pending' {
  if (failedStats.value[w.workflowId]) return 'failed'
  if (!coveredStatsIds.value.has(w.workflowId)) return 'unloaded'
  if (statsById.value[w.workflowId]) return 'loaded'
  return 'pending'
}
watch(activeCell, () => {
  statsById.value = {}
  failedStats.value = {}
})
watch(
  [activeCell, workflows],
  () => {
    statsLimit.value = STATS_BATCH_SIZE
    for (const id of Object.keys(statsById.value)) {
      if (!coveredStatsIds.value.has(id)) delete statsById.value[id]
    }
    for (const id of Object.keys(failedStats.value)) {
      if (!coveredStatsIds.value.has(id)) delete failedStats.value[id]
    }
    void loadStats()
  },
  { immediate: true }
)

/* real search */
const query = ref('')
const filtered = computed(() => {
  const q = query.value.trim().toLowerCase()
  if (!q) return workflows.value
  return workflows.value.filter(
    (w) =>
      w.name.toLowerCase().includes(q) ||
      w.className.toLowerCase().includes(q) ||
      w.workerId.toLowerCase().includes(q)
  )
})

const action = useAction()
const dialogOpen=ref(false)
const editing=ref<ServiceCatalog['workflows'][number]|null>(null)
function showForm(workflow:ServiceCatalog['workflows'][number]|null){
  editing.value=workflow
  dialogOpen.value=true
}
const publication=ref<{cell:string;revision:number|null}|null>(null)
const deleteConflict=ref('')
const deleteNotice=ref('')
watch(activeCell,()=>{publication.value=null;dialogOpen.value=false;rowMenu.open=false;confirmDelete.value=false;deleteConflict.value='';deleteNotice.value=''})
async function saved(revision:number|null){
  publication.value={cell:activeCell.value,revision}
  deleteNotice.value=''
  dialogOpen.value=false
  await refresh()
}

/* delete via row menu */
const rowMenu = reactive<{ open: boolean; x: number; y: number; item: ServiceCatalog['workflows'][number] | null }>({ open: false, x: 0, y: 0, item: null })
function openRowMenu(event: MouseEvent, it: ServiceCatalog['workflows'][number]) {
  event.preventDefault()
  event.stopPropagation()
  rowMenu.x = Math.min(event.clientX, window.innerWidth - 200)
  rowMenu.y = Math.min(event.clientY, window.innerHeight - 150)
  rowMenu.item = it
  rowMenu.open = true
}
const rowActions = computed(() => [
  { key: 'open', label: t('workflows.openWorkflow'), icon: 'chev' },
  { key: 'edit', label: t('workflows.editSettings'), icon: 'settings' },
  { key: 'delete', label: t('workflows.deleteWorkflow'), icon: 'trash', danger: true },
])
const router = useRouter()
const confirmDelete = ref(false)
function pickRowAction(key: string) {
  const it = rowMenu.item
  rowMenu.open = false
  if (!it) return
  if (key === 'open') void router.push(`/workflows/${encodeURIComponent(it.name)}?workerId=${encodeURIComponent(it.workerId)}`)
  if (key === 'edit') showForm(it)
  if (key === 'delete') { deleteConflict.value = ''; deleteNotice.value = ''; confirmDelete.value = true }
}
async function submitDelete() {
  const it = rowMenu.item
  if (!it) return
  const [teamId, ...nameParts] = it.workerId.split(':')
  const workerName = nameParts.join(':')
  const cell = activeCell.value
  const done = await action.run(
    () =>
      consoleApi<{revision:number|null}>(
        `/api/v1/cells/${encodeURIComponent(activeCell.value)}/teams/${encodeURIComponent(teamId ?? '')}/workers/${encodeURIComponent(workerName)}/workflows/${encodeURIComponent(it.name)}?workerId=${encodeURIComponent(it.workerId)}`,
        { method: 'DELETE',headers:{'if-match':'"'+it.configEtag+'"'} }
      ),
    { success: t('workflows.deleted', { name: it.name }) }
  )
  if (done !== undefined && cell===activeCell.value) {
    publication.value={cell,revision:done.revision}
    deleteConflict.value = ''
    confirmDelete.value = false
    await refresh()
    return
  }
  if (done === undefined && cell===activeCell.value && action.errorDetail.value?.status === 412) {
    // The list row's etag was stale (someone else saved first). Reload the
    // list and re-point the confirm dialog at the fresh row so a reviewed
    // re-delete uses the current token instead of looping on the stale one.
    const message = action.errorDetail.value.message
    let refreshed = false
    try {
      await refresh()
      // useLazyAsyncData captures fetch failures in its error ref instead
      // of rejecting, so a resolved refresh with an error is not a reload.
      refreshed = !error.value
    } catch {
      refreshed = false
    }
    if (cell!==activeCell.value) return
    const fresh = refreshed ? (data.value?.workflows ?? []).find((w) => w.workflowId === it.workflowId) : undefined
    if (fresh) {
      rowMenu.item = fresh
      deleteConflict.value = t('workflows.deleteConflictRefreshed', { message })
    } else if (refreshed) {
      confirmDelete.value = false
      deleteNotice.value = t('workflows.deleteGoneNotice')
    } else {
      deleteConflict.value = t('workflows.deleteConflictRefreshFailed', { message })
    }
  }
}
</script>

<template><div class="wrap pg-workflows-list" style="display: flex; flex-direction: column; gap: 20px">

    <div style="display: flex; align-items: flex-end; justify-content: space-between; gap: 16px">
      <div>
        <div class="gl" style="margin-bottom: 6px">{{ t('nav.group.compute') }}</div>
        <h1 style="margin: 0; font-size: 26px; font-weight: 600; letter-spacing: -0.03em">{{ t('nav.Workflows') }}</h1>
        <p class="muted" style="margin: 6px 0 0; font-size: 13.5px">
          <I18nText keypath="workflows.subtitle">
            <template #manifest
              ><span class="mono" style="color: var(--t2)">[[workflows]]</span></template
            >
          </I18nText>
        </p>
      </div>
      <UiButton variant="primary" @click="showForm(null)"><UiIcon name="plus" />{{ t('workflows.create') }}</UiButton>
    </div>

    <div style="display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 12px">
      <UiMetricCard :label="t('nav.Workflows')"><template #value><UiSkeleton v-if="listLoading" width="40px" height="22px" /><template v-else>{{ workflows.length }}</template></template><UiMetricFoot>{{ activeCell || t('common.noCellSelected') }}</UiMetricFoot></UiMetricCard>
      <UiMetricCard :label="t('workflows.instances')"><template #value><UiSkeleton v-if="totalsLoading" width="56px" height="22px" /><UiNum v-else :value="totalInstances" /></template><UiMetricFoot><UiNum :value="totalsLoading ? null : totalStorage" kind="bytes" /> {{ t('workflows.onDisk') }}<template v-if="statsUnloadedCount"> · {{ t('workflows.statsCoverage', { covered: statsCoveredCount, total: workflows.length }) }}</template><template v-if="failedCount"> · {{ t('workflows.unavailableExcluded', { count: failedCount }) }}</template></UiMetricFoot></UiMetricCard>
      <UiMetricCard :label="t('workflows.ops')" :hint="t('workflows.allTime')"><template #value><UiSkeleton v-if="totalsLoading" width="56px" height="22px" /><UiNum v-else :value="totalOps" /></template><UiMetricFoot><UiNum :value="totalsLoading ? null : totalPending" /> {{ t('workflows.pendingSuffix') }}</UiMetricFoot></UiMetricCard>
      <UiMetricCard :label="t('workflows.perStateCounters')"><template #value>—</template><UiMetricFoot>{{ t('workflows.noStatusIndex') }}</UiMetricFoot></UiMetricCard>
    </div>

    <ConfigPublication v-if="publication" v-bind="publication" />
    <p v-if="deleteNotice" role="status" data-test="workflow-delete-notice">{{ deleteNotice }}</p>
    <section class="card" style="padding: 0">
      <UiTabs style="padding: 0 10px">
        <UiTab to="/workers">{{ t('nav.Workers') }}</UiTab>
        <UiTab active>{{ t('nav.Workflows') }} <span v-if="!listLoading" class="mono dim">{{ workflows.length }}</span></UiTab>
      </UiTabs>
      <div style="display: flex; gap: 10px; align-items: center; padding: 12px 14px; border-bottom: 1px solid var(--b1)">
        <div class="inp" style="width: 280px; display: flex; align-items: center; gap: 8px; padding: 0 10px">
          <UiIcon name="search" />
          <input v-model="query" type="search" :placeholder="t('workflows.filterPlaceholder')" :aria-label="t('workflows.filterAria')" style="background: none; border: none; outline: none; color: inherit; font: inherit; width: 100%; padding: 7px 0" />
        </div>
        <div style="flex: 1"></div>
        <span v-if="!listLoading" class="muted" style="font-size: 12.5px">{{ t('hyperdrive.ofCount', { from: filtered.length, total: workflows.length }) }}</span>
      </div>
      <table class="tbl">
        <thead><tr><th>{{ t('workflows.table.workflow') }}</th><th>{{ t('workers.table.worker') }}</th><th>{{ t('workflows.table.class') }}</th><th style="text-align: right">{{ t('workflows.instances') }}</th><th style="text-align: right">{{ t('workflows.table.storage') }}</th><th style="text-align: right">{{ t('workflows.ops') }}</th><th style="text-align: right">{{ t('workflows.table.pending') }}</th><th>{{ t('workflows.table.sampled') }}</th><th>{{ t('workflows.table.admission') }}</th><th></th></tr></thead>
        <tbody>
          <UiSkeletonRows v-if="listLoading" :cols="10" :label="t('workflows.loading')" />
          <tr v-else-if="error"><td colspan="10" style="padding: 18px; color: var(--err)"><span role="alert">{{ error.message }}</span><UiButton variant="secondary" size="sm" style="margin-left: 10px" :disabled="pending" @click="refresh()">{{ t('common.retry') }}</UiButton></td></tr>
          <tr v-else-if="workflows.length === 0"><td colspan="10" class="muted" style="padding: 18px">{{ t('workflows.empty') }}</td></tr>
          <UiNoMatchesRow v-else-if="filtered.length === 0" :colspan="10" @clear="query = ''" />
          <tr v-for="w in filtered" :key="w.workflowId" @contextmenu="openRowMenu($event, w)">
            <td><div class="nm"><NuxtLink :to="`/workflows/${encodeURIComponent(w.name)}?workerId=${encodeURIComponent(w.workerId)}`">{{ w.name }}</NuxtLink></div><div class="sm">{{ w.workflowId }}</div></td>
            <td><span class="wk">{{ w.workerId }}</span></td>
            <td class="num muted">{{ w.className }}</td>
            <td class="num" style="text-align: right"><UiSkeleton v-if="statsState(w) === 'pending' && statsLoading" width="48px" height="14px" /><template v-else>{{ statsState(w) === 'failed' ? t('common.unavailable') : statsState(w) === 'unloaded' ? t('workflows.statsNotLoaded') : (statsById[w.workflowId]?.instances ?? '—') }}</template></td>
            <td class="num dim" style="text-align: right"><template v-if="statsState(w) === 'failed'">{{ t('common.unavailable') }}</template><template v-else-if="statsState(w) === 'unloaded'">{{ t('workflows.statsNotLoaded') }}</template><UiSkeleton v-else-if="statsState(w) === 'pending' && statsLoading" width="48px" /><UiNum v-else :value="statsById[w.workflowId]?.storageBytes" kind="bytes" /></td>
            <td class="num dim" style="text-align: right"><UiSkeleton v-if="statsState(w) === 'pending' && statsLoading" width="48px" height="14px" /><template v-else>{{ statsState(w) === 'failed' ? t('common.unavailable') : statsState(w) === 'unloaded' ? t('workflows.statsNotLoaded') : (statsById[w.workflowId]?.ops ?? '—') }}</template></td>
            <td class="num dim" style="text-align: right"><UiSkeleton v-if="statsState(w) === 'pending' && statsLoading" width="48px" height="14px" /><template v-else>{{ statsState(w) === 'failed' ? t('common.unavailable') : statsState(w) === 'unloaded' ? t('workflows.statsNotLoaded') : (statsById[w.workflowId]?.pendingOps ?? '—') }}</template></td>
            <td class="num muted"><UiSkeleton v-if="statsState(w) === 'pending' && statsLoading" width="48px" height="14px" /><template v-else>{{ statsState(w) === 'failed' ? t('common.unavailable') : statsState(w) === 'unloaded' ? t('workflows.statsNotLoaded') : (statsById[w.workflowId]?.sampledAt ? new Date(statsById[w.workflowId]!.sampledAt!).toLocaleTimeString() : t('workflows.waiting')) }}</template></td>
            <td class="sm"><span class="mono">{{ w.admissionMode ?? 'reject' }}</span><div v-if="w.queueDepthLimit != null" class="sm muted">{{ t('workflows.table.queueDepth', { depth: w.queueDepthLimit }) }}</div></td>
            <td style="text-align: right"><UiIconButton icon="more" :size="15" :label="t('common.moreActionsFor', { name: w.name })" @click.stop="openRowMenu($event, w)" /></td>
          </tr>
        </tbody>
      </table>
      <div style="display: flex; align-items: center; justify-content: space-between; padding: 10px 14px; border-top: 1px solid var(--b1); font-size: 12.5px" class="muted">
        <span v-if="!listLoading">{{ t(filtered.length === 1 ? 'workflows.countOne' : 'workflows.countMany', { count: filtered.length }) }}</span>
        <span v-if="statsUnloadedCount || failedCount" style="display: inline-flex; align-items: center; gap: 12px">
          <span v-if="statsUnloadedCount">{{ t('workflows.statsCoverage', { covered: statsCoveredCount, total: workflows.length }) }}<UiButton variant="secondary" size="sm" style="margin-left: 10px" :loading="statsLoading" @click="loadNextStatsBatch()">{{ t(Math.min(STATS_BATCH_SIZE, statsUnloadedCount) === 1 ? 'workflows.loadStatsOne' : 'workflows.loadStatsMany', { count: Math.min(STATS_BATCH_SIZE, statsUnloadedCount) }) }}</UiButton></span>
          <span v-if="failedCount" role="alert" style="color: var(--err)">{{ t(failedCount === 1 ? 'workflows.statsExcludedOne' : 'workflows.statsExcludedMany', { count: failedCount }) }}<UiButton variant="secondary" size="sm" style="margin-left: 10px" :disabled="statsLoading" @click="loadStats()">{{ t('common.retry') }}</UiButton></span>
        </span>
      </div>
    </section>


    <WorkflowSettings v-if="dialogOpen" :cell="activeCell" :workflow="editing" @close="dialogOpen=false" @saved="saved" />
    <UiDialog :open="confirmDelete" width="400px" alert @close="confirmDelete = false">
      <template #title>{{ t('workflows.deleteTitle', { name: rowMenu.item?.name ?? '' }) }}</template>
      <div class="dlg-body">
            <p class="muted" style="font-size: 13px; margin: 0">{{ t('workflows.deleteBody') }}</p>
            <p v-if="deleteConflict" role="alert" style="color: var(--err); font-size: 13px; margin: 0" data-test="workflow-delete-conflict">{{ deleteConflict }}</p>
            <div class="dlg-acts">
              <UiButton variant="secondary" @click="confirmDelete = false">{{ t('common.cancel') }}</UiButton>
              <UiButton variant="primary" style="background: var(--err)" :disabled="action.pending.value" @click="submitDelete">{{ t('common.delete') }}</UiButton>
            </div>
          </div>
    </UiDialog>
    <RowMenu v-if="rowMenu.open" :actions="rowActions" :x="rowMenu.x" :y="rowMenu.y" @pick="pickRowAction" @close="rowMenu.open = false" />

  </div></template>
