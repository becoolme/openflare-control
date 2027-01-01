<script setup lang="ts">
// Long job errors (a git fetch rejection list can run to thousands of lines)
// must not flood the settings page: collapse anything beyond a few lines
// behind an explicit expander, with the line count visible up front.
import { computed, ref } from 'vue'
import { useI18n } from '~/composables/useI18n'
import UiIcon from './Icon.vue'

const props = defineProps<{ error: string }>()
const { t } = useI18n()

const COLLAPSE_LINES = 6
const expanded = ref(false)
const lines = computed(() => props.error.split('\n').length)
const collapsible = computed(() => lines.value > COLLAPSE_LINES)
const visible = computed(() =>
  expanded.value || !collapsible.value
    ? props.error
    : props.error.split('\n').slice(0, COLLAPSE_LINES).join('\n')
)
</script>

<template>
  <div class="bn err" role="alert" style="align-items: flex-start">
    <UiIcon name="x" :size="15" style="margin-top: 2px; flex-shrink: 0" />
    <div style="flex: 1; min-width: 0">
      <pre class="error-detail-pre">{{ visible }}</pre>
      <button
        v-if="collapsible"
        type="button"
        class="error-detail-toggle"
        @click="expanded = !expanded"
      >
        {{ expanded ? t('errorDetail.collapse') : t('errorDetail.showAllLines', { lines }) }}
      </button>
    </div>
  </div>
</template>

<style scoped>
.error-detail-pre {
  margin: 0;
  font-size: 12px;
  line-height: 1.5;
  white-space: pre-wrap;
  word-break: break-word;
  font-family: inherit;
}
.error-detail-toggle {
  margin-top: 6px;
  padding: 0;
  border: none;
  background: none;
  color: inherit;
  font-size: 12px;
  font-weight: 600;
  text-decoration: underline;
  cursor: pointer;
  opacity: 0.85;
}
.error-detail-toggle:hover {
  opacity: 1;
}
</style>
