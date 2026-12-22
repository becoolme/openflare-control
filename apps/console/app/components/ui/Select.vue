<script setup lang="ts">
/**
 * UiSelect — the console's dropdown.
 *
 * A real <select> stays in the DOM (transparent, stretched over the trigger)
 * so labels, form semantics, autofill, `v-model` modifiers and every caller's
 * `<option>` children keep working unchanged; only the visuals and the open
 * list are ours. Pointer and keyboard input that would open the native popup
 * is intercepted and drives a custom listbox instead; picking an entry writes
 * `selectedIndex` and dispatches the same input/change events a native pick
 * does, so `v-model` and `@change` listeners see no difference.
 *
 * Usage: `<UiSelect v-model="x" aria-label="…"><option …/></UiSelect>`.
 * `class`/`style` land on the wrapper; everything else (id, aria-*, disabled,
 * required, listeners) lands on the native select. `variant="bare"` drops the
 * box for inline uses such as the top-bar crumbs.
 */
import {
  computed,
  nextTick,
  onBeforeUnmount,
  onMounted,
  onUpdated,
  ref,
  useAttrs,
  watch,
} from 'vue'
import UiIcon from './Icon.vue'
import { useI18n } from '~/composables/useI18n'

defineOptions({ inheritAttrs: false })

const props = withDefaults(
  defineProps<{
    modelValue?: unknown
    variant?: 'default' | 'bare'
    /** Return false to veto a user-picked value before it reaches v-model. */
    beforeChange?: (value: unknown) => boolean
  }>(),
  {
    modelValue: undefined,
    variant: 'default',
    beforeChange: undefined,
  }
)
const emit = defineEmits<{ 'update:modelValue': [value: unknown] }>()
const attrs = useAttrs()
const { t } = useI18n()

const wrapperAttrs = computed(() => ({ class: attrs.class, style: attrs.style }))
const selectAttrs = computed(() => {
  const { class: _c, style: _s, value: _v, ...rest } = attrs
  return rest
})
const disabled = computed(() => attrs.disabled !== undefined && attrs.disabled !== false)

const model = computed({
  get: () => (props.modelValue !== undefined ? props.modelValue : attrs.value),
  set: (value) => {
    if (!Object.is(value, model.value) && props.beforeChange?.(value) === false) {
      restoreSelection()
      return
    }
    emit('update:modelValue', value)
  },
})

const root = ref<HTMLElement | null>(null)
const native = ref<HTMLSelectElement | null>(null)
const list = ref<HTMLElement | null>(null)

type Entry = { index: number; label: string; disabled: boolean }
const label = ref('')
const entries = ref<Entry[]>([])
const hasSelectableEntries = computed(() => entries.value.some((entry) => !entry.disabled))
const selectedIndex = ref(-1)
const open = ref(false)
// Focus that came from a click: the keyboard focus ring stays off until a key is pressed.
const pointerFocus = ref(false)
const active = ref(-1)
const pos = ref<Record<string, string>>({})
const listId = `ui-select-${Math.random().toString(36).slice(2, 9)}`

function sync() {
  const el = native.value
  if (!el) return
  selectedIndex.value = el.selectedIndex
  label.value = el.selectedIndex >= 0 ? (el.options[el.selectedIndex]?.text ?? '') : ''
  if (open.value) readEntries()
}
function optionValue(option: HTMLOptionElement) {
  return '_value' in option
    ? (option as HTMLOptionElement & { _value: unknown })._value
    : option.value
}
/** A vetoed change never reaches the parent model, so the native control and
 *  custom label must be put back onto the still-current value explicitly. */
function restoreSelection() {
  const el = native.value
  if (!el) return
  const current = model.value
  el.selectedIndex = Array.from(el.options).findIndex((option) => optionValue(option) === current)
  sync()
}
function readEntries() {
  const el = native.value
  if (!el) return
  const next = Array.from(el.options).map((o, index) => ({
    index,
    label: o.text,
    disabled: o.disabled,
  }))
  // Only replace when something changed: a fresh array re-renders the list,
  // which runs onUpdated → sync again and would otherwise never settle.
  const same =
    next.length === entries.value.length &&
    next.every(
      (e, i) => e.label === entries.value[i]!.label && e.disabled === entries.value[i]!.disabled
    )
  if (!same) entries.value = next
}

let observer: MutationObserver | null = null
onMounted(() => {
  sync()
  if (native.value) {
    // Watch the options only — attributes on the select itself (aria-expanded)
    // change on every open and must not feed back into a re-render.
    observer = new MutationObserver(sync)
    observer.observe(native.value, {
      childList: true,
      subtree: true,
      characterData: true,
      attributes: true,
      attributeFilter: ['disabled', 'label', 'value', 'selected'],
    })
  }
})
onUpdated(() => nextTick(sync))
watch(
  () => props.modelValue,
  () => nextTick(sync)
)
onBeforeUnmount(() => {
  observer?.disconnect()
  detach()
})

function enabledFrom(start: number, step: 1 | -1) {
  for (let i = start; i >= 0 && i < entries.value.length; i += step) {
    if (!entries.value[i]!.disabled) return i
  }
  return -1
}

