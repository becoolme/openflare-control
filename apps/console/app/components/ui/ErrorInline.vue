<script setup lang="ts">
import UiErrorState from './ErrorState.vue'

withDefaults(
  defineProps<{
    error: unknown
    retry?: () => void | Promise<void>
    role?: 'alert' | 'status'
    retryLabel?: string
  }>(),
  { role: 'alert', retryLabel: undefined }
)
</script>

<template>
  <UiErrorState :error="error" :retry="retry" :role="role" :retry-label="retryLabel" inline />
</template>
