<script setup lang="ts">
import { computed } from 'vue'
import { useFormat } from '~/composables/useFormat'
import { exactCount, formatCount, type NumericInput } from '~/utils/format'

/**
 * Compact rendering of a potentially large value, with the exact value kept
 * in a `title` tooltip: `<UiNum :value="cpuMs" kind="duration" />` → "23.2 min".
 */
const props = withDefaults(
  defineProps<{ value: NumericInput; kind?: 'count' | 'duration' | 'bytes' }>(),
  { kind: 'count' }
)
const { exactBytes, exactDuration, formatBytes, formatDuration } = useFormat()
const shown = computed(() =>
  props.kind === 'duration'
    ? formatDuration(props.value)
    : props.kind === 'bytes'
      ? formatBytes(props.value)
      : formatCount(props.value)
)
const full = computed(() =>
  props.kind === 'duration'
    ? exactDuration(props.value)
    : props.kind === 'bytes'
      ? exactBytes(props.value)
      : exactCount(props.value)
)
</script>

<template>
  <span
    class="num-compact"
    :title="full !== shown ? full : undefined"
    :tabindex="full !== shown ? 0 : undefined"
    :aria-label="full !== shown ? full : undefined"
    >{{ shown }}</span
  >
</template>
