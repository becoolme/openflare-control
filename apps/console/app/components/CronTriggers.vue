<script setup lang="ts">
import { nextTick, ref, useId } from 'vue'
import { useI18n } from '~/composables/useI18n'
interface Trigger {
  scheduleId: string
  expression: string
}
const props = defineProps<{ triggers: Trigger[]; disabled: boolean }>()
const emit = defineEmits<{ change: [triggers: Trigger[]] }>()
const { t } = useI18n()
const id = ref('')
const expression = ref('')
const editing = ref<string | null>(null)
const times = ref<string[]>([])
const previewed = ref(false)
const busy = ref(false)
const scheduleIdError = ref('')
const expressionError = ref('')
const scheduleIdInputId = `cron-schedule-id-${useId()}`
const expressionInputId = `cron-expression-${useId()}`
const scheduleIdErrorId = `${scheduleIdInputId}-error`
const expressionErrorId = `${expressionInputId}-error`
let generation = 0
function clearPreview() {
  generation++
  times.value = []
  previewed.value = false
  scheduleIdError.value = ''
  expressionError.value = ''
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
    if (seq === generation) expressionError.value = e instanceof Error ? e.message : String(e)
    return false
  } finally {
    if (seq === generation) busy.value = false
  }
}
async function invalidScheduleId(message: string) {
  scheduleIdError.value = message
  await nextTick()
  document.getElementById(scheduleIdInputId)?.focus()
}

async function save() {
  const scheduleId = id.value.trim()
  if (!/^[A-Za-z0-9_.:-]+$/.test(scheduleId) || scheduleId.length > 128) {
    await invalidScheduleId(t('cronTriggers.invalidId'))
    return
  }
  if (props.triggers.some((x) => x.scheduleId === scheduleId && x.scheduleId !== editing.value)) {
    await invalidScheduleId(t('cronTriggers.duplicateId'))
    return
  }
  if (!editing.value && props.triggers.length >= 32) {
    await invalidScheduleId(t('cronTriggers.maxSchedules', { max: 32 }))
    return
  }
  if (!previewed.value && !(await preview())) {
    await nextTick()
    document.getElementById(expressionInputId)?.focus()
    return
  }
  const updated = { scheduleId, expression: expression.value.trim() }
  emit(
    'change',
    editing.value === null
      ? [...props.triggers, updated]
      : props.triggers.map((x) => (x.scheduleId === editing.value ? updated : x))
  )
  select()
}
function remove(trigger: Trigger) {
  if (editing.value === trigger.scheduleId) select()
  emit(
    'change',
    props.triggers.filter((x) => x.scheduleId !== trigger.scheduleId)
  )
}
</script>
<template>
  <details class="fsec fsec-sub"
    ><summary
      >{{ t('cronTriggers.title') }}<span class="fsec-n"> · {{ triggers.length }}</span></summary
    >
    <fieldset :disabled="disabled" class="fsec-b cron-triggers">
      <div v-for="trigger in triggers" :key="trigger.scheduleId" class="cron-row">
        <code class="cron-id">{{ trigger.scheduleId }}</code><code class="cron-expr">{{
          trigger.expression
        }}</code>
        <div class="pnl-acts">
          <UiButton size="sm" @click="select(trigger)">{{ t('common.edit') }}</UiButton>
          <UiButton size="sm" class="danger" @click="remove(trigger)">{{
            t('cronTriggers.remove')
          }}</UiButton>
        </div>
      </div>
      <p v-if="!triggers.length" class="pnl-empty">{{ t('cronTriggers.empty') }}</p>
      <div class="pnl-form cron-form">
        <input
          :id="scheduleIdInputId"
          v-model="id"
          :placeholder="t('cronTriggers.scheduleId')"
          :aria-label="t('cronTriggers.scheduleId')"
          :aria-invalid="scheduleIdError ? true : undefined"
          :aria-describedby="scheduleIdError ? scheduleIdErrorId : undefined"
        />
        <input
          :id="expressionInputId"
          v-model="expression"
          class="mono"
          placeholder="*/5 * * * *"
          :aria-label="t('cronTriggers.expression')"
          :aria-invalid="expressionError ? true : undefined"
          :aria-describedby="expressionError ? expressionErrorId : undefined"
        />
        <UiButton size="sm" :loading="busy" :disabled="!expression.trim()" @click="preview">{{
          t('cronTriggers.previewUtc')
        }}</UiButton>
        <UiButton
          variant="primary"
          size="sm"
          :disabled="busy || !id.trim() || !expression.trim()"
          @click="save"
          >{{ editing ? t('cronTriggers.update') : t('cronTriggers.add') }}</UiButton
        >
        <UiButton v-if="editing" size="sm" @click="select()">{{
          t('cronTriggers.cancelEdit')
        }}</UiButton>
      </div>
      <p v-if="previewed" class="pnl-note">{{
        times.length ? times.join(' · ') : t('cronTriggers.noRun')
      }}</p>
      <p v-if="scheduleIdError" :id="scheduleIdErrorId" role="alert">{{ scheduleIdError }}</p>
      <p v-if="expressionError" :id="expressionErrorId" role="alert">{{ expressionError }}</p>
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
