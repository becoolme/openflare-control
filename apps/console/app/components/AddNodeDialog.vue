<script setup lang="ts">
/**
 * Add-a-cell wizard for the Cells page. It runs the same four admin calls as
 * scripts/enroll-node.sh (register, set endpoints, mint the pull token, read
 * the signing key) and renders the node installer command with the one-time
 * token, then watches the cell list until the new node's first poll arrives.
 *
 * Minting is also rotation, so the wizard refuses a cell id that already
 * exists unless this dialog registered it itself (a retry after a partial
 * failure). A minted token is kept for the dialog's lifetime and never
 * re-minted on retry.
 */
import { useCopy } from '~/composables/useCopy'
import { useI18n } from '~/composables/useI18n'
import { useVisiblePolling } from '~/composables/useVisiblePolling'
import type { CellInfo } from '~/composables/cellApiTypes'
import { validateCellEndpointLines, type CellEndpointValidationError } from '~/utils/cellEndpoints'

const props = defineProps<{ open: boolean }>()
const emit = defineEmits<{ close: []; changed: [] }>()

const { t } = useI18n()
const { copy } = useCopy()

const CELL_ID = /^[a-z0-9][a-z0-9-]{0,62}$/
const CIDR = /^(?:(?:\d{1,3}\.){3}\d{1,3}\/\d{1,2}|[0-9a-fA-F:]+:[0-9a-fA-F:]*\/\d{1,3})$/
const POLL_MS = 5000

type Step = 'form' | 'install'
type Phase = 'create' | 'endpoint' | 'token' | 'info'

const step = ref<Step>('form')
const cellId = ref('')
const endpointText = ref('')
const planeUrl = ref('')
const trustedCidr = ref('')
const privateCa = ref(false)
const submitting = ref(false)
const formError = ref<{ phase: Phase; error: unknown } | null>(null)
const fieldErrors = reactive<Record<'cellId' | 'endpoints' | 'planeUrl' | 'trustedCidr', string>>({
  cellId: '',
  endpoints: '',
  planeUrl: '',
  trustedCidr: '',
})

/* Kept across retries inside one dialog session. */
const registered = ref<Set<string>>(new Set())
const minted = ref<{ cellId: string; token: string } | null>(null)
const enrollment = ref<{ signingKeyId: string; signingPublicKey: string } | null>(null)

const copied = ref(false)
const confirmClose = ref(false)
const connectedAt = ref<string | null>(null)

function reset() {
  step.value = 'form'
  cellId.value = ''
  endpointText.value = ''
  planeUrl.value = ''
  trustedCidr.value = ''
  privateCa.value = false
  formError.value = null
  for (const key of Object.keys(fieldErrors) as (keyof typeof fieldErrors)[]) fieldErrors[key] = ''
  registered.value = new Set()
  minted.value = null
  enrollment.value = null
  copied.value = false
  confirmClose.value = false
  connectedAt.value = null
}

watch(
  () => props.open,
  (open) => {
    if (open) reset()
  }
)

function endpointLines() {
  return endpointText.value
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
}

function endpointMessage(error: CellEndpointValidationError) {
  if (error.kind === 'tooMany') return t('cellsPage.endpointsTooMany', { count: error.count })
  if (error.kind === 'duplicate') return t('cellsPage.endpointsDuplicate', { line: error.line })
  return t('cellsPage.endpointsInvalidLine', { line: error.line })
}

