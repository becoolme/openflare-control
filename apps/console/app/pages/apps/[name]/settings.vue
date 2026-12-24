<script setup lang="ts">
import { nextTick, useTemplateRef } from 'vue'
import { paramText } from '~/utils/routeParam'
import { useDirtyGuard } from '~/composables/useDirtyGuard'
import { useI18n } from '~/composables/useI18n'
import { APPS_PAGE, presetFor, specDraftFrom, specErrors, specPayload, type ContainerSpecDraft, type StandaloneVolume } from '~/utils/standaloneContainers'
definePageMeta({
  nav: 'Apps',
  crumbs: (r) => [{ label: 'apps', to: '/apps' }, { label: paramText(r.params.name), dynamic: true, to: `/apps/${encodeURIComponent(String(r.params.name))}?team=${encodeURIComponent(String(r.query.team ?? ''))}` }, { label: 'settings' }],
})
const route = useRoute()
const router = useRouter()
const name = computed(() => String((route.params as { name?: string }).name))
const { activeCell } = useCellSelection()
const { detail, apiPath, refresh } = useStandaloneContainer(name)
const action = useAction()
const { t } = useI18n()
const container = computed(() => detail.value?.container ?? null)

const draft = ref<ContainerSpecDraft | null>(null)
watch(container, (c) => { if (c && !draft.value) draft.value = specDraftFrom(c) }, { immediate: true })
const customInstance = computed(() => (container.value && !presetFor(container.value.instance) ? container.value.instance : null))

const volumeCount = ref<number | null>(null)
const volumeError = ref<string | null>(null)
const volumeLoading = ref(false)
async function loadVolumeCount() {
  const path = apiPath.value
  if (!path) return
  volumeError.value = null
  volumeLoading.value = true
  try {
    const count = ((await consoleApi<{ volumes: StandaloneVolume[] }>(`${path}/volumes`)).volumes ?? []).length
    if (path === apiPath.value) volumeCount.value = count
  } catch (e) {
    if (path !== apiPath.value) return
    // Unknown is not zero: assuming zero would skip the single-replica rule
    // for edits and let Save start a deploy the server then rejects.
    volumeCount.value = null
    volumeError.value = e instanceof Error ? e.message : String(e)
  } finally {
    if (path === apiPath.value) volumeLoading.value = false
  }
}
watch(apiPath, () => void loadVolumeCount(), { immediate: true })

const submitted = ref(false)
const specForm = useTemplateRef<HTMLFormElement>('specForm')
const errors = computed(() => {
  if (!draft.value) return []
  if (volumeCount.value === null)
    return [t('appSettings.volumeCountPending')]
  return specErrors(draft.value, volumeCount.value, t)
})
const saveError = ref<string | null>(null)
async function focusFirstInvalid() {
  await nextTick()
  specForm.value?.querySelector<HTMLElement>('[aria-invalid="true"]')?.focus()
}
async function save() {
  submitted.value = true
  saveError.value = null
  const d = draft.value
  if (!d || errors.value.length) {
    await focusFirstInvalid()
    return
  }
  const done = await action.run(
    () =>
      consoleApi(apiPath.value, {
        method: 'PATCH',
        body: {
          ...specPayload(d, container.value?.instance),
          // An emptied picker detaches the credential (null clears it).
          ...(container.value?.imageCredentialRef && !d.imageCredentialRef.trim()
            ? { imageCredentialRef: null }
            : {}),
        },
      }),
    { success: t('appSettings.savedToast') }
  )
  if (done === undefined) {
    saveError.value = action.error.value
    return
  }
  submitted.value = false
  await refresh()
  if (container.value) draft.value = specDraftFrom(container.value)
}
const isDirty = computed(
  () =>
    !!draft.value &&
    !!container.value &&
    JSON.stringify(draft.value) !== JSON.stringify(specDraftFrom(container.value))
)
useDirtyGuard(isDirty)
const resetOpen = ref(false)
function reset() {
  resetOpen.value = false
  if (container.value) draft.value = specDraftFrom(container.value)
  submitted.value = false
}

const restartOpen = ref(false)
function closeRestart() {
  if (!action.pending.value) restartOpen.value = false
}
async function restart() {
  const done = await action.run(() => consoleApi(`${apiPath.value}/restart`, { method: 'POST' }), { success: t('appSettings.restartToast') })
  if (done !== undefined) {
    restartOpen.value = false
    await refresh()
  }
}

const stopped = computed(() => container.value?.status === 'STOPPED')
const stopOpen = ref(false)
function closeStop() {
  if (!action.pending.value) stopOpen.value = false
}
async function stop() {
  const done = await action.run(() => consoleApi(`${apiPath.value}/stop`, { method: 'POST' }), { success: t('appSettings.stoppedToast') })
  if (done !== undefined) {
    stopOpen.value = false
    await refresh()
  }
}
async function start() {
  const done = await action.run(() => consoleApi(`${apiPath.value}/start`, { method: 'POST' }), { success: t('appSettings.startedToast') })
  if (done !== undefined) await refresh()
}