function place() {
  const box = root.value?.getBoundingClientRect()
  if (!box) return
  const gap = 4
  const below = window.innerHeight - box.bottom - gap - 8
  const above = box.top - gap - 8
  const upward = below < 180 && above > below
  const maxHeight = Math.max(120, Math.min(320, upward ? above : below))
  pos.value = {
    left: `${Math.max(8, Math.min(box.left, window.innerWidth - Math.max(box.width, 160) - 8))}px`,
    minWidth: `${Math.max(box.width, 160)}px`,
    maxWidth: `${Math.max(box.width, Math.min(420, window.innerWidth - 16))}px`,
    maxHeight: `${maxHeight}px`,
    ...(upward
      ? { bottom: `${window.innerHeight - box.top + gap}px` }
      : { top: `${box.bottom + gap}px` }),
  }
}

function onOutside(event: MouseEvent) {
  const target = event.target as Node
  if (root.value?.contains(target) || list.value?.contains(target)) return
  close(false)
}
function onViewportChange(event: Event) {
  if (event.type === 'scroll' && list.value?.contains(event.target as Node)) return
  place()
}
function attach() {
  document.addEventListener('mousedown', onOutside, true)
  window.addEventListener('scroll', onViewportChange, true)
  window.addEventListener('resize', onViewportChange)
}
function detach() {
  document.removeEventListener('mousedown', onOutside, true)
  window.removeEventListener('scroll', onViewportChange, true)
  window.removeEventListener('resize', onViewportChange)
}

function show() {
  if (open.value || disabled.value) return
  readEntries()
  active.value =
    selectedIndex.value >= 0 && !entries.value[selectedIndex.value]?.disabled
      ? selectedIndex.value
      : enabledFrom(0, 1)
  place()
  open.value = true
  attach()
  nextTick(reveal)
}
function close(refocus = true) {
  if (!open.value) return
  open.value = false
  detach()
  if (refocus) native.value?.focus()
}
function reveal() {
  list.value
    ?.querySelector<HTMLElement>(`[data-index="${active.value}"]`)
    ?.scrollIntoView({ block: 'nearest' })
}

function choose(index: number) {
  const el = native.value
  const entry = entries.value[index]
  if (!el || !entry || entry.disabled) return
  close()
  if (el.selectedIndex === index) return
  el.selectedIndex = index
  el.dispatchEvent(new Event('input', { bubbles: true }))
  el.dispatchEvent(new Event('change', { bubbles: true }))
  sync()
}

function onMousedown(event: MouseEvent) {
  if (event.button !== 0 || disabled.value) return
  event.preventDefault()
  pointerFocus.value = true
  native.value?.focus()
  if (open.value) close()
  else show()
}

let typed = ''
let typedAt = 0
function typeahead(key: string) {
  const now = Date.now()
  typed = now - typedAt > 700 ? key : typed + key
  typedAt = now
  const needle = typed.toLowerCase()
  const start = Math.max(active.value, 0)
  const order = [
    ...entries.value.slice(start + (typed.length === 1 ? 1 : 0)),
    ...entries.value.slice(0, start + 1),
  ]
  const hit = order.find((e) => !e.disabled && e.label.trim().toLowerCase().startsWith(needle))
  if (hit) {
    active.value = hit.index
    nextTick(reveal)
  }
}

function onKeydown(event: KeyboardEvent) {
  pointerFocus.value = false
  if (event.altKey || event.ctrlKey || event.metaKey) return
  const key = event.key
  if (!open.value) {
    if (['ArrowDown', 'ArrowUp', 'Enter', ' '].includes(key)) {
      event.preventDefault()
      show()
    }
    return
  }
  if (key === 'Tab') {
    close(false)
    return
  }
  if (key === 'Escape') {
    event.preventDefault()
    event.stopPropagation()
    close()
    return
  }
  const last = entries.value.length - 1
  let next = -1
  if (key === 'ArrowDown') next = enabledFrom(active.value + 1, 1)
  else if (key === 'ArrowUp') next = enabledFrom(active.value - 1, -1)
  else if (key === 'Home' || key === 'PageUp') next = enabledFrom(0, 1)
  else if (key === 'End' || key === 'PageDown') next = enabledFrom(last, -1)
  else if (key === 'Enter' || key === ' ') {
    event.preventDefault()
    if (key === ' ' && Date.now() - typedAt < 700) typeahead(' ')
    else choose(active.value)
    return
  } else if (key.length === 1) {
    event.preventDefault()
    typeahead(key)
    return
  } else return
  event.preventDefault()
  if (next >= 0) {
    active.value = next
    nextTick(reveal)
  }
}

defineExpose({ el: native, open: show, close })
</script>

