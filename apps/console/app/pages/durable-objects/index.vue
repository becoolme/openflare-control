<script setup lang="ts">
import type { DoStatsInfo } from '../../composables/useConsoleApi'
import { useI18n } from '~/composables/useI18n'
import { errorMessage, splitWorkerId } from '~/utils/durableObjects'
import { workerPath } from '~/utils/workerPath'
definePageMeta({
  nav: 'DurableObjects',
  crumbs: () => [{ label: 'storage', to: '/storage' }, { label: 'durable objects' }],
})
/** Per-class stats requests are capped; beyond it the totals are marked partial. */
const STATS_LIMIT = 100
type ClassRow = { className: string; workerId: string; enableSql: boolean; workerActive?: boolean }
const { t } = useI18n()
const { activeCell, resolving: cellResolving } = useCellSelection()
const { data, pending, error, refresh } = useLazyAsyncData(
  () => `do:${activeCell.value}`,
  async () => {
    if (!activeCell.value) return null
    return consoleApi<{ classes: ClassRow[] }>(
      `/api/v1/cells/${encodeURIComponent(activeCell.value)}/durable-object-classes`
    )
  },
  { watch: [activeCell] }
)
const classes = computed(() => data.value?.classes ?? [])
const keyOf = (c: { workerId: string; className: string }) => c.workerId + ':' + c.className
const statsByClass = ref<Record<string, DoStatsInfo>>({})
const failedStats = ref<Record<string, boolean>>({})
const statsLoading = ref(false)
let statsSeq = 0
async function loadStats() {
  const seq = ++statsSeq
  if (!activeCell.value) {
    statsByClass.value = {}
    failedStats.value = {}
    statsLoading.value = false
    return
  }
  statsLoading.value = true
  const cell = encodeURIComponent(activeCell.value)
  const entries = await Promise.all(
    classes.value.slice(0, STATS_LIMIT).map(async (c) => {
      try {
        const stats = await consoleApi<DoStatsInfo>(
          `/api/v1/cells/${cell}/durable-objects/${encodeURIComponent(c.className)}/stats?workerId=${encodeURIComponent(c.workerId)}`
        )
        return [keyOf(c), stats] as const
      } catch {
        return [keyOf(c), null] as const
      }
    })
  )
  if (seq !== statsSeq) return
  statsLoading.value = false
  statsByClass.value = Object.fromEntries(entries.filter(([, v]) => v)) as Record<
    string,
    DoStatsInfo
  >
  failedStats.value = Object.fromEntries(
    entries.filter(([, v]) => !v).map(([k]) => [k, true])
  )
}
// A cell switch must not show the previous cell's numbers while the new ones load.
watch(activeCell, () => {
  statsByClass.value = {}
  failedStats.value = {}
})
watch([activeCell, classes], loadStats, { immediate: true })

/** Totals over the classes that reported; `reported < classes` marks them partial. */
const totals = computed(() => {
  let instances = 0
  let storage = 0
  let reported = 0
  for (const c of classes.value) {
    const s = statsByClass.value[keyOf(c)]
    if (s?.instances == null) continue
    reported++
    instances += s.instances
    storage += s.storageBytes ?? 0
  }
  return { instances, storage, reported }
})
const listLoading = computed(
  () => (pending.value && !data.value) || Boolean(cellResolving?.value)
)
const totalsLoading = computed(
  () => listLoading.value || (statsLoading.value && totals.value.reported === 0)
)
const totalsReady = computed(
  () => !!data.value && !error.value && !statsLoading.value && totals.value.reported > 0
)
const partial = computed(() => totalsReady.value && totals.value.reported < classes.value.length)

/* `refresh()` replaces `classes`, which re-runs loadStats through the watcher. */
async function refreshAll() {
  await refresh()
}

