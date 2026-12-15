<script setup lang="ts">
import { ref } from 'vue'
import type { GitBuildVariable } from '~/composables/useConsoleApi'
withDefaults(defineProps<{ readonly?: boolean }>(), { readonly: false })
const entries = defineModel<GitBuildVariable[]>({ required: true })
const confirmRemove = ref<number | null>(null)
function set(index: number, patch: Partial<GitBuildVariable>) {
  entries.value = entries.value.map((entry, i) => (i === index ? { ...entry, ...patch } : entry))
}
function requestRemove(index: number, entry: GitBuildVariable) {
  // A row holding a typed value needs a second click; an untouched row goes at once.
  if (entry.value && confirmRemove.value !== index) {
    confirmRemove.value = index
    return
  }
  confirmRemove.value = null
  entries.value = entries.value.filter((_, i) => i !== index)
}
</script>
<template>
  <div class="build-vars">
    <div v-for="(v, i) in entries" :key="i" class="build-var">
      <input
        :value="v.name"
        class="mono"
        aria-label="Build variable name"
        placeholder="NAME"
        required
        :disabled="readonly"
        :readonly="v.secret && v.value === undefined"
        @input="set(i, { name: ($event.target as HTMLInputElement).value })"
      />
      <textarea
        :value="v.value"
        aria-label="Build variable value"
        :placeholder="v.value === undefined ? 'Stored secret' : 'Value'"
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
          aria-label="Build secret"
          :disabled="readonly || v.value === undefined"
          @change="set(i, { secret: ($event.target as HTMLInputElement).checked })"
        />
        Secret</label
      >
      <template v-if="confirmRemove === i">
        <UiButton
          size="sm"
          class="danger"
          :disabled="readonly"
          :aria-label="`Confirm remove build variable ${v.name || i + 1}`"
          @click="requestRemove(i, v)"
          >Confirm remove</UiButton
        >
        <UiButton size="sm" :disabled="readonly" @click="confirmRemove = null">Cancel</UiButton>
      </template>
      <UiButton v-else size="sm" class="danger" :disabled="readonly" @click="requestRemove(i, v)"
        >Remove</UiButton
      >
    </div>
    <p v-if="!entries.length" class="pnl-empty bv-empty">No build variables.</p>
    <UiButton
      size="sm"
      :disabled="readonly || entries.length >= 64"
      @click="entries = [...entries, { name: '', value: '', secret: false }]"
      ><UiIcon name="plus" :size="12" />Add build variable</UiButton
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
