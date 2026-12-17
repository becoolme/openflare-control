<script setup lang="ts">
import { useI18n } from '~/composables/useI18n'
import CloudflareDnsResult from '~/components/CloudflareDnsResult.vue'
import { useCloudflareDns, type DnsAttachment } from '~/composables/useCloudflareDns'
import {
  focusControlById,
  isFieldValidationStatus,
  serverErrorField,
} from '~/utils/formValidation'
import { paramText } from '~/utils/routeParam'
import { DNS_LABEL, standalonePath, type StandaloneDomain } from '~/utils/standaloneContainers'
import {
  domainConnectApplyUrl,
  domainConnectFallback,
  tlsStateView,
  type DomainConnectOffer,
} from '~/utils/hostnames'
const { t } = useI18n()
definePageMeta({
  nav: 'Apps',
  crumbs: (r) => [{ label: 'apps', to: '/apps' }, { label: paramText(r.params.name), dynamic: true, to: `/apps/${encodeURIComponent(String(r.params.name))}?team=${encodeURIComponent(String(r.query.team ?? ''))}` }, { label: 'domains' }],
})
const route = useRoute()
const name = computed(() => String((route.params as { name?: string }).name))
const { detail, apiPath, refresh } = useStandaloneContainer(name)
const action = useAction()
const domainPath = () => apiPath.value + '/domains'
const dns = useCloudflareDns(domainPath, () => Promise.all([load(), refresh()]))
const domains = ref<StandaloneDomain[]>([])
const loaded = ref(false)
const loadedPath = ref('')
const { copy } = useCopy()
const loadError = ref<string | null>(null)
const domainConnect = ref<Record<string, DomainConnectOffer | 'loading'>>({})
/** Hostname → verification token the current detection was built for. */
const domainConnectRequested = new Map<string, string>()
/** Incremented whenever the app path changes, invalidating in-flight detection. */
let domainConnectGeneration = 0
async function load() {
  const path = apiPath.value
  if (!path) return
  // A different app must not keep showing (or acting on) the previous app's domains.
  if (path !== loadedPath.value) {
    loaded.value = false
    domains.value = []
    domainConnect.value = {}
    domainConnectRequested.clear()
    domainConnectGeneration++
  }
  loadError.value = null
  try {
    const res = await consoleApi<{ domains: StandaloneDomain[] }>(`${path}/domains`)
    if (path === apiPath.value) domains.value = res.domains ?? []
  } catch (e) {
    if (path === apiPath.value) loadError.value = e instanceof Error ? e.message : String(e)
  } finally {
    if (path === apiPath.value) {
      loaded.value = true
      loadedPath.value = path
    }
  }
}
watch(apiPath, () => void load(), { immediate: true })
async function detectDomainConnect() {
  const path = apiPath.value
  if (!path) return
  const generation = domainConnectGeneration
  const current = () => generation === domainConnectGeneration && path === apiPath.value
  for (const d of domains.value) {
    if (!current()) return
    if (!d.verification?.value) continue
    if (d.kind && d.kind !== 'CUSTOM') continue
    // A refreshed challenge mints a new TXT value; the previous apply URL is
    // signed with the old token, so detect again instead of reusing it.
    if (
      domainConnectRequested.get(d.hostname) === d.verification.value &&
      d.hostname in domainConnect.value
    ) {
      continue
    }
    const verificationToken = d.verification.value
    domainConnectRequested.set(d.hostname, verificationToken)
    domainConnect.value = { ...domainConnect.value, [d.hostname]: 'loading' }
    try {
      const offer = await consoleApi<DomainConnectOffer>(
        `${path}/domains/${encodeURIComponent(d.hostname)}/domain-connect`
      )
      if (!current()) return
      if (domainConnectRequested.get(d.hostname) !== verificationToken) continue
      domainConnect.value = { ...domainConnect.value, [d.hostname]: offer }
    } catch {
      if (!current()) return
      if (domainConnectRequested.get(d.hostname) !== verificationToken) continue
      // Detection is an optional accelerator; never let it block the manual
      // DNS instructions or retry in a loop.
      domainConnectRequested.delete(d.hostname)
      const next = { ...domainConnect.value }
      delete next[d.hostname]
      domainConnect.value = next
    }
  }
}
watch(domains, () => void detectDomainConnect())
function domainConnectState(d: StandaloneDomain) {
  return domainConnect.value[d.hostname]
}
function domainConnectHref(d: StandaloneDomain) {
  return domainConnectApplyUrl(domainConnectState(d))
}
function domainConnectNote(d: StandaloneDomain) {
  return domainConnectFallback(domainConnectState(d))
}
function domainConnectProvider(d: StandaloneDomain) {
  const state = domainConnectState(d)
  return state && state !== 'loading' ? (state.providerName ?? null) : null
}
// Domains route HTTP only; TCP ports are reached through Public TCP.
const ports = computed(() => (detail.value?.container.ports ?? []).filter((p) => (p.protocol ?? 'http') === 'http'))
const container = computed(() => detail.value?.container ?? null)
const hostname = ref('')
const portName = ref('')
const serverHostError = ref('')
const portError = ref('')
watch(ports, (p) => { if (!portName.value) portName.value = p[0]?.name ?? '' }, { immediate: true })
const hostError = computed(() => {
  const h = hostname.value.trim().toLowerCase()
  if (!h) return null
  return h.split('.').length >= 2 && h.split('.').every((l) => DNS_LABEL.test(l))
    ? null
    : 'Enter a fully qualified hostname, e.g. api.example.com'
})
const shownHostError = computed(() => hostError.value ?? serverHostError.value)
async function add() {
  const h = hostname.value.trim().toLowerCase()
  serverHostError.value = ''
  portError.value = ''
  if (!h || hostError.value) return
  const path = domainPath()
  const done = await action.run(
    () => consoleApi<DnsAttachment>(path, { method: 'POST', body: { hostname: h, portName: portName.value } }),
    { success: result => dns.message(result, `${h} added`) }
  )
  if (done !== undefined) {
    dns.track(path, done)
    hostname.value = ''
    await Promise.all([load(), refresh()])
    return
  }
  const detail = action.errorDetail.value
  const message = action.error.value ?? ''
  const field = serverErrorField(message, [
    ['hostname', ['hostname', 'host name', 'domain']],
    ['portName', ['portname', 'port name']],
  ] as const)
  if (field && isFieldValidationStatus(detail?.status)) {
    if (field === 'hostname') serverHostError.value = message
    else portError.value = message
    await focusControlById(field === 'hostname' ? 'app-domain-hostname' : 'app-domain-port')
  }
}
const removing = ref<string | null>(null)
const verifying = ref<string | null>(null)
async function verify(h: string) {
  dns.pause(h)
  verifying.value = h
  try {
    const done = await action.run(() => consoleApi(`${apiPath.value}/domains/${encodeURIComponent(h)}/verify`, { method: 'POST' }), { success: `${h} verified` })
    if (done !== undefined) { dns.clear(h); await Promise.all([load(), refresh()]) }
  } finally {
    verifying.value = null
  }
}
const statusTone = (s: string | undefined) => (s === 'VERIFIED' || s === 'ACTIVE' ? 'ok' : s === 'PENDING' ? 'warn' : 'neu')
const tlsView = (d: StandaloneDomain) =>
  tlsStateView({ ...d, status: d.status ?? '', kind: d.kind ?? 'CUSTOM' })
