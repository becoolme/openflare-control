<script setup lang="ts">
/**
 * TCP tab (feature `tcpIngress`): public TCP ports that hand each accepted
 * connection to the Worker's `connect(socket)` handler. A port is unique per
 * cell and must sit inside the range the cell reports. Only listed source
 * CIDRs are admitted; no TLS is terminated at the edge.
 */
import { paramText } from '~/utils/routeParam'
import { cidrError, opensToInternet, splitCidrs } from '~/utils/standaloneContainers'
import { useDirtyGuard } from '~/composables/useDirtyGuard'
import { useI18n } from '~/composables/useI18n'
import { OPERATOR_DOCS } from '~/utils/operatorDocs'

definePageMeta({
  nav: 'Workers',
  crumbs: (r) => [
    { label: 'workers', to: '/workers' },
    {
      label: paramText(r.params.name),
      dynamic: true,
      to: `/workers/${encodeURIComponent(String(r.params.name))}?team=${encodeURIComponent(String(r.query.team ?? ''))}`,
    },
    { label: 'tcp' },
  ],
})

interface TcpRoute {
  port: number
  hostname: string | null
  allowCidrs: string[]
  protocol: 'tcp'
  createdAt: string
}
interface TcpRouteList {
  routes: TcpRoute[]
  portRange: [number, number] | null
  maxRoutes: number
}

const { t } = useI18n()
const route = useRoute()
const name = computed(() => String((route.params as { name?: string }).name))
const { detail, pending: detailPending, refresh: refreshDetail } = useWorkerDetail(name)
const { activeCell } = useCellSelection()
const { copy } = useCopy()
const action = useAction()

const worker = computed(() => detail.value?.worker ?? null)
const basePath = computed(() =>
  worker.value
    ? `/api/v1/cells/${encodeURIComponent(activeCell.value)}/teams/${encodeURIComponent(worker.value.teamId)}/workers/${encodeURIComponent(worker.value.name)}/tcp-routes`
    : ''
)
const list = ref<TcpRouteList | null>(null)
const loadError = ref<string | null>(null)
const loading = ref(false)
async function load() {
  const path = basePath.value
  if (!path) return
  loading.value = true
  loadError.value = null
  try {
    const answer = await consoleApi<TcpRouteList>(path)
    if (path === basePath.value) list.value = answer
  } catch (error) {
    if (path === basePath.value) loadError.value = (error as Error).message
  } finally {
    loading.value = false
  }
}
onMounted(() => void refreshDetail())
watch(basePath, () => void load(), { immediate: true })

const routes = computed(() => list.value?.routes ?? [])
const portRange = computed(() => list.value?.portRange ?? null)
const atLimit = computed(() => !!list.value && routes.value.length >= list.value.maxRoutes)

interface Editing {
  existing: number | null
  port: string
  hostname: string
  cidrs: string
  initialCidrs: string
  initialHostname: string
  confirm: boolean
}
const editing = ref<Editing | null>(null)
const editingDirty = computed(() => {
  const e = editing.value
  return (
    e !== null &&
    (e.cidrs !== e.initialCidrs || e.hostname !== e.initialHostname || e.port !== '' || e.confirm)
  )
})
useDirtyGuard(editingDirty)
const parsed = computed(() => (editing.value ? splitCidrs(editing.value.cidrs) : []))
const cidrErrors = computed(() =>
  parsed.value.map((cidr) => cidrError(cidr, t)).filter((e): e is string => e !== null)
)
const wide = computed(() => opensToInternet(parsed.value))
const portError = computed(() => {
  const e = editing.value
  if (!e || e.existing !== null || e.port.trim() === '') return null
  const port = Number(e.port)
  const range = portRange.value
  if (!Number.isInteger(port) || (range && (port < range[0] || port > range[1]))) {
    return range
      ? t('worker.tcp.portOutOfRange', { from: range[0], to: range[1] })
      : t('worker.tcp.portInvalid')
  }
  return null
})
const canSave = computed(
  () =>
    !!editing.value &&
    parsed.value.length > 0 &&
    parsed.value.length <= 32 &&
    !cidrErrors.value.length &&
    !portError.value &&
    (!wide.value || editing.value.confirm)
)
function openCreate() {
  editing.value = {
    existing: null,
    port: '',
    hostname: '',
    cidrs: '',
    initialCidrs: '',
    initialHostname: '',
    confirm: false,
  }
}
function openEdit(r: TcpRoute) {
  editing.value = {
    existing: r.port,
    port: '',
    hostname: r.hostname ?? '',
    initialHostname: r.hostname ?? '',
    cidrs: r.allowCidrs.join('\n'),
    initialCidrs: r.allowCidrs.join('\n'),
    confirm: false,
  }
}
async function save() {
  const e = editing.value
  if (!e || !canSave.value) return
  const hostname = e.hostname.trim().toLowerCase()
  const body = {
    allowCidrs: parsed.value,
    hostname: hostname === '' ? null : hostname,
    ...(wide.value ? { confirmOpenToInternet: true } : {}),
  }
  const done = await action.run(
    () =>
      e.existing !== null
        ? consoleApi(`${basePath.value}/${e.existing}`, { method: 'PATCH', body })
        : consoleApi(basePath.value, {
            method: 'POST',
            body: { ...body, ...(e.port.trim() !== '' ? { port: Number(e.port) } : {}) },
          }),
    { success: e.existing !== null ? t('worker.tcp.updated') : t('worker.tcp.created') }
  )
  if (done !== undefined) {
    editing.value = null
    await load()
  }
}

