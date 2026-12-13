<script setup lang="ts">
/** Real logs for this worker from the plane log store, live-polled through
 *  the cell logs API (cron and traffic links deep-link into its filters).
 *  "Open in Observability" opens the same worker in the explorer, with the
 *  Events/Invocations views and the invocation drawer. */
import { paramText } from '~/utils/routeParam'
import {
  formatLogTime as fmtTs,
  logLevelTone as levelTone,
  useLogTail,
  type LogRow,
} from '~/composables/useLogTail'

import { useI18n } from '~/composables/useI18n'

definePageMeta({
  nav: 'Workers',
  crumbs: (r) => [
    { label: 'workers', to: '/workers' },
    {
      label: paramText(r.params.name),
      to: `/workers/${encodeURIComponent(String(r.params.name))}?team=${encodeURIComponent(String(r.query.team ?? ''))}`,
    },
    { label: 'logs' },
  ],
})
const route = useRoute()
const { t } = useI18n()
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
const workerId = computed(() => detail.value?.worker.workerId ?? '')
</script>

<template>
  <div class="worker-logs">
    <div v-if="workerId" class="worker-logs-actions">
      <UiButton
        variant="secondary"
        size="sm"
        :to="`/observability/logs?workers=${encodeURIComponent(workerId)}`"
        >{{ t('logs.openInObservability') }}</UiButton
      >
    </div>
    <LogViewer
      :logs="logs"
      :loading="loading"
      :fetch-error="fetchError"
      :next-cursor="nextCursor"
      :live="live"
      :historical="historical"
      :has-end-time="hasEndTime"
      :form="form"
      :empty-text="t('logs.empty')"
      @update:live="live = $event"
      @refresh="load('latest')"
      @apply="applyFilters"
      @older="load('older')"
      @latest="load('latest')"
    >
      <template #filters>
        <UiSelect v-model="form.kind" :aria-label="t('common.kind')"
          ><option value="">{{ t('logs.allKinds') }}</option
          ><option v-for="k in ['log', 'exception', 'outcome', 'cron']" :key="k">{{ k }}</option></UiSelect
        >
        <input
          v-model="form.outcome"
          class="log-outcome"
          :placeholder="t('logs.outcomePlaceholder')"
          :aria-label="t('logs.outcomePlaceholder')"
          maxlength="64"
        />
      </template>
      <template #columns>
        <th style="width: 100px">{{ t('common.time') }}</th>
        <th style="width: 80px">{{ t('common.level') }}</th>
        <th style="width: 110px">{{ t('common.kind') }}</th>
        <th>{{ t('common.message') }}</th>
        <th style="width: 90px">{{ t('common.outcome') }}</th>
        <th style="width: 70px">{{ t('common.status') }}</th>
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
  </div>
</template>

<style scoped>
.worker-logs {
  display: flex;
  flex-direction: column;
  gap: 14px;
}
.worker-logs-actions {
  display: flex;
  justify-content: flex-end;
}
.log-outcome {
  width: 130px;
}
</style>