const tlsChecking = ref<string | null>(null)
async function retryTls(h: string) {
  tlsChecking.value = h
  try {
    const done = await action.run(
      () => consoleApi(`${apiPath.value}/domains/${encodeURIComponent(h)}/tls-check`, { method: 'POST' }),
      { success: `TLS retried for ${h}` }
    )
    if (done !== undefined) await Promise.all([load(), refresh()])
  } finally {
    tlsChecking.value = null
  }
}
function closeRemove() {
  if (!action.pending.value) removing.value = null
}
async function remove() {
  const h = removing.value
  if (!h) return
  dns.clear(h)
  const done = await action.run(() => consoleApi(`${apiPath.value}/domains/${encodeURIComponent(h)}`, { method: 'DELETE' }), { success: `${h} removed` })
  if (done !== undefined) {
    removing.value = null
    await Promise.all([load(), refresh()])
  }
}
</script>

<template>
  <section class="card" style="padding: 0">
    <div style="padding: 12px 16px; border-bottom: 1px solid var(--b1)"><span class="sec-t" style="font-size: 14px">Domains</span><span class="muted" style="font-size: 12px; margin-left: 8px">public HTTPS hostnames routed to an app port</span></div>
    <p v-if="loadError" role="alert" style="color: var(--err); font-size: 13px; padding: 12px 16px; margin: 0">{{ loadError }} <UiButton variant="secondary" size="sm" style="margin-left: 10px" :disabled="!loaded" @click="load()">Retry</UiButton></p>
    <table class="tbl">
      <tbody>
        <tr v-if="!loaded && !loadError"><td colspan="3" class="muted" style="padding: 14px 16px"><UiSkeleton :lines="1" label="Loading domains…" /></td></tr>
        <tr v-else-if="!domains.length && !loadError"><td colspan="3" class="muted" style="padding: 14px 16px"><UiBadge tone="neu">Internal</UiBadge> No public domain — only Workers and apps in the same environment can reach it.</td></tr>
        <template v-for="d in domains" :key="d.hostname">
          <tr :data-domain="d.hostname">
            <td class="mono">
              <a :href="`https://${d.hostname}`" target="_blank" rel="noopener" style="color: inherit">{{ d.hostname }}</a> <UiBadge v-if="d.status" :tone="statusTone(d.status)">{{ d.status.toLowerCase() }}</UiBadge>
              <div v-if="d.status === 'VERIFIED'" class="sm tls-line">
                <span class="tls-state" :class="`tls-${tlsView(d).tone}`">{{ tlsView(d).label }}</span>
                <span v-if="tlsView(d).actionRequired" class="tls-action">action required</span>
                <span v-if="tlsView(d).nextRetryLabel" class="dim">· {{ tlsView(d).nextRetryLabel }}</span>
                <span v-if="tlsView(d).checkedAgo" class="dim">· checked {{ tlsView(d).checkedAgo }}<template v-if="tlsView(d).stale"> — stale</template></span>
                <button type="button" class="tls-recheck" :disabled="tlsChecking === d.hostname" @click="retryTls(d.hostname)">{{ tlsChecking === d.hostname ? 'Checking…' : tlsView(d).actionRequired ? 'Retry now' : 'Check TLS' }}</button>
                <div v-if="tlsView(d).detail" class="tls-detail">{{ tlsView(d).detail }}</div>
                <div v-if="tlsView(d).hint" class="tls-hint">{{ tlsView(d).hint }}</div>
              </div>
            </td>
            <td class="mono sm dim">→ {{ d.portName }}</td>
            <td style="text-align: right; white-space: nowrap">
              <NuxtLink v-if="container" class="lnk sm" :to="standalonePath(container, '/security')+'&amp;host='+encodeURIComponent(d.hostname)">{{ t('nav.Security') }}</NuxtLink>
              <UiButton v-if="d.verification" variant="secondary" size="sm" :disabled="verifying === d.hostname || dns.states.get(d.hostname)?.phase === 'checking'" @click="verify(d.hostname)">{{ verifying === d.hostname ? 'Checking…' : 'Verify' }}</UiButton>
              <UiButton variant="secondary" size="sm" style="margin-left: 6px" @click="removing = d.hostname">Remove</UiButton>
            </td>
          </tr>
          <tr v-if="d.verification" :data-verification="d.hostname">
            <td colspan="3" style="padding: 4px 16px 14px">
              <CloudflareDnsResult :state="dns.states.get(d.hostname)">
                <div v-if="domainConnectState(d) === 'loading'" class="dc-state dim">Checking for one-click DNS setup…</div>
                <div v-else-if="domainConnectHref(d)" class="dc-offer">
                  <a class="dc-link" :href="domainConnectHref(d)!" target="_blank" rel="noopener noreferrer">Set up DNS automatically<template v-if="domainConnectProvider(d)"> at {{ domainConnectProvider(d) }}</template></a>
                  <span class="dim">Opens your DNS provider to review and apply both records. The manual records below remain available.</span>
                </div>
                <p v-else-if="domainConnectNote(d)" class="dc-fallback dim">{{ domainConnectNote(d) }}</p>
                <div class="muted sm" style="margin-bottom: 6px">Add this TXT record at your DNS provider, then select Verify.<template v-if="d.verification.expiresAt"> Valid until {{ new Date(d.verification.expiresAt).toLocaleString() }}.</template></div>
                <div v-if="d.preemption" class="muted sm" style="margin-bottom: 6px" data-preemption>Another unverified claim for this hostname is pending. This is your competing challenge; the first claimant to prove the TXT record becomes verified.</div>
                <div class="dom-txt">
                  <span class="muted">Name</span><span class="mono">{{ d.verification.name }}</span><UiIconButton icon="copy" label="Copy name" @click="copy(d.verification.name)" />
                  <span class="muted">Value</span><span class="mono">{{ d.verification.value }}</span><UiIconButton icon="copy" label="Copy value" @click="copy(d.verification.value)" />
                </div>
              </CloudflareDnsResult>
            </td>
          </tr>
        </template>
        <tr v-if="ports.length">
          <td>
            <input
              id="app-domain-hostname"
              v-model="hostname"
              class="inp mono"
              placeholder="api.example.com"
              aria-label="Hostname"
              style="width: 100%"
              :aria-invalid="shownHostError ? 'true' : undefined"
              :aria-describedby="shownHostError ? 'app-domain-hostname-error' : undefined"
              @input="serverHostError = ''"
              @keydown.enter="add"
            />
            <div
              v-if="shownHostError"
              id="app-domain-hostname-error"
              class="host-error"
              role="alert"
              >{{ shownHostError }}</div
            >
          </td>
          <td>
            <UiSelect
              id="app-domain-port"
              v-model="portName"
              aria-label="Port"
              :aria-invalid="portError ? 'true' : undefined"
              :aria-describedby="portError ? 'app-domain-port-error' : undefined"
              @change="portError = ''"
            >
              <option v-for="p in ports" :key="p.name" :value="p.name">{{ p.name }} ({{ p.containerPort }})</option>
            </UiSelect>
            <div v-if="portError" id="app-domain-port-error" class="host-error" role="alert">
              {{ portError }}
            </div>
          </td>
          <td style="text-align: right"><UiButton variant="primary" size="sm" :disabled="action.pending.value || !hostname.trim() || !!hostError" @click="add">Add</UiButton></td>
        </tr>
        <tr v-else-if="container" data-no-http>
          <td colspan="3" class="muted sm" style="padding: 14px 16px">This app exposes no HTTP port, so it cannot serve a domain. <template v-if="container.ports.some((p) => p.protocol === 'tcp')">Reach its TCP ports from outside the cell with <NuxtLink :to="standalonePath(container)" class="lnk">Public TCP</NuxtLink> on Overview.</template></td>
        </tr>
      </tbody>
    </table>
    <CloudflareTokens v-if="container && ports.length" :key="container.teamId" :team="container.teamId" />
  </section>
  <UiDialog :open="!!removing" label="Remove domain" width="400px" alert :static="action.pending.value" @close="closeRemove">
    <template #title>Remove {{ removing }}?</template>
    <div class="dlg-body">
      <p class="muted" style="font-size: 13px; margin: 0">Requests to this hostname stop reaching the app.</p>
      <div class="dlg-acts">
        <UiButton variant="secondary" :disabled="action.pending.value" @click="closeRemove">Cancel</UiButton>
        <UiButton variant="primary" style="background: var(--err)" :disabled="action.pending.value" @click="remove">Remove</UiButton>
      </div>
    </div>
  </UiDialog>
