<script setup lang="ts">
import {
  ConsoleApiError,
  type ContainerBuildEnvironmentInfo,
  type GitBuildVariable,
} from '~/composables/useConsoleApi'
import { STEP_UP_CANCELLED_CODE, STEP_UP_REQUIRED_CODE } from '~/composables/useStepUp'
import { useI18n } from '~/composables/useI18n'
import { useDirtyGuard } from '~/composables/useDirtyGuard'
import { buildVariablesSnapshot } from '~/utils/buildVariables'
/**
 * Sealed per-app build variables and secrets (App settings). Reads go to
 * `GET <apiPath>/build-environment`; secret values are never returned by the
 * plane, so a stored secret stays value-less here (never rendered or
 * prefilled) and saving it back without a value keeps the stored one, while
 * omitting an entry deletes it. Writes are the whole-set `PUT` with the
 * loaded revision as `If-Match`; a 412 reloads the latest values and shows a
 * conflict. Reads/writes go through `consoleApi`, so the step-up dialog and
 * its retry (headers included) work exactly as for other sensitive app
 * settings. The plane remains the authority on who may write — a viewer
 * member is shown read-only, and any other 403 latches the editor read-only.
 */
const props = withDefaults(
  defineProps<{ apiPath: string; teamId?: string; readonly?: boolean }>(),
  { readonly: false }
)
const auth = useConsoleAuth()
const { t } = useI18n()
const confirmReloadOpen = ref(false)
const variables = ref<GitBuildVariable[]>([])
const savedVariables = ref<GitBuildVariable[]>([])
const revision = ref('')
const pending = ref(false)
const error = ref('')
const conflict = ref('')
const saved = ref(false)
const forbidden = ref(false)
const memberRole = ref<string | null>(null)
const effectiveReadonly = computed(
  () => props.readonly || forbidden.value || memberRole.value === 'viewer'
)
const dirty = computed(
  () => buildVariablesSnapshot(variables.value) !== buildVariablesSnapshot(savedVariables.value)
)
useDirtyGuard(dirty)
const path = computed(() => (props.apiPath ? `${props.apiPath}/build-environment` : ''))

function messageOf(e: unknown): string {
  return e instanceof ConsoleApiError ? e.serverMessage : e instanceof Error ? e.message : String(e)
}

let generation = 0
async function load() {
  if (!path.value) return
  const seq = ++generation
  pending.value = true
  error.value = ''
  conflict.value = ''
  saved.value = false
  try {
    const result = await consoleApi<ContainerBuildEnvironmentInfo>(path.value)
    if (seq !== generation) return
    variables.value = Array.isArray(result?.variables)
      ? result.variables.map((v) => ({ ...v }))
      : []
    savedVariables.value = variables.value.map((v) => ({ ...v }))
    revision.value = typeof result?.revision === 'string' ? result.revision : ''
  } catch (e) {
    if (seq === generation) error.value = messageOf(e)
  } finally {
    if (seq === generation) pending.value = false
  }
}

function reload() {
  if (dirty.value) {
    confirmReloadOpen.value = true
    return
  }
  void load()
}

function confirmReload() {
  confirmReloadOpen.value = false
  void load()
}

watch(
  () => props.apiPath,
  () => {
    forbidden.value = false
    void load()
  },
  { immediate: true }
)

// A member's team role decides read-only here: any grant may read, only a
// deployer may write. Admin and legacy principals edit directly. When the
// role cannot be read, stay editable and let the plane refuse the write.
let roleGeneration = 0
watch(
  [() => props.teamId, () => auth.principal.value, () => auth.legacyBasicAuth.value],
  async () => {
    const seq = ++roleGeneration
    if (
      props.readonly ||
      auth.legacyBasicAuth.value ||
      auth.principal.value?.kind !== 'member' ||
      !props.teamId
    ) {
      memberRole.value = null
      return
    }
    try {
      const result = await consoleApi<{ teams?: { teamId: string; role: string }[] }>(
        '/api/v1/identity/workers'
      )
      if (seq !== roleGeneration) return
      memberRole.value = result?.teams?.find((t) => t.teamId === props.teamId)?.role ?? 'viewer'
    } catch {
      if (seq === roleGeneration) memberRole.value = null
    }
  },
  { immediate: true }
)

