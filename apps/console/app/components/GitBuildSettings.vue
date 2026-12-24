<script setup lang="ts">
import { nextTick, onMounted, useTemplateRef, watch } from 'vue'
import { ConsoleApiError, type GitBuildVariable } from '~/composables/useConsoleApi'
import { useI18n } from '~/composables/useI18n'
import { useDirtyGuard } from '~/composables/useDirtyGuard'
import { buildVariablesSnapshot } from '~/utils/buildVariables'
const emit = defineEmits<{ saved: [] }>()
const { t } = useI18n()
const props = withDefaults(
  defineProps<{ cell: string; team: string; worker: string; expand?: boolean }>(),
  { expand: false }
)
const variables = ref<GitBuildVariable[]>([])
const savedVariables = ref<GitBuildVariable[]>([])
const dirty = computed(
  () => buildVariablesSnapshot(variables.value) !== buildVariablesSnapshot(savedVariables.value)
)
useDirtyGuard(dirty)
const revision = ref('')
const confirmReloadOpen = ref(false)
const pending = ref(false)
const error = ref<unknown>(null)
const conflict = ref<unknown>(null)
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
  error.value = null
  if (!write) conflict.value = null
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
    conflict.value = null
    if (write) emit('saved')
  } catch (e) {
    if (seq !== generation) return
    const message = e instanceof Error ? e.message : String(e)
    if (write && e instanceof ConsoleApiError && e.status === 412) {
      // Someone else saved first. Refresh only the revision token, keeping
      // the typed edits, so the next save is a reviewed re-confirmation
      // instead of an identical retry with the stale If-Match. If the
      // refresh itself fails, drop the token so Save stays disabled until
      // an explicit Reload loads the latest values.
      try {
        const latest = await consoleApi<{ revision: string; variables: GitBuildVariable[] }>(
          path.value
        )
        if (seq !== generation) return
        revision.value = typeof latest?.revision === 'string' ? latest.revision : ''
        conflict.value = {
          message: t(
            revision.value ? 'gitBuild.conflictKeptEdits' : 'gitBuild.conflictRefreshFailed',
            { message }
          ),
          status: e.status,
        }
      } catch {
        if (seq !== generation) return
        revision.value = ''
        conflict.value = {
          message: t('gitBuild.conflictRefreshFailed', { message }),
          status: e.status,
        }
      }
      return
    }
    error.value = e
  } finally {
    if (seq === generation) pending.value = false
  }
}
function reload() {
  if (dirty.value) {
    confirmReloadOpen.value = true
    return
  }
  void request()
}

function confirmReload() {
  confirmReloadOpen.value = false
  void request()
}

function toggle(event: Event) {
  if (!(event.target as HTMLDetailsElement).open) return
  if (!revision.value && !pending.value) void request()
}

const root = useTemplateRef<HTMLDetailsElement>('root')
function expandFromSettingsLink() {
  if (!props.expand) return
  const element = root.value
  if (!element) return
  element.open = true
  if (!revision.value && !pending.value) void request()
  element.scrollIntoView?.({ block: 'start' })
}
onMounted(() => void nextTick(expandFromSettingsLink))
watch(
  () => props.expand,
  (expand) => {
    if (expand) void nextTick(expandFromSettingsLink)
  }
)
</script>
<template>
  <details id="git-build" ref="root" class="card build-settings" @toggle="toggle">
    <summary
      ><span>{{ t('gitBuild.settingsTitle') }}</span
      ><span class="pnl-sub">{{ t('gitBuild.settingsSubtitle') }}</span></summary
    >
    <form class="gbs-form" @submit.prevent="request(true)">
      <fieldset class="gbs-fields" :disabled="pending || !revision"
        ><UiSkeleton v-if="!revision && !variables.length && !error" :lines="3" /><GitBuildVariables
          v-else-if="revision || variables.length"
          v-model="variables"
          @update:model-value="saved = false"
      /></fieldset>
      <div class="gbs-foot">
        <div v-if="conflict" data-test="git-build-conflict">
          <UiErrorInline :error="conflict" />
        </div>
        <UiErrorInline v-else-if="error" :error="error" :retry="reload" />
        <span v-else-if="saved" class="pnl-note" role="status">{{
          t('gitBuild.savedForNewBuilds')
        }}</span>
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
    <UiDialog
      :open="confirmReloadOpen"
      :title="t('common.discardUnsavedTitle')"
      width="420px"
      alert
      :static="pending"
      @close="confirmReloadOpen = false"
    >
      <div class="dlg-body">
        <p class="muted" style="font-size: 13px; margin: 0">{{
          t('gitBuild.confirmReloadDiscard')
        }}</p>
        <div class="dlg-acts">
          <UiButton variant="secondary" :disabled="pending" @click="confirmReloadOpen = false">{{
            t('common.cancel')
          }}</UiButton>
          <UiButton variant="primary" :disabled="pending" @click="confirmReload">{{
            t('runtimeSettings.reload')
          }}</UiButton>
        </div>
      </div>
    </UiDialog>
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
