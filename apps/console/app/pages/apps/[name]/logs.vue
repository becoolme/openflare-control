<script setup lang="ts">
/** Container stdout/stderr: plane_logs rows shipped by the cell for this
 *  container (worker id `ctr:<containerId>`, one boot id per instance), polled. */
import { useI18n } from '~/composables/useI18n'
import { paramText } from '~/utils/routeParam'
import {
  formatLogTime as fmtTs,
  logLevelTone as levelTone,
  useLogTail,
  type LogRow,
} from '~/composables/useLogTail'

definePageMeta({
  nav: 'Apps',
  crumbs: (r) => [
    { label: 'apps', to: '/apps' },
    {
      label: paramText(r.params.name), dynamic: true,
      to: `/apps/${encodeURIComponent(String(r.params.name))}?team=${encodeURIComponent(String(r.query.team ?? ''))}`,
    },
    { label: 'logs' },
  ],
})
const { t } = useI18n()
const route = useRoute()
const name = computed(() => String((route.params as { name?: string }).name))
const { apiPath } = useStandaloneContainer(name)

interface ContainerLogRow extends LogRow {
  bootId: string | null
  truncated?: boolean
}
const filterKeys = ['q', 'level', 'kind', 'since', 'until'] as const
const { logs, loading, fetchError, nextCursor, live, historical, hasEndTime, form, load, applyFilters } =
  useLogTail<ContainerLogRow>({
    filterKeys,
    url: (filters) => (apiPath.value ? `${apiPath.value}/logs?limit=200&${filters}` : ''),
  })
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
    :empty-text="t('appLogs.empty')"
    @update:live="live = $event"
    @refresh="load('latest')"
    @apply="applyFilters"
    @older="load('older')"
    @latest="load('latest')"
  >
    <template #filters>
      <UiSelect v-model="form.kind" :aria-label="t('appLogs.stream')"
        ><option value="">{{ t('appLogs.allStreams') }}</option
        ><option v-for="k in ['stdout', 'stderr', 'system']" :key="k">{{ k }}</option></UiSelect
      >
    </template>
    <template #columns>
      <th style="width: 100px">{{ t('common.time') }}</th>
      <th style="width: 80px">{{ t('common.level') }}</th>
      <th style="width: 80px">{{ t('appLogs.stream') }}</th>
      <th>{{ t('common.message') }}</th>
      <th style="width: 150px">{{ t('appLogs.instance') }}</th>
    </template>
    <template #row="{ row: l }">
      <td class="mono sm">{{ fmtTs(l.tsMs) }}</td>
      <td data-log-level><UiBadge :tone="levelTone(l.level) ?? 'neu'">{{ l.level }}</UiBadge></td>
      <td data-log-stream><UiBadge tone="neu">{{ l.kind }}</UiBadge></td>
      <td class="mono sm" style="word-break: break-all; white-space: pre-wrap">
        {{ l.message ?? '—' }}<span v-if="l.truncated" class="dim"> …</span>
      </td>
      <td class="mono sm dim">{{ l.bootId ?? '—' }}</td>
    </template>
  </LogViewer>
</template>
