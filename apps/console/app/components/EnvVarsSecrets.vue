<script setup lang="ts">
import { reactive, ref, useId } from 'vue'
import { useI18n } from '~/composables/useI18n'
import { useDirtyGuard } from '~/composables/useDirtyGuard'
import { formatEnvFile, parseEnvFile, type EnvFileError } from '~/utils/envFile'
import {
  focusControlById,
  focusFirstInvalidControl,
  isFieldValidationStatus,
  serverErrorField,
} from '~/utils/formValidation'
/**
 * Vars + secrets editor shared by Workers and standalone containers. Both
 * expose `PUT/DELETE <path>/vars/:key` and `<path>/secrets/:key` with a
 * `{value}` body answering `{revision}`, plus `PUT <path>/vars|secrets` with
 * `{entries}` for one-transaction bulk writes; containers additionally accept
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
    title?: string
    varsNotice?: string
  }>(),
  {
    fileSecrets: false,
    fileSecretKeys: () => [],
    varsHint: undefined,
    title: undefined,
    varsNotice: undefined,
  }
)
const emit = defineEmits<{ changed: [] }>()
const { t } = useI18n()
const titleText = computed(() => props.title ?? t('envVars.title'))
const varsHintText = computed(() => props.varsHint ?? t('envVars.defaultHint'))
const { activeCell } = useCellSelection()
const action = useAction()
const toasts = useToasts()
const { copy } = useCopy()

const keyRe = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/
function validKey(key: string) {
  return keyRe.test(key)
}
const idPrefix = `env-${useId()}`
const fieldErrors = reactive({
  newVarKey: '',
  newVarValue: '',
  newSecretKey: '',
  newSecretValue: '',
  editVarValue: '',
  editSecretValue: '',
})
const varAddForm = ref<HTMLFormElement | null>(null)
const secretAddForm = ref<HTMLFormElement | null>(null)

function clearFieldError(field: keyof typeof fieldErrors) {
  fieldErrors[field] = ''
}

async function keyServerError(kind: 'var' | 'secret', phase: 'add' | 'edit') {
  const detail = action.errorDetail.value
  const message = action.error.value ?? ''
  const field = serverErrorField(message, [
    ['value', ['value']],
    ['key', ['key', 'already used']],
  ] as const)
  if (!field || !isFieldValidationStatus(detail?.status)) return
  if (phase === 'edit') {
    fieldErrors[kind === 'var' ? 'editVarValue' : 'editSecretValue'] = message
    await focusControlById(`${idPrefix}-edit-${kind}-value`)
    return
  }
  if (field === 'key') {
    fieldErrors[kind === 'var' ? 'newVarKey' : 'newSecretKey'] = message
    await focusFirstInvalidControl(kind === 'var' ? varAddForm.value : secretAddForm.value)
  } else if (kind === 'secret') {
    fieldErrors.newSecretValue = message
    await focusFirstInvalidControl(secretAddForm.value)
  } else {
    fieldErrors.newVarValue = message
    await focusFirstInvalidControl(varAddForm.value)
  }
}

// The write endpoints already publish the config and return its revision.
const publication = ref<{ cell: string; revision: number | null } | null>(null)
async function writeEnv(
  path: string,
  method: 'PUT' | 'DELETE',
  body?: { value: string; asFile?: boolean } | { entries: { key: string; value: string }[] }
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
  // Snapshot the submitted draft: a slow response must not clear a newer
  // draft the user started typing while the request was in flight.
  const submittedKey = newVarKey.value
  const submittedValue = newVarValue.value
  const key = submittedKey.trim()
  fieldErrors.newVarKey = ''
  if (!validKey(key)) {
    fieldErrors.newVarKey = t('envVars.error.varKey')
    await focusFirstInvalidControl(varAddForm.value)
    return
  }
  const done = await action.run(
    () =>
      writeEnv(`${props.path}/vars/${encodeURIComponent(key)}`, 'PUT', {
        value: submittedValue,
      }),
    { success: t('envVars.varSaved', { key }) }
  )
  if (done !== undefined) {
    if (newVarKey.value === submittedKey && newVarValue.value === submittedValue) {
      newVarKey.value = ''
      newVarValue.value = ''
    }
    emit('changed')
  } else await keyServerError('var', 'add')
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
const editVarOriginal = ref('')
function startEditVar(v: { key: string; value: string }) {
  confirmVarRemove.value = null
  confirmSecretRemove.value = null
  editingSecret.value = null
  editingVar.value = v.key
  editVarValue.value = v.value
  editVarOriginal.value = v.value
  fieldErrors.editVarValue = ''
}
async function saveVar(key: string) {
  const submittedValue = editVarValue.value
  fieldErrors.editVarValue = ''
  const done = await action.run(
    () =>
      writeEnv(`${props.path}/vars/${encodeURIComponent(key)}`, 'PUT', {
        value: submittedValue,
      }),
    { success: t('envVars.varUpdated', { key }) }
  )
  if (done !== undefined) {
    // Keep editing when the user changed the value (or moved to another
    // row) while this save was in flight; only close the submitted draft.
    if (editingVar.value === key && editVarValue.value === submittedValue) editingVar.value = null
    emit('changed')
  } else await keyServerError('var', 'edit')
}

/* ---------- secrets ---------- */
const newSecretKey = ref('')
const newSecretValue = ref('')
const newSecretAsFile = ref(false)
async function addSecret() {
  // Snapshot the submitted draft (see addVar): never clear a newer draft
  // typed while the request was in flight.
  const submittedKey = newSecretKey.value
  const submittedValue = newSecretValue.value
  const submittedAsFile = newSecretAsFile.value
  const key = submittedKey.trim()
  fieldErrors.newSecretKey = ''
  fieldErrors.newSecretValue = ''
  if (!validKey(key)) fieldErrors.newSecretKey = t('envVars.error.secretKey')
  if (!submittedValue) fieldErrors.newSecretValue = t('envVars.error.secretEmpty')
  if (fieldErrors.newSecretKey || fieldErrors.newSecretValue) {
    await focusFirstInvalidControl(secretAddForm.value)
    return
  }
  const body =
    props.fileSecrets && submittedAsFile
      ? { value: submittedValue, asFile: true }
      : { value: submittedValue }
  const done = await action.run(
    () => writeEnv(`${props.path}/secrets/${encodeURIComponent(key)}`, 'PUT', body),
    { success: t('envVars.secretSaved', { key }) }
  )
  if (done !== undefined) {
    if (
      newSecretKey.value === submittedKey &&
      newSecretValue.value === submittedValue &&
      newSecretAsFile.value === submittedAsFile
    ) {
      newSecretKey.value = ''
      newSecretValue.value = ''
      newSecretAsFile.value = false
    }
    emit('changed')
  } else await keyServerError('secret', 'add')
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
  fieldErrors.editSecretValue = ''
}
async function saveSecret(key: string) {
  const submittedValue = editSecretValue.value
  fieldErrors.editSecretValue = ''
  if (!submittedValue) {
    fieldErrors.editSecretValue = t('envVars.error.secretEmpty')
    await focusControlById(`${idPrefix}-edit-secret-value`)
    return
  }
  const body =
    props.fileSecrets && props.fileSecretKeys.includes(key)
      ? { value: submittedValue, asFile: true }
      : { value: submittedValue }
  const done = await action.run(
    () => writeEnv(`${props.path}/secrets/${encodeURIComponent(key)}`, 'PUT', body),
    { success: t('envVars.secretUpdated', { key }) }
  )
  if (done !== undefined) {
    // Keep editing when the user changed the value (or moved to another
    // row) while this save was in flight; only close the submitted draft.
    if (editingSecret.value === key && editSecretValue.value === submittedValue) {
      editingSecret.value = null
      editSecretValue.value = ''
    }
    emit('changed')
  } else await keyServerError('secret', 'edit')
}

