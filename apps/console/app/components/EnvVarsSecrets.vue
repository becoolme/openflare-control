<script setup lang="ts">
import { formatEnvFile, parseEnvFile } from '~/utils/envFile'
/**
 * Vars + secrets editor shared by Workers and standalone containers. Both
 * expose `PUT/DELETE <path>/vars/:key` and `<path>/secrets/:key` with a
 * `{value}` body answering `{revision}`; containers additionally accept
 * `asFile` on secrets (mounted at /run/secrets/<NAME>).
 */
const props = withDefaults(
  defineProps<{
    path: string
    vars: { key: string; value: string }[]
    secretKeys: string[]
    /** Offer "mount as file" on secrets (standalone containers only). */
    fileSecrets?: boolean
    fileSecretKeys?: string[]
    varsHint?: string
  }>(),
  { fileSecrets: false, fileSecretKeys: () => [], varsHint: 'runtime — per-request env binding' }
)
const emit = defineEmits<{ changed: [] }>()
const { activeCell } = useCellSelection()
const action = useAction()
const toasts = useToasts()
const { copy } = useCopy()

const keyRe = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/
function validKey(key: string) {
  return keyRe.test(key)
}

// The write endpoints already publish the config and return its revision.
const publication = ref<{ cell: string; revision: number | null } | null>(null)
async function writeEnv(
  path: string,
  method: 'PUT' | 'DELETE',
  body?: { value: string; asFile?: boolean }
) {
  const cell = activeCell.value
  const result = await consoleApi<{ revision: number | null }>(path, { method, body })
  if (activeCell.value === cell) publication.value = { cell, revision: result?.revision ?? null }
  return result
}
defineExpose({
  setPublication: (revision: number | null) =>
    (publication.value = { cell: activeCell.value, revision }),
})

/* ---------- vars ---------- */
const newVarKey = ref('')
const newVarValue = ref('')
async function addVar() {
  const key = newVarKey.value.trim()
  if (!validKey(key)) {
    toasts.err('Var keys start with a letter or underscore; letters, digits, underscores.')
    return
  }
  const done = await action.run(
    () =>
      writeEnv(`${props.path}/vars/${encodeURIComponent(key)}`, 'PUT', {
        value: newVarValue.value,
      }),
    { success: `var ${key} saved` }
  )
  if (done !== undefined) {
    newVarKey.value = ''
    newVarValue.value = ''
    emit('changed')
  }
}
async function removeVar(key: string) {
  const done = await action.run(
    () => writeEnv(`${props.path}/vars/${encodeURIComponent(key)}`, 'DELETE'),
    { success: `var ${key} removed` }
  )
  if (done !== undefined) emit('changed')
}

/* ---------- secrets ---------- */
const newSecretKey = ref('')
const newSecretValue = ref('')
const newSecretAsFile = ref(false)
async function addSecret() {
  const key = newSecretKey.value.trim()
  if (!validKey(key)) {
    toasts.err('Secret keys start with a letter or underscore; letters, digits, underscores.')
    return
  }
  if (!newSecretValue.value) {
    toasts.err('Secret value is empty.')
    return
  }
  const body =
    props.fileSecrets && newSecretAsFile.value
      ? { value: newSecretValue.value, asFile: true }
      : { value: newSecretValue.value }
  const done = await action.run(
    () => writeEnv(`${props.path}/secrets/${encodeURIComponent(key)}`, 'PUT', body),
    { success: `secret ${key} saved` }
  )
  if (done !== undefined) {
    newSecretKey.value = ''
    newSecretValue.value = ''
    newSecretAsFile.value = false
    emit('changed')
  }
}
async function removeSecret(key: string) {
  const done = await action.run(
    () => writeEnv(`${props.path}/secrets/${encodeURIComponent(key)}`, 'DELETE'),
    { success: `secret ${key} removed` }
  )
  if (done !== undefined) emit('changed')
}

