<script setup lang="ts">
import { useCopy } from '~/composables/useCopy'

const props = withDefaults(
  defineProps<{
    text: string
    label: string
    size?: number
  }>(),
  { size: 12 }
)
const { copy } = useCopy()
</script>

<template>
  <UiIconButton
    icon="copy"
    :size="props.size"
    :label="props.label"
    @click.stop="copy(props.text)"
  />
</template>
