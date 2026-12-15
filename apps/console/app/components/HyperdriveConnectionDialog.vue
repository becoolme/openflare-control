<script setup lang="ts">
import { useI18n } from '~/composables/useI18n'
import type { HyperdriveParamIssue } from '~/utils/hyperdriveOrigin'

/** Edit a Hyperdrive config's connection. Host, port, database and sslmode
 *  start from the current origin; the credentials are write-only in the plane,
 *  so username and password are always entered fresh (the password in a
 *  masked field). A pinned CA certificate is kept unless the user drops it.
 *  A full connection URL can be pasted to fill every field at once. */
const props = defineProps<{
  cell: string
  hyperdrive: { hyperdrive_id: string; name: string; origin?: string }
}>()
const emit = defineEmits<{ close: []; saved: [] }>()
const { t } = useI18n()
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

const sslmodeOptions = SSLMODE_OPTIONS
const pasteUrl = ref('')
const pasteProblem = ref<string | null>(null)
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
    pasteProblem.value = t('hyperdriveConnection.error.notPostgresUrl')
    return
  }
  if (parsed.paramIssues.length > 0) {
    pasteProblem.value = t('hyperdriveConnection.error.connectionParameters', {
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

async function submit() {
  error.value = null
  if (!host.value.trim() || !database.value.trim()) {
    error.value = t('hyperdriveConnection.error.hostDatabaseRequired')
    return
  }
  const portNum = Number(port.value.trim())
  if (
    port.value.trim() &&
    (!/^\d{1,5}$/.test(port.value.trim()) || portNum < 1 || portNum > 65535)
  ) {
    error.value = t('hyperdriveConnection.error.portRange')
    return
  }
  if (!user.value.trim() || !password.value) {
    error.value = t('hyperdriveConnection.error.credentialsRequired')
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
    { success: t('hyperdriveConnection.updated') }
  )
  if (saved) emit('saved')
  else error.value = action.error.value ?? t('hyperdriveConnection.updateFailed')
}
</script>

<template>
  <Teleport to="body">
    <UiDialog :open="true" width="480px" @close="emit('close')">
      <template #title>{{ t('hyperdriveConnection.title') }} · {{ hyperdrive.name }}</template>
      <form class="dlg-body" @submit.prevent="submit">
        <label
          >{{ t('hyperdriveConnection.pasteUrl') }}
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
        <p v-if="pasteProblem" style="color: var(--warn); font-size: 12.5px; margin: 0">
          {{ pasteProblem }}
        </p>
        <div class="dlg-row">
          <label class="dlg-field" style="flex: 2"
            >{{ t('hyperdriveConnection.host') }}
            <input
              v-model="host"
              class="inp mono"
              placeholder="db.example.com"
              autocomplete="off"
              spellcheck="false"
              required
              autofocus
          /></label>
          <label class="dlg-field" style="flex: 1"
            >{{ t('hyperdriveConnection.port') }}
            <input
              v-model="port"
              class="inp mono"
              placeholder="5432"
              maxlength="5"
              inputmode="numeric"
              autocomplete="off"
          /></label>
        </div>
        <div class="dlg-row">
          <label class="dlg-field"
            >{{ t('hyperdriveConnection.database') }}
            <input
              v-model="database"
              class="inp mono"
              placeholder="dbname"
              autocomplete="off"
              spellcheck="false"
              required
          /></label>
          <label class="dlg-field"
            >{{ t('hyperdriveConnection.sslMode') }}
            <select v-model="sslmode" class="inp">
              <option value="">{{ t('hyperdriveConnection.notSet') }}</option>
              <option v-for="m in sslmodeOptions" :key="m" :value="m">{{ m }}</option>
            </select></label
          >
        </div>
        <div class="dlg-row">
          <label class="dlg-field"
            >{{ t('hyperdriveConnection.username') }}
            <input
              v-model="user"
              class="inp"
              autocomplete="off"
              spellcheck="false"
              maxlength="128"
              required
          /></label>
          <label class="dlg-field"
            >{{ t('hyperdriveConnection.password') }}
            <span style="display: flex; gap: 6px; align-items: center">
              <input
                v-model="password"
                class="inp"
                :type="showPassword ? 'text' : 'password'"
                :aria-label="t('hyperdriveConnection.password')"
                maxlength="1024"
                autocomplete="new-password"
                required
                style="flex: 1; min-width: 0"
              />
              <UiButton
                size="sm"
                variant="secondary"
                type="button"
                :aria-label="
                  showPassword
                    ? t('hyperdriveConnection.hidePassword')
                    : t('hyperdriveConnection.showPassword')
                "
                @click="showPassword = !showPassword"
                >{{
                  showPassword ? t('hyperdriveConnection.hide') : t('hyperdriveConnection.show')
                }}</UiButton
              >
            </span></label
          >
        </div>
        <p v-if="sslrootcertRaw" class="dlg-hint" style="margin: 0">
          {{ t('hyperdriveConnection.caConfigured') }}
          <a class="lnk" href="#" @click.prevent="sslrootcertRaw = null">{{
            t('jsonEditor.remove')
          }}</a>
        </p>
        <p class="dlg-hint">{{ t('hyperdriveConnection.securityHint') }}</p>
        <p v-if="error" style="color: var(--err); font-size: 12.5px; margin: 0">{{ error }}</p>
        <div class="dlg-acts">
          <UiButton variant="secondary" type="button" @click="emit('close')">{{
            t('common.cancel')
          }}</UiButton>
          <UiButton variant="primary" type="submit" :disabled="action.pending.value">{{
            t('hyperdriveConnection.save')
          }}</UiButton>
        </div>
      </form>
    </UiDialog>
  </Teleport>
</template>
