<script setup lang="ts">
import { METRIC_RANGES, metricRangeLabel, type MetricRange } from '~/utils/metricRanges'
import { useI18n } from '~/composables/useI18n'

/** The 1h/24h/7d/30d segmented control shared by the metrics pages. */
const range = defineModel<MetricRange['key']>({ required: true })
const { t } = useI18n()
</script>

<template>
  <UiSegmented role="group" :aria-label="t('metrics.timeRange')">
    <UiSegment
      v-for="r in METRIC_RANGES"
      :key="r.key"
      :data-range="r.key"
      :pressed="r.key === range"
      @click="range = r.key"
      >{{ metricRangeLabel(r.key) }}</UiSegment
    >
  </UiSegmented>
</template>
