<script setup lang="ts">
import { nextTick } from 'vue'

/** Edit a Hyperdrive config's connection. Host, port, database and sslmode
 *  start from the current origin; the credentials are write-only in the plane,
 *  so username and password are always entered fresh (the password in a
 *  masked field). A pinned CA certificate is kept unless the user drops it.
 *  A full connection URL can be pasted to fill every field at once. */
import { useI18n } from '~/composables/useI18n'
import { useDirtyGuard } from '~/composables/useDirtyGuard'
import type { HyperdriveParamIssue } from '~/utils/hyperdriveOrigin'

const { t } = useI18n()
const props = defineProps<{
  cell: string
  hyperdrive: { hyperdrive_id: string; name: string; origin?: string }
}>()
const emit = defineEmits<{ close: []; saved: [] }>()
const action = useAction()

const current = summarizeHyperdriveOrigin(props.hyperdrive.origin ?? '')
const scheme = ref(current?.scheme ?? 'postgres')
const host = ref(current?.host ?? '')
const port = ref(current?.port ?? '')
const database = ref(current?.database ?? '')
const sslmode = ref(current?.sslmode ?? '')
const user = ref('')
const password = ref('')
const showPassword = ref(false)
/** Raw sslrootcert to send — the current one, one from a pasted URL, or none. */
const sslrootcertRaw = ref<string | null>(current?.sslrootcertRaw ?? null)
const error = ref<string | null>(null)
const pasteUrl = ref('')
const pasteProblem = ref<string | null>(null)

/** Snapshot of every field at open time; credentials start empty because the
 *  plane never returns them, so entering any counts as unsaved work. */
const initial = {
  scheme: current?.scheme ?? 'postgres',
  host: current?.host ?? '',
  port: current?.port ?? '',
  database: current?.database ?? '',
  sslmode: current?.sslmode ?? '',
  sslrootcertRaw: current?.sslrootcertRaw ?? null,
}
const confirmDiscard = ref(false)
const dirty = computed(
  () =>
    scheme.value !== initial.scheme ||
    host.value !== initial.host ||
    port.value !== initial.port ||
    database.value !== initial.database ||
    sslmode.value !== initial.sslmode ||
    sslrootcertRaw.value !== initial.sslrootcertRaw ||
    user.value !== '' ||
    password.value !== '' ||
    pasteUrl.value !== ''
)
useDirtyGuard(dirty)
function requestClose() {
  if (action.pending.value) return
  if (dirty.value) {
    confirmDiscard.value = true
    return
  }
  emit('close')
}
const sslmodeOptions = SSLMODE_OPTIONS
function paramIssueText(issue: HyperdriveParamIssue) {
  if (issue.kind === 'unsupportedParam')
    return t('hyperdriveConnection.paramIssue.unsupported', { key: issue.key })
  if (issue.kind === 'duplicateParam')
    return t('hyperdriveConnection.paramIssue.duplicate', { key: issue.key })
  if (issue.kind === 'invalidSslmode')
    return t('hyperdriveConnection.paramIssue.invalidSslmode', { value: issue.value })
  return t('hyperdriveConnection.paramIssue.invalidSslrootcert')
}
/** Fill the fields from a pasted connection URL, then clear the paste box so
 *  the password does not linger in a plain-text input. */
function fillFromUrl() {
  pasteProblem.value = null
  const raw = pasteUrl.value.trim()
  if (!raw) return
  const encoding = userinfoEncodingProblemDetails(raw)
  if (encoding) {
    pasteProblem.value = t('hyperdriveConnection.error.userinfoEncoding', {
      chars: encoding.characters.join(' '),
      fixes: encoding.fixes,
    })
    return
  }
  const parsed = parseHyperdriveOrigin(raw)
  const parts = parsed && summarizeHyperdriveOrigin(parsed.origin)
  if (!parsed || !parts) {
    pasteProblem.value = t('hyperdrive.connection.error.notPostgresUrl')
    return
  }
  if (parsed.paramIssues.length > 0) {
    pasteProblem.value = t('hyperdrive.error.connectionParameters', {
      issues: parsed.paramIssueDetails.map(paramIssueText).join('; '),
    })
    return
  }
  scheme.value = parts.scheme
  host.value = parts.host
  port.value = parts.port
  database.value = parts.database
  sslmode.value = parts.sslmode ?? ''
  sslrootcertRaw.value = parts.sslrootcertRaw
  if (parsed.user) user.value = parsed.user
  if (parsed.password) password.value = parsed.password
  pasteUrl.value = ''
}
/** Read the pasted text from the clipboard event (the model has not been
 *  updated yet when the paste event fires) and fill the fields at once. */
