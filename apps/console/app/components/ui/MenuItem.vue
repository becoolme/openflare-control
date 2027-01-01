<script setup lang="ts">
import type { RouteLocationRaw } from 'vue-router'
import type { ContentIconName } from '../../utils/icons'
import UiIcon from './Icon.vue'

withDefaults(
  defineProps<{
    to?: RouteLocationRaw
    icon?: ContentIconName
    hint?: string
    highlighted?: boolean
  }>(),
  { to: undefined, icon: undefined, hint: undefined }
)
</script>

<template>
  <NuxtLink v-if="to" :to="to" role="menuitem" :class="{ hl: highlighted }"
    ><UiIcon v-if="icon" :name="icon" :size="14" /><slot /><span v-if="hint" class="r">{{
      hint
    }}</span></NuxtLink
  ><button v-else type="button" role="menuitem" class="mi-action" :class="{ hl: highlighted }"
    ><UiIcon v-if="icon" :name="icon" :size="14" /><slot /><span v-if="hint" class="r">{{
      hint
    }}</span></button
  >
</template>

<style scoped>
.mi-action {
  display: flex;
  align-items: center;
  gap: 9px;
  width: 100%;
  height: 30px;
  padding: 0 9px;
  border: 0;
  border-radius: 6px;
  background: none;
  color: var(--t2);
  font: inherit;
  text-align: left;
  cursor: pointer;
}
.mi-action:hover,
.mi-action.hl {
  background: var(--s3);
  color: var(--t1);
}
.mi-action .r {
  margin-left: auto;
  font-family: 'Geist Mono', monospace;
  font-size: 11px;
  color: var(--t4);
}
</style>
