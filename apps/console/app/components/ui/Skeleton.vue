<script setup lang="ts">
import { computed } from 'vue'
import { useI18n } from '~/composables/useI18n'
/** Shimmering placeholder bar(s). `lines` > 1 stacks bars of varied width. */
const props = withDefaults(
  defineProps<{ lines?: number; width?: string; height?: string; label?: string }>(),
  { lines: 1, width: undefined, height: undefined, label: undefined }
)
const { t } = useI18n()
const labelText = computed(() => props.label ?? t('common.loading'))
const widths = ['92%', '74%', '86%', '58%', '80%', '66%']
const bars = computed(() =>
  Array.from({ length: props.lines }, (_, i) =>
    props.width && props.lines === 1 ? props.width : widths[i % widths.length]
  )
)
</script>

<template>
  <span class="sk-stack" role="status" aria-busy="true"
    ><span class="sr-only">{{ labelText }}</span
    ><span
      v-for="(w, i) in bars"
      :key="i"
      class="sk"
      aria-hidden="true"
      :style="{ width: w, height }"
    ></span
  ></span>
</template>