/* ---------- .env bulk paste ---------- */
const pasteOpen = ref(false)
const pasteText = ref('')
const pasteError = ref<string | null>(null)
const pasteTarget = ref<'vars' | 'secrets'>('vars')

const parsedFile = computed(() => parseEnvFile(pasteText.value))
async function applyPaste() {
  pasteError.value = null
  const { entries, errors } = parsedFile.value
  if (!entries.length || errors.length) return
  const base = props.path
  const kind = pasteTarget.value
  const failed: string[] = []
  for (const entry of entries) {
    const done = await action.run(() =>
      writeEnv(
        `${base}/${kind === 'vars' ? 'vars' : 'secrets'}/${encodeURIComponent(entry.key)}`,
        'PUT',
        { value: entry.value }
      )
    )
    if (done === undefined) failed.push(entry.key)
  }
  if (failed.length) {
    pasteError.value = `Failed: ${failed.join(', ')}`
    pasteText.value = formatEnvFile(entries.filter((entry) => failed.includes(entry.key)))
    emit('changed')
    return
  }
  pasteOpen.value = false
  pasteText.value = ''
  toasts.ok(`${entries.length} ${kind === 'vars' ? 'vars' : 'secrets'} saved`)
  emit('changed')
}

/* ---------- copy as .env ---------- */
async function copyEnv() {
  const text = formatEnvFile(props.vars)
  if (!text) {
    toasts.err('No vars to copy.')
    return
  }
  await copy(text)
}

const inpStyle =
  'padding: 7px 10px; background: var(--s2); border: 1px solid var(--b1); border-radius: 6px; color: inherit; font: inherit; outline: none'
</script>

