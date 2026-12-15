<script setup lang="ts">
import { computed } from 'vue'
import { useI18n } from '~/composables/useI18n'

/** Placeholder table rows shown while a list loads for the first time. */
const props = withDefaults(defineProps<{ rows?: number; cols: number; label?: string }>(), {
  rows: 4,
  label: undefined,
})
const { t } = useI18n()
const labelText = computed(() => props.label ?? t('common.loading'))
const widths = ['62%', '40%', '72%', '48%', '56%', '34%', '66%', '44%']
</script>

<template>
  <tr v-for="r in rows" :key="r" class="sk-row" aria-busy="true">
    <td v-for="c in cols" :key="c"
      ><span v-if="r === 1 && c === 1" class="sr-only" role="status">{{ labelText }}</span
      ><span
        class="sk"
        aria-hidden="true"
        :style="{ width: widths[(r * 3 + c) % widths.length] }"
      ></span
    ></td>
  </tr>
</template>
