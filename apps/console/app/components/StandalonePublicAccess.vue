<script setup lang="ts">
import OperatorSetup from '~/components/OperatorSetup.vue'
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
import { useI18n } from '~/composables/useI18n'
import { OPERATOR_DOCS } from '~/utils/operatorDocs'
/**
 * Connection info (template containers) and public TCP exposure
 * (containers-public-tcp-design) for a standalone container's Overview tab.
 * Public TCP is off by default; exposing a port allocates a cell host port
 * and admits only the listed source CIDRs. No TLS is terminated: clients
 * connect to IP:port and the database's own TLS settings apply.
 */
const props = defineProps<{ container: StandaloneContainer; apiPath: string }>()
const emit = defineEmits<{ changed: [] }>()
const { t } = useI18n()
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
  parsed.value.map((cidr) => cidrError(cidr, t)).filter((e): e is string => e !== null)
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
    {
      success: e.existing
        ? t('publicTcp.toast.updated', { port: e.portName })
        : t('publicTcp.toast.exposed', { port: e.portName }),
    }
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
    { success: t('publicTcp.toast.internal', { port: portName }) }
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
  if (p.status === 'SUSPENDED') return t('publicTcp.listener.suspended')
  if (!p.listener) return t('publicTcp.listener.pending')
  return p.listener.state === 'listening' ? t('publicTcp.listener.listening') : p.listener.state
}
</script>

