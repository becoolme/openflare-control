<script setup lang="ts">
import { useId, watchEffect } from 'vue'
import { useI18n } from '~/composables/useI18n'
import { useDirtyGuard } from '~/composables/useDirtyGuard'

const props = defineProps<{ values: Record<string, unknown>; disabled?: boolean }>()
const emit = defineEmits<{
  change: [value: Record<string, unknown>]
  editing: [value: boolean]
  dirty: [value: boolean]
}>()
const { t } = useI18n()
const uid = useId()
const nameHintId = `${uid}-name-hint`
const nameErrorId = `${uid}-name-error`
const valueErrorId = `${uid}-value-error`
const editing = ref(false)
const confirmRemove = ref<string | null>(null)
const original = ref<string | null>(null)
const originalSource = ref('')
const name = ref('')
const source = ref('')
const nameTouched = ref(false)
const valueTouched = ref(false)
const submitAttempted = ref(false)
const editorDirty = computed(
  () =>
    editing.value &&
    (name.value !== (original.value ?? '') || source.value !== originalSource.value)
)
useDirtyGuard(editorDirty)
watchEffect(() => emit('dirty', editorDirty.value))
function edit(key: string | null) {
  confirmRemove.value = null
  original.value = key
  originalSource.value = key === null ? '' : JSON.stringify(props.values[key], null, 2)
  name.value = key ?? ''
  source.value = originalSource.value
  nameTouched.value = false
  valueTouched.value = false
  submitAttempted.value = false
  editing.value = true
  emit('editing', true)
}
function close() {
  editing.value = false
  emit('editing', false)
}
function kind(value: unknown): string {
  if (value === null) return 'null'
  return Array.isArray(value) ? 'array' : typeof value
}
const parsed = computed(() => {
  if (!source.value.trim()) return { error: t('jsonEditor.error.enterValue') }
  try {
    const value: unknown = JSON.parse(source.value, (_, v) => {
      if (typeof v === 'number' && !Number.isFinite(v)) throw new Error()
      return v
    })
    if (typeof value === 'string') return { error: t('jsonEditor.error.useEnvVars') }
    if (new TextEncoder().encode(JSON.stringify(value)).byteLength > 16 * 1024)
      return { error: t('jsonEditor.error.maxSize') }
    return { value }
  } catch {
    return { error: t('jsonEditor.error.invalidJson') }
  }
})
const keyError = computed(() => {
  if (!/^[A-Za-z_$][A-Za-z0-9_$]{0,63}$/.test(name.value)) return t('jsonEditor.error.invalidName')
  if (original.value === null && Object.hasOwn(props.values, name.value))
    return t('jsonEditor.error.nameExists')
  return ''
})
const shownKeyError = computed(() =>
  nameTouched.value || submitAttempted.value ? keyError.value : ''
)
const shownValueError = computed(() =>
  valueTouched.value || submitAttempted.value ? (parsed.value.error ?? '') : ''
)
function apply() {
  submitAttempted.value = true
  if (keyError.value || parsed.value.error) return
  emit('change', { ...props.values, [name.value]: parsed.value.value })
  close()
}
function remove(key: string) {
  confirmRemove.value = null
  emit('change', Object.fromEntries(Object.entries(props.values).filter(([name]) => name !== key)))
}
</script>

