<script setup lang="ts">
interface Trigger {
  scheduleId: string
  expression: string
}
const props = defineProps<{ triggers: Trigger[]; disabled: boolean }>()
const emit = defineEmits<{ change: [triggers: Trigger[]] }>()
const id = ref('')
const expression = ref('')
const editing = ref<string | null>(null)
const times = ref<string[]>([])
const previewed = ref(false)
const busy = ref(false)
const error = ref('')
const scheduleIdError = ref('')
const scheduleIdErrorId = `cron-schedule-id-error-${useId()}`
let generation = 0
function clearPreview() {
  generation++
  times.value = []
  previewed.value = false
  error.value = ''
  scheduleIdError.value = ''
  busy.value = false
}
watch([expression, id], clearPreview, { flush: 'sync' })
function select(trigger?: Trigger) {
  editing.value = trigger?.scheduleId ?? null
  id.value = trigger?.scheduleId ?? ''
  expression.value = trigger?.expression ?? ''
  clearPreview()
}
async function preview() {
  clearPreview()
  const seq = generation
  busy.value = true
  try {
    const data = await consoleApi<{ times: string[] }>(
      '/api/v1/cron/preview?expression=' + encodeURIComponent(expression.value.trim())
    )
    if (seq !== generation) return false
    times.value = data.times
    previewed.value = true
    return true
  } catch (e) {
    if (seq === generation) error.value = e instanceof Error ? e.message : String(e)
    return false
  } finally {
    if (seq === generation) busy.value = false
  }
}
async function save() {
  const scheduleId = id.value.trim()
  if (!/^[A-Za-z0-9_.:-]+$/.test(scheduleId) || scheduleId.length > 128) {
    scheduleIdError.value =
      'Invalid schedule ID — use letters, digits, . _ : - only, up to 128 characters.'
    return
  }
  if (props.triggers.some((t) => t.scheduleId === scheduleId && t.scheduleId !== editing.value)) {
    error.value = 'Schedule ID already exists'
    return
  }
  if (!editing.value && props.triggers.length >= 32) {
    error.value = 'Maximum 32 schedules per Worker'
    return
  }
  if (!previewed.value && !(await preview())) return
  const updated = { scheduleId, expression: expression.value.trim() }
  emit(
    'change',
    editing.value === null
      ? [...props.triggers, updated]
      : props.triggers.map((t) => (t.scheduleId === editing.value ? updated : t))
  )
  select()
}
function remove(trigger: Trigger) {
  if (editing.value === trigger.scheduleId) select()
  emit(
    'change',
    props.triggers.filter((t) => t.scheduleId !== trigger.scheduleId)
  )
}
</script>
<template>
  <details class="fsec fsec-sub"
    ><summary
      >Cron triggers<span class="fsec-n"> · {{ triggers.length }}</span></summary
    >
    <fieldset :disabled="disabled" class="fsec-b cron-triggers">
      <div v-for="trigger in triggers" :key="trigger.scheduleId" class="cron-row">
        <code class="cron-id">{{ trigger.scheduleId }}</code><code class="cron-expr">{{
          trigger.expression
        }}</code>
        <div class="pnl-acts">
          <UiButton size="sm" @click="select(trigger)">Edit</UiButton>
          <UiButton size="sm" class="danger" @click="remove(trigger)">Remove</UiButton>
        </div>
      </div>
      <p v-if="!triggers.length" class="pnl-empty">No cron triggers yet.</p>
      <div class="pnl-form cron-form">
        <input
          v-model="id"
          placeholder="Schedule ID"
          aria-label="Schedule ID"
          :aria-invalid="scheduleIdError ? true : undefined"
          :aria-describedby="scheduleIdError ? scheduleIdErrorId : undefined"
        />
        <input
          v-model="expression"
          class="mono"
          placeholder="*/5 * * * *"
          aria-label="Cron expression"
        />
        <UiButton size="sm" :disabled="busy || !expression.trim()" @click="preview"
          >Preview UTC</UiButton
        >
        <UiButton
          variant="primary"
          size="sm"
          :disabled="busy || !id.trim() || !expression.trim()"
          @click="save"
          >{{ editing ? 'Update trigger' : 'Add trigger' }}</UiButton
        >
        <UiButton v-if="editing" size="sm" @click="select()">Cancel edit</UiButton>
      </div>
      <p v-if="previewed" class="pnl-note">{{
        times.length ? times.join(' · ') : 'No run in the next 8 years'
      }}</p>
      <p v-if="scheduleIdError" :id="scheduleIdErrorId" role="alert">{{ scheduleIdError }}</p>
      <p v-else-if="error" role="alert">{{ error }}</p>
    </fieldset>
  </details>
</template>
<style scoped>
.cron-form {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
}
.cron-form input {
  flex: 1 1 140px;
  min-width: 0;
}
.cron-row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px 14px;
  padding: 6px 10px;
  border: 1px solid var(--b1);
  border-radius: 8px;
  background: var(--s1);
}
.cron-row .pnl-acts {
  gap: 6px;
}
.cron-id {
  color: var(--t1);
  font-weight: 600;
}
.cron-expr {
  color: var(--t2);
}
</style>