const deleteOpen = ref(false)
const purgeVolumes = ref(false)
const confirmText = ref('')
const deleteReady = computed(() => !purgeVolumes.value || confirmText.value === container.value?.name)
function openDelete() {
  purgeVolumes.value = false
  confirmText.value = ''
  deleteOpen.value = true
}
function closeDelete() {
  if (!action.pending.value) deleteOpen.value = false
}
async function submitDelete() {
  const c = container.value
  if (!c || !deleteReady.value) return
  const done = await action.run(
    () => consoleApi(`${apiPath.value}${purgeVolumes.value ? '?purgeVolumes=1' : ''}`, { method: 'DELETE' }),
    {
      success: purgeVolumes.value
        ? t('appSettings.deletedPurgedToast', { name: c.name })
        : t('appSettings.deletedToast', { name: c.name }),
    }
  )
  if (done !== undefined) {
    deleteOpen.value = false
    void router.push(APPS_PAGE)
  }
}
</script>

<template>
  <div v-if="container && draft" style="display: flex; flex-direction: column; gap: 16px">
    <UiBanner v-if="volumeError" tone="warn" icon="warn" role="alert">
      {{ t('appSettings.volumeCountError', { error: volumeError }) }}
      <UiButton size="sm" @click="loadVolumeCount">{{ t('common.retry') }}</UiButton>
    </UiBanner>
    <UiSkeleton v-else-if="volumeLoading && volumeCount === null" :label="t('appSettings.loadingVolumeCount')" />
    <AppProjectMove
      :key="`${apiPath}:move`"
      :api-path="apiPath"
      :team-id="container.teamId"
      :name="container.name"
      :project-name="container.projectName ?? null"
      :environment-name="container.environmentName ?? null"
      @moved="refresh"
    />

    <form ref="specForm" style="display: flex; flex-direction: column; gap: 14px" novalidate @submit.prevent="save">
      <ContainerSpecForm v-model="draft" :volume-count="volumeCount ?? 0" :current-instance="customInstance" :team-id="container?.teamId" :show-errors="submitted" />
      <ul v-if="submitted && errors.length" role="alert" class="nc-errs">
        <li v-for="e in errors" :key="e">{{ e }}</li>
      </ul>
      <p v-if="saveError" role="alert" style="color: var(--err); font-size: 13px; margin: 0">{{ saveError }}</p>
      <div style="display: flex; gap: 8px; justify-content: flex-end">
        <UiButton
          variant="secondary"
          type="button"
          :disabled="!isDirty || action.pending.value"
          @click="resetOpen = true"
          >{{ t('appSettings.reset') }}</UiButton
        >
        <UiButton variant="primary" type="submit" :disabled="action.pending.value || volumeCount === null">{{ action.pending.value ? t('common.saving') : t('appSettings.saveAndDeploy') }}</UiButton>
      </div>
    </form>

    <ContainerBuildSettings :key="apiPath" :api-path="apiPath" :team-id="container.teamId" />

    <AppSourceSettings
      v-if="activeCell"
      :key="`${apiPath}:source`"
      :api-path="apiPath"
      :cell="activeCell"
      :team-id="container.teamId"
      :name="container.name"
    />

    <DeployHookCard
      v-if="activeCell"
      kind="container"
      :key="`${apiPath}:hook`"
      :cell="activeCell"
      :team-id="container.teamId"
      :name="container.name"
      :environment="container.environmentName"
      :deployments-to="`/apps/${encodeURIComponent(container.name)}/deployments?team=${encodeURIComponent(container.teamId)}`"
      @triggered="refresh"
    />

    <AppGitPreviews
      :key="`${apiPath}:previews`"
      :api-path="apiPath"
      :team-id="container.teamId"
      :name="container.name"
    />

    <section class="card" style="padding: 16px; display: flex; align-items: center; justify-content: space-between; gap: 16px">
      <div><div class="sec-t" style="font-size: 14px">{{ t('appSettings.restartSection') }}</div><div class="muted" style="font-size: 12.5px">{{ t('appSettings.restartHint') }}</div></div>
      <UiButton variant="secondary" :disabled="action.pending.value || stopped" @click="restartOpen = true"><UiIcon name="redo" :size="13" />{{ t('appSettings.restartSection') }}</UiButton>
    </section>

    <section class="card" style="padding: 16px; display: flex; align-items: center; justify-content: space-between; gap: 16px">
      <div>
        <div class="sec-t" style="font-size: 14px">{{ stopped ? t('appSettings.startApp') : t('appSettings.stopConfirm') }}</div>
        <div class="muted" style="font-size: 12.5px">
          {{ stopped ? t('appSettings.startHint') : t('appSettings.stopHint') }}
        </div>
      </div>
      <UiButton v-if="stopped" variant="secondary" :disabled="action.pending.value" @click="start"><UiIcon name="play" :size="13" />{{ t('appSettings.start') }}</UiButton>
      <UiButton v-else variant="secondary" :disabled="action.pending.value" @click="stopOpen = true">{{ t('appSettings.stop') }}</UiButton>
    </section>

    <section class="card" style="padding: 16px; display: flex; align-items: center; justify-content: space-between; gap: 16px; border-color: var(--err)">
      <div><div class="sec-t" style="font-size: 14px">{{ t('appSettings.deleteApp') }}</div><div class="muted" style="font-size: 12.5px">{{ t('appSettings.deleteHint') }}</div></div>
      <UiButton variant="primary" style="background: var(--err)" @click="openDelete"><UiIcon name="trash" :size="13" />{{ t('common.delete') }}</UiButton>
    </section>

    <UiDialog :open="restartOpen" :label="t('appSettings.restartConfirm')" width="440px" alert :static="action.pending.value" @close="closeRestart">
      <template #title>{{ t('appSettings.restartTitle', { name: container.name }) }}</template>
      <div class="dlg-body">
        <p class="muted" style="font-size: 13px; margin: 0">{{ t('appSettings.restartBody') }}</p>
        <div class="dlg-acts">
          <UiButton variant="secondary" :disabled="action.pending.value" @click="closeRestart">{{ t('common.cancel') }}</UiButton>
          <UiButton variant="primary" style="background: var(--err)" :disabled="action.pending.value" @click="restart">{{ action.pending.value ? t('appSettings.restarting') : t('appSettings.restartConfirm') }}</UiButton>
        </div>
      </div>
    </UiDialog>

    <UiDialog :open="stopOpen" :label="t('appSettings.stopConfirm')" width="440px" alert :static="action.pending.value" @close="closeStop">
      <template #title>{{ t('appSettings.stopTitle', { name: container.name }) }}</template>
      <div class="dlg-body">
        <p class="muted" style="font-size: 13px; margin: 0">{{ t('appSettings.stopBody') }}</p>
        <div class="dlg-acts">
          <UiButton variant="secondary" :disabled="action.pending.value" @click="closeStop">{{ t('common.cancel') }}</UiButton>
          <UiButton variant="primary" style="background: var(--err)" :disabled="action.pending.value" @click="stop">{{ action.pending.value ? t('appSettings.stopping') : t('appSettings.stopConfirm') }}</UiButton>
        </div>
      </div>
    </UiDialog>

    <UiDialog :open="resetOpen" :label="t('appSettings.resetSettings')" width="440px" alert @close="resetOpen = false">
      <template #title>{{ t('appSettings.resetTitle') }}</template>
      <div class="dlg-body">
        <p class="muted" style="font-size: 13px; margin: 0">
          {{ t('appSettings.resetBody') }}
        </p>
        <div class="dlg-acts">
          <UiButton variant="secondary" @click="resetOpen = false">{{ t('common.cancel') }}</UiButton>
          <UiButton variant="primary" style="background: var(--err)" @click="reset">{{ t('appSettings.resetSettings') }}</UiButton>
        </div>
      </div>
    </UiDialog>

    <UiDialog :open="deleteOpen" :label="t('appSettings.deleteApp')" width="440px" alert :static="action.pending.value" @close="closeDelete">
      <template #title>{{ t('appSettings.deleteTitle', { name: container.name }) }}</template>
      <div class="dlg-body">
        <p class="muted" style="font-size: 13px; margin: 0">{{ t('appSettings.deleteBody') }}</p>
        <label class="csf-check"><input v-model="purgeVolumes" type="checkbox" :aria-label="t('appSettings.purgeVolumesAria')" /> <span><I18nText keypath="appSettings.purgeVolumesLabel"><template #purge><b>{{ t('appSettings.purgeVolumes') }}</b></template></I18nText></span></label>
        <label v-if="purgeVolumes" class="csf-f"><I18nText keypath="appSettings.typeToConfirm"><template #name><span class="mono">{{ container.name }}</span></template></I18nText>
          <input v-model="confirmText" class="inp mono" :aria-label="t('appSettings.confirmNameAria')" autocomplete="off" />
        </label>
        <div class="dlg-acts">
          <UiButton variant="secondary" :disabled="action.pending.value" @click="closeDelete">{{ t('common.cancel') }}</UiButton>
          <UiButton variant="primary" style="background: var(--err)" :disabled="action.pending.value || !deleteReady" @click="submitDelete">{{ action.pending.value ? t('common.deleting') : purgeVolumes ? t('appSettings.deleteAndPurge') : t('appSettings.deleteApp') }}</UiButton>
        </div>
      </div>
    </UiDialog>
  </div>
</template>
