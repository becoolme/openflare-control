<script setup lang="ts">
import { useI18n } from '~/composables/useI18n'
import { isKnownFeatureId } from '~/utils/features'

const route = useRoute()
const { t } = useI18n()
const feature = computed(() => {
  const value = route.query.feature
  return typeof value === 'string' && isKnownFeatureId(value)
    ? value
    : t('featureOff.unknownFeature')
})
</script>

<template>
  <section class="card" style="max-width: 560px; margin: 48px auto; padding: 24px">
    <h1 style="margin: 0 0 8px; font-size: 22px">{{ t('featureOff.title') }}</h1>
    <p class="muted" style="margin: 0 0 16px; font-size: 13.5px">
      {{ t('featureOff.body', { feature }) }}
    </p>
    <div style="display: flex; gap: 14px; align-items: center; flex-wrap: wrap">
      <NuxtLink class="lnk" to="/settings/features">{{ t('featureOff.openSettings') }}</NuxtLink>
      <NuxtLink class="lnk" to="/workers">{{ t('featureOff.back') }}</NuxtLink>
    </div>
  </section>
</template>