<template>
  <ConfigPublication v-if="publication" v-bind="publication" />
  <section class="card" style="padding: 0">
    <div
      style="
        padding: 12px 16px;
        border-bottom: 1px solid var(--b1);
        display: flex;
        align-items: center;
        justify-content: space-between;
      "
    >
      <div
        ><span class="sec-t" style="font-size: 14px">Environment variables</span
        ><span class="mono dim" style="font-size: 12px; margin-left: 8px">{{ vars.length }}</span
        ><span class="muted" style="font-size: 12px; margin-left: 8px">{{ varsHint }}</span></div
      >
      <div style="display: flex; gap: 8px">
        <UiButton variant="secondary" size="sm" :disabled="vars.length === 0" @click="copyEnv"
          ><UiIcon name="copy" :size="12" />Copy as .env</UiButton
        >
        <UiButton
          variant="secondary"
          size="sm"
          @click="
            pasteTarget = 'vars'
            pasteText = ''
            pasteError = null
            pasteOpen = true
          "
          ><UiIcon name="upload" :size="12" />Paste .env</UiButton
        >
      </div>
    </div>
    <table class="tbl">
      <tbody>
        <tr v-if="vars.length === 0"
          ><td class="muted" style="padding: 14px 16px">No vars yet.</td></tr
        >
        <tr v-for="v in vars" :key="v.key">
          <td class="mono" style="width: 220px">{{ v.key }}</td>
          <td class="mono sm" style="word-break: break-all">{{ v.value }}</td>
          <td style="text-align: right; width: 80px"
            ><UiButton variant="secondary" size="sm" @click="removeVar(v.key)">Remove</UiButton></td
          >
        </tr>
        <tr>
          <td
            ><input
              v-model="newVarKey"
              placeholder="KEY"
              :style="inpStyle"
              style="width: 100%"
              class="mono"
          /></td>
          <td
            ><input
              v-model="newVarValue"
              placeholder="value"
              :style="inpStyle"
              style="width: 100%"
              class="mono"
              @keydown.enter="addVar"
          /></td>
          <td style="text-align: right"
            ><UiButton variant="primary" size="sm" :disabled="action.pending.value" @click="addVar"
              >Add var</UiButton
            ></td
          >
        </tr>
      </tbody>
    </table>
  </section>

  <slot />

  <section class="card" style="padding: 0">
    <div
      style="
        padding: 12px 16px;
        border-bottom: 1px solid var(--b1);
        display: flex;
        align-items: center;
        justify-content: space-between;
      "
    >
      <div
        ><span class="sec-t" style="font-size: 14px">Secrets</span
        ><span class="mono dim" style="font-size: 12px; margin-left: 8px">{{
          secretKeys.length
        }}</span
        ><span class="muted" style="font-size: 12px; margin-left: 8px"
          >write-only — values are never readable back</span
        ></div
      >
      <UiButton
        variant="secondary"
        size="sm"
        @click="
          pasteTarget = 'secrets'
          pasteText = ''
          pasteError = null
          pasteOpen = true
        "
        ><UiIcon name="upload" :size="12" />Paste .env</UiButton
      >
    </div>
    <table class="tbl">
      <tbody>
        <tr v-if="secretKeys.length === 0"
          ><td class="muted" style="padding: 14px 16px">No secrets yet.</td></tr
        >
        <tr v-for="k in secretKeys" :key="k">
          <td class="mono" style="width: 220px">{{ k }}</td>
          <td class="mono sm dim"
            >••••••••<span v-if="fileSecretKeys.includes(k)" class="muted" style="margin-left: 10px"
              >file · /run/secrets/{{ k }}</span
            ></td
          >
          <td style="text-align: right; width: 80px"
            ><UiButton variant="secondary" size="sm" @click="removeSecret(k)">Remove</UiButton></td
          >
        </tr>
        <tr>
          <td
            ><input
              v-model="newSecretKey"
              placeholder="KEY"
              :style="inpStyle"
              style="width: 100%"
              class="mono"
          /></td>
          <td>
            <input
              v-model="newSecretValue"
              type="password"
              placeholder="secret value"
              :style="inpStyle"
              style="width: 100%"
              class="mono"
              @keydown.enter="addSecret"
            />
            <label
              v-if="fileSecrets"
              class="muted"
              style="
                display: inline-flex;
                gap: 6px;
                align-items: center;
                font-size: 12px;
                margin-top: 6px;
              "
              ><input v-model="newSecretAsFile" type="checkbox" aria-label="Mount as file" /> Mount
              as file at /run/secrets/{{ newSecretKey.trim() || 'KEY' }}</label
            >
          </td>
          <td style="text-align: right"
            ><UiButton
              variant="primary"
              size="sm"
              :disabled="action.pending.value"
              @click="addSecret"
              >Add secret</UiButton
            ></td
          >
        </tr>
      </tbody>
    </table>
  </section>

  <!-- .env bulk paste dialog -->
  <UiDialog :open="pasteOpen" label="Paste .env" width="520px" @close="pasteOpen = false">
    <template #title>Paste .env into {{ pasteTarget }}</template>
    <div class="dlg-body">
      <textarea
        v-model="pasteText"
        rows="10"
        spellcheck="false"
        class="mono"
        placeholder="KEY=value&#10;OTHER=some value&#10;# comments and blank lines are ignored"
      />
      <p class="dlg-hint">{{ parsedFile.entries.length }} valid entries detected</p>
      <p
        v-if="parsedFile.errors.length"
        role="alert"
        style="color: var(--err); font-size: 12.5px"
        >{{ parsedFile.errors.join('; ') }}</p
      >
      <p v-if="pasteError" style="color: var(--err); font-size: 12.5px; margin: 0">{{
        pasteError
      }}</p>
      <div class="dlg-acts">
        <UiButton variant="secondary" @click="pasteOpen = false">Cancel</UiButton>
        <UiButton
          variant="primary"
          :disabled="
            action.pending.value || !parsedFile.entries.length || parsedFile.errors.length > 0
          "
          @click="applyPaste"
          >{{ action.pending.value ? 'Saving…' : 'Save entries' }}</UiButton
        >
      </div>
    </div>
  </UiDialog>
</template>
