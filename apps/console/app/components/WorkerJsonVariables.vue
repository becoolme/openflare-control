<script setup lang="ts">
import { useI18n } from '~/composables/useI18n'

const props = defineProps<{
  path: string
  supported: boolean
  version: string | null
  values: Record<string, unknown> | null
}>()
const emit = defineEmits<{ saved: [revision: number | null]; reload: [] }>()
const { t } = useI18n()
const base = ref(props.version)
const draft = ref<Record<string, unknown>>(props.values ?? {})
const updated = ref(false)
const editing = ref(false)
const busy = ref(false)
const error = ref('')
const savedVersion = ref('')
const resetCount = ref(0)
const cannotActivate = computed(() => !props.supported && Object.keys(draft.value).length > 0)
function reset() {
  base.value = props.version
  draft.value = props.values ?? {}
  updated.value = false
  editing.value = false
  error.value = ''
  savedVersion.value = ''
  resetCount.value++
}
function updateDraft(value: Record<string, unknown>) {
  draft.value = value
  updated.value = true
  savedVersion.value = ''
}
function reload() {
  if (
    (updated.value || editing.value) &&
    !window.confirm('Reload variables and discard the unsaved JSON edits?')
  )
    return
  reset()
  emit('reload')
}
watch(
  () => [props.version, props.values],
  () => {
    if (!busy.value && !updated.value && !editing.value) reset()
  }
)
async function save(activate: boolean) {
  if (
    !base.value ||
    editing.value ||
    !updated.value ||
    busy.value ||
    (activate && cannotActivate.value)
  )
    return
  busy.value = true
  error.value = ''
  savedVersion.value = ''
  try {
    const data = await consoleApi<{ versionId: string; revision: number | null }>(
      props.path + '/json-vars',
      {
        method: 'POST',
        body: { baseVersionId: base.value, jsonVars: draft.value, activate },
      }
    )
    reset()
    if (activate) emit('saved', data.revision)
    else savedVersion.value = data.versionId
  } catch (e) {
    error.value = e instanceof Error ? e.message : String(e)
  } finally {
    busy.value = false
  }
}
</script>
<template>
  <section class="card pnl" :aria-label="t('workerJson.title')">
    <header class="pnl-h"
      ><h3 class="pnl-t">{{ t('workerJson.title') }}</h3
      ><span class="pnl-sub">{{ t('workerJson.subtitle') }}</span></header
    >
    <template v-if="version">
      <JsonVariableEditor
        :key="resetCount"
        :values="draft"
        :disabled="busy"
        @change="updateDraft"
        @editing="editing = $event"
      />
      <p v-if="cannotActivate" class="pnl-note" role="status">{{ t('worker.jsonCandidate') }}</p>
      <div v-if="updated" class="pnl-acts jv-actions">
        <UiButton size="sm" :disabled="busy" @click="reset">{{ t('workerJson.discard') }}</UiButton>
        <UiButton size="sm" :disabled="editing || busy || version !== base" @click="save(false)">{{
          t('worker.saveVersion')
        }}</UiButton>
        <UiButton
          variant="primary"
          size="sm"
          :disabled="editing || busy || version !== base || cannotActivate"
          @click="save(true)"
          >{{ t('workerJson.deployChanges') }}</UiButton
        >
      </div>
      <p v-if="savedVersion" class="pnl-note" role="status"
        >{{ t('workerJson.savedVersion') }} <code>{{ savedVersion }}</code></p
      >
      <p v-if="error || version !== base" role="alert" class="jv-alert"
        >{{ error || t('workerJson.activeVersionChanged') }}
        <UiButton size="sm" @click="reload">{{ t('workerJson.reload') }}</UiButton></p
      >
    </template>
    <p v-else class="pnl-empty">{{ t('workerJson.empty') }}</p>
  </section>
</template>
<style scoped>
.jv-actions {
  justify-content: flex-end;
}
.jv-alert {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px;
}
</style>
