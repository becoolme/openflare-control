<script setup lang="ts">
import GitPreviews from './GitPreviews.vue'

/* Thin wrapper: app previews use the shared preview panel with the app target
 * and capability flags. */
defineProps<{ apiPath: string; teamId: string; name: string }>()
</script>

<template>
  <GitPreviews variant="app" :api-path="apiPath" :team-id="teamId" :name="name" data-app-previews />
</template>
