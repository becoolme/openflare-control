<script setup lang="ts">
import { computed } from 'vue'
import { useRoute } from 'vue-router'
import { useI18n } from '~/composables/useI18n'
import { documentTitle, fallbackTitleKey } from '~/utils/pageTitle'

const route = useRoute()
const { locale, t } = useI18n()

// Bind the document language and title to reactive state through the head
// manager instead of one-off DOM writes: the static htmlAttrs fallback in
// nuxt.config is re-applied on load and on navigation, which otherwise
// reverts a saved non-English locale back to the static default.
const title = computed(() => {
  const crumbs = route.meta.crumbs?.(route) ?? []
  const fallbackKey = fallbackTitleKey(route.path)
  return documentTitle(t, crumbs, fallbackKey ? t(fallbackKey) : null)
})

useHead({
  htmlAttrs: { lang: locale },
  title,
})
</script>

<template>
  <NuxtLayout>
    <NuxtPage />
  </NuxtLayout>
  <DirtyGuardDialog />
</template>
