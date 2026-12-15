<script setup lang="ts">
import { useI18n } from '~/composables/useI18n'
import { formatEnvFile, parseEnvFile, type EnvFileError } from '~/utils/envFile'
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
  { fileSecrets: false, fileSecretKeys: () => [], varsHint: undefined }
)
const emit = defineEmits<{ changed: [] }>()
const { t } = useI18n()
const varsHintText = computed(() => props.varsHint ?? t('envVars.defaultHint'))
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
    toasts.err(t('envVars.error.varKey'))
    return
  }
  const done = await action.run(
    () =>
      writeEnv(`${props.path}/vars/${encodeURIComponent(key)}`, 'PUT', {
        value: newVarValue.value,
      }),
    { success: t('envVars.varSaved', { key }) }
  )
  if (done !== undefined) {
    newVarKey.value = ''
    newVarValue.value = ''
    emit('changed')
  }
}
const confirmVarRemove = ref<string | null>(null)
const confirmSecretRemove = ref<string | null>(null)
async function removeVar(key: string) {
  confirmVarRemove.value = null
  const done = await action.run(
    () => writeEnv(`${props.path}/vars/${encodeURIComponent(key)}`, 'DELETE'),
    { success: t('envVars.varRemoved', { key }) }
  )
  if (done !== undefined) emit('changed')
}

// One row at a time is in edit mode; Save PUTs the same key (the endpoint upserts).
const editingVar = ref<string | null>(null)
const editVarValue = ref('')
function startEditVar(v: { key: string; value: string }) {
  confirmVarRemove.value = null
  confirmSecretRemove.value = null
  editingSecret.value = null
  editingVar.value = v.key
  editVarValue.value = v.value
}
async function saveVar(key: string) {
  const done = await action.run(
    () =>
      writeEnv(`${props.path}/vars/${encodeURIComponent(key)}`, 'PUT', {
        value: editVarValue.value,
      }),
    { success: t('envVars.varUpdated', { key }) }
  )
  if (done !== undefined) {
    editingVar.value = null
    emit('changed')
  }
}

/* ---------- secrets ---------- */
const newSecretKey = ref('')
const newSecretValue = ref('')
const newSecretAsFile = ref(false)
async function addSecret() {
  const key = newSecretKey.value.trim()
  if (!validKey(key)) {
    toasts.err(t('envVars.error.secretKey'))
    return
  }
  if (!newSecretValue.value) {
    toasts.err(t('envVars.error.secretEmpty'))
    return
  }
  const body =
    props.fileSecrets && newSecretAsFile.value
      ? { value: newSecretValue.value, asFile: true }
      : { value: newSecretValue.value }
  const done = await action.run(
    () => writeEnv(`${props.path}/secrets/${encodeURIComponent(key)}`, 'PUT', body),
    { success: t('envVars.secretSaved', { key }) }
  )
  if (done !== undefined) {
    newSecretKey.value = ''
    newSecretValue.value = ''
    newSecretAsFile.value = false
    emit('changed')
  }
}
async function removeSecret(key: string) {
  confirmSecretRemove.value = null
  const done = await action.run(
    () => writeEnv(`${props.path}/secrets/${encodeURIComponent(key)}`, 'DELETE'),
    { success: t('envVars.secretRemoved', { key }) }
  )
  if (done !== undefined) emit('changed')
}

// Secrets are write-only, so "edit" means setting a new value; a file-mounted
// secret stays file-mounted.
const editingSecret = ref<string | null>(null)
const editSecretValue = ref('')
function startEditSecret(key: string) {
  confirmSecretRemove.value = null
  confirmVarRemove.value = null
  editingVar.value = null
  editingSecret.value = key
  editSecretValue.value = ''
}
async function saveSecret(key: string) {
  if (!editSecretValue.value) {
    toasts.err(t('envVars.error.secretEmpty'))
    return
  }
  const body =
    props.fileSecrets && props.fileSecretKeys.includes(key)
      ? { value: editSecretValue.value, asFile: true }
      : { value: editSecretValue.value }
  const done = await action.run(
    () => writeEnv(`${props.path}/secrets/${encodeURIComponent(key)}`, 'PUT', body),
    { success: t('envVars.secretUpdated', { key }) }
  )
  if (done !== undefined) {
    editingSecret.value = null
    editSecretValue.value = ''
    emit('changed')
  }
}

