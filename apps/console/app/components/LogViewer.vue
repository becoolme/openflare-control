<script setup lang="ts" generic="Row extends LogRow">
import { computed } from 'vue'
import type { LogRow } from '~/composables/useLogTail'
import { useI18n } from '~/composables/useI18n'

/**
 * Shared log table shell: row count, refresh, filter bar, loading/error/empty
 * states, the `<table>` and the latest/older pager. Sources supply their own
 * filter controls, columns and cells through slots; polling and URL sync live
 * in `useLogTail`.
 */
const props = defineProps<{
  logs: readonly Row[]
  loading: boolean
  fetchError: string
  nextCursor: string | null
  live: boolean
  historical: boolean
  hasEndTime: boolean
  form: Record<string, string>
  emptyText?: string
}>()

const { t } = useI18n()

const emit = defineEmits<{
  refresh: []
  apply: []
  older: []
  latest: []
  'update:live': [value: boolean]
}>()

const hasActiveFilters = computed(() => Object.values(props.form).some((value) => value !== ''))
function clearFilters() {
  for (const key of Object.keys(props.form)) props.form[key] = ''
  emit('apply')
}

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
  <section class="card" style="padding: 0" :aria-busy="loading || undefined">
    <div
      style="
        display: flex;
        align-items: center;
        gap: 10px;
        padding: 12px 16px;
        border-bottom: 1px solid var(--b1);
      "
    >
      <span class="sec-t" style="font-size: 14px">{{ t('logs.title') }}</span>
      <span class="mono dim" style="font-size: 12px">{{
        t('logs.rows', { count: logs.length })
      }}</span>
      <div style="flex: 1"></div>
      <UiButton variant="secondary" size="sm" :disabled="loading" @click="emit('refresh')"
        ><UiIcon name="redo" :size="12" />{{ t('common.refresh') }}</UiButton
      >
    </div>
    <form class="tbar" @submit.prevent="emit('apply')">
      <input
        v-model="form.q"
        class="tbar-q"
        type="search"
        :placeholder="t('logs.searchPlaceholder')"
        :aria-label="t('logs.searchAria')"
        maxlength="256"
      />
      <UiSelect v-model="form.level" :aria-label="t('common.level')"
        ><option value="">{{ t('logs.allLevels') }}</option
        ><option v-for="level in ['debug', 'info', 'warn', 'error']" :key="level" :value="level">
          {{ t('common.logLevel.' + level) }}
        </option></UiSelect
      >
      <slot name="filters" />
      <div class="tbar-range">
        <label class="inp-grp" title="UTC"
          >{{ t('logs.from')
          }}<input
            v-model="form.since"
            type="datetime-local"
            step="0.001"
            :aria-label="t('logs.fromAria')"
        /></label>
        <label class="inp-grp" title="UTC"
          >{{ t('logs.to')
          }}<input
            v-model="form.until"
            type="datetime-local"
            step="0.001"
            :min="form.since"
            :aria-label="t('logs.toAria')"
        /></label>
      </div>
      <div class="tbar-end">
        <label class="chk-inline"
          ><input
            type="checkbox"
            :checked="live && !hasEndTime && !historical"
            :disabled="hasEndTime || historical"
            @change="onLiveChange"
          />{{ t('logs.live') }}</label
        >
        <UiButton type="submit" variant="primary" :disabled="loading">{{
          t('common.apply')
        }}</UiButton>
      </div>
    </form>
    <div
      v-if="fetchError"
      role="alert"
      style="
        padding: 16px;
        color: var(--err);
        display: flex;
        align-items: center;
        gap: 12px;
        flex-wrap: wrap;
      "
    >
      <span
        >{{ fetchError }}<template v-if="logs.length"> {{ t('logs.stale') }}</template></span
      >
      <UiButton variant="secondary" size="sm" :disabled="loading" @click="emit('refresh')">{{
        t('logs.retry')
      }}</UiButton>
    </div>
    <div v-if="loading && !logs.length" style="padding: 16px">
      <UiSkeleton :lines="6" :label="t('logs.loading')" />
    </div>
    <div
      v-else-if="!fetchError && !logs.length"
      class="muted logs-empty"
      style="padding: 16px"
      data-logs-empty
    >
      <span>{{ emptyText || t('logs.empty') }}</span>
      <template v-if="hasActiveFilters">
        <span>{{ t('logs.emptyFilteredHint') }}</span>
        <UiButton variant="secondary" size="sm" @click="clearFilters">
          {{ t('common.clearFilters') }}
        </UiButton>
      </template>
    </div>
    <table v-else-if="logs.length" class="tbl" :data-logs-stale="fetchError ? '' : undefined">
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
      <UiButton v-if="historical" size="sm" :disabled="loading" @click="emit('latest')">{{
        t('logs.latest')
      }}</UiButton>
      <UiButton v-if="nextCursor" size="sm" :disabled="loading" @click="emit('older')">{{
        t('logs.older')
      }}</UiButton>
    </div>
  </section>
</template>

<style scoped>
.logs-empty {
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 8px;
  flex-wrap: wrap;
}
.log-pager {
  display: flex;
  justify-content: center;
  gap: 8px;
  padding: 12px 16px;
  border-top: 1px solid var(--b1);
}
</style>
