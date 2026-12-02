<script setup lang="ts">
/** Domains tab: worker hostname management (managed + custom hostnames). */
import { hasObviousHostnameInputError } from '~/utils/hostnames'

definePageMeta({
  nav: 'Workers',
  crumbs: () => [{ label: 'workers', to: '/workers' }, { label: 'domains' }],
})
const route = useRoute()
const name = computed(() => String((route.params as { name?: string }).name))
const { detail, pending, refresh } = useWorkerDetail(name)
const { activeCell } = useCellSelection()
const action = useAction()
onMounted(() => void refresh())

const worker = computed(() => detail.value?.worker ?? null)
const hostnames = computed(() => detail.value?.hostnames ?? [])

const wpath = () => {
  const w = worker.value!
  return `/api/v1/cells/${encodeURIComponent(activeCell.value)}/teams/${encodeURIComponent(w.teamId)}/workers/${encodeURIComponent(w.name)}`
}

const { copy } = useCopy()
const newHostname = ref('')
const hostError = ref<string | null>(null)
async function addHostname() {
  hostError.value = null
  const host = newHostname.value.trim().toLowerCase()
  if (hasObviousHostnameInputError(newHostname.value)) {
    hostError.value = 'Enter a valid hostname like api.example.com'
    return
  }
  const done = await action.run(
    () => consoleApi(`${wpath()}/hostnames`, { method: 'POST', body: { hostname: host } }),
    { success: `hostname ${host} attached` }
  )
  if (done !== undefined) {
    newHostname.value = ''
    await refresh()
  } else {
    hostError.value = action.error.value
  }
}
async function removeHostname(host: string) {
  hostError.value = null
  const done = await action.run(
    () => consoleApi(`${wpath()}/hostnames/${encodeURIComponent(host)}`, { method: 'DELETE' }),
    { success: `hostname ${host} detached` }
  )
  if (done !== undefined) await refresh()
  else hostError.value = action.error.value
}
async function copyHostname(host: string) {
  await copy(workerUrl(host))
}
</script>

<template>
  <div v-if="pending && !detail" class="muted" style="padding: 20px 0">Loading…</div>
  <div v-else style="display: flex; flex-direction: column; gap: 16px">
    <WorkerHostnames
      v-model:draft="newHostname"
      :hostnames="hostnames"
      :error="hostError"
      :pending="action.pending.value"
      @add="addHostname"
      @remove="removeHostname"
      @copy="copyHostname"
    />
  </div>
</template>
