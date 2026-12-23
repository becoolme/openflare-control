<script setup lang="ts">
import {
  cidrError,
  opensToInternet,
  publicEndpoint,
  splitCidrs,
  type ContainerPort,
  type ContainerPublicPort,
  type StandaloneContainer,
  type TemplateConnection,
} from '~/utils/standaloneContainers'
import { useDirtyGuard } from '~/composables/useDirtyGuard'
/**
 * Connection info (template containers) and public TCP exposure
 * (containers-public-tcp-design) for a standalone container's Overview tab.
 * Public TCP is off by default; exposing a port allocates a cell host port
 * and admits only the listed source CIDRs. No TLS is terminated: clients
 * connect to IP:port and the database's own TLS settings apply.
 */
const props = defineProps<{ container: StandaloneContainer; apiPath: string }>()
const emit = defineEmits<{ changed: [] }>()
const { caps } = useCellCapabilities()
const { copy } = useCopy()
const action = useAction()
const revealAction = useAction()
const caDownloadAction = useAction()
const auth = useConsoleAuth()

const ports = computed<ContainerPort[]>(
  () =>
    props.container.ports ??
    (props.container as { spec?: { ports?: ContainerPort[] } }).spec?.ports ??
    []
)
const tcpPorts = computed(() => ports.value.filter((p) => p.protocol === 'tcp'))
const exposed = computed<ContainerPublicPort[]>(() => props.container.publicPorts ?? [])
const unexposed = computed(() =>
  tcpPorts.value.filter((p) => !exposed.value.some((x) => x.portName === p.name))
)
// An object ({address, portRange}) when the cell serves public TCP. An
// existing ACTIVE exposure also proves it (capabilities may lag).
const cellServes = computed(
  () =>
    !!caps.value?.standaloneContainersPublicTcp || exposed.value.some((p) => p.status === 'ACTIVE')
)
const connection = computed(() => props.container.template?.connection ?? null)

interface RevealedSecret {
  name: string
  value: string
  connection: TemplateConnection | null
}
const revealed = ref<RevealedSecret | null>(null)
const passwordEnv = computed(() => props.container.template?.passwordEnv ?? null)
const canReveal = computed(
  () =>
    !!passwordEnv.value &&
    (auth.legacyBasicAuth.value === true || auth.principal.value?.kind === 'admin')
)
const shownConnection = computed(() =>
  revealed.value ? revealed.value.connection : connection.value
)
const usesVerifiedPublicTls = computed(
  () => shownConnection.value?.public?.includes('sslmode=verify-full') === true
)
// The template's public URI points at one exposed port. That row copies the
// whole URI (credentials, database, sslmode), since IP:port alone is not
// enough to connect; the Connection card then drops its own Public line.
function publicUrlFor(p: ContainerPublicPort): string | null {
  const endpoint = publicEndpoint(p)
  const url = shownConnection.value?.public
  return endpoint && url && url.includes(`@${endpoint}/`) ? url : null
}
const publicUrlInTable = computed(() => exposed.value.some((p) => publicUrlFor(p) !== null))
let revealGeneration = 0
watch(
  [() => props.container, () => props.apiPath, canReveal],
  () => {
    revealGeneration++
    revealed.value = null
  },
  { flush: 'sync' }
)
async function toggleReveal() {
  if (revealed.value) {
    revealed.value = null
    return
  }
  const key = passwordEnv.value
  if (!key || !canReveal.value) return
  const generation = revealGeneration
  const result = await revealAction.run(
    () =>
      consoleApi<RevealedSecret>(`${props.apiPath}/secrets/${encodeURIComponent(key)}/reveal`, {
        method: 'POST',
      }),
    { silent: true }
  )
  if (result !== undefined && generation === revealGeneration) revealed.value = result
}

async function downloadPostgresCa() {
  const result = await caDownloadAction.run(
    () => consoleApi<{ fileName: string; pem: string }>(`${props.apiPath}/postgres-tls-ca`),
    { silent: true }
  )
  if (result === undefined) return
  const url = URL.createObjectURL(new Blob([result.pem], { type: 'application/x-pem-file' }))
  const link = document.createElement('a')
  link.href = url
  link.download = result.fileName
  document.body.appendChild(link)
  link.click()
  link.remove()
  setTimeout(() => URL.revokeObjectURL(url), 0)
}

