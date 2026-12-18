<script setup lang="ts">
import { useCloudflareDns, type DnsAttachment } from '~/composables/useCloudflareDns'
/** Domains tab: worker hostname management (managed + custom hostnames). */
import { workerPath } from '~/utils/workerPath'
import { paramText } from '~/utils/routeParam'
import { hasObviousHostnameInputError } from '~/utils/hostnames'
import type { DomainConnectOffer } from '~/utils/hostnames'
import { useI18n } from '~/composables/useI18n'

definePageMeta({
  nav: 'Workers',
  crumbs: (r) => [{ label: 'workers', to: '/workers' }, { label: paramText(r.params.name), dynamic: true, to: `/workers/${encodeURIComponent(String(r.params.name))}?team=${encodeURIComponent(String(r.query.team ?? ''))}` }, { label: 'domains' }],
})
const { t } = useI18n()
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

const domainPath = () => worker.value ? wpath() + '/hostnames' : ''
const dns = useCloudflareDns(domainPath, async revision => {
  verificationPublication.value = { cell: activeCell.value, revision }
  await refresh()
})
const { copy } = useCopy()
const newHostname = ref('')
const hostError = ref<string | null>(null)
const hostErrors = ref<Record<string, string | null>>({})
function setHostError(hostname: string, message: string | null) {
  hostErrors.value = { ...hostErrors.value, [hostname]: message }
}
async function addHostname() {
  hostError.value = null
  const host = newHostname.value.trim().toLowerCase()
  if (hasObviousHostnameInputError(newHostname.value)) {
    hostError.value = t('worker.domains.invalidHostname')
    return
  }
  const path = domainPath()
  const done = await action.run(
    () => consoleApi<DnsAttachment>(path, { method: 'POST', body: { hostname: host } }),
    { success: result => dns.message(result, t('worker.domains.attached', { hostname: host })) }
  )
  if (done !== undefined) {
    dns.track(path, done)
    newHostname.value = ''
    await refresh()
  } else {
    hostError.value = action.error.value
  }
}
const verificationPublication = ref<{ cell: string; revision: number | null } | null>(null)
const domainConnect = ref<Record<string, DomainConnectOffer | 'loading'>>({})
/** Hostname → verification token the current detection was built for. */
const domainConnectRequested = new Map<string, string>()
async function detectDomainConnect() {
  if (!worker.value) return
  for (const h of hostnames.value) {
    if (h.kind !== 'CUSTOM' || !h.verificationToken) continue
    // A refreshed challenge mints a new TXT value; the previous apply URL is
    // signed with the old token, so detect again instead of reusing it.
    if (
      domainConnectRequested.get(h.hostname) === h.verificationToken &&
      h.hostname in domainConnect.value
    ) {
      continue
    }
    domainConnectRequested.set(h.hostname, h.verificationToken)
    domainConnect.value = { ...domainConnect.value, [h.hostname]: 'loading' }
    try {
      const offer = await consoleApi<DomainConnectOffer>(
        `${wpath()}/hostnames/${encodeURIComponent(h.hostname)}/domain-connect`
      )
      domainConnect.value = { ...domainConnect.value, [h.hostname]: offer }
    } catch {
      // Detection is an optional accelerator; never let it block the manual
      // DNS instructions or retry in a loop.
      domainConnectRequested.delete(h.hostname)
      const next = { ...domainConnect.value }
      delete next[h.hostname]
      domainConnect.value = next
    }
  }
}
watch(hostnames, () => void detectDomainConnect(), { immediate: true })

const lastPublication = computed(() => {
  if (verificationPublication.value) return verificationPublication.value
  const revision = Math.max(0,...hostnames.value.map(h => h.routeRevision ?? 0))
  return revision ? {cell:activeCell.value,revision} : null
})
async function setRouting(hostname:string,enabled:boolean) {
  const cell = activeCell.value
  setHostError(hostname, null)
  const result = await action.run(() => consoleApi<{revision:number|null}>(wpath()+'/default-hostname',{method:'PUT',body:{hostname,enabled}}))
  // A run blocked by an in-flight action returns immediately with pending still
  // set and action.error still holding that other action's result — applying
  // it here would attribute the wrong error to this hostname.
  if (!action.pending.value) setHostError(hostname, action.error.value)
  if (result) {
    verificationPublication.value = {cell,revision:result.revision}
    await refresh()
  }
}
async function verifyHostname(host: string) {
  dns.pause(host)
  const cell = activeCell.value
  setHostError(host, null)
  const done = await action.run(() => consoleApi<{ revision: number | null }>(`${wpath()}/hostnames/${encodeURIComponent(host)}/verify`, { method: 'POST' }))
  if (!action.pending.value) setHostError(host, action.error.value)
  if (done) {
    dns.clear(host)
    verificationPublication.value = { cell, revision: done.revision }
    await refresh()
  }
}
async function checkTls(host: string) {
  setHostError(host, null)
  const done = await action.run(() =>
    consoleApi(`${wpath()}/hostnames/${encodeURIComponent(host)}/tls-check`, { method: 'POST' })
  )
  if (!action.pending.value) setHostError(host, action.error.value)
  if (done !== undefined) await refresh()
}
async function renew(host: string) {
  setHostError(host, null)
  const path = domainPath()
  const done = await action.run(
    () => consoleApi<DnsAttachment>(path, { method: 'POST', body: { hostname: host } }),
    { success: result => dns.message(result, t('worker.domains.challengeRenewed', { hostname: host })) }
  )
  if (!action.pending.value) setHostError(host, action.error.value)
  if (done !== undefined) {
    dns.track(path, done)
    await refresh()
  }
}
async function removeHostname(host: string) {
  dns.clear(host)
  setHostError(host, null)
  const done = await action.run(
    () => consoleApi(`${wpath()}/hostnames/${encodeURIComponent(host)}`, { method: 'DELETE' }),
    { success: t('worker.domains.detached', { hostname: host }) }
  )
  if (done !== undefined) await refresh()
  else if (!action.pending.value) setHostError(host, action.error.value)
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
      :security-path="worker ? workerPath(worker, '/security') : undefined"
      :default-hostname="detail?.defaultHostname ?? null"
      :domain-connect="domainConnect"
      :dns-states="dns.states"
      @routing="setRouting"
      :error="hostError"
      :errors="hostErrors"
      :pending="action.pending.value"
      @verify="verifyHostname"
      @tls-check="checkTls"
      @renew="renew"
      @add="addHostname"
      @remove="removeHostname"
      @copy="copyHostname"
    />
    <CloudflareTokens v-if="worker" :key="worker.teamId" :team="worker.teamId" />
  </div>
</template>