<template>
  <section v-if="connection" class="card" style="padding: 16px" data-connection-card>
    <div class="ch-h">
      <span class="t">{{ t('publicTcp.connection') }}</span>
      <span class="muted" style="font-size: 12px"
        >{{ container.template?.id }} {{ container.template?.major }} ·
        {{ revealed ? t('publicTcp.passwordVisible') : t('publicTcp.passwordMasked') }}</span
      >
      <UiButton
        v-if="canReveal"
        variant="secondary"
        size="sm"
        data-test="toggle-password"
        :loading="revealAction.pending.value"
        @click="toggleReveal"
        >{{ revealed ? t('publicTcp.hide') : t('publicTcp.show') }}</UiButton
      >
    </div>
    <div v-if="shownConnection" class="sc-kv">
      <div v-if="revealed" data-revealed-password>
        <span class="muted">{{ t('publicTcp.password') }}</span>
        <span class="spa-val"
          ><span class="mono">{{ revealed.value }}</span
          ><UiButton variant="secondary" size="sm" @click="copy(revealed.value)">{{
            t('common.copy')
          }}</UiButton></span
        >
      </div>
      <div data-connection="internal">
        <span class="muted">{{ t('publicTcp.internal') }}</span>
        <span class="spa-val"
          ><span class="mono">{{ shownConnection.internal }}</span
          ><UiButton variant="secondary" size="sm" @click="copy(shownConnection.internal)">{{
            t('common.copy')
          }}</UiButton></span
        >
      </div>
      <div v-if="shownConnection.public && !publicUrlInTable" data-connection="public">
        <span class="muted">{{ t('publicTcp.public') }}</span>
        <span class="spa-val"
          ><span class="mono">{{ shownConnection.public }}</span
          ><UiButton variant="secondary" size="sm" @click="copy(shownConnection.public)">{{
            t('common.copy')
          }}</UiButton></span
        >
      </div>
      <div v-if="usesVerifiedPublicTls" data-connection="postgres-ca">
        <span class="muted">{{ t('publicTcp.caCertificate') }}</span>
        <span class="spa-val"
          ><span class="mono">openflare-postgres-ca.pem</span
          ><UiButton
            variant="secondary"
            size="sm"
            data-test="download-postgres-ca"
            :loading="caDownloadAction.pending.value"
            @click="downloadPostgresCa"
            >{{ t('common.download') }}</UiButton
          ></span
        >
      </div>
      <div data-connection="cli">
        <span class="muted">CLI</span>
        <span class="spa-val"
          ><span class="mono">{{ shownConnection.cli }}</span
          ><UiButton variant="secondary" size="sm" @click="copy(shownConnection.cli)">{{
            t('common.copy')
          }}</UiButton></span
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
        <I18nText keypath="publicTcp.maskedHint"
          ><template #mask><span class="mono">***</span></template></I18nText
        >
      </template>
      <template v-else>{{ t('publicTcp.revealedHint') }}</template>
      <template v-if="usesVerifiedPublicTls">
        {{ ' '
        }}<I18nText keypath="publicTcp.caHint"
          ><template #file><span class="mono">openflare-postgres-ca.pem</span></template
          ><template #psql><span class="mono">psql</span></template
          ><template #sslrootcert><span class="mono">sslrootcert</span></template></I18nText
        >
      </template>
    </p>
  </section>

  <section v-if="tcpPorts.length || exposed.length" class="card" style="padding: 0" data-public-tcp>
    <div style="padding: 12px 16px; border-bottom: 1px solid var(--b1)">
      <span class="sec-t" style="font-size: 14px">{{ t('publicTcp.title') }}</span>
      <span class="muted" style="font-size: 12px; margin-left: 8px">{{
        t('publicTcp.subtitle')
      }}</span>
    </div>
    <UiBanner
      v-if="!cellServes"
      tone="info"
      icon="info"
      style="margin: 12px 16px"
      data-public-tcp-not-offered
    >
      <OperatorSetup :docs="OPERATOR_DOCS.standalonePublicTcp" message-key="publicTcp.notOffered">
        <p class="muted" style="margin: 0; font-size: 12.5px">
          <I18nText keypath="publicTcp.notOfferedAdmin"
            ><template #command
              ><span class="mono"
                >install.sh --reconfigure --standalone-public-tcp-address &lt;address&gt;</span
              ></template
            ></I18nText
          >
        </p>
      </OperatorSetup>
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
              >{{ publicUrlFor(p) ? t('publicTcp.copyUrl') : t('common.copy') }}</UiButton
            >
          </td>
          <td class="sm">
            <UiBadge v-if="p.openToInternet" tone="warn">{{
              t('publicTcp.openToInternet')
            }}</UiBadge>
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
            <UiButton variant="secondary" size="sm" @click="openEdit(p)">{{
              t('common.edit')
            }}</UiButton>
            <UiButton
              variant="secondary"
              size="sm"
              style="margin-left: 6px"
              @click="removing = p.portName"
              >{{ t('publicTcp.makeInternal') }}</UiButton
            >
          </td>
        </tr>
        <tr v-for="p in unexposed" :key="p.name" :data-internal-port="p.name">
          <td class="mono">{{ p.name }}</td>
          <td class="mono dim">{{ container.name }}.internal:{{ p.containerPort }}</td>
          <td colspan="2"
            ><UiBadge tone="neu">{{ t('publicTcp.internal') }}</UiBadge></td
          >
          <td style="text-align: right">
            <UiButton
              variant="secondary"
              size="sm"
              :disabled="!cellServes"
              @click="openExpose(p.name)"
              >{{ t('publicTcp.exposePublicly') }}</UiButton
            >
          </td>
        </tr>
      </tbody>
    </table>
    <p v-if="exposed.some((p) => p.status === 'SUSPENDED')" class="muted spa-note">
      {{ t('publicTcp.suspendedNote') }}
    </p>
  </section>

  <UiDialog
    :open="!!editing"
    :label="editing?.existing ? t('publicTcp.editLabel') : t('publicTcp.exposeLabel')"
    width="480px"
    @close="editing = null"
  >
    <template #title>{{
      editing?.existing
        ? t('publicTcp.editTitle', { port: editing?.portName ?? '' })
        : t('publicTcp.exposeTitle', { port: editing?.portName ?? '' })
    }}</template>
    <div v-if="editing" class="dlg-body">
      <p class="dlg-hint">
        <I18nText keypath="publicTcp.cidrHint"
          ><template #example><span class="mono">203.0.113.5/32</span></template
          ><template #v6single><span class="mono">/128</span></template
          ><template #v4all><span class="mono">0.0.0.0/0</span></template
          ><template #v6all><span class="mono">::/0</span></template></I18nText
        >
      </p>
      <textarea
        v-model="editing.cidrs"
        class="inp mono"
        rows="4"
        :aria-label="t('publicTcp.allowedCidrs')"
        placeholder="203.0.113.5/32"
        spellcheck="false"
      />
      <ul v-if="cidrErrors.length" role="alert" class="nc-errs">
        <li v-for="e in cidrErrors" :key="e">{{ e }}</li>
      </ul>
      <template v-if="wide">
        <UiBanner tone="warn" icon="warn"
          ><I18nText keypath="publicTcp.wideWarning"
            ><template #v4all><b>0.0.0.0/0</b></template
            ><template #v6all><b>::/0</b></template></I18nText
          ></UiBanner
        >
        <label class="csf-check"
          ><input
            v-model="editing.confirm"
            type="checkbox"
            :aria-label="t('publicTcp.confirmWide')"
          />
          {{ t('publicTcp.confirmWide') }}</label
        >
      </template>
      <label
        v-if="container.template?.unverifiedConnectionPort === editing.portName"
        class="csf-check"
      >
        <input type="checkbox" v-model="editing.showUnverifiedConnection" />
        {{ t('publicTcp.showUnverified') }}
      </label>
      <div class="dlg-acts">
        <UiButton variant="secondary" @click="editing = null">{{ t('common.cancel') }}</UiButton>
        <UiButton variant="primary" :disabled="action.pending.value || !canSave" @click="save">{{
          editing.existing ? t('common.save') : t('publicTcp.expose')
        }}</UiButton>
      </div>
    </div>
  </UiDialog>

  <UiDialog
    :open="!!removing"
    :label="t('publicTcp.makeInternalLabel')"
    width="400px"
    alert
    @close="removing = null"
  >
    <template #title>{{ t('publicTcp.makeInternalTitle', { port: removing ?? '' }) }}</template>
    <div class="dlg-body">
      <p class="muted" style="font-size: 13px; margin: 0">
        {{ t('publicTcp.makeInternalBody') }}
      </p>
      <div class="dlg-acts">
        <UiButton variant="secondary" @click="removing = null">{{ t('common.cancel') }}</UiButton>
        <UiButton
          variant="primary"
          style="background: var(--err)"
          :disabled="action.pending.value"
          @click="unexpose"
          >{{ t('publicTcp.makeInternal') }}</UiButton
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
