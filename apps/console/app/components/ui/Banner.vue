<script setup lang="ts">
import type { ContentIconName } from '../../utils/icons'
import UiIcon from './Icon.vue'

withDefaults(
  defineProps<{
    tone: 'warn' | 'err' | 'info' | 'org'
    icon: ContentIconName
    iconSize?: number
  }>(),
  { iconSize: 15 }
)
</script>

<template>
  <div class="bn" :class="tone"
    ><UiIcon :name="icon" :size="iconSize" /><div class="bn-body"><slot /></div
    ><div v-if="$slots.actions" class="bn-acts"><slot name="actions" /></div
  ></div>
</template>
