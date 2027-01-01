<script setup lang="ts">
/**
 * On/off switch for one project's Top Paths. It covers every Worker and app of
 * the project, so turning it off (which deletes the stored paths) asks first.
 * Attributes land on the switch, so a UiField can label it.
 */
import { nextTick, ref, watch } from 'vue'
import { consoleApi } from '~/composables/useConsoleApi'
import { useI18n } from '~/composables/useI18n'

interface TopPathsSetting {
  projectId: string
  projectName: string
  topPathsEnabled: boolean
}

defineOptions({ inheritAttrs: false })
const props = defineProps<{ team: string; project: string }>()
const emit = defineEmits<{ changed: [enabled: boolean] }>()

const { t } = useI18n()
const action = useAction()
const setting = ref<TopPathsSetting | null>(null)
const loadError = ref<unknown>(null)
/** What the switch shows; ahead of `setting` while a change is confirmed or saved. */
const on = ref(false)
const confirmOpen = ref(false)
let seq = 0

const path = () => `/api/v1/teams/${encodeURIComponent(props.team)}/analytics/settings`

async function load() {
  const mine = ++seq
  setting.value = null
  loadError.value = null
  confirmOpen.value = false
  if (!props.team || !props.project) return
  try {
    const result = await consoleApi<{ projects: TopPathsSetting[] }>(path())
    if (mine !== seq) return
    setting.value = result.projects.find((p) => p.projectName === props.project) ?? null
    on.value = setting.value?.topPathsEnabled ?? false
  } catch (e) {
    if (mine === seq) loadError.value = e
  }
}
watch(
  () => [props.team, props.project],
  () => void load(),
  { immediate: true }
)

function onToggle(next: boolean) {
  on.value = next
  if (next) return void save(true)
  action.error.value = null
  confirmOpen.value = true
}

async function cancel() {
  if (action.pending.value) return
  confirmOpen.value = false
  await nextTick()
  on.value = setting.value?.topPathsEnabled ?? false
}

async function save(enabled: boolean) {
  const current = setting.value
  if (!current) return
  const mine = seq
  const result = await action.run(
    () =>
      consoleApi<{ setting: TopPathsSetting }>(path(), {
        method: 'PUT',
        body: { projectId: current.projectId, topPathsEnabled: enabled },
      }),
    {
      success: t(enabled ? 'topPaths.turnedOn' : 'topPaths.turnedOff', {
        project: current.projectName,
      }),
    }
  )
  if (mine !== seq) return
  if (result) {
    setting.value = { ...current, topPathsEnabled: enabled }
    confirmOpen.value = false
    emit('changed', enabled)
  } else if (enabled) {
    on.value = current.topPathsEnabled
  }
}
</script>

<template>
  <span class="tps">
    <UiErrorState v-if="loadError" inline :error="loadError" :retry="load" />
    <UiToggle
      v-else
      v-bind="$attrs"
      :model-value="on"
      :disabled="!setting || action.pending.value"
      data-top-paths-switch
      @update:model-value="onToggle"
    />
    <UiDialog
      :open="confirmOpen"
      :title="t('topPaths.offTitle', { project })"
      width="440px"
      alert
      :static="action.pending.value"
      @close="cancel"
    >
      <div class="dlg-body" data-top-paths-confirm>
        <p class="muted" style="font-size: 13px; margin: 0">{{ t('topPaths.offBody') }}</p>
        <UiErrorState
          v-if="action.error.value"
          inline
          :error="action.errorDetail.value ?? action.error.value"
        />
        <UiDialogActions>
          <UiButton variant="secondary" :disabled="action.pending.value" @click="cancel">{{
            t('common.cancel')
          }}</UiButton>
          <UiButton variant="danger" :loading="action.pending.value" @click="save(false)">{{
            t('topPaths.offAction')
          }}</UiButton>
        </UiDialogActions>
      </div>
    </UiDialog>
  </span>
</template>

<style scoped>
.tps {
  display: inline-flex;
  align-items: center;
}
</style>
