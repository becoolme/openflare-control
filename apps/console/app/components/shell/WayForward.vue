<script setup lang="ts">
import { computed } from 'vue'
import { useI18n } from '~/composables/useI18n'
import { consoleRouteFeatureIds } from '~/utils/features'
import { suggestedPages, visiblePages, type PalettePage } from '~/utils/palette'

/** Ways out of a dead end: search the console, or open a page related to the
 *  address that failed. Shared by the not-found and feature-off pages. */
const props = defineProps<{ path?: string }>()
const { t } = useI18n()
const features = useFeatures()
const auth = useConsoleAuth()
const paletteOpen = useState('command-palette-open', () => false)

const isAdmin = computed(
  () => auth.legacyBasicAuth.value === true || auth.principal.value?.kind === 'admin'
)
const label = (page: PalettePage) => t(page.labelKey)
const suggestions = computed(() =>
  suggestedPages(
    props.path ?? '',
    visiblePages({
      featureOn: (id) => features.on(id),
      routeFeatures: consoleRouteFeatureIds,
      admin: isAdmin.value,
      principal: Boolean(auth.principal.value),
    }),
    label
  )
)
</script>

<template>
  <div class="way-forward">
    <UiButton data-test="way-forward-search" @click="paletteOpen = true">
      {{ t('wayForward.search') }} <kbd>⌘K</kbd>
    </UiButton>
    <nav :aria-label="t('wayForward.suggested')">
      <p class="muted way-forward-heading">{{ t('wayForward.suggested') }}</p>
      <ul class="way-forward-list">
        <li v-for="page in suggestions" :key="page.to">
          <NuxtLink class="lnk" :to="page.to">{{ label(page) }}</NuxtLink>
          <span class="muted"> · {{ t(page.sectionKey) }}</span>
        </li>
      </ul>
    </nav>
  </div>
</template>

<style scoped>
.way-forward {
  display: grid;
  gap: 14px;
  justify-items: start;
}
.way-forward-heading {
  margin: 0 0 6px;
  font-size: 12.5px;
}
.way-forward-list {
  margin: 0;
  padding: 0;
  list-style: none;
  display: grid;
  gap: 6px;
  font-size: 13.5px;
}
</style>
