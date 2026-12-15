<script setup lang="ts">
import type { GitBuildVariable } from '~/composables/useConsoleApi'
import { useI18n } from '~/composables/useI18n'

withDefaults(defineProps<{ readonly?: boolean }>(), { readonly: false })
const { t } = useI18n()
const entries = defineModel<GitBuildVariable[]>({ required: true })
function set(index: number, patch: Partial<GitBuildVariable>) {
  entries.value = entries.value.map((entry, i) => (i === index ? { ...entry, ...patch } : entry))
}
</script>
<template>
  <div class="build-vars">
    <div v-for="(v, i) in entries" :key="i" class="build-var">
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
      <UiButton
        size="sm"
        class="danger"
        :disabled="readonly"
        @click="entries = entries.filter((_, index) => index !== i)"
        >{{ t('jsonEditor.remove') }}</UiButton
      >
    </div>
    <p v-if="!entries.length" class="pnl-empty bv-empty">{{ t('gitBuild.empty') }}</p>
    <UiButton
      size="sm"
      :disabled="readonly || entries.length >= 64"
      @click="entries = [...entries, { name: '', value: '', secret: false }]"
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