/* ---------- expose / edit dialog ---------- */
interface Editing {
  portName: string
  originalHint?: boolean
  existing: boolean
  cidrs: string
  initialCidrs: string
  showUnverifiedConnection: boolean
  initialShowUnverifiedConnection: boolean
  confirm: boolean
}
const editing = ref<Editing | null>(null)
const editingDirty = computed(() => {
  const current = editing.value
  return (
    current !== null &&
    (current.cidrs !== current.initialCidrs ||
      current.showUnverifiedConnection !== current.initialShowUnverifiedConnection ||
      current.confirm)
  )
})
useDirtyGuard(editingDirty)
const parsed = computed(() => (editing.value ? splitCidrs(editing.value.cidrs) : []))
const cidrErrors = computed(() =>
  parsed.value.map((cidr) => cidrError(cidr)).filter((e): e is string => e !== null)
)
const wide = computed(() => opensToInternet(parsed.value))
const canSave = computed(
  () =>
    !!editing.value &&
    parsed.value.length > 0 &&
    parsed.value.length <= 32 &&
    !cidrErrors.value.length &&
    (!wide.value || editing.value.confirm)
)
function openExpose(portName: string) {
  editing.value = {
    portName,
    existing: false,
    showUnverifiedConnection: false,
    initialShowUnverifiedConnection: false,
    cidrs: '',
    initialCidrs: '',
    confirm: false,
  }
}
function openEdit(p: ContainerPublicPort) {
  editing.value = {
    portName: p.portName,
    existing: true,
    originalHint: p.showUnverifiedConnection ?? false,
    showUnverifiedConnection: p.showUnverifiedConnection ?? false,
    initialShowUnverifiedConnection: p.showUnverifiedConnection ?? false,
    cidrs: p.allowCidrs.join('\n'),
    initialCidrs: p.allowCidrs.join('\n'),
    confirm: false,
  }
}
async function save() {
  const e = editing.value
  if (!e || !canSave.value) return
  const body = {
    allowCidrs: parsed.value,
    ...(props.container.template?.unverifiedConnectionPort === e.portName &&
    e.originalHint !== e.showUnverifiedConnection
      ? { showUnverifiedConnection: e.showUnverifiedConnection }
      : {}),
    ...(wide.value ? { confirmOpenToInternet: true } : {}),
  }
  const done = await action.run(
    () =>
      e.existing
        ? consoleApi(`${props.apiPath}/public-ports/${encodeURIComponent(e.portName)}`, {
            method: 'PATCH',
            body,
          })
        : consoleApi(`${props.apiPath}/public-ports`, {
            method: 'POST',
            body: { portName: e.portName, ...body },
          }),
    { success: e.existing ? `${e.portName} updated` : `${e.portName} exposed` }
  )
  if (done !== undefined) {
    editing.value = null
    emit('changed')
  }
}

const removing = ref<string | null>(null)
watch(
  () => props.apiPath,
  () => {
    editing.value = null
    removing.value = null
  }
)
async function unexpose() {
  const portName = removing.value
  if (!portName) return
  const done = await action.run(
    () =>
      consoleApi(`${props.apiPath}/public-ports/${encodeURIComponent(portName)}`, {
        method: 'DELETE',
      }),
    { success: `${portName} is internal again` }
  )
  if (done !== undefined) {
    removing.value = null
    emit('changed')
  }
}

function listenerTone(p: ContainerPublicPort): 'ok' | 'warn' | 'err' | 'neu' {
  if (p.status === 'SUSPENDED') return 'warn'
  if (!p.listener) return 'neu'
  return p.listener.state === 'listening' ? 'ok' : 'err'
}
function listenerLabel(p: ContainerPublicPort): string {
  if (p.status === 'SUSPENDED') return 'suspended'
  return p.listener?.state ?? 'pending'
}
</script>

