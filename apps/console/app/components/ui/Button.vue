<script setup lang="ts">
import { computed, useAttrs } from 'vue'
import type { RouteLocationRaw } from 'vue-router'
import { useBusyClick } from '../../composables/useBusyClick'
import UiIcon from './Icon.vue'

defineOptions({ inheritAttrs: false })
const props = defineProps<{
  variant?: 'primary' | 'secondary'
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
const classes = computed(() => [
  'btn',
  props.variant === 'primary' ? 'btn-p' : 'btn-s',
  props.size === 'sm' ? 'btn-sm' : null,
])
</script>

<template>
  <NuxtLink v-if="to" v-bind="attrs" :to="to" :class="classes"><slot /></NuxtLink
  ><a v-else-if="href" v-bind="attrs" :href="href" :class="classes"><slot /></a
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