/* ---------- .env bulk paste ---------- */
const pasteOpen = ref(false)
const pasteText = ref('')
const pasteError = ref<string | null>(null)
const pasteTarget = ref<'vars' | 'secrets'>('vars')
const pasteBusy = ref(false)
function closePaste() {
  // Closing mid-save would strand the loop's failure report on a hidden
  // dialog while the remaining entries keep submitting.
  if (pasteBusy.value) return
  if (pasteText.value && !window.confirm(t('envVars.confirmDiscardPaste'))) return
  pasteOpen.value = false
}

function openPaste(target: 'vars' | 'secrets') {
  pasteTarget.value = target
  pasteText.value = ''
  pasteError.value = null
  pasteOpen.value = true
}

const parsedFile = computed(() => parseEnvFile(pasteText.value))
const pasteTargetLabel = computed(() =>
  pasteTarget.value === 'vars' ? t('envVars.targetVars') : t('envVars.targetSecrets')
)
function pasteErrorText(error: EnvFileError) {
  if (error.kind === 'invalidAssignment')
    return t('envVars.error.invalidAssignment', { line: error.line })
  if (error.kind === 'invalidQuotedValue')
    return t('envVars.error.invalidQuotedValue', { line: error.line, key: error.key ?? '' })
  return t('envVars.error.duplicateKey', { line: error.line, key: error.key ?? '' })
}
async function applyPaste() {
  if (pasteBusy.value) return
  pasteError.value = null
  const { entries, errors } = parsedFile.value
  if (!entries.length || errors.length) return
  const base = props.path
  const kind = pasteTarget.value
  const failed: string[] = []
  pasteBusy.value = true
  try {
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
  } finally {
    pasteBusy.value = false
  }
  if (failed.length) {
    pasteError.value = t('envVars.error.saveFailed', { keys: failed.join(', ') })
    pasteText.value = formatEnvFile(entries.filter((entry) => failed.includes(entry.key)))
    emit('changed')
    return
  }
  pasteOpen.value = false
  pasteText.value = ''
  toasts.ok(
    t(kind === 'vars' ? 'envVars.varsSavedCount' : 'envVars.secretsSavedCount', {
      count: entries.length,
    })
  )
  emit('changed')
}

/* ---------- copy as .env ---------- */
async function copyEnv() {
  const text = formatEnvFile(props.vars)
  if (!text) {
    toasts.err(t('envVars.noVarsToCopy'))
    return
  }
  await copy(text)
}
</script>

