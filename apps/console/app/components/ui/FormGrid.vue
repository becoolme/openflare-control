<script setup lang="ts">
/**
 * UiFormGrid — lays out stacked UiFields: `cols` fixed columns (collapsing to
 * one on narrow screens), or `auto` columns of at least 220px. Fields line up
 * on their captions, and a hint never stretches its neighbours' controls.
 */
withDefaults(defineProps<{ cols?: 1 | 2 | 3 | 'auto' }>(), { cols: 'auto' })
</script>

<template>
  <div class="ui-form-grid" :class="`ui-form-grid--${cols}`"><slot /></div>
</template>
