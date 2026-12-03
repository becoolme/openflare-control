<script setup lang="ts">
import type { GitBuildVariable } from '~/composables/useConsoleApi'
const emit = defineEmits<{ saved: [] }>()
const props = defineProps<{ cell: string; team: string; worker: string }>()
const variables = ref<GitBuildVariable[]>([])
const revision = ref('')
const pending = ref(false)
const error = ref('')
const saved = ref(false)
const path = computed(
  () =>
    '/api/v1/cells/' +
    encodeURIComponent(props.cell) +
    '/teams/' +
    encodeURIComponent(props.team) +
    '/workers/' +
    encodeURIComponent(props.worker) +
    '/git-deploy/build-environment'
)
let generation = 0
async function request(write = false) {
  const seq = ++generation
  pending.value = true
  error.value = ''
  saved.value = false
  try {
    const result = await consoleApi<{ revision: string; variables: GitBuildVariable[] }>(
      path.value,
      write
        ? {
            method: 'PUT',
            headers: { 'If-Match': '"' + revision.value + '"' },
            body: variables.value,
          }
        : {}
    )
    if (seq !== generation) return
    variables.value = result.variables
    revision.value = result.revision
    saved.value = write
    if (write) emit('saved')
  } catch (e) {
    if (seq === generation) error.value = e instanceof Error ? e.message : String(e)
  } finally {
    if (seq === generation) pending.value = false
  }
}
function toggle(event: Event) {
  if ((event.target as HTMLDetailsElement).open) {
    void request()
    return
  }
  ++generation
  variables.value = []
  revision.value = ''
  error.value = ''
  saved.value = false
  pending.value = false
}
</script>
<template>
  <details class="card build-settings" @toggle="toggle">
    <summary>Git build variables and secrets</summary>
    <form @submit.prevent="request(true)">
      <fieldset :disabled="pending || !revision"
        ><GitBuildVariables v-model="variables" @update:model-value="saved = false"
      /></fieldset>
      <div
        ><UiButton size="sm" type="submit" :disabled="pending || !revision"
          >Save build settings</UiButton
        >
        <UiButton size="sm" :disabled="pending" @click="request()">Reload</UiButton></div
      >
      <span v-if="error" role="alert">{{ error }}</span><span v-else-if="saved" role="status"
        >Saved for new builds</span
      >
    </form>
  </details>
</template>
<style scoped>
.build-settings {
  padding: 14px 16px;
}
.build-settings form {
  display: grid;
  gap: 12px;
  margin-top: 12px;
}
.build-settings fieldset {
  border: 0;
  padding: 0;
  margin: 0;
}
</style>
