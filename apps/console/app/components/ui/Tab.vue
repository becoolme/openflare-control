<script setup lang="ts">
import type { RouteLocationRaw } from 'vue-router'

withDefaults(defineProps<{ to?: RouteLocationRaw; active?: boolean }>(), { to: undefined })
</script>

<template>
  <NuxtLink v-if="to" :to="to" :class="{ on: active }"><slot /></NuxtLink
  ><span v-else :class="{ on: active }" aria-current="page"><slot /></span>
</template>
