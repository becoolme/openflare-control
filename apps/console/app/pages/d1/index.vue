<script setup lang="ts">
import ConfirmDeleteDialog from '~/components/ConfirmDeleteDialog.vue'
import { retryKeepingFocus } from '~/utils/retryFocus'
import { workerPath } from '~/utils/workerPath'
import type { ConfirmDeleteReference } from '~/utils/confirmDelete'
import type { D1DatabaseInfo, D1StatsInfo } from '../../composables/useConsoleApi'
import { useI18n } from '~/composables/useI18n'
import { useResourceListFilter } from '~/composables/useResourceListFilter'
definePageMeta({
  nav: 'D1',
  crumbs: () => [{ label: 'storage', to: '/storage' }, { label: 'd1' }],
})
const { t } = useI18n()
const { activeCell, resolving: cellResolving } = useCellSelection()
const { activeTeam, teams, refresh: refreshTeams } = useTeamSelection()
const teamName = (id: string) => teams.value.find((team) => team.teamId === id)?.name || id
const action = useAction()
onMounted(() => {
  if (teams.value.length === 0) void refreshTeams()
})
const { data, pending, error, refresh } = useLazyAsyncData(
  () => `d1:${activeCell.value}`,
  () =>
    activeCell.value
      ? consoleApi<{ databases: D1DatabaseInfo[] }>(
          `/api/v1/cells/${encodeURIComponent(activeCell.value)}/d1/databases`
        )
      : Promise.resolve(null),
  { watch: [activeCell] }
)
const databases = computed(() => data.value?.databases ?? [])
/** Per-database stats probes are capped; beyond it the totals are partial. */
const STATS_LIMIT = 100
const statsById = ref<Record<string, D1StatsInfo>>({})
const failedStats = ref<Record<string, boolean>>({})
const statsLoading = ref(false)
let statsSeq = 0

function statsFor(id: string): D1StatsInfo | undefined {
  return statsById.value[id]
}
function statsFailed(id: string): boolean {
  return failedStats.value[id] === true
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
  const cell = encodeURIComponent(activeCell.value)
  const entries = await Promise.all(
    databases.value.slice(0, STATS_LIMIT).map(async (db) => {
      try {
        const stats = await consoleApi<D1StatsInfo>(
          `/api/v1/cells/${cell}/d1/databases/${encodeURIComponent(db.database_id)}/stats`
        )
        return [db.database_id, stats] as const
      } catch {
        return [db.database_id, null] as const
      }
    })
  )
  if (seq !== statsSeq) return
  statsLoading.value = false
  const ok: Record<string, D1StatsInfo> = {}
  const failed: Record<string, boolean> = {}
  for (const [id, stats] of entries) {
    if (stats) ok[id] = stats
    else failed[id] = true
  }
  statsById.value = ok
  failedStats.value = failed
}
// A cell switch must not show the previous cell's numbers while the new ones load.
watch(activeCell, () => {
  statsById.value = {}
  failedStats.value = {}
})
watch([activeCell, databases], () => void loadStats(), { immediate: true })

const listLoading = computed(() => (pending.value && !data.value) || Boolean(cellResolving?.value))
const totalsLoading = computed(
  () => listLoading.value || (statsLoading.value && Object.keys(statsById.value).length === 0)
)
const statsExpectedCount = computed(() => Math.min(databases.value.length, STATS_LIMIT))
const statsReportedCount = computed(() => {
  let count = 0
  for (const db of databases.value.slice(0, STATS_LIMIT)) {
    if (statsById.value[db.database_id]) count++
  }
  return count
})
const statsTruncated = computed(() => databases.value.length > STATS_LIMIT)
const failedStatsCount = computed(() => Object.keys(failedStats.value).length)
const statsPartial = computed(
  () =>
    databases.value.length > 0 &&
    !statsLoading.value &&
    (statsTruncated.value ||
      failedStatsCount.value > 0 ||
      statsReportedCount.value < statsExpectedCount.value)
)
const statsTotalsReady = computed(() => !statsLoading.value && statsReportedCount.value > 0)
const totalBytes = computed(() =>
  statsTotalsReady.value
    ? Object.values(statsById.value).reduce((n, s) => n + (s.sizeBytes ?? 0), 0)
    : null
)
const totalTables = computed(() =>
  statsTotalsReady.value
    ? Object.values(statsById.value).reduce((n, s) => n + (s.tableCount ?? 0), 0)
    : null
)
const pendingMigrations = computed(() =>
  statsTotalsReady.value
    ? Object.values(statsById.value).reduce((n, s) => n + (s.pendingMigrations ?? 0), 0)
    : null
)
const partialStatsFoot = computed(() =>
  t('d1.foot.partialStats', { reported: statsReportedCount.value, total: databases.value.length })
)