<template>
  <fieldset class="json-editor" :disabled="disabled" :aria-label="t('jsonEditor.aria')">
    <div v-for="[key, value] in Object.entries(values)" :key="key" class="json-row">
      <div class="json-main">
        <div class="json-head"
          ><code>{{ key }}</code
          ><UiBadge tone="neu">{{ kind(value) }}</UiBadge></div
        >
        <pre>{{ JSON.stringify(value, null, 2) }}</pre>
      </div>
      <div class="pnl-acts">
        <template v-if="confirmRemove === key">
          <UiButton
            type="button"
            size="sm"
            class="danger"
            :aria-label="t('jsonEditor.confirmRemoveKey', { key })"
            :title="t('jsonEditor.confirmRemoveTitle', { key })"
            @click="remove(key)"
            >{{ t('common.confirmRemove') }}</UiButton
          >
          <UiButton type="button" size="sm" @click="confirmRemove = null">{{
            t('common.cancel')
          }}</UiButton>
        </template>
        <template v-else>
          <UiButton
            type="button"
            size="sm"
            :aria-label="t('jsonEditor.editKey', { key })"
            :disabled="editing"
            @click="edit(key)"
            >{{ t('jsonEditor.edit') }}</UiButton
          >
          <UiButton
            type="button"
            size="sm"
            class="danger"
            :aria-label="t('jsonEditor.removeKey', { key })"
            :disabled="editing"
            @click="confirmRemove = key"
            >{{ t('jsonEditor.remove') }}</UiButton
          >
        </template>
      </div>
    </div>
    <div v-if="editing" class="json-fields pnl-form">
      <label class="control-field"
        >{{ t('jsonEditor.name') }}
        <input
          v-model="name"
          class="inp mono"
          :aria-label="t('jsonEditor.nameAria')"
          :readonly="original !== null"
          :aria-invalid="!!shownKeyError"
          :aria-describedby="shownKeyError ? `${nameHintId} ${nameErrorId}` : nameHintId"
          @input="nameTouched = true"
        />
        <span :id="nameHintId" class="csf-hint">{{ t('jsonEditor.nameHint') }}</span>
        <span v-if="shownKeyError" :id="nameErrorId" class="json-error" role="alert">{{
          shownKeyError
        }}</span>
      </label>
      <label class="control-field"
        >{{ t('jsonEditor.value') }}
        <textarea
          v-model="source"
          class="inp mono"
          :aria-label="t('jsonEditor.value')"
          rows="4"
          spellcheck="false"
          :aria-invalid="!!shownValueError"
          :aria-describedby="shownValueError ? valueErrorId : undefined"
          @input="valueTouched = true"
        />
        <span v-if="shownValueError" :id="valueErrorId" class="json-error" role="alert">{{
          shownValueError
        }}</span>
      </label>
      <output v-if="!parsed.error" class="json-preview" :aria-label="t('jsonEditor.preview')"
        ><UiBadge tone="neu">{{ kind(parsed.value) }}</UiBadge
        ><pre>{{ JSON.stringify(parsed.value, null, 2) }}</pre>
      </output>
      <div class="pnl-acts json-acts"
        ><UiButton type="button" size="sm" @click="close">{{
          t('jsonEditor.cancelEdit')
        }}</UiButton>
        <UiButton type="button" size="sm" variant="primary" @click="apply">{{
          t('jsonEditor.apply')
        }}</UiButton></div
      >
    </div>
    <p v-else-if="!Object.keys(values).length" class="pnl-empty json-empty">{{
      t('jsonEditor.empty')
    }}</p>
    <UiButton v-if="!editing" type="button" size="sm" @click="edit(null)">{{
      t('jsonEditor.add')
    }}</UiButton>
  </fieldset>
</template>

<style scoped>
.json-editor,
.json-fields {
  display: grid;
  gap: 10px;
  min-width: 0;
}
.json-editor {
  padding: 0;
  border: 0;
  margin: 0;
  justify-items: start;
}
.json-row {
  display: flex;
  align-items: flex-start;
  gap: 10px;
  width: 100%;
  padding: 10px 12px;
  border: 1px solid var(--b1);
  border-radius: 10px;
  background: var(--s1);
}
.json-main {
  flex: 1;
  min-width: 0;
}
.json-head {
  display: flex;
  align-items: center;
  gap: 8px;
}
.json-row .pnl-acts {
  margin-left: 0;
  flex: none;
}
.json-fields {
  width: 100%;
}
.json-fields textarea,
.json-fields input {
  width: 100%;
}
.json-acts {
  justify-content: flex-end;
}
.json-empty {
  width: 100%;
  padding: 6px 0;
}
.json-preview {
  display: grid;
  gap: 6px;
  justify-items: start;
}
.json-error {
  color: var(--err);
  font-size: 12.5px;
}
pre {
  margin: 6px 0 0;
  font-size: 12px;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  max-height: 10rem;
  overflow: auto;
}
</style>