async function save() {
  if (pending.value || effectiveReadonly.value || !revision.value || !path.value) return
  const seq = ++generation
  pending.value = true
  error.value = ''
  conflict.value = ''
  saved.value = false
  try {
    const result = await consoleApi<ContainerBuildEnvironmentInfo>(path.value, {
      method: 'PUT',
      headers: { 'If-Match': '"' + revision.value + '"' },
      body: { variables: variables.value.map((v) => ({ ...v })) },
    })
    if (seq !== generation) return
    variables.value = Array.isArray(result?.variables)
      ? result.variables.map((v) => ({ ...v }))
      : []
    savedVariables.value = variables.value.map((v) => ({ ...v }))
    revision.value = typeof result?.revision === 'string' ? result.revision : ''
    saved.value = true
  } catch (e) {
    if (seq !== generation) return
    const message = messageOf(e)
    if (e instanceof ConsoleApiError && e.status === 412) {
      await load()
      conflict.value =
        message +
        ' The latest build variables have been reloaded — review them before saving again.'
      return
    }
    if (
      e instanceof ConsoleApiError &&
      e.status === 403 &&
      e.code !== STEP_UP_CANCELLED_CODE &&
      e.code !== STEP_UP_REQUIRED_CODE
    ) {
      forbidden.value = true
    }
    error.value = message
  } finally {
    if (seq === generation) pending.value = false
  }
}

function edited() {
  saved.value = false
}
</script>
<template>
  <section class="card cbs" data-build-environment>
    <div class="cbs-head">
      <span class="sec-t">Build variables and secrets</span>
      <span class="muted" style="font-size: 12px">Used by builds claimed after saving</span>
    </div>
    <p class="muted cbs-note">
      Build variables and secrets for image builds of this app. The plane decrypts them only into
      the runner claim; the runner supplies them to BuildKit as secret-mounted files, not build
      arguments. Secret values are write-only: they are never shown again, and leaving a stored
      secret's value blank keeps it. A public build argument that uses a secret's name is rejected
      when the build is enqueued (OF_BUILD_ARG_SECRET_COLLISION), not when these entries are saved.
    </p>
    <p v-if="forbidden" class="pnl-note" role="note">
      You do not have permission to change build variables.
    </p>
    <p v-else-if="effectiveReadonly" class="pnl-note" role="note">
      Build variables are read-only for your role.
    </p>
    <UiSkeleton v-if="pending && !revision" :lines="3" label="Loading build variables…" />
    <form class="cbs-form" @submit.prevent="save">
      <fieldset class="cbs-fields" :disabled="pending || effectiveReadonly || !revision"
        ><GitBuildVariables
          v-if="revision || variables.length"
          v-model="variables"
          :readonly="effectiveReadonly"
          @update:model-value="edited"
      /></fieldset>
      <div class="cbs-foot">
        <span v-if="conflict" role="alert" data-test="build-environment-conflict">{{
          conflict
        }}</span>
        <span v-else-if="error" role="alert">{{ error }}</span>
        <span v-else-if="saved" class="pnl-note" role="status">Saved for new builds</span>
        <div class="pnl-acts">
          <UiButton size="sm" :disabled="pending || !path" @click="reload">Reload</UiButton>
          <UiButton
            variant="primary"
            type="submit"
            :disabled="pending || effectiveReadonly || !revision"
            >Save build variables</UiButton
          >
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
        <p class="muted" style="font-size: 13px; margin: 0">{{ t('buildEnv.reloadDiscard') }}</p>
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
  </section>
</template>
<style scoped>
.cbs {
  padding: 16px;
  display: flex;
  flex-direction: column;
  gap: 12px;
}
.cbs-head {
  display: flex;
  align-items: baseline;
  gap: 10px;
  flex-wrap: wrap;
}
.cbs-note {
  font-size: 12.5px;
  margin: 0;
}
.cbs-form {
  display: flex;
  flex-direction: column;
  gap: 14px;
}
.cbs-fields {
  min-width: 0;
  margin: 0;
  padding: 0;
  border: 0;
}
.cbs-foot {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px 12px;
  padding-top: 12px;
  border-top: 1px solid var(--b1);
}
.cbs-foot .pnl-acts {
  margin-left: auto;
}
</style>