/* ---------- inline edit keyboard handling ---------- */
// Enter confirms an IME candidate while composing; it must neither save
// the partial value nor be prevented (preventing it breaks composition).
// keyCode 229 is the legacy "IME processing" marker some browsers send
// instead of setting isComposing.
function isComposingKeydown(event: KeyboardEvent) {
  return event.isComposing || event.keyCode === 229
}
// keyCode fallbacks cover virtual keyboards that send key "Unidentified".
function handleEditVarKeydown(event: KeyboardEvent, key: string) {
  if (isComposingKeydown(event)) return
  if (event.key === 'Enter' || event.keyCode === 13) {
    event.preventDefault()
    void saveVar(key)
  } else if (event.key === 'Escape' || event.key === 'Esc' || event.keyCode === 27) {
    event.preventDefault()
    editingVar.value = null
  }
}
function handleEditSecretKeydown(event: KeyboardEvent, key: string) {
  if (isComposingKeydown(event)) return
  if (event.key === 'Enter' || event.keyCode === 13) {
    event.preventDefault()
    void saveSecret(key)
  } else if (event.key === 'Escape' || event.key === 'Esc' || event.keyCode === 27) {
    event.preventDefault()
    editingSecret.value = null
  }
}

/* ---------- .env bulk paste ---------- */
const pasteOpen = ref(false)
const pasteText = ref('')
const pasteError = ref<string | null>(null)
const pasteTarget = ref<'vars' | 'secrets'>('vars')
const pasteBusy = ref(false)
const confirmDiscardPasteOpen = ref(false)
function closePaste() {
  // Closing mid-save would strand the loop's failure report on a hidden
  // dialog while the remaining entries keep submitting.
  if (pasteBusy.value) return
  if (pasteText.value) {
    confirmDiscardPasteOpen.value = true
    return
  }
  pasteOpen.value = false
}
function discardPasteAndClose() {
  confirmDiscardPasteOpen.value = false
  pasteOpen.value = false
}

