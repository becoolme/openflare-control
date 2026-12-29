<script setup lang="ts">
/**
 * UiFormActions — a form's footer: status, error or a confirmation in the
 * `start` slot on the left, buttons (default slot) on the right. `sticky`
 * keeps it at the bottom of a long card while the form scrolls.
 */
withDefaults(defineProps<{ sticky?: boolean }>(), { sticky: false })
</script>

<template>
  <div class="ui-form-acts" :class="{ 'ui-form-acts--sticky': sticky }">
    <div v-if="$slots.start" class="ui-form-acts-start"><slot name="start" /></div>
    <div class="ui-form-acts-btns"><slot /></div>
  </div>
</template>