/* real search */
const query = ref('')
const filtered = computed(() => {
  const q = query.value.trim().toLowerCase()
  if (!q) return classes.value
  return classes.value.filter(
    (c) => c.className.toLowerCase().includes(q) || c.workerId.toLowerCase().includes(q)
  )
})
const detailPath = (c: ClassRow) =>
  `/durable-objects/${encodeURIComponent(c.className)}?workerId=${encodeURIComponent(c.workerId)}`
const workerLink = (id: string) => {
  const w = splitWorkerId(id)
  return w ? workerPath(w, '/settings') : undefined
}
</script>

<template>
  <div class="wrap pg-do-list">
    <div class="pg-durable-objects do-page">
      <div class="do-head">
        <div>
          <div class="gl" style="margin-bottom: 6px; display: flex; gap: 8px; align-items: center"
            ><ResourceBindingChip kind="do" />{{ t('doList.eyebrow') }}</div
          >
          <h1 style="margin: 0; font-size: 26px; font-weight: 600; letter-spacing: -0.03em"
            >{{ t('doList.title') }}</h1
          >
          <p class="muted" style="margin: 6px 0 0; font-size: 13.5px"
            >{{ t('doList.subtitle') }}</p
          >
        </div>
        <div class="do-acts">
          <UiButton variant="secondary" :disabled="pending || statsLoading" @click="refreshAll()"
            >{{ t('common.refresh') }}</UiButton
          >
          <UiButton to="/do-alarms" variant="secondary"><UiIcon name="clock" />{{ t('doList.alarms') }}</UiButton>
          <UiButton to="/workers" variant="primary"
            ><UiIcon name="plus" />{{ t('doList.deployViaWorker') }}</UiButton
          >
        </div>
      </div>

      <UiError v-if="error" :message="errorMessage(error)" />

      <div class="do-metrics">
        <UiMetricCard :label="t('doList.classes')"
          ><template #value><UiSkeleton v-if="listLoading" width="40px" height="22px" /><template v-else>{{ classes.length }}</template></template
          ><UiMetricFoot>{{ activeCell || t('common.noCellSelected') }}</UiMetricFoot></UiMetricCard
        >
        <UiMetricCard :label="t('doList.instances')"
          ><template #value><UiSkeleton v-if="totalsLoading" width="56px" height="22px" /><UiNum v-else :value="totalsReady ? totals.instances : null" /></template
          ><UiMetricFoot
            ><UiNum :value="totalsReady ? totals.storage : null" kind="bytes" /> {{ t('doList.onDisk') }}<span
              v-if="partial"
              :title="t('doList.partialTitle')"
            >
              · {{ t('doList.partial', { reported: totals.reported, total: classes.length }) }}</span
            ></UiMetricFoot
          ></UiMetricCard
        >
        <UiMetricCard :label="t('doList.storage')"
          ><template #value
            ><UiSkeleton v-if="totalsLoading" width="56px" height="22px" /><UiNum v-else :value="totalsReady ? totals.storage : null" kind="bytes" /></template
          ><UiMetricFoot>{{
            partial ? t('doList.reportedDirsOnly') : t('doList.allDeclaredDirs')
          }}</UiMetricFoot></UiMetricCard
        >
      </div>

      <section class="card" style="padding: 0">
        <div class="do-bar">
          <div
            class="inp"
            style="
              width: 280px;
              max-width: 100%;
              display: flex;
              align-items: center;
              gap: 8px;
              padding: 0 10px;
            "
          >
            <UiIcon name="search" />
            <input
              v-model="query"
              type="search"
              :placeholder="t('doList.filterPlaceholder')"
              :aria-label="t('doList.filterAria')"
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
          <span v-if="!listLoading" class="muted" style="font-size: 12.5px"
            >{{ t('doList.filteredCount', { filtered: filtered.length, total: classes.length }) }}</span
          >
        </div>
        <div class="do-scroll">
          <table class="tbl">
            <thead
              ><tr
                ><th>{{ t('doList.class') }}</th
                ><th>{{ t('secretReferences.worker') }}</th
                ><th>{{ t('doList.bindings') }}</th
                ><th>{{ t('doList.storageBackend') }}</th
                ><th style="text-align: right">{{ t('doList.instances') }}</th
                ><th style="text-align: right">{{ t('doList.storage') }}</th
                ><th>{{ t('doList.sampled') }}</th
                ><th></th></tr
            ></thead>
            <tbody>
              <UiSkeletonRows v-if="listLoading" :cols="8" :label="t('doList.loading')" />
              <tr v-else-if="error"
                ><td colspan="8" class="muted" style="padding: 18px"
                  >{{ t('doList.loadError') }}</td
                ></tr
              >
              <tr v-else-if="classes.length === 0"
                ><td colspan="8" class="muted" style="padding: 18px">{{ t('doList.empty') }}</td></tr
              >
              <tr v-for="c in filtered" :key="keyOf(c)">
                <td
                  ><div class="nm"
                    ><NuxtLink :to="detailPath(c)">{{ c.className }}</NuxtLink></div
                  ><div class="sm">{{ c.workerId }}</div></td
                >
                <td
                  ><NuxtLink
                    v-if="workerLink(c.workerId)"
                    :to="workerLink(c.workerId)!"
                    class="wk"
                    >{{ c.workerId }}</NuxtLink
                  ><span v-else class="wk">{{ c.workerId }}</span>
                  <UiBadge
                    v-if="c.workerActive === false"
                    tone="warn"
                    :title="t('doList.inactiveTitle')"
                    >{{ t('doList.inactive') }}</UiBadge
                  ></td
                >
                <td class="num dim"><UiSkeleton v-if="statsLoading && !statsByClass[keyOf(c)]" width="24px" height="14px" /><template v-else>{{ statsByClass[keyOf(c)]?.bindings ?? '—' }}</template></td>
                <td
                  ><UiBadge tone="neu" dot>{{ c.enableSql ? 'SQLite' : 'KV' }}</UiBadge></td
                >
                <td class="num" style="text-align: right"><UiSkeleton v-if="statsLoading && !statsByClass[keyOf(c)]" width="32px" height="14px" /><template v-else>{{
                  statsByClass[keyOf(c)]?.instances ?? '—'
                }}</template></td>
                <td class="num dim" style="text-align: right"
                  ><UiSkeleton v-if="statsLoading && !statsByClass[keyOf(c)]" width="48px" height="14px" /><UiNum v-else :value="statsByClass[keyOf(c)]?.storageBytes" kind="bytes"
                /></td>
                <td class="num muted"><UiSkeleton v-if="statsLoading && !statsByClass[keyOf(c)]" width="64px" height="14px" /><template v-else>{{
                  statsByClass[keyOf(c)]?.sampledAt
                    ? new Date(statsByClass[keyOf(c)]!.sampledAt!).toLocaleTimeString()
                    : failedStats[keyOf(c)]
                      ? t('doList.statsUnavailable')
                      : t('doList.waiting')
                }}</template></td>
                <td style="text-align: right"
                  ><NuxtLink :to="detailPath(c)" aria-hidden="true" tabindex="-1"
                    ><UiIcon name="chevr" /></NuxtLink
                ></td>
              </tr>
            </tbody>
          </table>
        </div>
        <div class="do-foot muted">
          <span v-if="!listLoading">{{
            t(filtered.length === 1 ? 'doList.footerCountOne' : 'doList.footerCount', {
              count: filtered.length,
            })
          }}</span>
          <span v-if="classes.length > STATS_LIMIT"
            >{{ t('doList.statsLimit', { count: STATS_LIMIT }) }}</span
          >
          <span v-if="Object.keys(failedStats).length"
            >Stats unavailable for {{ Object.keys(failedStats).length }} class(es) — use Refresh
            to retry.</span
          >
        </div>
      </section>
    </div>
  </div>
</template>
