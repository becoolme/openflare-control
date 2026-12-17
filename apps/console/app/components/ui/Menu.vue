<script setup lang="ts">
withDefaults(defineProps<{ label?: string }>(), { label: undefined })
</script>

<template>
  <div class="menu" role="menu" :aria-label="label"><slot /></div>
</template>
