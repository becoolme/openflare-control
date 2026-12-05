<script setup lang="ts">
/** Domains tab: worker hostname management (managed + custom hostnames). */
import { hasObviousHostnameInputError } from '~/utils/hostnames'

definePageMeta({
  nav: 'Workers',
  crumbs: (r) => [{ label: 'workers', to: '/workers' }, { label: decodeURIComponent(String(r.params.name ?? '')), to: `/workers/${encodeURIComponent(String(r.params.name))}?team=${encodeURIComponent(String(r.query.team ?? ''))}` }, { label: 'domains' }],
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
const verificationPublication = ref<{ cell: string; revision: number | null } | null>(null)
const lastPublication = computed(() => {
  if (verificationPublication.value) return verificationPublication.value
  const revision = Math.max(0,...hostnames.value.map(h => h.routeRevision ?? 0))
  return revision ? {cell:activeCell.value,revision} : null
})
async function setRouting(hostname:string,enabled:boolean) {
  const cell = activeCell.value
  const result = await action.run(() => consoleApi<{revision:number|null}>(wpath()+'/default-hostname',{method:'PUT',body:{hostname,enabled}}))
  hostError.value = action.error.value
  if (result) {
    verificationPublication.value = {cell,revision:result.revision}
    await refresh()
  }
}
async function verifyHostname(host: string) {
  const cell = activeCell.value
  const done = await action.run(() => consoleApi<{ revision: number | null }>(`${wpath()}/hostnames/${encodeURIComponent(host)}/verify`, { method: 'POST' }))
  hostError.value = action.error.value
  if (done) {
    verificationPublication.value = { cell, revision: done.revision }
    await refresh()
  }
}
async function checkTls(host: string) {
  const done = await action.run(() =>
    consoleApi(`${wpath()}/hostnames/${encodeURIComponent(host)}/tls-check`, { method: 'POST' })
  )
  hostError.value = action.error.value
  if (done !== undefined) await refresh()
}
async function renew(host: string) {
  newHostname.value = host
  await addHostname()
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
  <UiSkeletonPage v-if="pending && !detail"/>
  <div v-else style="display: flex; flex-direction: column; gap: 16px">
    <ConfigPublication v-if="lastPublication" v-bind="lastPublication" />
    <WorkerHostnames
      v-model:draft="newHostname"
      :hostnames="hostnames"
      :default-hostname="detail?.defaultHostname ?? null"
      @routing="setRouting"
      :error="hostError"
      :pending="action.pending.value"
      @verify="verifyHostname"
      @tls-check="checkTls"
      @renew="renew"
      @add="addHostname"
      @remove="removeHostname"
      @copy="copyHostname"
    />
  </div>
</template>
