<script setup lang="ts">
import UiErrorState from './ErrorState.vue'

withDefaults(
  defineProps<{
    error: unknown
    retry?: () => void | Promise<void>
    role?: 'alert' | 'status'
    retryLabel?: string
    title?: string
  }>(),
  { role: 'alert', retryLabel: undefined, title: undefined }
)
</script>

<template>
  <UiErrorState
    :error="error"
    :retry="retry"
    :role="role"
    :retry-label="retryLabel"
    :title="title"
    inline
  />
</template>
