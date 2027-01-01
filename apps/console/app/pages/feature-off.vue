<script setup lang="ts">
import { useI18n } from '~/composables/useI18n'
import { isKnownFeatureId } from '~/utils/features'
import WayForward from '~/components/shell/WayForward.vue'

const route = useRoute()
const { t } = useI18n()
const featureId = computed(() => {
  const value = route.query.feature
  return typeof value === 'string' && isKnownFeatureId(value) ? value : null
})
const feature = computed(() =>
  featureId.value ? t(`feature.${featureId.value}.name`) : t('featureOff.unknownFeature')
)
</script>

<template>
  <section class="card" style="max-width: 560px; margin: 48px auto; padding: 24px">
    <!-- ux-lint-ignore: hand-built-layout title of the feature-off card, not a page header -->
    <h1 style="margin: 0 0 8px; font-size: 22px">{{ t('featureOff.title') }}</h1>
    <p class="muted" style="margin: 0 0 16px; font-size: 13.5px">
      {{ t('featureOff.body', { feature }) }}
    </p>
    <p style="margin: 0 0 20px; font-size: 13.5px">
      <NuxtLink class="lnk" to="/settings/features">{{ t('featureOff.openSettings') }}</NuxtLink>
    </p>
    <WayForward :path="featureId ?? ''" />
  </section>
</template>
