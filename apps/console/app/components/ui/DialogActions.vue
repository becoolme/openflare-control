<script setup lang="ts">
/**
 * UiDialogActions — the footer of a dialog: buttons on the right, a status,
 * error or secondary link in the `start` slot on the left. Put it last inside
 * `.dlg-body` (or right after it).
 *
 *   <UiDialogActions>
 *     <UiButton variant="secondary" @click="close">Cancel</UiButton>
 *     <UiButton variant="primary" type="submit">Save</UiButton>
 *   </UiDialogActions>
 */
</script>

<template>
  <div class="dlg-acts">
    <div v-if="$slots.start" class="dlg-acts-l"><slot name="start" /></div>
    <slot />
  </div>
</template>
