<script setup lang="ts">
import { useI18n } from '~/composables/useI18n'
import { useDirtyGuard } from '~/composables/useDirtyGuard'
import { sameVersionValue } from '~/utils/versionDiff'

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
const editorDirty = ref(false)
const busy = ref(false)
const busyAction = ref<'save' | 'deploy' | null>(null)
const error = ref('')
const savedVersion = ref('')
/* The revision this slot just deployed, kept beside the Deploy button: the
 * publication bar renders at the top of EnvVarsSecrets, out of view when
 * the JSON slot sits below a long var list. */
const deployed = ref<{ revision: number | null } | null>(null)
const resetCount = ref(0)
const confirmReloadOpen = ref(false)
const cannotActivate = computed(() => !props.supported && Object.keys(draft.value).length > 0)
const dirty = computed(() => updated.value && !sameVersionValue(draft.value, props.values ?? {}))
useDirtyGuard(dirty)
function reset() {
  base.value = props.version
  draft.value = props.values ?? {}
  updated.value = false
  editing.value = false
  editorDirty.value = false
  error.value = ''
  savedVersion.value = ''
  deployed.value = null
  resetCount.value++
}
function updateDraft(value: Record<string, unknown>) {
  draft.value = value
  updated.value = true
  savedVersion.value = ''
  deployed.value = null
}
function reload() {
  if (dirty.value || editorDirty.value) {
    confirmReloadOpen.value = true
    return
  }
  reset()
  emit('reload')
}

function confirmReload() {
  confirmReloadOpen.value = false
  reset()
  emit('reload')
}
watch(
  () => [props.version, props.values],
  () => {
    if (!busy.value && !updated.value && !editing.value) {
      /* A refresh right after a deploy reports the new version/values here;
       * keep the just-deployed note across it instead of clearing it. */
      const keep = deployed.value
      reset()
      deployed.value = keep
    }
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
  busyAction.value = activate ? 'deploy' : 'save'
  error.value = ''
  savedVersion.value = ''
  deployed.value = null
  try {
    const data = await consoleApi<{ versionId: string; revision: number | null }>(
      props.path + '/json-vars',
      {
        method: 'POST',
        body: { baseVersionId: base.value, jsonVars: draft.value, activate },
      }
    )
    reset()
    if (activate) {
      deployed.value = { revision: data.revision }
      useToasts().ok(
        data.revision !== null
          ? t('workerJson.deployedRevision', { revision: data.revision })
          : t('workerJson.deployed')
      )
      emit('saved', data.revision)
    } else savedVersion.value = data.versionId
  } catch (e) {
    error.value = e instanceof Error ? e.message : String(e)
  } finally {
    busy.value = false
    busyAction.value = null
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
        @dirty="editorDirty = $event"
      />
      <p v-if="cannotActivate" class="pnl-note" role="status">{{ t('worker.jsonCandidate') }}</p>
      <div v-if="updated" class="pnl-acts jv-actions">
        <UiButton size="sm" :disabled="busy" @click="reset">{{ t('workerJson.discard') }}</UiButton>
        <UiButton size="sm" :disabled="editing || busy || version !== base" @click="save(false)">{{
          busyAction === 'save' ? t('workerJson.saving') : t('worker.saveVersion')
        }}</UiButton>
        <UiButton
          variant="primary"
          size="sm"
          :disabled="editing || busy || version !== base || cannotActivate"
          @click="save(true)"
          >{{
            busyAction === 'deploy' ? t('workerJson.deploying') : t('workerJson.deployChanges')
          }}</UiButton
        >
      </div>
      <p v-if="savedVersion" class="pnl-note" role="status"
        >{{ t('workerJson.savedVersion') }} <code>{{ savedVersion }}</code></p
      >
      <p v-if="deployed" class="pnl-note" role="status">{{
        deployed.revision !== null
          ? t('workerJson.deployedRevision', { revision: deployed.revision })
          : t('workerJson.deployedUnpublished')
      }}</p>
      <p v-if="error || version !== base" role="alert" class="jv-alert"
        >{{ error || t('workerJson.activeVersionChanged') }}
        <UiButton size="sm" @click="reload">{{ t('workerJson.reload') }}</UiButton></p
      >
    </template>
    <p v-else class="pnl-empty">{{ t('workerJson.empty') }}</p>
    <UiDialog
      :open="confirmReloadOpen"
      :title="t('common.discardUnsavedTitle')"
      width="420px"
      alert
      :static="busy"
      @close="confirmReloadOpen = false"
    >
      <div class="dlg-body">
        <p class="muted" style="font-size: 13px; margin: 0">{{
          t('workerJson.confirmReloadDiscard')
        }}</p>
        <div class="dlg-acts">
          <UiButton variant="secondary" :disabled="busy" @click="confirmReloadOpen = false">{{
            t('common.cancel')
          }}</UiButton>
          <UiButton variant="primary" :disabled="busy" @click="confirmReload">{{
            t('workerJson.reload')
          }}</UiButton>
        </div>
      </div>
    </UiDialog>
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
