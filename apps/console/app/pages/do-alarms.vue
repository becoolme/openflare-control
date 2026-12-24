<script setup lang="ts">
import { errorMessage, reportedAlarms, type AlarmData } from '~/utils/durableObjects'

definePageMeta({
  nav: 'DurableObjects',
  crumbs: () => [{ label: 'durable objects', to: '/durable-objects' }, { label: 'alarms' }],
})

const { activeCell, resolving: cellResolving } = useCellSelection()
const { data, pending, error, refresh } = useLazyAsyncData(
  () => `do-alarms:${activeCell.value}`,
  async () => {
    if (!activeCell.value) return null
    // A known cell without a snapshot answers `updatedAt: null` → the empty state.
    return reportedAlarms(
      await consoleApi<AlarmData>(`/api/v1/cells/${encodeURIComponent(activeCell.value)}/do-alarms`)
    )
  },
  { watch: [activeCell] }
)
</script>

<template>
  <div v-if="cellResolving" class="wrap"><UiSkeletonPage :tiles="4" :cards="1" /></div>
  <DoAlarmsView
    v-else
    :active-cell="activeCell"
    :data="data ?? null"
    :pending="pending"
    :error="error ? errorMessage(error) : null"
    @refresh="refresh()"
  />
</template>
