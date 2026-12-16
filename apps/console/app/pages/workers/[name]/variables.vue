<script setup lang="ts">
import { paramText } from '~/utils/routeParam'
definePageMeta({
  nav: 'Workers',
  crumbs: (r) => [{ label: 'workers', to: '/workers' }, { label: paramText(r.params.name), dynamic: true, to: `/workers/${encodeURIComponent(String(r.params.name))}?team=${encodeURIComponent(String(r.query.team ?? ''))}` }, { label: 'variables' }],
})
const route = useRoute()
const name = computed(() => String((route.params as { name?: string }).name))
const { detail, pending, refresh } = useWorkerDetail(name)
const { activeCell, cells } = useCellSelection()
const jsonSupported = computed(() => cells.value.find(cell => cell.cellId === activeCell.value)?.capabilities?.jsonBindings === true)
onMounted(() => void refresh())

const worker = computed(() => detail.value?.worker ?? null)
const varsList = computed(() => detail.value?.vars ?? [])
const secretKeys = computed(() => detail.value?.secretKeys ?? [])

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
    <EnvVarsSecrets v-if="worker" ref="editor" :path="wpath()" :vars="varsList" :secret-keys="secretKeys" @changed="refresh">
      <WorkerJsonVariables :path="wpath()" :supported="jsonSupported" :version="worker.activeVersionId" :values="detail?.jsonVars ?? null" @saved="jsonPublished" @reload="refresh" />
    </EnvVarsSecrets>
  </div>
</template>