function openPaste(target: 'vars' | 'secrets') {
  pasteTarget.value = target
  pasteText.value = ''
  pasteError.value = null
  pasteOpen.value = true
}

const pasteDirty = computed(() => pasteOpen.value && !!pasteText.value && !pasteBusy.value)
const envDirty = computed(
  () =>
    newVarKey.value !== '' ||
    newVarValue.value !== '' ||
    newSecretKey.value !== '' ||
    newSecretValue.value !== '' ||
    (editingVar.value !== null && editVarValue.value !== editVarOriginal.value) ||
    (editingSecret.value !== null && editSecretValue.value !== '') ||
    pasteDirty.value
)
useDirtyGuard(envDirty)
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
  const kind = pasteTarget.value
  pasteBusy.value = true
  let done: { revision: number | null } | undefined
  try {
    // One batch request: the plane applies every entry in a single
    // transaction with one publication instead of publishing once per key.
    done = await action.run(() => writeEnv(`${props.path}/${kind}`, 'PUT', { entries }))
  } finally {
    pasteBusy.value = false
  }
  if (done === undefined) {
    // The batch is all-or-nothing, so nothing was saved: keep the pasted
    // text intact for correction and retry. A large paste would otherwise
    // list every key, so truncate long failure lists.
    const failedKeys = entries.map((entry) => entry.key)
    pasteError.value = t('envVars.error.saveFailed', {
      keys:
        failedKeys.length > 10 ? `${failedKeys.slice(0, 10).join(', ')}, …` : failedKeys.join(', '),
    })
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
      <span class="sec-t">{{ titleText }}</span>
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
    <div v-if="varsNotice" class="vars-notice">
      <UiBanner tone="warn" icon="warn">{{ varsNotice }}</UiBanner>
    </div>
    <table v-if="vars.length" class="tbl">
      <tbody>
        <tr v-for="v in vars" :key="v.key">
          <td class="mono" style="width: 220px">{{ v.key }}</td>
          <td v-if="editingVar === v.key" class="mono sm">
            <input
              :id="`${idPrefix}-edit-var-value`"
              v-model="editVarValue"
              class="mono kv-edit"
              :aria-label="t('envVars.newValueFor', { key: v.key })"
              :aria-invalid="fieldErrors.editVarValue ? 'true' : undefined"
              :aria-describedby="
                fieldErrors.editVarValue ? `${idPrefix}-edit-var-value-error` : undefined
              "
              autofocus
              @input="clearFieldError('editVarValue')"
              @keydown="handleEditVarKeydown($event, v.key)"
            />
            <span
              v-if="fieldErrors.editVarValue"
              :id="`${idPrefix}-edit-var-value-error`"
              role="alert"
              class="kv-error"
              >{{ fieldErrors.editVarValue }}</span
            >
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
    <form ref="varAddForm" class="kv-add" @submit.prevent="addVar">
      <span class="kv-control">
        <input
          :id="`${idPrefix}-new-var-key`"
          v-model="newVarKey"
          class="mono"
          placeholder="KEY"
          :aria-label="t('envVars.variableName')"
          :aria-invalid="fieldErrors.newVarKey ? 'true' : undefined"
          :aria-describedby="fieldErrors.newVarKey ? `${idPrefix}-new-var-key-error` : undefined"
          @input="clearFieldError('newVarKey')"
        />
        <span
          v-if="fieldErrors.newVarKey"
          :id="`${idPrefix}-new-var-key-error`"
          role="alert"
          class="kv-error"
          >{{ fieldErrors.newVarKey }}</span
        >
      </span>
      <span class="kv-control">
        <input
          :id="`${idPrefix}-new-var-value`"
          v-model="newVarValue"
          class="mono"
          :placeholder="t('envVars.valuePlaceholder')"
          :aria-label="t('envVars.variableValue')"
          :aria-invalid="fieldErrors.newVarValue ? 'true' : undefined"
          :aria-describedby="
            fieldErrors.newVarValue ? `${idPrefix}-new-var-value-error` : undefined
          "
          @input="clearFieldError('newVarValue')"
        />
        <span
          v-if="fieldErrors.newVarValue"
          :id="`${idPrefix}-new-var-value-error`"
          role="alert"
          class="kv-error"
          >{{ fieldErrors.newVarValue }}</span
        >
      </span>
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
              :id="`${idPrefix}-edit-secret-value`"
              v-model="editSecretValue"
              type="password"
              class="mono kv-edit"
              :placeholder="t('envVars.newSecretValue')"
              :aria-label="t('envVars.newValueForSecret', { key: k })"
              autocomplete="new-password"
              :aria-invalid="fieldErrors.editSecretValue ? 'true' : undefined"
              :aria-describedby="
                fieldErrors.editSecretValue ? `${idPrefix}-edit-secret-value-error` : undefined
              "
              autofocus
              @input="clearFieldError('editSecretValue')"
              @keydown="handleEditSecretKeydown($event, k)"
            />
            <span
              v-if="fieldErrors.editSecretValue"
              :id="`${idPrefix}-edit-secret-value-error`"
              role="alert"
              class="kv-error"
              >{{ fieldErrors.editSecretValue }}</span
            >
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
    <form ref="secretAddForm" class="kv-add" @submit.prevent="addSecret">
      <span class="kv-control">
        <input
          :id="`${idPrefix}-new-secret-key`"
          v-model="newSecretKey"
          class="mono"
          placeholder="KEY"
          :aria-label="t('envVars.secretName')"
          :aria-invalid="fieldErrors.newSecretKey ? 'true' : undefined"
          :aria-describedby="
            fieldErrors.newSecretKey ? `${idPrefix}-new-secret-key-error` : undefined
          "
          @input="clearFieldError('newSecretKey')"
        />
        <span
          v-if="fieldErrors.newSecretKey"
          :id="`${idPrefix}-new-secret-key-error`"
          role="alert"
          class="kv-error"
          >{{ fieldErrors.newSecretKey }}</span
        >
      </span>
      <span class="kv-control">
        <input
          :id="`${idPrefix}-new-secret-value`"
          v-model="newSecretValue"
          type="password"
          class="mono"
          :placeholder="t('envVars.secretValuePlaceholder')"
          :aria-label="t('envVars.secretValue')"
          autocomplete="new-password"
          :aria-invalid="fieldErrors.newSecretValue ? 'true' : undefined"
          :aria-describedby="
            fieldErrors.newSecretValue ? `${idPrefix}-new-secret-value-error` : undefined
          "
          @input="clearFieldError('newSecretValue')"
        />
        <span
          v-if="fieldErrors.newSecretValue"
          :id="`${idPrefix}-new-secret-value-error`"
          role="alert"
          class="kv-error"
          >{{ fieldErrors.newSecretValue }}</span
        >
      </span>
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
        :aria-label="t('envVars.pasteContentsFor', { target: pasteTargetLabel })"
        :placeholder="t('envVars.pastePlaceholder')"
      />
      <p class="dlg-hint">{{
        t('envVars.validEntriesDetected', { count: parsedFile.entries.length })
      }}</p>
      <p class="dlg-hint">{{ t('envVars.pasteSinglePublication') }}</p>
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

  <UiDialog
    :open="confirmDiscardPasteOpen"
    :title="t('common.discardUnsavedTitle')"
    width="420px"
    alert
    :static="pasteBusy"
    @close="confirmDiscardPasteOpen = false"
  >
    <div class="dlg-body">
      <p class="muted" style="font-size: 13px; margin: 0">{{
        t('envVars.confirmDiscardPasteBody')
      }}</p>
      <div class="dlg-acts">
        <UiButton
          variant="secondary"
          :disabled="pasteBusy"
          @click="confirmDiscardPasteOpen = false"
          >{{ t('common.cancel') }}</UiButton
        >
        <UiButton
          variant="primary"
          style="background: var(--err)"
          :disabled="pasteBusy"
          @click="discardPasteAndClose"
          >{{ t('envVars.discardPaste') }}</UiButton
        >
      </div>
    </div>
  </UiDialog>
</template>

<style scoped>
.vars-notice {
  padding: 10px 16px 0;
}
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
.kv-control {
  display: flex;
  flex-direction: column;
  gap: 4px;
  min-width: 0;
}
.kv-error {
  color: var(--err);
  font-size: 12px;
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
