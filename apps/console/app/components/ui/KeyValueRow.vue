<script setup lang="ts">
defineProps<{
  label: string
  keyClass?: string
  keyStyle?: string
  valueClass?: string
  valueStyle?: string
  /** Full value text shown as a tooltip when the rendered value is truncated. */
  valueTitle?: string
  /** Let the value wrap onto multiple lines instead of ellipsizing. */
  valueWrap?: boolean
}>()
</script>

<template>
  <div class="kvr"
    ><span class="k" :class="keyClass" :style="keyStyle">{{ label }}</span
    ><span
      class="v"
      :class="[valueClass, { 'kvr-wrap': valueWrap }]"
      :style="valueStyle"
      :title="valueTitle"
      ><slot /></span
  ></div>
</template>

<style scoped>
.v.kvr-wrap {
  white-space: normal;
  overflow: visible;
  text-overflow: clip;
  overflow-wrap: anywhere;
}
</style>
