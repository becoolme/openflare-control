<script setup lang="ts">
/**
 * Row action menu: opens from the row's "more" button AND from right-click
 * anywhere on the row (`@contextmenu` on the trigger slot's parent wires
 * here through the `anchor` event). Exactly one menu open at a time per
 * page is enforced by the parent through v-model:open.
 */
import { nextTick, onBeforeUnmount, onMounted, ref } from 'vue'

export interface RowMenuAction {
  key: string
  label: string
  icon?: string
  danger?: boolean
}
defineProps<{ actions: RowMenuAction[]; x: number; y: number; id?: string }>()
const emit = defineEmits<{ pick: [key: string]; close: [] }>()

const menu = ref<HTMLElement | null>(null)
const activeIndex = ref(0)
// The opener still has focus while this component is created. Remember it so
// closing the menu never drops keyboard focus onto <body>.
const returnFocus =
  typeof document !== 'undefined' && document.activeElement instanceof HTMLElement
    ? document.activeElement
    : null

function items() {
  return Array.from(menu.value?.querySelectorAll<HTMLElement>('[role="menuitem"]') ?? [])
}
function focusItem(index: number) {
  const all = items()
  if (!all.length) {
    menu.value?.focus()
    return
  }
  activeIndex.value = (index + all.length) % all.length
  all[activeIndex.value]?.focus()
}
function restoreFocus() {
  if (returnFocus?.isConnected && menu.value?.contains(document.activeElement)) returnFocus.focus()
}
function closeAndRestore() {
  restoreFocus()
  emit('close')
}
function pick(key: string) {
  restoreFocus()
  emit('pick', key)
}
const focusableSelector = [
  'a[href]',
  'button:not([disabled])',
  'input:not([disabled]):not([type="hidden"])',
  'select:not([disabled])',
  'textarea:not([disabled])',
  'summary',
  '[contenteditable]:not([contenteditable="false"])',
  '[tabindex]',
].join(',')
function visible(el: HTMLElement) {
  if (el.closest('[hidden], [aria-hidden="true"]')) return false
  if (typeof el.checkVisibility === 'function')
    return el.checkVisibility({ checkVisibilityCSS: true })
  const style = window.getComputedStyle(el)
  return style.display !== 'none' && style.visibility !== 'hidden'
}
function negativeTabIndex(el: HTMLElement) {
  const value = el.getAttribute('tabindex')
  return value !== null && Number(value) < 0
}
function nextFocusable() {
  if (!returnFocus?.isConnected) return null
  const all = Array.from(document.querySelectorAll<HTMLElement>(focusableSelector)).filter(
    (el) => !negativeTabIndex(el) && menu.value?.contains(el) !== true && visible(el)
  )
  const current = all.indexOf(returnFocus)
  if (current < 0) return null
  return all[current + 1] ?? null
}
function closeOnTab(event: KeyboardEvent) {
  if (event.shiftKey) {
    event.preventDefault()
    closeAndRestore()
    return
  }
  const next = nextFocusable()
  if (next) {
    event.preventDefault()
    next.focus()
  }
  emit('close')
}
function onKeydown(event: KeyboardEvent) {
  const all = items()
  if (event.key === 'Escape') {
    event.preventDefault()
    event.stopPropagation()
    closeAndRestore()
    return
  }
  if (event.key === 'Tab') {
    closeOnTab(event)
    return
  }
  if (!all.length) return
  const current = all.indexOf(document.activeElement as HTMLElement)
  const base = current >= 0 ? current : activeIndex.value
  if (event.key === 'ArrowDown') {
    event.preventDefault()
    focusItem(base + 1)
  } else if (event.key === 'ArrowUp') {
    event.preventDefault()
    focusItem(base - 1)
  } else if (event.key === 'Home') {
    event.preventDefault()
    focusItem(0)
  } else if (event.key === 'End') {
    event.preventDefault()
    focusItem(all.length - 1)
  } else if (event.key === ' ' && current >= 0) {
    event.preventDefault()
    all[current]?.click()
  }
}

onMounted(async () => {
  await nextTick()
  focusItem(0)
})
onBeforeUnmount(restoreFocus)
</script>

<template>
  <Teleport to="body">
    <div class="rm-backdrop" @click="emit('close')" @contextmenu.prevent="emit('close')" />
    <div
      ref="menu"
      :id="id"
      class="rmenu menu"
      :style="{ left: `${x}px`, top: `${y}px` }"
      role="menu"
      tabindex="-1"
      @keydown="onKeydown"
    >
      <button
        v-for="(a, index) in actions"
        :key="a.key"
        type="button"
        role="menuitem"
        :tabindex="index === activeIndex ? 0 : -1"
        :class="{ danger: a.danger }"
        @focus="activeIndex = index"
        @click="pick(a.key)"
      >
        <UiIcon v-if="a.icon" :name="a.icon as never" :size="14" />{{ a.label }}
      </button>
    </div>
  </Teleport>
</template>

<style scoped>
.rm-backdrop {
  position: fixed;
  inset: 0;
  z-index: 250;
}
.rmenu {
  position: fixed;
  z-index: 260;
  min-width: 180px;
}
.rmenu button {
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
.rmenu button:hover,
.rmenu button:focus-visible {
  background: var(--s3);
  color: var(--t1);
}
.rmenu button.danger {
  color: var(--err, #f85149);
}
</style>
