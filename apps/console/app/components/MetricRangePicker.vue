<script setup lang="ts">
import { METRIC_RANGES, type MetricRange } from '~/utils/metricRanges'

/** The 1h/24h/7d/30d segmented control shared by the metrics pages. */
const range = defineModel<MetricRange['key']>({ required: true })
</script>

<template>
  <UiSegmented role="group" aria-label="Time range">
    <UiSegment
      v-for="r in METRIC_RANGES"
      :key="r.key"
      :data-range="r.key"
      :pressed="r.key === range"
      @click="range = r.key"
      >{{ r.label }}</UiSegment
    >
  </UiSegmented>
</template>