/* real search */
const query = useResourceListFilter('d1', activeCell)
const filtered = computed(() => {
  const q = query.value.trim().toLowerCase()
  if (!q) return databases.value
  return databases.value.filter(
    (db) => db.name.toLowerCase().includes(q) || db.database_id.toLowerCase().includes(q)
  )
})

/* real create */
const createOpen = ref(false)
const createName = ref('')
const createError = ref<string | null>(null)
const nameRe = /^[a-z0-9][a-z0-9-]{0,62}$/
async function submitCreate() {
  createError.value = null
  const name = createName.value.trim()
  if (!nameRe.test(name)) {
    createError.value = t('d1.nameHint')
    return
  }
  if (!activeCell.value || !activeTeam.value) {
    createError.value = t('workers.noSelection')
    return
  }
  const done = await action.run(() => apiCreateD1(activeCell.value, activeTeam.value, name), {
    success: t('d1.created', { name }),
  })
  if (done !== undefined) {
    createOpen.value = false
    createName.value = ''
    await refresh()
  } else {
    createError.value = t('d1.createFailed')
  }
}

/* real row menu: click on "more" + right-click */
const rowMenu = reactive<{ open: boolean; x: number; y: number; db: D1DatabaseInfo | null }>({
  open: false,
  x: 0,
  y: 0,
  db: null,
})
function openRowMenu(event: MouseEvent, db: D1DatabaseInfo) {
  event.preventDefault()
  event.stopPropagation()
  rowMenu.x = Math.min(event.clientX, window.innerWidth - 200)
  rowMenu.y = Math.min(event.clientY, window.innerHeight - 150)
  rowMenu.db = db
  rowMenu.open = true
}
const rowActions = computed(() => [
  { key: 'open', label: t('d1.open'), icon: 'chev' },
  { key: 'rename', label: t('d1.renameButton'), icon: 'edit' },
  { key: 'delete', label: t('d1.deleteButton'), icon: 'trash', danger: true },
])
const router = useRouter()
const confirmDelete = ref(false)
interface D1DeleteBoundWorker {
  workerId: string
  name: string
  teamId: string
  active: boolean
  bindingNames?: string[]
}
const deleteReferences = ref<ConfirmDeleteReference[] | null>(null)
const deleteReferencesError = ref('')
function workerDeleteReference(worker: D1DeleteBoundWorker): ConfirmDeleteReference {
  return {
    key: worker.workerId,
    label: worker.name,
    to: workerPath(worker),
    detail: [
      worker.active ? t('confirmDelete.activeVersion') : t('confirmDelete.olderVersion'),
      ...(worker.bindingNames ?? []).map((name) => `env.${name}`),
    ].join(' · '),
  }
}
async function loadDeleteReferences(db: D1DatabaseInfo) {
  const cell = activeCell.value
  deleteReferences.value = null
  deleteReferencesError.value = ''
  try {
    const result = await consoleApi<{ workers: D1DeleteBoundWorker[] }>(
      `/api/v1/cells/${encodeURIComponent(cell)}/d1/databases/${encodeURIComponent(db.database_id)}/workers`
    )
    if (rowMenu.db === db && cell === activeCell.value)
      deleteReferences.value = result.workers.map(workerDeleteReference)
  } catch (error) {
    if (rowMenu.db === db && cell === activeCell.value)
      deleteReferencesError.value = error instanceof Error ? error.message : String(error)
  }
}
const renameOpen = ref(false)
const renameName = ref('')
const renameError = ref<string | null>(null)
async function pickRowAction(key: string) {
  const db = rowMenu.db
  rowMenu.open = false
  if (!db) return
  if (key === 'open')
    void router.push(`/d1/${encodeURIComponent(db.name)}?id=${encodeURIComponent(db.database_id)}`)
  if (key === 'rename') {
    renameName.value = db.name
    renameError.value = null
    renameOpen.value = true
  }
  if (key === 'delete') {
    confirmDelete.value = true
    void loadDeleteReferences(db)
  }
}
async function submitRename() {
  const db = rowMenu.db
  if (!db) return
  renameError.value = null
  const name = renameName.value.trim()
  if (!nameRe.test(name)) {
    renameError.value = t('d1.nameHint')
    return
  }
  if (name === db.name) {
    renameOpen.value = false
    return
  }
  const done = await action.run(() => apiRenameD1(activeCell.value, db.database_id, name), {
    success: t('d1.renamed', { name }),
  })
  if (done !== undefined) {
    renameOpen.value = false
    await refresh()
  } else {
    renameError.value = t('d1.renameFailed')
  }
}
async function submitDelete() {
  const db = rowMenu.db
  if (!db) return
  const done = await action.run(() => apiDeleteD1(activeCell.value, db.database_id), {
    success: t('d1.deleted', { name: db.name }),
  })
  if (done !== undefined) {
    confirmDelete.value = false
    await refresh()
  }
}
</script>

