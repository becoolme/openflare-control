<script setup lang="ts">
/**
 * The one console modal: teleport-to-body shell, backdrop, click-outside
 * close, dialog/alertdialog role, accessible label and width — the anatomy
 * every page used to hand-write. Body/footer stay in the caller so forms
 * keep their submit semantics; the title goes in the #title slot.
 */
import { nextTick, onBeforeUnmount, onMounted, ref, useId, watch } from 'vue'

const props = withDefaults(
  defineProps<{
    /** truthiness-gated like v-if — callers pass object-or-null state too */
    open: unknown
    /** accessible name when no title is rendered */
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

const panel = ref<HTMLElement | null>(null)
const titleId = `ui-dialog-title-${useId()}`
let returnFocus: HTMLElement | null = null

const FOCUSABLE = [
  'a[href]',
  'button:not([disabled])',
  'input:not([disabled]):not([type="hidden"])',
  'select:not([disabled])',
  'textarea:not([disabled])',
  '[tabindex]:not([tabindex="-1"])',
].join(',')

function focusables() {
  return Array.from(panel.value?.querySelectorAll<HTMLElement>(FOCUSABLE) ?? []).filter(
    (el) => !el.closest('[hidden], [aria-hidden="true"]')
  )
}
function rememberTrigger() {
  returnFocus =
    typeof document !== 'undefined' &&
    document.activeElement instanceof HTMLElement &&
    document.activeElement !== document.body
      ? document.activeElement
      : null
}
async function focusPanel() {
  await nextTick()
  // Dialog forms often mark their primary input with autofocus. Honour that
  // author intent; otherwise the panel itself is the safe initial stop.
  const target = focusables().find((el) => el.hasAttribute('autofocus')) ?? panel.value
  target?.focus({ preventScroll: true })
}
function restoreFocus() {
  if (typeof document === 'undefined') return
  const active = document.activeElement
  const focusWasInside = panel.value?.contains(active) || active === document.body
  if (focusWasInside && returnFocus?.isConnected) returnFocus.focus({ preventScroll: true })
  returnFocus = null
}

function onKeydown(event: KeyboardEvent) {
  if (event.key === 'Escape') {
    event.preventDefault()
    event.stopPropagation()
    if (!props.static) emit('close')
    return
  }
  if (event.key !== 'Tab') return
  const all = focusables()
  if (!all.length) {
    event.preventDefault()
    panel.value?.focus()
    return
  }
  const index = all.indexOf(document.activeElement as HTMLElement)
  const wrap = event.shiftKey ? index <= 0 : index === -1 || index === all.length - 1
  if (!wrap) return
  event.preventDefault()
  const target = event.shiftKey ? all[all.length - 1] : all[0]
  target?.focus()
}

watch(
  () => Boolean(props.open),
  (openNow, wasOpen) => {
    if (openNow && !wasOpen) {
      rememberTrigger()
      void focusPanel()
    } else if (!openNow && wasOpen) restoreFocus()
  }
)
onMounted(() => {
  if (Boolean(props.open)) {
    rememberTrigger()
    void focusPanel()
  }
})
onBeforeUnmount(restoreFocus)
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
        :aria-label="title || $slots.title ? undefined : label"
        :aria-labelledby="title || $slots.title ? titleId : undefined"
        :style="width ? `width: ${width}` : undefined"
        tabindex="-1"
        ref="panel"
        @keydown="onKeydown"
      >
        <div v-if="title || $slots.title" :id="titleId" class="dlg-h"
          ><slot name="title">{{ title }}</slot></div
        >
        <slot />
      </div>
    </div>
  </Teleport>
</template>