const removing = ref<number | null>(null)
async function remove() {
  const port = removing.value
  if (port === null) return
  const done = await action.run(
    () => consoleApi(`${basePath.value}/${port}`, { method: 'DELETE' }),
    { success: t('worker.tcp.deleted', { port }) }
  )
  if (done !== undefined) {
    removing.value = null
    await load()
  }
}
function endpoint(r: TcpRoute): string {
  return `${r.hostname ?? ''}:${r.port}`
}
</script>

<template>
  <UiSkeletonPage v-if="(detailPending && !detail) || (loading && !list)" />
  <div v-else style="display: flex; flex-direction: column; gap: 16px" data-worker-tcp>
    <UiBanner v-if="loadError" tone="err" icon="warn">{{ loadError }}</UiBanner>
    <section class="card" style="padding: 0">
      <div class="ch-h" style="padding: 12px 16px; border-bottom: 1px solid var(--b1)">
        <span class="t">{{ t('worker.tcp.title') }}</span>
        <span v-if="portRange" class="muted" style="font-size: 12px">{{
          t('worker.tcp.subtitle', { from: portRange[0], to: portRange[1] })
        }}</span>
        <UiButton
          variant="primary"
          size="sm"
          data-test="add-tcp-route"
          :disabled="!portRange || atLimit"
          @click="openCreate"
          >{{ t('worker.tcp.add') }}</UiButton
        >
      </div>
      <div v-if="list && !portRange" style="padding: 14px 16px" data-test="tcp-not-offered">
        <OperatorSetup
          :docs="OPERATOR_DOCS.cellCapabilities"
          message-key="worker.tcp.notOffered"
        >
          <p class="muted" style="margin: 0; font-size: 13px">
            {{ t('common.operatorEnableCommand') }}
            <!-- i18n-ignore: CLI command; ux-lint-ignore: operator-hint shown to administrators only, inside OperatorSetup; the command is the fix -->
            <span class="mono">install.sh --reconfigure --tcp-ingress-ports MIN-MAX</span>
          </p>
        </OperatorSetup>
      </div>
      <p v-if="!routes.length && portRange" class="muted" style="padding: 16px; margin: 0; font-size: 13px">
        {{ t('worker.tcp.empty') }}
      </p>
      <table v-else-if="routes.length" class="tbl">
        <tbody>
          <tr v-for="r in routes" :key="r.port" :data-tcp-route="r.port">
            <td class="mono">
              {{ endpoint(r) }}
              <UiButton
                variant="secondary"
                size="sm"
                style="margin-left: 8px"
                @click="copy(endpoint(r))"
                >{{ t('common.copy') }}</UiButton
              >
            </td>
            <td class="sm">
              <UiBadge v-if="opensToInternet(r.allowCidrs)" tone="warn">{{
                t('publicTcp.openToInternet')
              }}</UiBadge>
              <span v-else class="mono dim">{{ r.allowCidrs.join(', ') }}</span>
            </td>
            <td style="text-align: right; white-space: nowrap">
              <UiButton variant="secondary" size="sm" @click="openEdit(r)">{{
                t('common.edit')
              }}</UiButton>
              <UiButton
                variant="secondary"
                size="sm"
                style="margin-left: 6px"
                @click="removing = r.port"
                >{{ t('common.delete') }}</UiButton
              >
            </td>
          </tr>
        </tbody>
      </table>
      <p class="muted" style="font-size: 12px; padding: 0 16px 12px; margin: 8px 0 0">
        {{ t('worker.tcp.hint') }}
      </p>
    </section>
  </div>
  <UiDialog
    :open="!!editing"
    :label="t('worker.tcp.dialogLabel')"
    width="480px"
    @close="editing = null"
  >
    <template #title>{{
      editing?.existing != null
        ? t('worker.tcp.editTitle', { port: editing.existing })
        : t('worker.tcp.addTitle')
    }}</template>
    <div v-if="editing" class="dlg-body">
      <template v-if="editing.existing === null">
        <label class="muted" style="font-size: 12.5px">{{ t('worker.tcp.port') }}</label>
        <input
          v-model="editing.port"
          class="inp mono"
          inputmode="numeric"
          :aria-label="t('worker.tcp.port')"
          :placeholder="t('worker.tcp.portAuto')"
        />
        <p v-if="portError" role="alert" class="nc-errs">{{ portError }}</p>
      </template>
      <label class="muted" style="font-size: 12.5px">{{ t('worker.tcp.hostname') }}</label>
      <input
        v-model="editing.hostname"
        class="inp mono"
        :aria-label="t('worker.tcp.hostname')"
        placeholder="db.example.com"
        spellcheck="false"
      />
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
      <div class="dlg-acts">
        <UiButton variant="secondary" @click="editing = null">{{ t('common.cancel') }}</UiButton>
        <UiButton variant="primary" :disabled="action.pending.value || !canSave" @click="save">{{
          editing.existing !== null ? t('common.save') : t('worker.tcp.add')
        }}</UiButton>
      </div>
    </div>
  </UiDialog>
  <UiDialog
    :open="removing !== null"
    :label="t('worker.tcp.deleteLabel')"
    width="400px"
    alert
    @close="removing = null"
  >
    <template #title>{{ t('worker.tcp.deleteTitle', { port: removing ?? '' }) }}</template>
    <div class="dlg-body">
      <p class="muted" style="font-size: 13px; margin: 0">{{ t('worker.tcp.deleteBody') }}</p>
      <div class="dlg-acts">
        <UiButton variant="secondary" @click="removing = null">{{ t('common.cancel') }}</UiButton>
        <UiButton variant="danger" :disabled="action.pending.value" @click="remove">{{
          t('common.delete')
        }}</UiButton>
      </div>
    </div>
  </UiDialog>
</template>