function onPaste(e: ClipboardEvent) {
  const text = e.clipboardData?.getData('text')
  if (!text) return
  e.preventDefault()
  pasteUrl.value = text
  fillFromUrl()
}

type ConnectionField = 'host' | 'database' | 'port' | 'user' | 'password'
const submitAttempted = ref(false)
const touched = reactive<Record<ConnectionField, boolean>>({
  host: false,
  database: false,
  port: false,
  user: false,
  password: false,
})
const fieldErrors = computed<Record<ConnectionField, string>>(() => {
  const portText = port.value.trim()
  const portNum = Number(portText)
  return {
    host: host.value.trim() ? '' : t('hyperdrive.connection.error.hostRequired'),
    database: database.value.trim() ? '' : t('hyperdrive.connection.error.databaseRequired'),
    port:
      portText && (!/^\d{1,5}$/.test(portText) || portNum < 1 || portNum > 65535)
        ? t('hyperdrive.connection.error.portRange')
        : '',
    user: user.value.trim() ? '' : t('hyperdrive.connection.error.userRequired'),
    password: password.value ? '' : t('hyperdrive.connection.error.passwordRequired'),
  }
})
function visibleFieldError(field: ConnectionField): string {
  return submitAttempted.value || touched[field] ? fieldErrors.value[field] : ''
}
const fieldOrder: ConnectionField[] = ['host', 'port', 'database', 'user', 'password']

async function submit() {
  error.value = null
  submitAttempted.value = true
  const firstInvalid = fieldOrder.find((field) => fieldErrors.value[field])
  if (firstInvalid) {
    await nextTick()
    document.getElementById(`hyperdrive-${firstInvalid}`)?.focus()
    return
  }
  const origin = buildHyperdriveOrigin({
    scheme: scheme.value,
    host: host.value,
    port: port.value,
    database: database.value,
    sslmode: sslmode.value || null,
    sslrootcertRaw: sslrootcertRaw.value,
  })
  let saved = false
  await action.run(
    async () => {
      await apiUpdateHyperdriveConnection(props.cell, props.hyperdrive.hyperdrive_id, {
        origin,
        user: user.value.trim(),
        password: password.value,
      })
      saved = true
    },
    { success: t('hyperdrive.connection.updated') }
  )
  if (saved) emit('saved')
  else error.value = action.error.value ?? t('hyperdrive.detail.updateFailed')
}
</script>

