<script setup lang="ts">
import { computed, useAttrs } from 'vue'
import type { RouteLocationRaw } from 'vue-router'
import { useBusyClick } from '../../composables/useBusyClick'
import UiIcon from './Icon.vue'

defineOptions({ inheritAttrs: false })
const props = defineProps<{
  variant?: 'primary' | 'secondary' | 'danger'
  size?: 'sm'
  to?: RouteLocationRaw
  href?: string
  disabled?: boolean
  loading?: boolean
}>()
const attrs = useAttrs()
const { busy, disabled, onClick } = useBusyClick({
  handlers: () => attrs.onClick,
  disabled: () => props.disabled,
  loading: () => props.loading,
})
const rest = computed(() => {
  const { onClick: _omit, ...others } = attrs
  return others
})
async function onLinkClick(event: MouseEvent) {
  // Links have no native disabled state: block navigation while disabled or
  // busy, and route every other click through the same busy guard as buttons.
  if (disabled.value) {
    event.preventDefault()
    return
  }
  await onClick(event)
}
const classes = computed(() => [
  'btn',
  props.variant === 'primary' ? 'btn-p' : props.variant === 'danger' ? 'btn-d' : 'btn-s',
  props.size === 'sm' ? 'btn-sm' : null,
])
</script>

<template>
  <NuxtLink
    v-if="to"
    v-bind="rest"
    :to="to"
    :class="[classes, { 'is-loading': busy }]"
    :aria-disabled="disabled || undefined"
    :aria-busy="busy || undefined"
    @click="onLinkClick"
    ><span class="btn-label"><slot /></span
    ><UiIcon
      v-if="busy"
      name="spin"
      :size="props.size === 'sm' ? 12 : 14"
      class="btn-spin" /></NuxtLink
  ><a
    v-else-if="href"
    v-bind="rest"
    :href="href"
    :class="[classes, { 'is-loading': busy }]"
    :aria-disabled="disabled || undefined"
    :aria-busy="busy || undefined"
    @click="onLinkClick"
    ><span class="btn-label"><slot /></span
    ><UiIcon v-if="busy" name="spin" :size="props.size === 'sm' ? 12 : 14" class="btn-spin" /></a
  ><button
    v-else
    type="button"
    v-bind="rest"
    :class="[classes, { 'is-loading': busy }]"
    :disabled="disabled"
    :aria-busy="busy || undefined"
    @click="onClick"
    ><span class="btn-label"><slot /></span
    ><UiIcon v-if="busy" name="spin" :size="props.size === 'sm' ? 12 : 14" class="btn-spin"
  /></button>
</template>
