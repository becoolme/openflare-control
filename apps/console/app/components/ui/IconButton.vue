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
    label?: string
    to?: RouteLocationRaw
    disabled?: boolean
    loading?: boolean
  }>(),
  { size: 14, label: undefined, to: undefined, disabled: false, loading: false }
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
</script>

<template>
  <NuxtLink v-if="to" v-bind="attrs" :to="to" class="ib" :aria-label="label"
    ><UiIcon :name="icon" :size="size" /></NuxtLink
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
