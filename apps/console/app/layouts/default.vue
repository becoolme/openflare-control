<script setup lang="ts">
import { computed, watch } from 'vue'
import { useRoute } from 'vue-router'

const route = useRoute()
const navOpen = useState('nav-open', () => false)
watch(
  () => route.fullPath,
  () => {
    navOpen.value = false
  }
)
const crumbs = computed(() => route.meta.crumbs?.(route) ?? [])
</script>

<template>
  <div class="app">
    <ShellTopBar :crumbs="crumbs" />
    <div class="shell" :class="{ 'nav-open': navOpen }">
      <ShellSideNav :active="route.meta.nav" />
      <div class="nav-scrim" @click="navOpen = false"></div>
      <main class="main">
        <LegacyAuthBanner />
        <AdvisoryNotice />
        <MetricAlertBanner />
        <slot />
      </main>
      <UiToasts />
      <StepUpDialog />
    </div>
  </div>
</template>
