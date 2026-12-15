<script setup lang="ts">
import type { GitBuildVariable } from '~/composables/useConsoleApi'
import { useI18n } from '~/composables/useI18n'
import { buildVariablesSnapshot } from '~/utils/buildVariables'
const emit = defineEmits<{ saved: [] }>()
const { t } = useI18n()
const props = defineProps<{ cell: string; team: string; worker: string }>()
const variables = ref<GitBuildVariable[]>([])
const savedVariables = ref<GitBuildVariable[]>([])
const dirty = computed(
  () => buildVariablesSnapshot(variables.value) !== buildVariablesSnapshot(savedVariables.value)
)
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
    savedVariables.value = result.variables.map((v) => ({ ...v }))
    revision.value = result.revision
    saved.value = write
    if (write) emit('saved')
  } catch (e) {
    if (seq === generation) error.value = e instanceof Error ? e.message : String(e)
  } finally {
    if (seq === generation) pending.value = false
  }
}
function reload() {
  if (dirty.value && !window.confirm(t('gitBuild.confirmReloadDiscard'))) {
    return
  }
  void request()
}

function toggle(event: Event) {
  if (!(event.target as HTMLDetailsElement).open) return
  if (!revision.value && !pending.value) void request()
}
</script>
<template>
  <details class="card build-settings" @toggle="toggle">
    <summary
      ><span>{{ t('gitBuild.settingsTitle') }}</span
      ><span class="pnl-sub">{{ t('gitBuild.settingsSubtitle') }}</span></summary
    >
    <form class="gbs-form" @submit.prevent="request(true)">
      <fieldset class="gbs-fields" :disabled="pending || !revision"
        ><GitBuildVariables v-model="variables" @update:model-value="saved = false"
      /></fieldset>
      <div class="gbs-foot">
        <span v-if="error" role="alert">{{ error }}</span><span
          v-else-if="saved"
          class="pnl-note"
          role="status"
          >{{ t('gitBuild.savedForNewBuilds') }}</span
        >
        <div class="pnl-acts">
          <UiButton size="sm" :disabled="pending" @click="reload">{{
            t('runtimeSettings.reload')
          }}</UiButton>
          <UiButton variant="primary" type="submit" :disabled="pending || !revision">{{
            t('gitBuild.saveSettings')
          }}</UiButton>
        </div>
      </div>
    </form>
  </details>
</template>
<style scoped>
.gbs-form {
  display: flex;
  flex-direction: column;
  gap: 14px;
}
.gbs-fields {
  min-width: 0;
  margin: 0;
  padding: 0;
  border: 0;
}
.gbs-foot {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px 12px;
  padding-top: 12px;
  border-top: 1px solid var(--b1);
}
</style>
