<script setup lang="ts">
import UiErrorState from './ErrorState.vue'

withDefaults(
  defineProps<{
    error: unknown
    retry?: () => void | Promise<void>
    role?: 'alert' | 'status'
  }>(),
  { role: 'alert' }
)
</script>

<template>
  <UiErrorState :error="error" :retry="retry" :role="role" inline />
</template>
