<script setup lang="ts" generic="Row extends LogRow">
import type { LogRow } from '~/composables/useLogTail'

/**
 * Shared log table shell: row count, refresh, filter bar, loading/error/empty
 * states, the `<table>` and the latest/older pager. Sources supply their own
 * filter controls, columns and cells through slots; polling and URL sync live
 * in `useLogTail`.
 */
withDefaults(
  defineProps<{
    logs: readonly Row[]
    loading: boolean
    fetchError: string
    nextCursor: string | null
    live: boolean
    historical: boolean
    hasEndTime: boolean
    form: Record<string, string>
    emptyText?: string
  }>(),
  { emptyText: 'No matching logs.' }
)

const emit = defineEmits<{
  refresh: []
  apply: []
  older: []
  latest: []
  'update:live': [value: boolean]
}>()

defineSlots<{
  filters?(): unknown
  columns?(): unknown
  row?(props: { row: Row }): unknown
}>()

function onLiveChange(event: Event) {
  emit('update:live', (event.target as HTMLInputElement).checked)
}
</script>

<template>
  <section class="card" style="padding: 0">
    <div
      style="
        display: flex;
        align-items: center;
        gap: 10px;
        padding: 12px 16px;
        border-bottom: 1px solid var(--b1);
      "
    >
      <span class="sec-t" style="font-size: 14px">Logs</span>
      <span class="mono dim" style="font-size: 12px">{{ logs.length }} rows</span>
      <div style="flex: 1"></div>
      <UiButton variant="secondary" size="sm" @click="emit('refresh')"
        ><UiIcon name="redo" :size="12" />Refresh</UiButton
      >
    </div>
    <form class="tbar" @submit.prevent="emit('apply')">
      <input
        v-model="form.q"
        class="tbar-q"
        type="search"
        placeholder="Search messages"
        aria-label="Search messages"
        maxlength="256"
      />
      <UiSelect v-model="form.level" aria-label="Level"
        ><option value="">All levels</option
        ><option v-for="level in ['debug', 'info', 'warn', 'error']" :key="level">
          {{ level }}
        </option></UiSelect
      >
      <slot name="filters" />
      <div class="tbar-range">
        <label class="inp-grp" title="UTC"
          >From<input
            v-model="form.since"
            type="datetime-local"
            step="0.001"
            aria-label="From (UTC)"
        /></label>
        <label class="inp-grp" title="UTC"
          >To<input
            v-model="form.until"
            type="datetime-local"
            step="0.001"
            :min="form.since"
            aria-label="To (UTC)"
        /></label>
      </div>
      <div class="tbar-end">
        <label class="chk-inline"
          ><input
            type="checkbox"
            :checked="live && !hasEndTime && !historical"
            :disabled="hasEndTime || historical"
            @change="onLiveChange"
          />Live</label
        >
        <UiButton type="submit" variant="primary" size="sm">Apply</UiButton>
      </div>
    </form>
    <div v-if="fetchError" role="status" style="padding: 16px; color: var(--err)">
      {{ fetchError }}
    </div>
    <div v-if="loading && !logs.length" style="padding: 16px">
      <UiSkeleton :lines="6" label="Loading logs…" />
    </div>
    <div
      v-else-if="!fetchError && !logs.length"
      class="muted"
      style="padding: 16px"
      data-logs-empty
    >
      {{ emptyText }}
    </div>
    <table v-else-if="logs.length" class="tbl">
      <thead>
        <tr><slot name="columns" /></tr>
      </thead>
      <tbody>
        <tr v-for="row in logs" :key="row.id" data-log-row>
          <slot name="row" :row="row" />
        </tr>
      </tbody>
    </table>
    <div v-if="historical || nextCursor" class="log-pager">
      <UiButton v-if="historical" size="sm" @click="emit('latest')">Latest</UiButton>
      <UiButton v-if="nextCursor" size="sm" :disabled="loading" @click="emit('older')"
        >Older logs</UiButton
      >
    </div>
  </section>
</template>

<style scoped>
.log-pager {
  display: flex;
  justify-content: center;
  gap: 8px;
  padding: 12px 16px;
  border-top: 1px solid var(--b1);
}
</style>
