<script setup lang="ts">
export type BadgeTone = 'ok' | 'warn' | 'err' | 'info' | 'vio' | 'org' | 'neu' | 'muted'

defineProps<{ tone: BadgeTone; dot?: boolean }>()
</script>

<template>
  <span class="badge" :class="tone === 'muted' ? 'b-neu' : `b-${tone}`"
    ><i v-if="dot"></i><slot
  /></span>
</template>
