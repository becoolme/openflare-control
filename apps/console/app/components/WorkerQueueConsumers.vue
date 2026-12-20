<script setup lang="ts">
import { useI18n } from '~/composables/useI18n'
import type { QueueInfo } from '~/composables/useConsoleApi'
interface Consumer {
  queueId: string
  queueName: string
  deadLetterQueueId?: string | null
  maxBatchSize?: number | null
  maxBatchTimeoutMs?: number | null
  maxRetries?: number | null
  retryDelaySeconds?: number | null
  maxConcurrency?: number | null
}
const props = defineProps<{
  cell: string
  team: string
  consumers: Consumer[]
  disabled: boolean
}>()
const emit = defineEmits<{ change: [consumers: Consumer[]] }>()
const { t } = useI18n()
const options = ref<QueueInfo[]>([])
const form = ref<Partial<Consumer>>({})
const error = ref('')
const loadError = ref('')
const loading = ref(false)
const numericFields = [
  ['maxBatchSize', 'Batch size', 1, 100, 1],
  ['maxBatchTimeoutMs', 'Batch timeout (ms)', 0, 60000, 1000],
  ['maxRetries', 'Retries', 0, 100, 1],
  ['retryDelaySeconds', 'Retry delay (s)', 0, 86400, 1],
  ['maxConcurrency', 'Concurrency', 1, 1000, 1],
] as const
async function loadQueues() {
  if (loading.value) return
  loading.value = true
  loadError.value = ''
  try {
    const { queues } = await consoleApi<{ queues: QueueInfo[] }>(
      '/api/v1/cells/' +
        encodeURIComponent(props.cell) +
        '/queues?teamId=' +
        encodeURIComponent(props.team)
    )
    options.value = queues
  } catch (e) {
    loadError.value = 'Could not load queues: ' + (e instanceof Error ? e.message : String(e))
  } finally {
    loading.value = false
  }
}
function load(event: Event) {
  if (!(event.target as HTMLDetailsElement).open) return
  void loadQueues()
}
function choose(id: string) {
  form.value = { ...(props.consumers.find((c) => c.queueId === id) ?? { queueId: id }) }
  error.value = ''
}
function remove(id: string) {
  emit(
    'change',
    props.consumers.filter((c) => c.queueId !== id)
  )
  if (form.value.queueId === id) form.value = {}
}
function save() {
  const source = options.value.find((q) => q.queue_id === form.value.queueId)
  if (!source) {
    error.value = 'Queue list not loaded yet — reopen this section to retry, then apply again'
    return
  }
  const next: Consumer = { queueId: source.queue_id, queueName: source.name }
  for (const [key, label, min, max, step] of numericFields) {
    const value = form.value[key]
    if (value == null || String(value) === '') continue
    if (!Number.isInteger(value) || value < min || value > max || value % step !== 0) {
      error.value = 'Invalid ' + label
      return
    }
    next[key] = value
  }
  if (form.value.deadLetterQueueId) next.deadLetterQueueId = form.value.deadLetterQueueId
  emit('change', [...props.consumers.filter((c) => c.queueId !== next.queueId), next])
  form.value = {}
  error.value = ''
}
</script>
<template>
  <details class="fsec fsec-sub" @toggle="load"
    ><summary
      >Queue consumers<span class="fsec-n"> · {{ consumers.length }}</span></summary
    >
    <div
      v-if="loadError"
      role="alert"
      style="
        display: flex;
        flex-wrap: wrap;
        gap: 8px;
        align-items: center;
        color: var(--err);
        font-size: 12.5px;
        padding: 12px 12px 0;
      "
    >
      <span>{{ loadError }}</span>
      <UiButton variant="secondary" size="sm" type="button" :disabled="loading" @click="loadQueues"
        >Retry</UiButton
      >
    </div>
    <fieldset :disabled="disabled || loading" class="fsec-b consumer-fields">
      <div v-for="c in consumers" :key="c.queueId" class="qc-row"
        ><code>{{ c.queueName }}</code>
        <span class="pnl-acts"
          ><UiButton size="sm" @click="choose(c.queueId)">Edit</UiButton>
          <UiButton size="sm" class="danger" @click="remove(c.queueId)">Remove</UiButton></span
        >
      </div>
      <p v-if="!consumers.length" class="pnl-empty">No queue consumers.</p>
      <div class="pnl-form control-row qc-form">
        <label class="control-field"
          >Queue
          <UiSelect
            :value="form.queueId || ''"
            @change="choose(($event.target as HTMLSelectElement).value)"
            ><option disabled value="">{{
              loading && !options.length ? t('common.loading') : 'Choose queue'
            }}</option
            ><option v-for="q in options" :key="q.queue_id" :value="q.queue_id">{{
              q.name
            }}</option></UiSelect
          ></label
        >
        <template v-if="form.queueId">
          <label class="control-field"
            >Dead letter queue
            <UiSelect v-model="form.deadLetterQueueId"
              ><option :value="null">None</option
              ><option
                v-for="q in options.filter((q) => q.queue_id !== form.queueId)"
                :key="q.queue_id"
                :value="q.queue_id"
                >{{ q.name }}</option
              ></UiSelect
            ></label
          >
          <label
            v-for="[key, label, min, max, step] in numericFields"
            :key="key"
            class="control-field"
            >{{ label }}
            <input
              v-model.number="form[key]"
              type="number"
              :min="min"
              :max="max"
              :step="step"
              placeholder="Default"
          /></label>
          <UiButton variant="primary" size="sm" @click="save">Apply consumer</UiButton>
        </template>
      </div>
      <span v-if="error" role="alert">{{ error }}</span>
    </fieldset>
  </details>
</template>
<style scoped>
.qc-row {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 6px 10px;
  border: 1px solid var(--b1);
  border-radius: 8px;
  background: var(--s1);
}
.qc-row .pnl-acts {
  gap: 6px;
}
.qc-form .control-field {
  flex: 1 1 150px;
}
</style>