<template>
  <section v-if="connection" class="card" style="padding: 16px" data-connection-card>
    <div class="ch-h">
      <span class="t">Connection</span>
      <span class="muted" style="font-size: 12px"
        >{{ container.template?.id }} {{ container.template?.major }} ·
        {{ revealed ? 'password is visible' : 'password is masked' }}</span
      >
      <UiButton
        v-if="canReveal"
        variant="secondary"
        size="sm"
        data-test="toggle-password"
        :loading="revealAction.pending.value"
        @click="toggleReveal"
        >{{ revealed ? 'Hide' : 'Show' }}</UiButton
      >
    </div>
    <div v-if="shownConnection" class="sc-kv">
      <div v-if="revealed" data-revealed-password>
        <span class="muted">Password</span>
        <span class="spa-val"
          ><span class="mono">{{ revealed.value }}</span
          ><UiButton variant="secondary" size="sm" @click="copy(revealed.value)"
            >Copy</UiButton
          ></span
        >
      </div>
      <div data-connection="internal">
        <span class="muted">Internal</span>
        <span class="spa-val"
          ><span class="mono">{{ shownConnection.internal }}</span
          ><UiButton variant="secondary" size="sm" @click="copy(shownConnection.internal)"
            >Copy</UiButton
          ></span
        >
      </div>
      <div v-if="shownConnection.public && !publicUrlInTable" data-connection="public">
        <span class="muted">Public</span>
        <span class="spa-val"
          ><span class="mono">{{ shownConnection.public }}</span
          ><UiButton variant="secondary" size="sm" @click="copy(shownConnection.public)"
            >Copy</UiButton
          ></span
        >
      </div>
      <div v-if="usesVerifiedPublicTls" data-connection="postgres-ca">
        <span class="muted">CA certificate</span>
        <span class="spa-val"
          ><span class="mono">openflare-postgres-ca.pem</span
          ><UiButton
            variant="secondary"
            size="sm"
            data-test="download-postgres-ca"
            :loading="caDownloadAction.pending.value"
            @click="downloadPostgresCa"
            >Download</UiButton
          ></span
        >
      </div>
      <div data-connection="cli">
        <span class="muted">CLI</span>
        <span class="spa-val"
          ><span class="mono">{{ shownConnection.cli }}</span
          ><UiButton variant="secondary" size="sm" @click="copy(shownConnection.cli)"
            >Copy</UiButton
          ></span
        >
      </div>
    </div>
    <UiBanner v-if="revealAction.error.value" tone="err" icon="warn" style="margin-top: 10px">{{
      revealAction.error.value
    }}</UiBanner>
    <UiBanner v-if="caDownloadAction.error.value" tone="err" icon="warn" style="margin-top: 10px">{{
      caDownloadAction.error.value
    }}</UiBanner>
    <p class="muted" style="font-size: 12px; margin: 8px 0 0">
      <template v-if="!revealed">
        Replace <span class="mono">***</span> with the generated password. Use Show when you need it
        again; revealing it is confirmed and recorded in the audit log.
      </template>
      <template v-else
        >Copy what you need, then hide the password. It is not stored in the browser.</template
      >
      <template v-if="usesVerifiedPublicTls">
        For verified public TLS, save the CA certificate as
        <span class="mono">openflare-postgres-ca.pem</span> in the directory where you run
        <span class="mono">psql</span>, or point <span class="mono">sslrootcert</span> at its path.
      </template>
    </p>
  </section>

  <section v-if="tcpPorts.length || exposed.length" class="card" style="padding: 0" data-public-tcp>
    <div style="padding: 12px 16px; border-bottom: 1px solid var(--b1)">
      <span class="sec-t" style="font-size: 14px">Public TCP access</span>
      <span class="muted" style="font-size: 12px; margin-left: 8px"
        >off by default · plain TCP on the cell's IP, no TLS termination</span
      >
    </div>
    <UiBanner v-if="!cellServes" tone="info" icon="info" style="margin: 12px 16px">
      This cell does not offer public TCP. On the host, run
      <span class="mono"
        >install.sh --reconfigure --standalone-public-tcp-address &lt;address&gt;</span
      >
      and reload this page.
    </UiBanner>
    <table class="tbl">
      <tbody>
        <tr v-for="p in exposed" :key="p.portName" :data-public-port="p.portName">
          <td class="mono">{{ p.portName }}</td>
          <td class="mono">
            <span v-if="publicEndpoint(p)">{{ publicEndpoint(p) }}</span>
            <span v-else class="dim">:{{ p.hostPort }}</span>
            <UiButton
              v-if="publicEndpoint(p)"
              variant="secondary"
              size="sm"
              style="margin-left: 8px"
              data-test="copy-public"
              @click="copy(publicUrlFor(p) ?? publicEndpoint(p)!)"
              >{{ publicUrlFor(p) ? 'Copy URL' : 'Copy' }}</UiButton
            >
          </td>
          <td class="sm">
            <UiBadge v-if="p.openToInternet" tone="warn">open to internet</UiBadge>
            <span v-else class="mono dim">{{ p.allowCidrs.join(', ') }}</span>
          </td>
          <td>
            <UiBadge :tone="listenerTone(p)" dot>{{ listenerLabel(p) }}</UiBadge>
            <div
              v-if="p.listener?.error"
              class="spa-listener-error"
              role="alert"
              :data-listener-error="p.portName"
            >
              {{ p.listener.error }}
            </div>
          </td>
          <td style="text-align: right; white-space: nowrap">
            <UiButton variant="secondary" size="sm" @click="openEdit(p)">Edit</UiButton>
            <UiButton
              variant="secondary"
              size="sm"
              style="margin-left: 6px"
              @click="removing = p.portName"
              >Make internal</UiButton
            >
          </td>
        </tr>
        <tr v-for="p in unexposed" :key="p.name" :data-internal-port="p.name">
          <td class="mono">{{ p.name }}</td>
          <td class="mono dim">{{ container.name }}.internal:{{ p.containerPort }}</td>
          <td colspan="2"><UiBadge tone="neu">Internal</UiBadge></td>
          <td style="text-align: right">
            <UiButton
              variant="secondary"
              size="sm"
              :disabled="!cellServes"
              @click="openExpose(p.name)"
              >Expose publicly</UiButton
            >
          </td>
        </tr>
      </tbody>
    </table>
    <p v-if="exposed.some((p) => p.status === 'SUSPENDED')" class="muted spa-note">
      Suspended ports keep their allocation but are not served, because the cell stopped offering
      public TCP or moved its port range.
    </p>
  </section>

  <UiDialog
    :open="!!editing"
    :label="editing?.existing ? 'Edit public port' : 'Expose port publicly'"
    width="480px"
    @close="editing = null"
  >
    <template #title>{{
      editing?.existing ? `Edit ${editing?.portName}` : `Expose ${editing?.portName}`
    }}</template>
    <div v-if="editing" class="dlg-body">
      <p class="dlg-hint">
        Only these source ranges can connect. Use CIDR notation (address/prefix), one entry per
        line:
        <span class="mono">203.0.113.5/32</span> allows one IPv4 address (use
        <span class="mono">/128</span> for one IPv6 address).
        <span class="mono">0.0.0.0/0</span> (IPv4) or <span class="mono">::/0</span> (IPv6) allows
        everyone and requires explicit confirmation. Raw TCP goes straight to your service, with no
        OpenFlare edge filtering or TLS termination.
      </p>
      <textarea
        v-model="editing.cidrs"
        class="inp mono"
        rows="4"
        aria-label="Allowed CIDRs"
        placeholder="203.0.113.5/32"
        spellcheck="false"
      />
      <ul v-if="cidrErrors.length" role="alert" class="nc-errs">
        <li v-for="e in cidrErrors" :key="e">{{ e }}</li>
      </ul>
      <template v-if="wide">
        <UiBanner tone="warn" icon="warn"
          ><b>0.0.0.0/0</b> or <b>::/0</b> allows anyone on the internet to connect directly to this
          service. The change is recorded in the audit log.</UiBanner
        >
        <label class="csf-check"
          ><input
            v-model="editing.confirm"
            type="checkbox"
            aria-label="I understand anyone on the internet can connect directly to this port"
          />
          I understand anyone on the internet can connect directly to this port</label
        >
      </template>
      <label
        v-if="container.template?.unverifiedConnectionPort === editing.portName"
        class="csf-check"
      >
        <input type="checkbox" v-model="editing.showUnverifiedConnection" />
        Show public URL and command (TLS not verified)
      </label>
      <div class="dlg-acts">
        <UiButton variant="secondary" @click="editing = null">Cancel</UiButton>
        <UiButton variant="primary" :disabled="action.pending.value || !canSave" @click="save">{{
          editing.existing ? 'Save' : 'Expose'
        }}</UiButton>
      </div>
    </div>
  </UiDialog>

  <UiDialog
    :open="!!removing"
    label="Make port internal"
    width="400px"
    alert
    @close="removing = null"
  >
    <template #title>Make {{ removing }} internal?</template>
    <div class="dlg-body">
      <p class="muted" style="font-size: 13px; margin: 0">
        Public connections are closed. The host port is held for 24 hours before it can be given to
        another container.
      </p>
      <div class="dlg-acts">
        <UiButton variant="secondary" @click="removing = null">Cancel</UiButton>
        <UiButton
          variant="primary"
          style="background: var(--err)"
          :disabled="action.pending.value"
          @click="unexpose"
          >Make internal</UiButton
        >
      </div>
    </div>
  </UiDialog>
</template>

<style>
.spa-val {
  display: flex;
  gap: 8px;
  align-items: center;
  min-width: 0;
  word-break: break-all;
  text-align: right;
}
.spa-note {
  font-size: 12px;
  padding: 0 16px 12px;
  margin: 0;
}
.spa-listener-error {
  margin-top: 4px;
  font-size: 11.5px;
  line-height: 1.4;
  color: var(--err);
  overflow-wrap: anywhere;
}
</style>