function validPlaneUrl(raw: string) {
  if (/[\s'"\\`$]/.test(raw)) return false
  try {
    const url = new URL(raw)
    return url.protocol === 'https:' && !!url.hostname && !url.username && !url.password
  } catch {
    return false
  }
}

function validate() {
  const id = cellId.value.trim()
  fieldErrors.cellId = CELL_ID.test(id) ? '' : t('addNode.error.cellId')
  const lines = endpointLines()
  const endpointError = validateCellEndpointLines(endpointText.value.split('\n'))
  fieldErrors.endpoints = endpointError
    ? endpointMessage(endpointError)
    : lines.length === 0
      ? t('addNode.error.endpointsRequired')
      : ''
  fieldErrors.planeUrl = validPlaneUrl(planeUrl.value.trim()) ? '' : t('addNode.error.planeUrl')
  fieldErrors.trustedCidr = CIDR.test(trustedCidr.value.trim())
    ? ''
    : t('addNode.error.trustedCidr')
  return !Object.values(fieldErrors).some(Boolean)
}

async function submit() {
  if (submitting.value) return
  formError.value = null
  if (!validate()) return
  const id = cellId.value.trim()
  submitting.value = true
  let phase: Phase = 'create'
  try {
    if (!registered.value.has(id)) {
      // Minting rotates an existing cell's credential and would cut off a
      // node that is already installed, so an existing id is refused here.
      const list = await consoleApi<{ cells: CellInfo[] }>('/api/v1/cells')
      if (list.cells.some((cell) => cell.cellId === id)) {
        fieldErrors.cellId = t('addNode.error.exists', { cell: id })
        return
      }
      await consoleApi('/api/v1/cells', { method: 'POST', body: JSON.stringify({ cellId: id }) })
      registered.value = new Set([...registered.value, id])
      emit('changed')
    }
    phase = 'endpoint'
    await consoleApi(`/api/v1/cells/${encodeURIComponent(id)}/endpoint`, {
      method: 'PUT',
      body: JSON.stringify({ endpoints: endpointLines() }),
    })
    if (minted.value?.cellId !== id) {
      phase = 'token'
      const res = await consoleApi<{ cellId: string; token: string }>(
        `/api/v1/cells/${encodeURIComponent(id)}/token`,
        { method: 'POST' }
      )
      minted.value = { cellId: id, token: res.token }
    }
    phase = 'info'
    enrollment.value = await consoleApi<{ signingKeyId: string; signingPublicKey: string }>(
      '/api/v1/enrollment-info'
    )
    step.value = 'install'
    emit('changed')
  } catch (error) {
    formError.value = { phase, error }
  } finally {
    submitting.value = false
  }
}

function shq(value: string) {
  return `'${value.replace(/'/g, `'\\''`)}'`
}

/** The interface the installer should bind: the host of the first endpoint
 *  when it is an IP literal; for a DNS name the installer detects it from
 *  the route to the trusted CIDR. */
const bindAddress = computed(() => {
  const first = endpointLines()[0] ?? ''
  const bracketed = /^\[([^\]]+)\]:\d+$/.exec(first)
  if (bracketed) return bracketed[1]!
  const host = first.slice(0, first.lastIndexOf(':'))
  return /^(\d{1,3}\.){3}\d{1,3}$/.test(host) ? host : null
})

const installCommand = computed(() => {
  if (!minted.value || !enrollment.value) return ''
  const lines = [
    `export OF_CELL_ID=${shq(minted.value.cellId)}`,
    `export OF_CELL_TOKEN=${shq(minted.value.token)}`,
    `export OF_SIGNING_KEY_ID=${shq(enrollment.value.signingKeyId)}`,
    `export OF_SIGNING_PUBLIC_KEY=${shq(enrollment.value.signingPublicKey)}`,
    '',
    'sudo -E bash ./scripts/install-node.sh \\',
    `  --plane-url ${shq(planeUrl.value.trim())} \\`,
  ]
  const tail = [`  --trusted-cidr ${shq(trustedCidr.value.trim())}`]
  if (bindAddress.value) tail.push(`  --bind ${shq(bindAddress.value)}`)
  if (privateCa.value) tail.push(`  --plane-ca ./plane-ca.pem`)
  return [...lines, tail.join(' \\\n')].join('\n')
})

async function copyCommand() {
  if (await copy(installCommand.value, { success: t('addNode.copied') })) {
    copied.value = true
    confirmClose.value = false
  }
}

/* Wait for the new node's first desired-state poll while step 2 is open. */
const waiting = computed(
  () => props.open && step.value === 'install' && !!minted.value && !connectedAt.value
)
useVisiblePolling(
  async () => {
    const id = minted.value?.cellId
    if (!id) return
    try {
      const list = await consoleApi<{ cells: CellInfo[] }>('/api/v1/cells')
      const cell = list.cells.find((c) => c.cellId === id)
      if (cell?.lastPollAt && !connectedAt.value) {
        connectedAt.value = cell.lastPollAt
        emit('changed')
      }
    } catch {
      // A transient list failure keeps the watch running; the page shows its own error.
    }
  },
  POLL_MS,
  waiting
)

function requestClose() {
  if (submitting.value) return
  if (step.value === 'install' && !copied.value && !connectedAt.value && !confirmClose.value) {
    confirmClose.value = true
    return
  }
  emit('close')
}
</script>

<template>
  <UiDialog
    :open="open"
    width="620px"
    :static="submitting || step === 'install'"
    @close="requestClose"
  >
    <div class="dlg-h">{{ t('addNode.title') }}</div>

    <form v-if="step === 'form'" class="dlg-body" novalidate @submit.prevent="submit">
      <p class="dlg-hint">{{ t('addNode.intro') }}</p>
      <UiField
        :label="t('addNode.cellId')"
        :hint="t('addNode.cellIdHint')"
        :error="fieldErrors.cellId"
        required
      >
        <input
          v-model.trim="cellId"
          class="inp mono"
          placeholder="node-east"
          autocomplete="off"
          spellcheck="false"
          maxlength="63"
          data-test="add-node-id"
          autofocus
        />
      </UiField>
      <UiField
        :label="t('cellsPage.edgeEndpoints')"
        :hint="t('addNode.endpointsHint')"
        :error="fieldErrors.endpoints"
        required
      >
        <textarea
          v-model="endpointText"
          rows="2"
          class="inp mono"
          placeholder="10.8.0.12:8080"
          spellcheck="false"
          data-test="add-node-endpoints"
        />
      </UiField>
      <UiField
        :label="t('addNode.planeUrl')"
        :hint="t('addNode.planeUrlHint')"
        :error="fieldErrors.planeUrl"
        required
      >
        <input
          v-model.trim="planeUrl"
          class="inp mono"
          placeholder="https://api.example.com"
          autocomplete="off"
          spellcheck="false"
          data-test="add-node-plane-url"
        />
      </UiField>
      <UiField
        :label="t('addNode.trustedCidr')"
        :hint="t('addNode.trustedCidrHint')"
        :error="fieldErrors.trustedCidr"
        required
      >
        <input
          v-model.trim="trustedCidr"
          class="inp mono"
          placeholder="203.0.113.10/32"
          autocomplete="off"
          spellcheck="false"
          data-test="add-node-cidr"
        />
      </UiField>
      <label class="an-check"
        ><input v-model="privateCa" type="checkbox" data-test="add-node-private-ca" />
        {{ t('addNode.privateCa') }}</label
      >
      <UiBanner tone="info" icon="info">{{ t('addNode.networkNote') }}</UiBanner>
      <UiErrorInline
        v-if="formError"
        :error="formError.error"
        :title="t(`addNode.failed.${formError.phase}`)"
      />
      <UiDialogActions>
        <UiButton variant="secondary" type="button" :disabled="submitting" @click="requestClose">{{
          t('common.cancel')
        }}</UiButton>
        <UiButton
          variant="primary"
          type="submit"
          :loading="submitting"
          data-test="add-node-submit"
          >{{ submitting ? t('addNode.working') : t('addNode.submit') }}</UiButton
        >
      </UiDialogActions>
    </form>

    <div v-else class="dlg-body" data-test="add-node-install">
      <UiBanner tone="warn" icon="key">{{ t('addNode.tokenOnce') }}</UiBanner>
      <p class="dlg-hint">{{ t('addNode.runOnServer') }}</p>
      <pre class="code an-cmd" data-test="add-node-command">{{ installCommand }}</pre>
      <div class="an-row">
        <UiButton size="sm" data-test="add-node-copy" @click="copyCommand"
          ><UiIcon name="copy" :size="12" />{{
            copied ? t('addNode.copiedLabel') : t('addNode.copy')
          }}</UiButton
        >
        <span v-if="privateCa" class="muted an-small">{{
          t('addNode.privateCaNote', { file: 'plane-ca.pem' })
        }}</span>
      </div>

      <div class="an-status" role="status" data-test="add-node-status">
        <span v-if="connectedAt" class="st ok"
          ><i></i>{{ t('addNode.connected', { cell: minted?.cellId ?? '' }) }}</span
        >
        <span v-else class="st warn"><i></i>{{ t('addNode.waiting') }}</span>
      </div>

      <details class="an-help">
        <summary class="muted">{{ t('addNode.troubleTitle') }}</summary>
        <ul>
          <li>{{ t('addNode.trouble.planeUrl') }}</li>
          <li>{{ t('addNode.trouble.cidr') }}</li>
          <li>{{ t('addNode.trouble.rerun') }}</li>
        </ul>
      </details>

      <div
        v-if="confirmClose"
        role="alertdialog"
        :aria-label="t('addNode.confirmCloseAria')"
        class="an-small"
      >
        {{ t('addNode.confirmClose') }}
      </div>
      <UiDialogActions>
        <UiButton
          :variant="confirmClose ? 'danger' : 'primary'"
          data-test="add-node-done"
          @click="requestClose"
          >{{ confirmClose ? t('addNode.closeAnyway') : t('addNode.done') }}</UiButton
        >
      </UiDialogActions>
    </div>
  </UiDialog>
</template>

<style scoped>
.an-check {
  display: flex;
  align-items: center;
  gap: 8px;
  font-size: 13px;
}
.an-cmd {
  margin: 0;
  max-height: 260px;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  font-size: 12px;
  line-height: 1.6;
}
.an-row {
  display: flex;
  align-items: center;
  gap: 10px;
  flex-wrap: wrap;
}
.an-small {
  font-size: 12.5px;
}
.an-status {
  font-size: 13px;
}
.an-help {
  font-size: 12.5px;
}
.an-help ul {
  margin: 6px 0 0;
  padding-left: 18px;
  display: flex;
  flex-direction: column;
  gap: 4px;
}
</style>
