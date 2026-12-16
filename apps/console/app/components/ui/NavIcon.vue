<script setup lang="ts">
import { ALL_NAV_ICONS, type NavIconKey } from '../../utils/localIcons'

defineProps<{ name: NavIconKey }>()
</script>

<template>
  <svg
    width="16"
    height="16"
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    stroke-width="1.8"
    stroke-linecap="round"
    stroke-linejoin="round"
    aria-hidden="true"
    v-html="ALL_NAV_ICONS[name]"
  ></svg>
</template>