</template>

<style scoped>
.host-error {
  color: var(--err);
  font-size: 12px;
  margin-top: 4px;
}
.dom-txt {
  display: grid;
  grid-template-columns: auto minmax(0, 1fr) auto;
  gap: 6px 12px;
  align-items: center;
  font-size: 12.5px;
}
.dc-state {
  margin: 0 0 10px;
  font-size: 12px;
}
.dc-offer {
  display: flex;
  align-items: center;
  gap: 10px;
  flex-wrap: wrap;
  margin: 0 0 12px;
  font-size: 12px;
}
.dc-link {
  display: inline-flex;
  align-items: center;
  padding: 5px 10px;
  border: 1px solid var(--accent);
  border-radius: 6px;
  color: var(--accent);
  font-weight: 600;
  text-decoration: none;
  background: var(--accent-soft);
}
.dc-link:hover {
  color: var(--on-accent);
  background: var(--accent);
}
.dc-fallback {
  margin: 0 0 12px;
  font-size: 12px;
}
.dom-txt .mono {
  overflow-wrap: anywhere;
}
.tls-line {
  display: flex;
  align-items: center;
  gap: 5px;
  flex-wrap: wrap;
  margin-top: 4px;
}
.tls-state.tls-ok { color: var(--ok); }
.tls-state.tls-warn { color: var(--warn); }
.tls-state.tls-err { color: var(--err); }
.tls-state.tls-neu { color: var(--t4); }
.tls-action {
  color: var(--err);
  font-weight: 600;
}
.tls-recheck {
  font-size: 11px;
  padding: 1px 6px;
  border: 1px solid var(--b1);
  border-radius: 4px;
  background: transparent;
  color: inherit;
  cursor: pointer;
}
.tls-recheck:disabled {
  opacity: 0.5;
  cursor: default;
}
.tls-detail,
.tls-hint {
  flex-basis: 100%;
  color: var(--t4);
  overflow-wrap: anywhere;
}
.tls-hint { color: var(--t3); }
</style>
