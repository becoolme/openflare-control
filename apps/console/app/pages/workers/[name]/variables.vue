<script setup lang="ts">
import { ConsoleApiError } from '~/composables/useConsoleApi'
import { useI18n } from '~/composables/useI18n'
import { paramText } from '~/utils/routeParam'
import { workerPath } from '~/utils/workerPath'
definePageMeta({
  nav: 'Workers',
  crumbs: (r) => [{ label: 'workers', to: '/workers' }, { label: paramText(r.params.name), dynamic: true, to: `/workers/${encodeURIComponent(String(r.params.name))}?team=${encodeURIComponent(String(r.query.team ?? ''))}` }, { label: 'variables' }],
})
const { t } = useI18n()
const route = useRoute()
const name = computed(() => String((route.params as { name?: string }).name))
const { detail, pending, refresh } = useWorkerDetail(name)
const { activeCell, cells } = useCellSelection()
const jsonSupported = computed(() => cells.value.find(cell => cell.cellId === activeCell.value)?.capabilities?.jsonBindings === true)
onMounted(() => void refresh())

const worker = computed(() => detail.value?.worker ?? null)
const varsList = computed(() => detail.value?.vars ?? [])
const secretKeys = computed(() => detail.value?.secretKeys ?? [])

type GitBindingState = 'loading' | 'bound' | 'unbound' | 'unknown'
const gitBindingState = ref<GitBindingState>('loading')
let gitBindingSeq = 0
async function refreshGitBinding() {
  const seq = ++gitBindingSeq
  const current = worker.value
  const cell = activeCell.value
  if (!current || !cell) {
    gitBindingState.value = 'loading'
    return
  }
  gitBindingState.value = 'loading'
  try {
    const result = await apiGitBinding(cell, current.teamId, current.name)
    if (seq !== gitBindingSeq) return
    gitBindingState.value = result.binding ? 'bound' : 'unbound'
  } catch (error) {
    if (seq !== gitBindingSeq) return
    gitBindingState.value =
      error instanceof ConsoleApiError &&
      error.status === 404 &&
      error.code === 'OF_GIT_BINDING_NOT_FOUND'
        ? 'unbound'
        : 'unknown'
  }
}
watch(
  [() => worker.value?.workerId ?? '', activeCell],
  () => void refreshGitBinding(),
  { immediate: true }
)

const buildSettingsPath = computed(() =>
  worker.value ? workerPath(worker.value, '/settings') + '#git-build' : ''
)

const wpath = () => {
  const w = worker.value!
  return `/api/v1/cells/${encodeURIComponent(activeCell.value)}/teams/${encodeURIComponent(w.teamId)}/workers/${encodeURIComponent(w.name)}`
}

const editor = useTemplateRef<{ setPublication: (revision: number | null) => void }>('editor')
async function jsonPublished(revision: number | null) {
  editor.value?.setPublication(revision)
  await refresh()
}
</script>

<template>
  <UiSkeletonPage v-if="pending && !detail"/>
  <div v-else style="display: flex; flex-direction: column; gap: 16px">
    <UiBanner
      v-if="worker && gitBindingState === 'bound'"
      tone="info"
      icon="info"
      data-test="build-variables-pointer"
    >
      <b>{{ t('workerVariables.buildTitle') }}</b>
      {{ t('workerVariables.buildPointer') }}
      <NuxtLink :to="buildSettingsPath">{{ t('workerVariables.openBuildSettings') }}</NuxtLink>
    </UiBanner>
    <UiBanner
      v-else-if="worker && gitBindingState === 'unbound'"
      tone="info"
      icon="info"
      data-test="local-build-note"
    >
      {{ t('workerVariables.localBuildNote') }}
    </UiBanner>
    <UiSkeleton v-else-if="worker && gitBindingState === 'loading'" height="40px" />
    <EnvVarsSecrets v-if="worker" ref="editor" :path="wpath()" :vars="varsList" :secret-keys="secretKeys" :title="t('workerVariables.runtimeTitle')" :vars-hint="t('workerVariables.runtimeDescription')" :vars-notice="t('workerVariables.deployOverwriteNotice')" @changed="refresh">
      <WorkerJsonVariables :path="wpath()" :supported="jsonSupported" :version="worker.activeVersionId" :values="detail?.jsonVars ?? null" @saved="jsonPublished" @reload="refresh" />
    </EnvVarsSecrets>
  </div>
</template>
