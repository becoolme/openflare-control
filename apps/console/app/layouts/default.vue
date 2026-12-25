<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { useRoute } from 'vue-router'
import { useI18n } from '~/composables/useI18n'
import { settingsNavKey, settingsTabFromLocation } from '~/utils/nav'

const route = useRoute()
const { t } = useI18n()
const navOpen = useState('nav-open', () => false)
watch(
  () => route.fullPath,
  () => {
    navOpen.value = false
  }
)
const crumbs = computed(() => route.meta.crumbs?.(route) ?? [])
const activeNav = computed(() => {
  if (route.path === '/settings' || route.path === '/settings/')
    return settingsNavKey(settingsTabFromLocation(route.query, route.hash))
  return route.meta.nav
})

const mainEl = ref<HTMLElement | null>(null)
/** Move keyboard focus into the main region instead of changing the URL
 *  hash, so activating the skip link never becomes a route change. */
function skipToMain(event: MouseEvent) {
  if (!mainEl.value) return
  event.preventDefault()
  navOpen.value = false
  mainEl.value.focus()
}
</script>

<template>
  <div class="app">
    <a class="skip-link" href="#main-content" @click="skipToMain">{{ t('shell.skipToContent') }}</a>
    <ShellTopBar :crumbs="crumbs" />
    <div class="shell" :class="{ 'nav-open': navOpen }">
      <ShellSideNav :active="activeNav" />
      <div class="nav-scrim" @click="navOpen = false"></div>
      <main id="main-content" ref="mainEl" class="main" tabindex="-1">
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

<style scoped>
/* Hidden until keyboard focus reaches it; then it overlays the top bar so
   the next activation (and the focus move it triggers) is visible. */
.skip-link {
  position: absolute;
  width: 1px;
  height: 1px;
  margin: -1px;
  padding: 0;
  border: 0;
  overflow: hidden;
  clip: rect(0 0 0 0);
  clip-path: inset(50%);
  white-space: nowrap;
}
.skip-link:focus {
  top: 8px;
  left: 8px;
  z-index: 100;
  width: auto;
  height: auto;
  margin: 0;
  padding: 8px 12px;
  overflow: visible;
  clip: auto;
  clip-path: none;
  border-radius: 8px;
  background: var(--accent);
  color: var(--on-accent);
  font-size: 13.5px;
  font-weight: 600;
}
.skip-link:focus-visible {
  outline: 2px solid var(--link);
  outline-offset: 2px;
}
/* The skip link itself is the visible indicator; a frame around the whole
   main region would only add noise when focus lands there. */
.main:focus {
  outline: none;
}
</style>
