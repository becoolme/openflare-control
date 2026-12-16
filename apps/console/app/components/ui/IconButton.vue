<script setup lang="ts">
import { computed, useAttrs } from 'vue'
import type { RouteLocationRaw } from 'vue-router'
import type { ContentIconName } from '../../utils/icons'
import { useBusyClick } from '../../composables/useBusyClick'
import UiIcon from './Icon.vue'

defineOptions({ inheritAttrs: false })
const props = withDefaults(
  defineProps<{
    icon: ContentIconName
    size?: number
    label: string
    to?: RouteLocationRaw
    disabled?: boolean
    loading?: boolean
  }>(),
  { size: 14, to: undefined, disabled: false, loading: false }
)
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
</script>

<template>
  <NuxtLink
    v-if="to"
    v-bind="rest"
    :to="to"
    class="ib"
    :class="{ 'is-loading': busy }"
    :aria-label="label"
    :aria-disabled="disabled || undefined"
    :aria-busy="busy || undefined"
    @click="onLinkClick"
    ><UiIcon :name="busy ? 'spin' : icon" :size="size" /></NuxtLink
  ><button
    v-else
    type="button"
    v-bind="rest"
    class="ib"
    :class="{ 'is-loading': busy }"
    :aria-label="label"
    :disabled="disabled"
    :aria-busy="busy || undefined"
    @click="onClick"
    ><UiIcon :name="busy ? 'spin' : icon" :size="size"
  /></button>
</template>
