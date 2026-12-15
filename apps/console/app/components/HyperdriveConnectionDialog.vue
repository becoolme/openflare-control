<script setup lang="ts">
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
function requestClose() {
  if (action.pending.value) return
  if (dirty.value) {
    confirmDiscard.value = true
    return
  }
  emit('close')
}
const sslmodeOptions = SSLMODE_OPTIONS
/** Fill the fields from a pasted connection URL, then clear the paste box so
 *  the password does not linger in a plain-text input. */
function fillFromUrl() {
  pasteProblem.value = null
  const raw = pasteUrl.value.trim()
  if (!raw) return
  const encoding = userinfoEncodingProblem(raw)
  if (encoding) {
    pasteProblem.value = `${encoding}.`
    return
  }
  const parsed = parseHyperdriveOrigin(raw)
  const parts = parsed && summarizeHyperdriveOrigin(parsed.origin)
  if (!parsed || !parts) {
    pasteProblem.value = 'Not a postgres URL, like postgres://user:pass@host:5432/dbname.'
    return
  }
  if (parsed.paramIssues.length > 0) {
    pasteProblem.value = `Connection parameters: ${parsed.paramIssues.join('; ')}.`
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
    error.value = 'Host and database are required.'
    return
  }
  const portNum = Number(port.value.trim())
  if (
    port.value.trim() &&
    (!/^\d{1,5}$/.test(port.value.trim()) || portNum < 1 || portNum > 65535)
  ) {
    error.value = 'Port must be a number from 1 to 65535.'
    return
  }
  if (!user.value.trim() || !password.value) {
    error.value =
      'Enter the username and password — stored credentials are never shown, so they are always re-entered.'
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
    { success: 'Connection updated' }
  )
  if (saved) emit('saved')
  else error.value = action.error.value ?? 'Update failed'
}
</script>

<template>
  <Teleport to="body">
    <UiDialog :open="true" width="480px" @close="requestClose">
      <template #title>Edit connection · {{ hyperdrive.name }}</template>
      <form class="dlg-body" @submit.prevent="submit">
        <label
          >Paste a connection URL (optional)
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
            >Host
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
            >Port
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
            >Database
            <input
              v-model="database"
              class="inp mono"
              placeholder="dbname"
              autocomplete="off"
              spellcheck="false"
              required
          /></label>
          <label class="dlg-field"
            >SSL mode
            <select v-model="sslmode" class="inp">
              <option value="">(not set)</option>
              <option v-for="m in sslmodeOptions" :key="m" :value="m">{{ m }}</option>
            </select></label
          >
        </div>
        <div class="dlg-row">
          <label class="dlg-field"
            >Username
            <input
              v-model="user"
              class="inp"
              autocomplete="off"
              spellcheck="false"
              maxlength="128"
              required
          /></label>
          <label class="dlg-field"
            >Password
            <span style="display: flex; gap: 6px; align-items: center">
              <input
                v-model="password"
                class="inp"
                :type="showPassword ? 'text' : 'password'"
                aria-label="Password"
                maxlength="1024"
                autocomplete="new-password"
                required
                style="flex: 1; min-width: 0"
              />
              <UiButton
                size="sm"
                variant="secondary"
                type="button"
                :aria-label="showPassword ? 'Hide password' : 'Show password'"
                @click="showPassword = !showPassword"
                >{{ showPassword ? 'Hide' : 'Show' }}</UiButton
              >
            </span></label
          >
        </div>
        <p v-if="sslrootcertRaw" class="dlg-hint" style="margin: 0">
          CA certificate: configured — kept on save.
          <a class="lnk" href="#" @click.prevent="sslrootcertRaw = null">Remove</a>
        </p>
        <p class="dlg-hint"
          >Replaces the host, port, database and credentials. The password is stored encrypted and
          never shown again; bound Workers switch over on the next render.</p
        >
        <p v-if="error" style="color: var(--err); font-size: 12.5px; margin: 0">{{ error }}</p>
        <div
          v-if="confirmDiscard"
          role="alertdialog"
          aria-label="Confirm discard connection details"
          style="font-size: 12.5px"
        >
          Discard entered connection details? The username and password must be entered again.
          <UiButton
            size="sm"
            variant="secondary"
            class="danger"
            type="button"
            :disabled="action.pending.value"
            @click="emit('close')"
            >Discard</UiButton
          >
          <UiButton
            size="sm"
            variant="secondary"
            type="button"
            :disabled="action.pending.value"
            @click="confirmDiscard = false"
            >Keep editing</UiButton
          >
        </div>
        <div class="dlg-acts">
          <UiButton
            variant="secondary"
            type="button"
            :disabled="action.pending.value"
            @click="requestClose"
            >Cancel</UiButton
          >
          <UiButton variant="primary" type="submit" :disabled="action.pending.value"
            >Save connection</UiButton
          >
        </div>
      </form>
    </UiDialog>
  </Teleport>
</template>