<template>
  <Teleport to="body">
    <UiDialog :open="true" width="480px" @close="requestClose">
      <template #title>{{ t('hyperdrive.connection.title', { name: hyperdrive.name }) }}</template>
      <form class="dlg-body" novalidate @submit.prevent="submit">
        <label
          >{{ t('hyperdrive.connection.pasteLabel') }}
          <input
            v-model="pasteUrl"
            class="inp mono"
            type="password"
            placeholder="postgres://user:pass@host:5432/dbname"
            autocomplete="off"
            spellcheck="false"
            maxlength="16384"
            @paste="onPaste"
            @change="fillFromUrl"
        /></label>
        <p
          v-if="pasteProblem"
          role="alert"
          style="color: var(--warn); font-size: 12.5px; margin: 0"
        >
          {{ pasteProblem }}
        </p>
        <div class="dlg-row">
          <label class="dlg-field" style="flex: 2"
            >{{ t('hyperdrive.detail.host') }}
            <input
              id="hyperdrive-host"
              v-model="host"
              class="inp mono"
              placeholder="db.example.com"
              autocomplete="off"
              spellcheck="false"
              required
              autofocus
              :aria-invalid="!!visibleFieldError('host')"
              :aria-describedby="visibleFieldError('host') ? 'hyperdrive-host-error' : undefined"
              @blur="touched.host = true"
            />
            <span
              v-if="visibleFieldError('host')"
              id="hyperdrive-host-error"
              class="hd-error"
              role="alert"
              >{{ visibleFieldError('host') }}</span
            ></label
          >
          <label class="dlg-field" style="flex: 1"
            >{{ t('hyperdrive.detail.port') }}
            <input
              id="hyperdrive-port"
              v-model="port"
              class="inp mono"
              placeholder="5432"
              maxlength="5"
              inputmode="numeric"
              autocomplete="off"
              :aria-invalid="!!visibleFieldError('port')"
              :aria-describedby="visibleFieldError('port') ? 'hyperdrive-port-error' : undefined"
              @blur="touched.port = true"
            />
            <span
              v-if="visibleFieldError('port')"
              id="hyperdrive-port-error"
              class="hd-error"
              role="alert"
              >{{ visibleFieldError('port') }}</span
            ></label
          >
        </div>
        <div class="dlg-row">
          <label class="dlg-field"
            >{{ t('hyperdrive.detail.database') }}
            <input
              id="hyperdrive-database"
              v-model="database"
              class="inp mono"
              placeholder="dbname"
              autocomplete="off"
              spellcheck="false"
              required
              :aria-invalid="!!visibleFieldError('database')"
              :aria-describedby="
                visibleFieldError('database') ? 'hyperdrive-database-error' : undefined
              "
              @blur="touched.database = true"
            />
            <span
              v-if="visibleFieldError('database')"
              id="hyperdrive-database-error"
              class="hd-error"
              role="alert"
              >{{ visibleFieldError('database') }}</span
            ></label
          >
          <label class="dlg-field"
            >{{ t('hyperdrive.detail.sslMode') }}
            <select v-model="sslmode" class="inp">
              <option value="">{{ t('hyperdrive.connection.notSet') }}</option>
              <option v-for="m in sslmodeOptions" :key="m" :value="m">{{ m }}</option>
            </select></label
          >
        </div>
        <div class="dlg-row">
          <label class="dlg-field"
            >{{ t('hyperdrive.username') }}
            <input
              id="hyperdrive-user"
              v-model="user"
              class="inp"
              autocomplete="off"
              spellcheck="false"
              maxlength="128"
              required
              :aria-invalid="!!visibleFieldError('user')"
              :aria-describedby="visibleFieldError('user') ? 'hyperdrive-user-error' : undefined"
              @blur="touched.user = true"
            />
            <span
              v-if="visibleFieldError('user')"
              id="hyperdrive-user-error"
              class="hd-error"
              role="alert"
              >{{ visibleFieldError('user') }}</span
            ></label
          >
          <label class="dlg-field"
            >{{ t('hyperdrive.password') }}
            <span style="display: flex; gap: 6px; align-items: center">
              <input
                id="hyperdrive-password"
                v-model="password"
                class="inp"
                :type="showPassword ? 'text' : 'password'"
                :aria-label="t('hyperdrive.password')"
                maxlength="1024"
                autocomplete="new-password"
                required
                style="flex: 1; min-width: 0"
                :aria-invalid="!!visibleFieldError('password')"
                :aria-describedby="
                  visibleFieldError('password') ? 'hyperdrive-password-error' : undefined
                "
                @blur="touched.password = true"
              />
              <UiButton
                size="sm"
                variant="secondary"
                type="button"
                :aria-label="
                  showPassword ? t('hyperdrive.hidePassword') : t('hyperdrive.showPassword')
                "
                @click="showPassword = !showPassword"
                >{{ showPassword ? t('hyperdrive.hide') : t('hyperdrive.show') }}</UiButton
              >
            </span>
            <span
              v-if="visibleFieldError('password')"
              id="hyperdrive-password-error"
              class="hd-error"
              role="alert"
              >{{ visibleFieldError('password') }}</span
            ></label
          >
        </div>
        <p v-if="sslrootcertRaw" class="dlg-hint" style="margin: 0">
          {{ t('hyperdrive.connection.caHint') }}
          <a class="lnk" href="#" @click.prevent="sslrootcertRaw = null">{{
            t('hyperdrive.connection.remove')
          }}</a>
        </p>
        <p class="dlg-hint">{{ t('hyperdrive.connection.hint') }}</p>
        <p v-if="error" role="alert" style="color: var(--err); font-size: 12.5px; margin: 0">
          {{ error }}
        </p>
        <div
          v-if="confirmDiscard"
          role="alertdialog"
          :aria-label="t('hyperdrive.connection.discardAria')"
          style="font-size: 12.5px"
        >
          {{ t('hyperdrive.connection.discardPrompt') }}
          <UiButton
            size="sm"
            variant="secondary"
            class="danger"
            type="button"
            :disabled="action.pending.value"
            @click="emit('close')"
            >{{ t('hyperdrive.connection.discard') }}</UiButton
          >
          <UiButton
            size="sm"
            variant="secondary"
            type="button"
            :disabled="action.pending.value"
            @click="confirmDiscard = false"
            >{{ t('hyperdrive.connection.keepEditing') }}</UiButton
          >
        </div>
        <div class="dlg-acts">
          <UiButton
            variant="secondary"
            type="button"
            :disabled="action.pending.value"
            @click="requestClose"
            >{{ t('common.cancel') }}</UiButton
          >
          <UiButton variant="primary" type="submit" :disabled="action.pending.value">{{
            t('hyperdrive.connection.save')
          }}</UiButton>
        </div>
      </form>
    </UiDialog>
  </Teleport>
</template>
<style scoped>
.hd-error {
  color: var(--err);
  font-size: 12px;
}
</style>
