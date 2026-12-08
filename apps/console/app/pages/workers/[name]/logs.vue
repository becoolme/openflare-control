<script setup lang="ts">
/** Real logs: plane_logs rows for this worker, polled. Levels and outcomes
 *  come straight from the runtime's invocation records. */
import {
  formatLogTime as fmtTs,
  logLevelTone as levelTone,
  useLogTail,
  type LogRow,
} from '~/composables/useLogTail'

definePageMeta({
  nav: 'Workers',
  crumbs: (r) => [
    { label: 'workers', to: '/workers' },
    {
      label: decodeURIComponent(String(r.params.name ?? '')),
      to: `/workers/${encodeURIComponent(String(r.params.name))}?team=${encodeURIComponent(String(r.query.team ?? ''))}`,
    },
    { label: 'logs' },
  ],
})
const route = useRoute()
const name = computed(() => String((route.params as { name?: string }).name))
const { detail, refresh } = useWorkerDetail(name)
const { activeCell } = useCellSelection()

interface WorkerLogRow extends LogRow {
  workerId: string
  outcome: string | null
  status: number | null
}
const filterKeys = ['q', 'level', 'outcome', 'kind', 'since', 'until'] as const
const { logs, loading, fetchError, nextCursor, live, historical, hasEndTime, form, load, applyFilters } =
  useLogTail<WorkerLogRow>({
    filterKeys,
    url: (filters) => {
      const w = detail.value?.worker
      return w && activeCell.value
        ? `/api/v1/cells/${encodeURIComponent(activeCell.value)}/logs?workerId=${encodeURIComponent(w.workerId)}&limit=200&${filters}`
        : ''
    },
  })

onMounted(() => void refresh())
</script>

<template>
  <LogViewer
    :logs="logs"
    :loading="loading"
    :fetch-error="fetchError"
    :next-cursor="nextCursor"
    :live="live"
    :historical="historical"
    :has-end-time="hasEndTime"
    :form="form"
    @update:live="live = $event"
    @refresh="load('latest')"
    @apply="applyFilters"
    @older="load('older')"
    @latest="load('latest')"
  >
    <template #filters>
      <UiSelect v-model="form.kind" aria-label="Kind"
        ><option value="">All kinds</option
        ><option v-for="k in ['log', 'exception', 'outcome', 'cron']" :key="k">{{ k }}</option></UiSelect
      >
      <input
        v-model="form.outcome"
        class="log-outcome"
        placeholder="Outcome"
        aria-label="Outcome"
        maxlength="64"
      />
    </template>
    <template #columns>
      <th style="width: 100px">Time</th>
      <th style="width: 80px">Level</th>
      <th style="width: 110px">Kind</th>
      <th>Message</th>
      <th style="width: 90px">Outcome</th>
      <th style="width: 70px">Status</th>
    </template>
    <template #row="{ row: l }">
      <td class="mono sm">{{ fmtTs(l.tsMs) }}</td>
      <td><UiBadge :tone="levelTone(l.level) ?? 'neu'">{{ l.level }}</UiBadge></td>
      <td class="sm">{{ l.kind }}</td>
      <td class="mono sm" style="word-break: break-all">{{ l.message ?? '—' }}</td>
      <td class="sm">{{ l.outcome ?? '—' }}</td>
      <td class="num">{{ l.status ?? '—' }}</td>
    </template>
  </LogViewer>
</template>

<style scoped>
.log-outcome {
  width: 130px;
}
</style>
