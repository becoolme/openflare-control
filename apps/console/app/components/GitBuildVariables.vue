<script setup lang="ts">
import type { GitBuildVariable } from '~/composables/useConsoleApi'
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
        aria-label="Build variable name"
        placeholder="NAME"
        required
        :readonly="v.secret && v.value === undefined"
        @input="set(i, { name: ($event.target as HTMLInputElement).value })"
      />
      <textarea
        :value="v.value"
        aria-label="Build variable value"
        :placeholder="v.value === undefined ? 'Stored secret' : 'Value'"
        :class="{ masked: v.secret }"
        rows="1"
        autocomplete="off"
        spellcheck="false"
        @input="set(i, { value: ($event.target as HTMLTextAreaElement).value })"
      ></textarea>
      <label
        ><input
          type="checkbox"
          :checked="v.secret"
          aria-label="Build secret"
          :disabled="v.value === undefined"
          @change="set(i, { secret: ($event.target as HTMLInputElement).checked })"
        />
        Secret</label
      >
      <UiButton size="sm" @click="entries = entries.filter((_, index) => index !== i)"
        >Remove</UiButton
      >
    </div>
    <UiButton
      size="sm"
      :disabled="entries.length >= 64"
      @click="entries = [...entries, { name: '', value: '', secret: false }]"
      >Add build variable</UiButton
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
  gap: 6px;
}
.build-var > input,
.build-var textarea {
  flex: 1;
  min-width: 9em;
  background: var(--s2);
  color: inherit;
  border: 1px solid var(--b1);
  border-radius: 5px;
  padding: 6px;
  font: inherit;
}
.masked {
  -webkit-text-security: disc;
}
</style>
