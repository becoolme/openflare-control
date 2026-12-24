<script setup lang="ts">
import I18nText from '~/components/I18nText.vue'
import { useI18n } from '~/composables/useI18n'
import DomainTable from '~/components/DomainTable.vue'
import { useCloudflareDns, type DnsAttachment } from '~/composables/useCloudflareDns'
import { focusControlById, isFieldValidationStatus, serverErrorField } from '~/utils/formValidation'
import { paramText } from '~/utils/routeParam'
import { DNS_LABEL, standalonePath, type StandaloneDomain } from '~/utils/standaloneContainers'
import type { DomainConnectState, DomainRow } from '~/utils/hostnames'
const { t } = useI18n()
definePageMeta({
  nav: 'Apps',
  crumbs: (r) => [
    { label: 'apps', to: '/apps' },
    {
      label: paramText(r.params.name),
      dynamic: true,
      to: `/apps/${encodeURIComponent(String(r.params.name))}?team=${encodeURIComponent(String(r.query.team ?? ''))}`,
    },
    { label: 'domains' },
  ],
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
const domainConnect = ref<Record<string, DomainConnectState>>({})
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
      const offer = await consoleApi<Exclude<DomainConnectState, 'loading' | undefined>>(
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
const rows = computed<DomainRow[]>(() =>
  domains.value.map((d) => ({
    hostname: d.hostname,
    kind: d.kind ?? 'CUSTOM',
    status: d.status ?? '',
    portName: d.portName,
    preemption: d.preemption,
    verificationToken: d.verification?.value ?? null,
    verificationName: d.verification?.name ?? null,
    verificationExpiresAt: d.verification?.expiresAt ?? null,
    tlsStatus: d.tlsStatus,
    tlsError: d.tlsError,
    tlsErrorKind: d.tlsErrorKind,
    tlsCheckedAt: d.tlsCheckedAt,
    certExpiresAt: d.certExpiresAt,
    tlsActionRequired: d.tlsActionRequired,
    tlsNextRetryAt: d.tlsNextRetryAt,
    tlsStale: d.tlsStale,
    showTls: d.status === 'VERIFIED',
  }))
)
// Domains route HTTP only; TCP ports are reached through Public TCP.
const ports = computed(() =>
  (detail.value?.container.ports ?? []).filter((p) => (p.protocol ?? 'http') === 'http')
)
const container = computed(() => detail.value?.container ?? null)
const securityHref = computed(() =>
  container.value
    ? (hostname: string) =>
        standalonePath(container.value!, '/security') + '&host=' + encodeURIComponent(hostname)
    : undefined
)
const hostname = ref('')
const portName = ref('')
const serverHostError = ref('')
const portError = ref('')
watch(
  ports,
  (p) => {
    if (!portName.value) portName.value = p[0]?.name ?? ''
  },
  { immediate: true }
)
const hostError = computed(() => {
  const h = hostname.value.trim().toLowerCase()
  if (!h) return null
  return h.split('.').length >= 2 && h.split('.').every((l) => DNS_LABEL.test(l))
    ? null
    : t('appDomains.invalidHostname')
})
const shownHostError = computed(() => hostError.value ?? serverHostError.value)
async function add() {
  const h = hostname.value.trim().toLowerCase()
  serverHostError.value = ''
  portError.value = ''
  if (!h || hostError.value) return
  const path = domainPath()
  const done = await action.run(
    () =>
      consoleApi<DnsAttachment>(path, {
        method: 'POST',
        body: { hostname: h, portName: portName.value },
      }),
    { success: (result) => dns.message(result, t('appDomains.added', { hostname: h })) }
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
    const done = await action.run(
      () =>
        consoleApi(`${apiPath.value}/domains/${encodeURIComponent(h)}/verify`, { method: 'POST' }),
      { success: t('appDomains.verified', { hostname: h }) }
    )
    if (done !== undefined) {
      dns.clear(h)
      await Promise.all([load(), refresh()])
    }
  } finally {
    verifying.value = null
  }
}
const tlsChecking = ref<string | null>(null)
async function retryTls(h: string) {
  tlsChecking.value = h
  try {
    const done = await action.run(
      () =>
        consoleApi(`${apiPath.value}/domains/${encodeURIComponent(h)}/tls-check`, {
          method: 'POST',
        }),
      { success: t('appDomains.tlsRetried', { hostname: h }) }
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
  const done = await action.run(
    () => consoleApi(`${apiPath.value}/domains/${encodeURIComponent(h)}`, { method: 'DELETE' }),
    { success: t('appDomains.removed', { hostname: h }) }
  )
  if (done !== undefined) {
    removing.value = null
    await Promise.all([load(), refresh()])
  }
}
</script>

<template>
  <div>
    <p
      v-if="loadError"
      role="alert"
      style="color: var(--err); font-size: 13px; padding: 12px 16px; margin: 0"
    >
      {{ loadError }}
      <UiButton
        variant="secondary"
        size="sm"
        style="margin-left: 10px"
        :disabled="!loaded"
        @click="load()"
        >{{ t('common.retry') }}</UiButton
      >
    </p>
    <DomainTable
      variant="app"
      :rows="rows"
      :loading="!loaded && !loadError"
      :hide-empty="!!loadError"
      :domain-connect="domainConnect"
      :dns-states="dns.states"
      :security-href="securityHref"
      :copy-record="copy"
      :pending="action.pending.value"
      :tls-pending="tlsChecking"
      :verifying-host="verifying"
      @verify="verify"
      @tls-check="retryTls"
      @remove="(hostname) => (removing = hostname)"
    >
      <template #rows>
        <tr v-if="ports.length">
          <td>
            <input
              id="app-domain-hostname"
              v-model="hostname"
              class="inp mono"
              placeholder="api.example.com"
              :aria-label="t('appDomains.hostnameAria')"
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
              :aria-label="t('appDomains.portAria')"
              :aria-invalid="portError ? 'true' : undefined"
              :aria-describedby="portError ? 'app-domain-port-error' : undefined"
              @change="portError = ''"
            >
              <option v-for="p in ports" :key="p.name" :value="p.name">
                {{ p.name }} ({{ p.containerPort }})
              </option>
            </UiSelect>
            <div v-if="portError" id="app-domain-port-error" class="host-error" role="alert">
              {{ portError }}
            </div>
          </td>
          <td style="text-align: right">
            <UiButton
              variant="primary"
              size="sm"
              :disabled="action.pending.value || !hostname.trim() || !!hostError"
              @click="add"
              >{{ t('appDomains.add') }}</UiButton
            >
          </td>
        </tr>
        <tr v-else-if="container" data-no-http>
          <td colspan="3" class="muted sm" style="padding: 14px 16px">
            {{ t('appDomains.noHttp') }}
            <template v-if="container.ports.some((p) => p.protocol === 'tcp')">
              <I18nText keypath="appDomains.publicTcp">
                <template #link
                  ><NuxtLink :to="standalonePath(container)" class="lnk">{{
                    t('appDomains.publicTcpLink')
                  }}</NuxtLink></template
                >
              </I18nText>
            </template>
          </td>
        </tr>
      </template>
      <template #footer>
        <CloudflareTokens
          v-if="container && ports.length"
          :key="container.teamId"
          :team="container.teamId"
        />
      </template>
    </DomainTable>
    <UiDialog
      :open="!!removing"
      :label="t('appDomains.removeLabel')"
      width="400px"
      alert
      :static="action.pending.value"
      @close="closeRemove"
    >
      <template #title>{{ t('appDomains.removeTitle', { hostname: removing ?? '' }) }}</template>
      <div class="dlg-body">
        <p class="muted" style="font-size: 13px; margin: 0">{{ t('appDomains.removeBody') }}</p>
        <div class="dlg-acts">
          <UiButton variant="secondary" :disabled="action.pending.value" @click="closeRemove">{{
            t('common.cancel')
          }}</UiButton>
          <UiButton
            variant="primary"
            style="background: var(--err)"
            :disabled="action.pending.value"
            @click="remove"
            >{{ t('worker.hostnames.remove') }}</UiButton
          >
        </div>
      </div>
    </UiDialog>
  </div>
</template>

<style scoped>
.host-error {
  color: var(--err);
  font-size: 12px;
  margin-top: 4px;
}
</style>