<template>
  <span
    ref="root"
    v-bind="wrapperAttrs"
    class="ui-select"
    :class="[
      `ui-select--${variant}`,
      { 'is-open': open, 'is-disabled': disabled, 'is-pointer': pointerFocus },
    ]"
  >
    <span class="ui-select__value" :class="{ 'is-empty': !label }">{{ label || ' ' }}</span>
    <UiIcon class="ui-select__chev" name="chev" :size="12" />
    <select
      ref="native"
      v-model="model"
      v-bind="selectAttrs"
      class="ui-select__native"
      :aria-expanded="open"
      :aria-controls="open ? listId : undefined"
      :aria-activedescendant="open && active >= 0 ? `${listId}-opt-${active}` : undefined"
      @mousedown="onMousedown"
      @keydown="onKeydown"
      @change="sync"
      @blur="(close(false), (pointerFocus = false))"
    >
      <slot />
    </select>
    <Teleport to="body">
      <div
        v-if="open"
        :id="listId"
        ref="list"
        class="ui-select__list"
        role="listbox"
        :style="pos"
        @mousedown.prevent
      >
        <div
          v-for="entry in entries"
          :key="entry.index"
          :id="`${listId}-opt-${entry.index}`"
          class="ui-select__opt"
          role="option"
          :data-index="entry.index"
          :aria-selected="entry.index === selectedIndex"
          :aria-disabled="entry.disabled || undefined"
          :class="{
            'is-active': entry.index === active,
            'is-selected': entry.index === selectedIndex,
            'is-disabled': entry.disabled,
          }"
          @mousemove="!entry.disabled && (active = entry.index)"
          @click="choose(entry.index)"
        >
          <span class="ui-select__opt-label">{{ entry.label || ' ' }}</span>
          <UiIcon
            v-if="entry.index === selectedIndex"
            class="ui-select__check"
            name="check"
            :size="12"
          />
        </div>
        <div
          v-if="!hasSelectableEntries"
          class="ui-select__opt is-disabled"
          role="option"
          aria-disabled="true"
          data-empty-options
        >
          <span class="ui-select__opt-label">{{ t('common.noOptions') }}</span>
        </div>
      </div>
    </Teleport>
  </span>
</template>

<style scoped>
.ui-select {
  position: relative;
  display: inline-flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
  max-width: 100%;
  vertical-align: middle;
  color: var(--t1);
  cursor: pointer;
}
.ui-select--default {
  height: 32px;
  padding: 0 8px 0 10px;
  border: 1px solid var(--b-input, var(--b1));
  border-radius: 8px;
  background: var(--s1);
  font-size: 13px;
  transition: border-color 0.12s;
}
.ui-select--default:hover,
.ui-select--default.is-open {
  border-color: var(--b2);
}
.ui-select--default:has(> .ui-select__native:focus) {
  border-color: var(--t3);
}
.ui-select:not(.is-pointer):has(> .ui-select__native:focus-visible) {
  outline: 2px solid var(--accent);
  outline-offset: 2px;
}
.ui-select--default:not(.is-pointer):has(> .ui-select__native:focus-visible) {
  box-shadow: 0 0 0 2px var(--accent-soft);
}
.ui-select--bare {
  font: inherit;
  color: inherit;
  border-radius: 4px;
}
.ui-select.is-disabled {
  opacity: 0.55;
  cursor: not-allowed;
}
.ui-select__value {
  flex: 1 1 auto;
  min-width: 0;
  overflow: hidden;
  white-space: nowrap;
  text-overflow: ellipsis;
}
.ui-select__chev {
  flex: none;
  color: var(--t3);
  transition: transform 0.12s;
}
.ui-select.is-open .ui-select__chev {
  transform: rotate(180deg);
}
/* The native control: invisible, but it owns focus, the accessible name and
   the form value. `!important` guards against the global select rules. */
.ui-select__native {
  position: absolute !important;
  inset: 0;
  width: 100% !important;
  height: 100% !important;
  min-width: 0 !important;
  max-width: none !important;
  min-height: 0 !important;
  margin: 0;
  padding: 0 !important;
  border: 0 !important;
  opacity: 0;
  cursor: inherit;
  appearance: none;
  font: inherit;
  outline: none !important;
  box-shadow: none !important;
}

.ui-select__list {
  position: fixed;
  z-index: 1000;
  overflow-y: auto;
  padding: 4px;
  background: var(--s2);
  border: 1px solid var(--b2);
  border-radius: 10px;
  box-shadow: 0 16px 40px rgba(0, 0, 0, 0.35);
  font-size: 13px;
  font-family: inherit;
  color: var(--t2);
  animation: ui-select-in 0.1s ease-out;
}
@keyframes ui-select-in {
  from {
    opacity: 0;
    transform: translateY(-2px);
  }
}
.ui-select__opt {
  display: flex;
  align-items: center;
  gap: 8px;
  min-height: 30px;
  padding: 0 8px 0 9px;
  border-radius: 6px;
  cursor: pointer;
  user-select: none;
}
.ui-select__opt-label {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  white-space: nowrap;
  text-overflow: ellipsis;
}
.ui-select__opt.is-active {
  background: var(--s3);
  color: var(--t1);
}
.ui-select__opt.is-selected {
  color: var(--t1);
}
.ui-select__opt.is-disabled {
  opacity: 0.45;
  cursor: not-allowed;
}
.ui-select__check {
  flex: none;
  color: var(--t1);
}
</style>
