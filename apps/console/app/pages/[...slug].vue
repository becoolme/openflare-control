<script setup lang="ts">
import { computed } from 'vue'
import { useI18n } from '~/composables/useI18n'
import I18nText from '~/components/I18nText.vue'
import WayForward from '~/components/shell/WayForward.vue'

const { t } = useI18n()
const route = useRoute()
// Members are sent to /not-found itself when a page is hidden from them; that
// address names nothing worth echoing or matching suggestions against.
const requested = computed(() => {
  const path = typeof route.path === 'string' ? route.path : ''
  return path === '/not-found' ? '' : path
})
</script>

<template>
  <section class="card" style="max-width: 560px; margin: 48px auto; padding: 24px">
    <!-- ux-lint-ignore: hand-built-layout title of the not-found card, not a page header -->
    <h1 style="margin: 0 0 8px; font-size: 22px">{{ t('notFound.title') }}</h1>
    <p class="muted" style="margin: 0 0 16px; font-size: 13.5px">
      <I18nText v-if="requested" keypath="notFound.bodyPath">
        <template #path
          ><code class="mono" data-test="not-found-path">{{ requested }}</code></template
        >
      </I18nText>
      <template v-else>{{ t('notFound.body') }}</template>
    </p>
    <WayForward :path="requested" />
  </section>
</template>
