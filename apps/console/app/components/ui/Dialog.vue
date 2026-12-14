<script setup lang="ts">
/**
 * The one console modal: teleport-to-body shell, backdrop, click-outside
 * close, dialog/alertdialog role, accessible label and width — the anatomy
 * every page used to hand-write. Body/footer stay in the caller so forms
 * keep their submit semantics; the title goes in the #title slot.
 */
withDefaults(
  defineProps<{
    /** truthiness-gated like v-if — callers pass object-or-null state too */
    open: unknown
    /** accessible name; fall back to the title text when they match */
    label?: string
    /** plain-text header (use the #title slot for interpolated markup) */
    title?: string
    /** css width, e.g. '420px' or 'min(480px, 100%)' */
    width?: string
    /** role=alertdialog for confirm/attention prompts */
    alert?: boolean
    /** keep open on backdrop click (destructive confirms that require a choice) */
    static?: boolean
    /** extra class on the panel for the wide/form variants (e.g. workflow-form, dd) */
    dlgClass?: string
    /** stack above every other dialog: a prompt that interrupts whatever
     *  dialog is open (the step-up confirmation) */
    top?: boolean
  }>(),
  { alert: false, static: false, top: false }
)
const emit = defineEmits<{ close: [] }>()
</script>

<template>
  <Teleport to="body">
    <div
      v-if="open"
      :class="['dlg-backdrop', { 'dlg-backdrop--top': top }]"
      @click.self="!static && emit('close')"
    >
      <div
        :class="['dlg', dlgClass]"
        :role="alert ? 'alertdialog' : 'dialog'"
        aria-modal="true"
        :aria-label="label ?? title"
        :style="width ? `width: ${width}` : undefined"
      >
        <div v-if="title || $slots.title" class="dlg-h"
          ><slot name="title">{{ title }}</slot></div
        >
        <slot />
      </div>
    </div>
  </Teleport>
</template>
