<script setup lang="ts">
import { errorMessage, isNotFound, type AlarmData } from '~/utils/durableObjects'

definePageMeta({
  nav: 'DurableObjects',
  crumbs: () => [{ label: 'durable objects', to: '/durable-objects' }, { label: 'alarms' }],
})

const { activeCell } = useCellSelection()
const { data, pending, error, refresh } = useLazyAsyncData(
  () => `do-alarms:${activeCell.value}`,
  async () => {
    if (!activeCell.value) return null
    try {
      return await consoleApi<AlarmData>(
        `/api/v1/cells/${encodeURIComponent(activeCell.value)}/do-alarms`
      )
    } catch (e) {
      // 404 = the cell has not pushed a snapshot yet: the empty state, not an error.
      if (isNotFound(e)) return null
      throw e
    }
  },
  { watch: [activeCell] }
)
</script>

<template>
  <DoAlarmsView
    :active-cell="activeCell"
    :data="data ?? null"
    :pending="pending"
    :error="error ? errorMessage(error) : null"
    @refresh="refresh()"
  />
</template>