<template>
  <div class="wrap pg-d1-list" style="display: flex; flex-direction: column; gap: 20px">
    <div style="display: flex; align-items: flex-end; justify-content: space-between; gap: 16px">
      <div>
        <div class="gl" style="margin-bottom: 6px; display: flex; gap: 8px; align-items: center"
          ><ResourceBindingChip kind="d1" />{{ t('nav.group.storage') }}</div
        >
        <h1 style="margin: 0; font-size: 26px; font-weight: 600; letter-spacing: -0.03em">{{
          t('d1.title')
        }}</h1>
        <p class="muted" style="margin: 6px 0 0; font-size: 13.5px">{{ t('d1.subtitle') }}</p>
      </div>
      <UiButton variant="primary" @click="createOpen = true"
        ><UiIcon name="plus" />{{ t('d1.create') }}</UiButton
      >
    </div>

    <div style="display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 12px">
      <UiMetricCard :label="t('d1.metric.databases')"><template #value><UiSkeleton v-if="listLoading" width="40px" height="22px" /><template v-else>{{ databases.length }}</template></template><UiMetricFoot>{{ activeCell || t('common.noCellSelected') }}</UiMetricFoot></UiMetricCard>
      <UiMetricCard :label="t('d1.metric.storage')"><template #value><UiSkeleton v-if="totalsLoading" width="56px" height="22px" /><UiNum v-else :value="totalBytes" kind="bytes" /></template><UiMetricFoot>{{ statsLoading ? t('common.loading') : statsPartial ? partialStatsFoot : t('d1.foot.dataPlane') }}</UiMetricFoot></UiMetricCard>
      <UiMetricCard :label="t('d1.metric.tables')"><template #value><UiSkeleton v-if="totalsLoading" width="56px" height="22px" /><UiNum v-else :value="totalTables" /></template><UiMetricFoot>{{ statsLoading ? t('common.loading') : statsPartial ? partialStatsFoot : t('d1.foot.pending', { count: pendingMigrations ?? 0, noun: pendingMigrations === 1 ? t('d1.pendingMigration') : t('d1.pendingMigrations') }) }}</UiMetricFoot></UiMetricCard>
      <UiMetricCard :label="t('d1.metric.migrations')"><template #value><UiSkeleton v-if="totalsLoading" width="56px" height="22px" /><UiNum v-else :value="pendingMigrations" /></template><UiMetricFoot>{{ statsLoading ? t('common.loading') : statsPartial ? partialStatsFoot : t('d1.foot.pendingOps') }}</UiMetricFoot></UiMetricCard>
    </div>

    <section class="card" style="padding: 0">
      <div
        style="
          display: flex;
          gap: 10px;
          align-items: center;
          padding: 12px 14px;
          border-bottom: 1px solid var(--b1);
        "
      >
        <div
          class="inp"
          style="width: 280px; display: flex; align-items: center; gap: 8px; padding: 0 10px"
        >
          <UiIcon name="search" />
          <input
            v-model="query"
            type="search"
            :placeholder="t('d1.filterPlaceholder')"
            :aria-label="t('d1.filterAria')"
            style="
              background: none;
              border: none;
              outline: none;
              color: inherit;
              font: inherit;
              width: 100%;
              padding: 7px 0;
            "
          />
        </div>
        <div style="flex: 1"></div>
        <span v-if="!listLoading" class="muted" style="font-size: 12.5px">{{
          t('d1.filteredCount', { filtered: filtered.length, total: databases.length })
        }}</span>
      </div>
      <table class="tbl">
        <thead
          ><tr
            ><th>{{ t('d1.table.database') }}</th
            ><th>{{ t('d1.table.team') }}</th
            ><th style="text-align: right">{{ t('d1.table.size') }}</th
            ><th style="text-align: right">{{ t('d1.table.tables') }}</th
            ><th>{{ t('d1.table.migrations') }}</th
            ><th>{{ t('d1.table.node') }}</th
            ><th>{{ t('d1.table.queries') }}</th
            ><th></th></tr
        ></thead>
        <tbody>
          <UiSkeletonRows v-if="listLoading" :cols="8" :label="t('d1.loading')" />
          <tr v-else-if="error"
            ><td colspan="8" style="padding: 18px; color: var(--err)"><span role="alert">{{ error.message }}</span><UiButton variant="secondary" size="sm" style="margin-left: 10px" :disabled="pending" @click="refresh()">{{ t('common.retry') }}</UiButton></td></tr
          >
          <tr v-else-if="databases.length === 0"
            ><td colspan="8" class="muted" style="padding: 18px">{{ t('d1.empty') }}</td></tr
          >
          <UiNoMatchesRow v-else-if="filtered.length === 0" :colspan="8" @clear="query = ''" />
          <UiLinkRow v-for="db in filtered" :key="db.database_id" :to="`/d1/${encodeURIComponent(db.name)}?id=${encodeURIComponent(db.database_id)}`" @contextmenu="openRowMenu($event, db)">
            <td><div class="nm"><NuxtLink :to="`/d1/${encodeURIComponent(db.name)}?id=${encodeURIComponent(db.database_id)}`">{{ db.name }}</NuxtLink></div><div class="sm">{{ db.database_id }}</div></td>
            <td><span class="wk">{{ teamName(db.team_id) }}</span></td>
            <td class="num dim" style="text-align: right"><UiSkeleton v-if="statsLoading && !statsFor(db.database_id)" width="48px" height="14px" /><template v-else-if="statsFailed(db.database_id)">{{ t('common.unavailable') }}</template><UiNum v-else :value="statsFor(db.database_id)?.sizeBytes" kind="bytes" /></td>
            <td class="num dim" style="text-align: right"><UiSkeleton v-if="statsLoading && !statsFor(db.database_id)" width="24px" height="14px" /><template v-else>{{ statsFailed(db.database_id) ? t('common.unavailable') : (statsFor(db.database_id)?.tableCount ?? '—') }}</template></td>
            <td>
              <UiBadge v-if="statsFailed(db.database_id)" tone="err" dot>{{ t('common.unavailable') }}</UiBadge>
              <UiBadge v-else-if="statsFor(db.database_id)" :tone="(statsFor(db.database_id)?.pendingMigrations ?? 0) > 0 ? 'warn' : 'neu'" dot>{{ t('d1.pending', { count: statsFor(db.database_id)?.pendingMigrations ?? 0 }) }}</UiBadge>
              <UiSkeleton v-else-if="statsLoading" width="64px" />
              <span v-else class="muted">—</span>
            </td>
            <td class="num muted">{{ db.cluster_id }}</td>
            <td class="num dim"><UiSkeleton v-if="statsLoading && !statsFor(db.database_id)" width="48px" height="14px" /><template v-else>{{ statsFailed(db.database_id) ? t('common.unavailable') : statsFor(db.database_id)?.ops == null ? '—' : t('d1.opsCount', { count: statsFor(db.database_id)!.ops! }) }}</template></td>
            <td style="text-align: right"><UiIconButton icon="more" :size="15" :label="t('common.moreActionsFor', { name: db.name })" @click.stop="openRowMenu($event, db)" /></td>
          </UiLinkRow>
        </tbody>
      </table>
      <div style="display: flex; align-items: center; justify-content: space-between; gap: 10px; flex-wrap: wrap; padding: 10px 14px; border-top: 1px solid var(--b1); font-size: 12.5px" class="muted">
        <span v-if="!listLoading">{{ t(filtered.length === 1 ? 'd1.footerCountOne' : 'd1.footerCountMany', { count: filtered.length }) }}</span>
        <span v-if="statsTruncated">{{ t('d1.statsTruncated', { count: STATS_LIMIT }) }}</span>
        <span v-if="failedStatsCount" role="alert" style="color: var(--err)" data-d1-stats-error>
          {{ t(failedStatsCount === 1 ? 'd1.statsExcludedOne' : 'd1.statsExcludedMany', { count: failedStatsCount }) }}<UiButton variant="secondary" size="sm" style="margin-left: 10px" :disabled="statsLoading" @click="retryKeepingFocus('data-d1-stats-error', loadStats)">{{ t('common.retry') }}</UiButton>
        </span>
      </div>
    </section>

    <UiDialog
      :open="createOpen"
      :label="t('d1.createTitle')"
      width="420px"
      @close="createOpen = false"
    >
      <template #title>{{ t('d1.createTitle') }}</template>
      <form class="dlg-body" @submit.prevent="submitCreate">
        <label>
          <span class="muted">{{ t('d1.databaseName') }}</span>
          <input v-model="createName" placeholder="my-database" autofocus />
        </label>
        <p class="dlg-hint">{{
          t('d1.createHint', { team: activeTeam ?? '', cell: activeCell ?? '' })
        }}</p>
        <p v-if="createError" style="color: var(--err); font-size: 12.5px; margin: 0">{{
          createError
        }}</p>
        <div class="dlg-acts">
          <UiButton variant="secondary" type="button" @click="createOpen = false">{{
            t('common.cancel')
          }}</UiButton>
          <UiButton variant="primary" type="submit" :disabled="action.pending.value">{{
            action.pending.value ? t('common.creating') : t('d1.createButton')
          }}</UiButton>
        </div>
      </form>
    </UiDialog>

    <UiDialog :open="renameOpen" :label="t('d1.renameTitle')" width="420px" @close="renameOpen = false">
      <template #title>{{ t('d1.renameTitle') }}</template>
      <form class="dlg-body" @submit.prevent="submitRename">
        <label>
          <span class="muted">{{ t('d1.databaseName') }}</span>
          <input v-model="renameName" placeholder="my-database" autofocus />
        </label>
        <p class="dlg-hint">{{ t('d1.renameHint') }}</p>
        <p v-if="renameError" style="color: var(--err); font-size: 12.5px; margin: 0">{{ renameError }}</p>
        <div class="dlg-acts">
          <UiButton variant="secondary" type="button" @click="renameOpen = false">{{ t('common.cancel') }}</UiButton>
          <UiButton variant="primary" type="submit" :disabled="action.pending.value">{{ action.pending.value ? t('common.saving') : t('d1.renameButton') }}</UiButton>
        </div>
      </form>
    </UiDialog>

    <ConfirmDeleteDialog
      :open="confirmDelete"
      :name="rowMenu.db?.name ?? ''"
      :title="t('d1.deleteTitle', { name: rowMenu.db?.name ?? '' })"
      :body="t('d1.deleteBody')"
      :confirm-label="t('d1.deleteButton')"
      :pending="action.pending.value"
      :error="action.error.value"
      :references="deleteReferences"
      :references-title="t('confirmDelete.workerReferences')"
      :references-error="deleteReferencesError"
      width="400px"
      @close="confirmDelete = false"
      @confirm="submitDelete"
    />

    <RowMenu
      v-if="rowMenu.open"
      :actions="rowActions"
      :x="rowMenu.x"
      :y="rowMenu.y"
      @pick="pickRowAction"
      @close="rowMenu.open = false"
    />
  </div>
</template>
