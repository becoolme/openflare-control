<script setup lang="ts">
/** Page-shaped placeholder: optional metric tiles plus content cards. */
withDefaults(defineProps<{ tiles?: number; cards?: number; label?: string }>(), {
  tiles: 0,
  cards: 2,
  label: 'Loading…',
})
</script>

<template>
  <div class="sk-page" role="status" aria-busy="true">
    <span class="sr-only">{{ label }}</span>
    <div v-if="tiles" class="sk-tiles" aria-hidden="true">
      <div v-for="t in tiles" :key="t" class="card sk-tile">
        <span class="sk" style="width: 46%"></span>
        <span class="sk sk-big" style="width: 64%"></span>
      </div>
    </div>
    <div v-for="c in cards" :key="c" class="card sk-card" aria-hidden="true">
      <span class="sk sk-h" style="width: 28%"></span>
      <span class="sk" style="width: 92%"></span>
      <span class="sk" style="width: 78%"></span>
      <span class="sk" style="width: 85%"></span>
      <span v-if="c === 1" class="sk" style="width: 54%"></span>
    </div>
  </div>
</template>
