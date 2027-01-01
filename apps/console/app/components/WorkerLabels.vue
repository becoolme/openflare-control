<script setup lang="ts">
import { useI18n } from '~/composables/useI18n'
import type { WorkerInfo } from '~/composables/useConsoleApi'
import { apiUpdateWorkerLabels } from '~/composables/workerLabelsApi'

const props = defineProps<{ worker: WorkerInfo }>()
const emit = defineEmits<{ saved: [] }>()
const { t } = useI18n()
const action = useAction()

const labels = computed(() =>
  Object.entries(props.worker.labels ?? {}).sort(([a], [b]) => a.localeCompare(b))
)
const editing = ref(false)
interface LabelRow {
  key: string
  value: string
}
const rows = ref<LabelRow[]>([])

function startEdit() {
  action.error.value = null
  action.errorDetail.value = null
  rows.value = labels.value.map(([key, value]) => ({ key, value }))
  editing.value = true
}
function addRow() {
  if (rows.value.length >= 32) return
  rows.value.push({ key: '', value: '' })
}
function removeRow(index: number) {
  rows.value.splice(index, 1)
}
function cancelEdit() {
  if (action.pending.value) return
  action.error.value = null
  action.errorDetail.value = null
  editing.value = false
}
async function save() {
  const desired: Record<string, string> = {}
  for (const row of rows.value) {
    if (row.key === '' && row.value === '') continue
    desired[row.key] = row.value
  }
  const current = props.worker.labels ?? {}
  const set: Record<string, string> = {}
  for (const [key, value] of Object.entries(desired)) {
    if (current[key] !== value) set[key] = value
  }
  const remove = Object.keys(current).filter((key) => !(key in desired))
  if (!Object.keys(set).length && !remove.length) {
    editing.value = false
    return
  }
  const result = await action.run(
    () => apiUpdateWorkerLabels(props.worker.workerId, { set, remove }),
    {
      success: t('workerLabels.saved'),
    }
  )
  if (result !== undefined) {
    editing.value = false
    emit('saved')
  }
}
</script>

<template>
  <section class="card pnl" data-test="worker-labels">
    <header class="pnl-h">
      <h2 class="pnl-t">{{ t('workerLabels.title') }}</h2>
      <div v-if="!editing" class="pnl-acts">
        <UiButton size="sm" @click="startEdit">{{ t('common.edit') }}</UiButton>
      </div>
    </header>
    <p v-if="action.error.value" role="alert">{{ action.error.value }}</p>
    <template v-if="editing">
      <form class="wl-form" @submit.prevent="save">
        <div v-for="(row, index) in rows" :key="index" class="wl-row">
          <UiField :label="t('workerLabels.key')" hide-label>
            <input v-model="row.key" class="mono" :placeholder="t('workerLabels.keyPlaceholder')" />
          </UiField>
          <UiField :label="t('workerLabels.value')" hide-label>
            <input
              v-model="row.value"
              class="mono"
              :placeholder="t('workerLabels.valuePlaceholder')"
            />
          </UiField>
          <UiButton
            :disabled="action.pending.value"
            :aria-label="t('workerLabels.removeRow')"
            @click="removeRow(index)"
            >{{ t('common.delete') }}</UiButton
          >
        </div>
        <p v-if="rows.length === 0" class="pnl-empty">
          {{ t('workerLabels.empty') }}
        </p>
        <UiFormActions>
          <template #start>
            <UiButton :disabled="rows.length >= 32" @click="addRow">{{
              t('workerLabels.add')
            }}</UiButton>
          </template>
          <UiButton :disabled="action.pending.value" @click="cancelEdit">{{
            t('common.cancel')
          }}</UiButton>
          <UiButton type="submit" variant="primary" :loading="action.pending.value">{{
            t('common.save')
          }}</UiButton>
        </UiFormActions>
      </form>
    </template>
    <template v-else>
      <p v-if="labels.length === 0" class="pnl-empty">{{ t('workerLabels.empty') }}</p>
      <div v-else style="display: flex; flex-wrap: wrap; gap: 6px">
        <UiBadge v-for="[key, value] in labels" :key="key" tone="neu">
          <span class="mono">{{ key }}={{ value }}</span>
        </UiBadge>
      </div>
    </template>
  </section>
</template>
<style scoped>
.wl-form {
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.wl-row {
  display: flex;
  align-items: center;
  gap: 8px;
}
.wl-row > .ui-field {
  flex: 1 1 0;
}
</style>