<template>
  <ConfigPublication v-if="publication" v-bind="publication" />
  <section class="card" style="padding: 0">
    <div class="card-h">
      <span class="sec-t">{{ t('envVars.title') }}</span>
      <span class="mono dim" style="font-size: 12px">{{ vars.length }}</span>
      <span class="muted" style="font-size: 12px">{{ varsHintText }}</span>
      <div class="card-h-acts">
        <UiButton variant="secondary" size="sm" :disabled="vars.length === 0" @click="copyEnv"
          ><UiIcon name="copy" :size="12" />{{ t('envVars.copyAsEnv') }}</UiButton
        >
        <UiButton variant="secondary" size="sm" @click="openPaste('vars')"
          ><UiIcon name="upload" :size="12" />{{ t('envVars.pasteEnv') }}</UiButton
        >
      </div>
    </div>
    <table v-if="vars.length" class="tbl">
      <tbody>
        <tr v-for="v in vars" :key="v.key">
          <td class="mono" style="width: 220px">{{ v.key }}</td>
          <td v-if="editingVar === v.key" class="mono sm">
            <input
              v-model="editVarValue"
              class="mono kv-edit"
              :aria-label="t('envVars.newValueFor', { key: v.key })"
              autofocus
              @keydown.enter.prevent="saveVar(v.key)"
              @keydown.esc.prevent="editingVar = null"
            />
          </td>
          <td v-else class="mono sm" style="word-break: break-all">{{ v.value }}</td>
          <td class="kv-acts">
            <template v-if="editingVar === v.key">
              <UiButton
                variant="primary"
                size="sm"
                :disabled="action.pending.value"
                @click="saveVar(v.key)"
                >{{ t('runtimeSettings.save') }}</UiButton
              >
              <UiButton variant="secondary" size="sm" @click="editingVar = null">{{
                t('common.cancel')
              }}</UiButton>
            </template>
            <template v-else-if="confirmVarRemove === v.key">
              <UiButton
                variant="secondary"
                size="sm"
                class="danger"
                :disabled="action.pending.value"
                :aria-label="t('envVars.confirmRemoveVarAria', { key: v.key })"
                :title="t('envVars.confirmRemoveVarTitle', { key: v.key })"
                @click="removeVar(v.key)"
                >{{ t('common.confirmRemove') }}</UiButton
              >
              <UiButton
                variant="secondary"
                size="sm"
                :disabled="action.pending.value"
                @click="confirmVarRemove = null"
                >{{ t('common.cancel') }}</UiButton
              >
            </template>
            <template v-else>
              <UiButton
                variant="secondary"
                size="sm"
                :disabled="action.pending.value"
                @click="startEditVar(v)"
                >{{ t('jsonEditor.edit') }}</UiButton
              >
              <UiButton
                variant="secondary"
                size="sm"
                :disabled="action.pending.value"
                @click="confirmVarRemove = v.key"
                >{{ t('jsonEditor.remove') }}</UiButton
              >
            </template>
          </td>
        </tr>
      </tbody>
    </table>
    <p v-else class="pnl-empty" style="padding: 14px 16px">{{ t('envVars.noVars') }}</p>
    <form class="kv-add" @submit.prevent="addVar">
      <input
        v-model="newVarKey"
        class="mono"
        placeholder="KEY"
        :aria-label="t('envVars.variableName')"
      />
      <input
        v-model="newVarValue"
        class="mono"
        :placeholder="t('envVars.valuePlaceholder')"
        :aria-label="t('envVars.variableValue')"
      />
      <UiButton type="submit" variant="primary" size="sm" :disabled="action.pending.value"
        ><UiIcon name="plus" :size="12" />{{ t('envVars.addVar') }}</UiButton
      >
    </form>
  </section>

  <slot />

  <section class="card" style="padding: 0">
    <div class="card-h">
      <span class="sec-t">{{ t('envVars.secretsTitle') }}</span>
      <span class="mono dim" style="font-size: 12px">{{ secretKeys.length }}</span>
      <span class="muted" style="font-size: 12px">{{ t('envVars.secretsHint') }}</span>
      <UiButton class="card-h-acts" variant="secondary" size="sm" @click="openPaste('secrets')"
        ><UiIcon name="upload" :size="12" />{{ t('envVars.pasteEnv') }}</UiButton
      >
    </div>
    <table v-if="secretKeys.length" class="tbl">
      <tbody>
        <tr v-for="k in secretKeys" :key="k">
          <td class="mono" style="width: 220px">{{ k }}</td>
          <td v-if="editingSecret === k" class="mono sm">
            <input
              v-model="editSecretValue"
              type="password"
              class="mono kv-edit"
              :placeholder="t('envVars.newSecretValue')"
              :aria-label="t('envVars.newValueForSecret', { key: k })"
              autocomplete="new-password"
              autofocus
              @keydown.enter.prevent="saveSecret(k)"
              @keydown.esc.prevent="editingSecret = null"
            />
          </td>
          <td v-else class="mono sm dim"
            >••••••••<span
              v-if="fileSecretKeys.includes(k)"
              class="muted"
              style="margin-left: 10px"
              >{{ t('envVars.fileMountedAt', { key: k }) }}</span
            ></td
          >
          <td class="kv-acts">
            <template v-if="editingSecret === k">
              <UiButton
                variant="primary"
                size="sm"
                :disabled="action.pending.value"
                @click="saveSecret(k)"
                >{{ t('runtimeSettings.save') }}</UiButton
              >
              <UiButton variant="secondary" size="sm" @click="editingSecret = null">{{
                t('common.cancel')
              }}</UiButton>
            </template>
            <template v-else-if="confirmSecretRemove === k">
              <UiButton
                variant="secondary"
                size="sm"
                class="danger"
                :disabled="action.pending.value"
                :aria-label="t('envVars.confirmRemoveSecretAria', { key: k })"
                :title="t('envVars.confirmRemoveSecretTitle', { key: k })"
                @click="removeSecret(k)"
                >{{ t('common.confirmRemove') }}</UiButton
              >
              <UiButton
                variant="secondary"
                size="sm"
                :disabled="action.pending.value"
                @click="confirmSecretRemove = null"
                >{{ t('common.cancel') }}</UiButton
              >
            </template>
            <template v-else>
              <UiButton
                variant="secondary"
                size="sm"
                :disabled="action.pending.value"
                @click="startEditSecret(k)"
                >{{ t('envVars.replace') }}</UiButton
              >
              <UiButton
                variant="secondary"
                size="sm"
                :disabled="action.pending.value"
                @click="confirmSecretRemove = k"
                >{{ t('jsonEditor.remove') }}</UiButton
              >
            </template>
          </td>
        </tr>
      </tbody>
    </table>
    <p v-else class="pnl-empty" style="padding: 14px 16px">{{ t('envVars.noSecrets') }}</p>
    <form class="kv-add" @submit.prevent="addSecret">
      <input
        v-model="newSecretKey"
        class="mono"
        placeholder="KEY"
        :aria-label="t('envVars.secretName')"
      />
      <input
        v-model="newSecretValue"
        type="password"
        class="mono"
        :placeholder="t('envVars.secretValuePlaceholder')"
        :aria-label="t('envVars.secretValue')"
        autocomplete="new-password"
      />
      <UiButton type="submit" variant="primary" size="sm" :disabled="action.pending.value"
        ><UiIcon name="plus" :size="12" />{{ t('envVars.addSecret') }}</UiButton
      >
      <label v-if="fileSecrets" class="chk-inline muted kv-file"
        ><input v-model="newSecretAsFile" type="checkbox" :aria-label="t('envVars.mountAsFile')" />
        {{ t('envVars.mountAsFileAt', { key: newSecretKey.trim() || 'KEY' }) }}</label
      >
    </form>
  </section>

  <!-- .env bulk paste dialog -->
  <UiDialog
    :open="pasteOpen"
    :label="t('envVars.pasteEnv')"
    width="520px"
    :static="pasteBusy"
    @close="closePaste"
  >
    <template #title>{{ t('envVars.pasteInto', { target: pasteTargetLabel }) }}</template>
    <div class="dlg-body">
      <textarea
        v-model="pasteText"
        rows="10"
        spellcheck="false"
        class="mono"
        :placeholder="t('envVars.pastePlaceholder')"
      />
      <p class="dlg-hint">{{
        t('envVars.validEntriesDetected', { count: parsedFile.entries.length })
      }}</p>
      <p
        v-if="parsedFile.errors.length"
        role="alert"
        style="color: var(--err); font-size: 12.5px"
        >{{ parsedFile.errors.map(pasteErrorText).join('; ') }}</p
      >
      <p v-if="pasteError" style="color: var(--err); font-size: 12.5px; margin: 0">{{
        pasteError
      }}</p>
      <div class="dlg-acts">
        <UiButton variant="secondary" :disabled="pasteBusy" @click="closePaste">{{
          t('common.cancel')
        }}</UiButton>
        <UiButton
          variant="primary"
          :disabled="
            pasteBusy ||
            action.pending.value ||
            !parsedFile.entries.length ||
            parsedFile.errors.length > 0
          "
          @click="applyPaste"
          >{{
            pasteBusy || action.pending.value ? t('common.saving') : t('envVars.saveEntries')
          }}</UiButton
        >
      </div>
    </div>
  </UiDialog>
</template>

<style scoped>
.kv-add {
  display: grid;
  grid-template-columns: minmax(140px, 220px) minmax(0, 1fr) auto;
  gap: 8px;
  align-items: center;
  padding: 10px 16px;
  border-top: 1px solid var(--b1);
}
.kv-add input:not([type='checkbox']) {
  width: 100%;
}
.kv-acts {
  text-align: right;
  width: 250px;
  white-space: nowrap;
}
.kv-acts > * + * {
  margin-left: 6px;
}
.kv-edit {
  width: 100%;
}
.kv-file {
  grid-column: 2 / -1;
  font-size: 12px;
}
@media (max-width: 560px) {
  .kv-add {
    grid-template-columns: 1fr;
  }
  .kv-file {
    grid-column: auto;
  }
}
</style>
