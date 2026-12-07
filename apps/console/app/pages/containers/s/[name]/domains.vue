<script setup lang="ts">
import { DNS_LABEL, standalonePath, type StandaloneDomain } from '~/utils/standaloneContainers'
definePageMeta({
  nav: 'Containers',
  crumbs: (r) => [{ label: 'containers', to: '/containers' }, { label: decodeURIComponent(String(r.params.name ?? '')), to: `/containers/s/${encodeURIComponent(String(r.params.name))}?team=${encodeURIComponent(String(r.query.team ?? ''))}` }, { label: 'domains' }],
})
const route = useRoute()
const name = computed(() => String((route.params as { name?: string }).name))
const { detail, apiPath, refresh } = useStandaloneContainer(name)
const action = useAction()
const domains = ref<StandaloneDomain[]>([])
const { copy } = useCopy()
const loadError = ref<string | null>(null)
async function load() {
  const path = apiPath.value
  if (!path) return
  loadError.value = null
  try {
    const res = await consoleApi<{ domains: StandaloneDomain[] }>(`${path}/domains`)
    if (path === apiPath.value) domains.value = res.domains ?? []
  } catch (e) {
    if (path === apiPath.value) loadError.value = e instanceof Error ? e.message : String(e)
  }
}
watch(apiPath, () => void load(), { immediate: true })
// Domains route HTTP only; TCP ports are reached through Public TCP.
const ports = computed(() => (detail.value?.container.ports ?? []).filter((p) => (p.protocol ?? 'http') === 'http'))
const container = computed(() => detail.value?.container ?? null)
const hostname = ref('')
const portName = ref('')
watch(ports, (p) => { if (!portName.value) portName.value = p[0]?.name ?? '' }, { immediate: true })
const hostError = computed(() => {
  const h = hostname.value.trim().toLowerCase()
  if (!h) return null
  return h.split('.').length >= 2 && h.split('.').every((l) => DNS_LABEL.test(l)) ? null : 'Enter a fully qualified hostname, e.g. api.example.com'
})
async function add() {
  const h = hostname.value.trim().toLowerCase()
  if (!h || hostError.value) return
  const done = await action.run(
    () => consoleApi(`${apiPath.value}/domains`, { method: 'POST', body: { hostname: h, portName: portName.value } }),
    { success: `${h} added` }
  )
  if (done !== undefined) {
    hostname.value = ''
    await Promise.all([load(), refresh()])
  }
}
const removing = ref<string | null>(null)
const verifying = ref<string | null>(null)
async function verify(h: string) {
  verifying.value = h
  try {
    const done = await action.run(() => consoleApi(`${apiPath.value}/domains/${encodeURIComponent(h)}/verify`, { method: 'POST' }), { success: `${h} verified` })
    if (done !== undefined) await Promise.all([load(), refresh()])
  } finally {
    verifying.value = null
  }
}
const statusTone = (s: string | undefined) => (s === 'VERIFIED' || s === 'ACTIVE' ? 'ok' : s === 'PENDING' ? 'warn' : 'neu')
async function remove() {
  const h = removing.value
  if (!h) return
  const done = await action.run(() => consoleApi(`${apiPath.value}/domains/${encodeURIComponent(h)}`, { method: 'DELETE' }), { success: `${h} removed` })
  if (done !== undefined) {
    removing.value = null
    await Promise.all([load(), refresh()])
  }
}
</script>

<template>
  <section class="card" style="padding: 0">
    <div style="padding: 12px 16px; border-bottom: 1px solid var(--b1)"><span class="sec-t" style="font-size: 14px">Domains</span><span class="muted" style="font-size: 12px; margin-left: 8px">public HTTPS hostnames routed to a container port</span></div>
    <p v-if="loadError" role="alert" style="color: var(--err); font-size: 13px; padding: 12px 16px; margin: 0">{{ loadError }}</p>
    <table class="tbl">
      <tbody>
        <tr v-if="!domains.length && !loadError"><td colspan="3" class="muted" style="padding: 14px 16px"><UiBadge tone="neu">Internal</UiBadge> No public domain — only Workers and containers in the same environment can reach it.</td></tr>
        <template v-for="d in domains" :key="d.hostname">
          <tr :data-domain="d.hostname">
            <td class="mono"><a :href="`https://${d.hostname}`" target="_blank" rel="noopener" style="color: inherit">{{ d.hostname }}</a> <UiBadge v-if="d.status" :tone="statusTone(d.status)">{{ d.status.toLowerCase() }}</UiBadge></td>
            <td class="mono sm dim">→ {{ d.portName }}</td>
            <td style="text-align: right; white-space: nowrap">
              <UiButton v-if="d.verification" variant="secondary" size="sm" :disabled="verifying === d.hostname" @click="verify(d.hostname)">{{ verifying === d.hostname ? 'Checking…' : 'Verify' }}</UiButton>
              <UiButton variant="secondary" size="sm" style="margin-left: 6px" @click="removing = d.hostname">Remove</UiButton>
            </td>
          </tr>
          <tr v-if="d.verification" :data-verification="d.hostname">
            <td colspan="3" style="padding: 4px 16px 14px">
              <div class="muted sm" style="margin-bottom: 6px">Add this TXT record at your DNS provider, then select Verify.</div>
              <div class="dom-txt">
                <span class="muted">Name</span><span class="mono">{{ d.verification.name }}</span><UiIconButton icon="copy" :size="12" label="Copy name" @click="copy(d.verification.name)" />
                <span class="muted">Value</span><span class="mono">{{ d.verification.value }}</span><UiIconButton icon="copy" :size="12" label="Copy value" @click="copy(d.verification.value)" />
              </div>
            </td>
          </tr>
        </template>
        <tr v-if="ports.length">
          <td><input v-model="hostname" class="inp mono" placeholder="api.example.com" aria-label="Hostname" style="width: 100%" @keydown.enter="add" /></td>
          <td>
            <UiSelect v-model="portName" aria-label="Port">
              <option v-for="p in ports" :key="p.name" :value="p.name">{{ p.name }} ({{ p.containerPort }})</option>
            </UiSelect>
          </td>
          <td style="text-align: right"><UiButton variant="primary" size="sm" :disabled="action.pending.value || !hostname.trim() || !!hostError" @click="add">Add</UiButton></td>
        </tr>
        <tr v-else-if="container" data-no-http>
          <td colspan="3" class="muted sm" style="padding: 14px 16px">This container exposes no HTTP port, so it cannot serve a domain. <template v-if="container.ports.some((p) => p.protocol === 'tcp')">Reach its TCP ports from outside the cell with <NuxtLink :to="standalonePath(container)" class="lnk">Public TCP</NuxtLink> on Overview.</template></td>
        </tr>
      </tbody>
    </table>
  </section>
  <UiDialog :open="!!removing" label="Remove domain" width="400px" alert @close="removing = null">
    <template #title>Remove {{ removing }}?</template>
    <div class="dlg-body">
      <p class="muted" style="font-size: 13px; margin: 0">Requests to this hostname stop reaching the container.</p>
      <div class="dlg-acts">
        <UiButton variant="secondary" @click="removing = null">Cancel</UiButton>
        <UiButton variant="primary" style="background: var(--err)" :disabled="action.pending.value" @click="remove">Remove</UiButton>
      </div>
    </div>
  </UiDialog>
</template>

<style scoped>
.dom-txt {
  display: grid;
  grid-template-columns: auto minmax(0, 1fr) auto;
  gap: 6px 12px;
  align-items: center;
  font-size: 12.5px;
}
.dom-txt .mono {
  overflow-wrap: anywhere;
}
</style>
