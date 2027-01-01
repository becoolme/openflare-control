<script setup lang="ts">
import { ref, watch } from 'vue'
import type { GitBuildVariable } from '~/composables/useConsoleApi'
import { useI18n } from '~/composables/useI18n'
import { createRowKeyer } from '~/utils/rowKeys'

withDefaults(defineProps<{ readonly?: boolean }>(), { readonly: false })
const { t } = useI18n()
const entries = defineModel<GitBuildVariable[]>({ required: true })
const rowKey = createRowKeyer()
const confirmRemove = ref<{
  index: number
  name: string
  value?: string
  secret: boolean
} | null>(null)
function set(index: number, patch: Partial<GitBuildVariable>) {
  confirmRemove.value = null
  const entry = entries.value[index]
  if (!entry) return
  // Keep the row object (and its DOM identity) while publishing a new array
  // so the parent sees the update.
  Object.assign(entry, patch)
  entries.value = [...entries.value]
}
function isArmed(index: number, entry: GitBuildVariable) {
  const armed = confirmRemove.value
  return (
    armed !== null &&
    armed.index === index &&
    armed.name === entry.name &&
    armed.value === entry.value &&
    armed.secret === entry.secret
  )
}
function requestRemove(index: number, entry: GitBuildVariable) {
  // A row holding a typed value — or a stored secret whose value is never sent
  // back (undefined) — needs a second click; only a brand-new empty row goes at once.
  // Arming records the entry snapshot, and any edit/add/other removal clears it,
  // so the confirmation cannot move onto a different row.
  if (entry.value !== '' && !isArmed(index, entry)) {
    confirmRemove.value = {
      index,
      name: entry.name,
      value: entry.value,
      secret: entry.secret,
    }
    return
  }
  confirmRemove.value = null
  entries.value = entries.value.filter((_, i) => i !== index)
}
function addRow() {
  confirmRemove.value = null
  entries.value = [...entries.value, { name: '', value: '', secret: false }]
}
// A wholesale replacement by the parent (Reload, save echo, conflict reload)
// is a new list generation: an armed confirmation must not survive onto it.
watch(entries, () => {
  confirmRemove.value = null
})
</script>
<template>
  <div class="build-vars">
    <div v-for="(v, i) in entries" :key="rowKey(v)" class="build-var">
      <input
        :value="v.name"
        class="mono"
        :aria-label="t('gitBuild.variableNameAria')"
        placeholder="NAME"
        required
        :disabled="readonly"
        :readonly="v.secret && v.value === undefined"
        @input="set(i, { name: ($event.target as HTMLInputElement).value })"
      />
      <textarea
        :value="v.value"
        :aria-label="t('gitBuild.variableValueAria')"
        :placeholder="v.value === undefined ? t('gitBuild.storedSecret') : t('gitBuild.value')"
        :class="{ masked: v.secret }"
        :disabled="readonly"
        rows="1"
        autocomplete="off"
        spellcheck="false"
        @input="set(i, { value: ($event.target as HTMLTextAreaElement).value })"
      ></textarea>
      <label class="bv-secret"
        ><input
          type="checkbox"
          :checked="v.secret"
          :aria-label="t('gitBuild.secretAria')"
          :disabled="readonly || v.value === undefined"
          @change="set(i, { secret: ($event.target as HTMLInputElement).checked })"
        />
        {{ t('gitBuild.secret') }}</label
      >
      <template v-if="isArmed(i, v)">
        <UiButton
          size="sm"
          class="danger"
          :disabled="readonly"
          :aria-label="t('gitBuild.confirmRemoveAria', { name: v.name || i + 1 })"
          @click="requestRemove(i, v)"
          >{{ t('common.confirmRemove') }}</UiButton
        >
        <UiButton size="sm" :disabled="readonly" @click="confirmRemove = null">{{
          t('common.cancel')
        }}</UiButton>
      </template>
      <UiButton v-else size="sm" class="danger" :disabled="readonly" @click="requestRemove(i, v)">{{
        t('jsonEditor.remove')
      }}</UiButton>
    </div>
    <p v-if="!entries.length" class="pnl-empty bv-empty">{{ t('gitBuild.empty') }}</p>
    <UiButton size="sm" :disabled="readonly || entries.length >= 64" @click="addRow"
      ><UiIcon name="plus" :size="12" />{{ t('gitBuild.addVariable') }}</UiButton
    >
  </div>
</template>
<style scoped>
.build-vars {
  display: grid;
  gap: 8px;
  justify-items: start;
}
.build-var {
  width: 100%;
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
  padding: 10px 12px;
  border: 1px solid var(--b1);
  border-radius: 10px;
  background: var(--s2);
}
.build-var > input:not([type='checkbox']),
.build-var textarea {
  flex: 1;
  min-width: 9em;
}
.bv-secret {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  color: var(--t2);
  font-size: 12.5px;
}
.bv-empty {
  padding: 4px 0;
}
.masked {
  -webkit-text-security: disc;
}
</style>
