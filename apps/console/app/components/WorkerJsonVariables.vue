<script setup lang="ts">
const props = defineProps<{
  path: string
  supported: boolean
  version: string | null
  values: Record<string, unknown> | null
}>()
const emit = defineEmits<{ saved: [revision: number | null]; reload: [] }>()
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
  <section class="card json-card" aria-label="JSON variables">
    <strong>JSON variables</strong>
    <template v-if="version">
      <JsonVariableEditor
        :key="resetCount"
        :values="draft"
        :disabled="busy"
        @change="updateDraft"
        @editing="editing = $event"
      />
      <p v-if="cannotActivate" role="status"
        >This cell supports saving JSON variables as a candidate only.</p
      >
      <div v-if="updated" class="actions">
        <UiButton size="sm" :disabled="busy" @click="reset">Discard changes</UiButton>
        <UiButton size="sm" :disabled="editing || busy || version !== base" @click="save(false)"
          >Save version</UiButton
        >
        <UiButton
          variant="primary"
          size="sm"
          :disabled="editing || busy || version !== base || cannotActivate"
          @click="save(true)"
          >Deploy changes</UiButton
        >
      </div>
      <p v-if="savedVersion" role="status"
        >Saved version <code>{{ savedVersion }}</code></p
      >
      <p v-if="error || version !== base" role="alert"
        >{{ error || 'Active version changed.' }}
        <UiButton size="sm" @click="reload">Reload variables</UiButton></p
      >
    </template>
    <p v-else class="muted">Add JSON variables in the first deployment.</p>
  </section>
</template>
<style scoped>
.json-card {
  padding: 16px;
  display: grid;
  gap: 12px;
}
.actions {
  display: flex;
  gap: 8px;
  justify-content: flex-end;
}
</style>
