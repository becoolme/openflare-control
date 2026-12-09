<script setup lang="ts">
import type { VersionInfo } from '~/composables/useConsoleApi'
/** Field-by-field diff of two worker versions. Rendered inside the
 *  deployments page's Compare dialog; `from`/`to` seed the selectors. */
const props = defineProps<{ versions: VersionInfo[]; from?: string | null; to?: string | null }>()
const ids = computed(() => props.versions.map((v) => v.versionId))
const from = ref('')
const to = ref('')
watch(
  () => [ids.value, props.from, props.to] as const,
  ([list, f, t]) => {
    to.value = t && list.includes(t) ? t : (list[0] ?? '')
    from.value =
      f && list.includes(f) && f !== to.value ? f : (list.find((id) => id !== to.value) ?? '')
  },
  { immediate: true }
)
const fields = [
  'bundleSha256',
  'bundleBytes',
  'mainModule',
  'modules',
  'compatibilityDate',
  'compatibilityFlags',
  'bindings',
  'varValues',
  'jsonVars',
  'crons',
  'quotas',
  'queueConsumers',
  'tailConsumers',
  'streamingTailConsumers',
  'tag',
  'versionMetadata',
  'observability',
  'cache',
  'assetsRouting',
  'assetsRunWorkerFirst',
  'assetsBasePath',
  'exportedClassNames',
] as const
function printable(value: unknown) {
  if (value === undefined) return '—'
  return JSON.stringify(
    value,
    (_, val) => {
      if (val && typeof val === 'object' && !Array.isArray(val))
        return Object.fromEntries(
          Object.entries(val).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        )
      return val
    },
    2
  )
}
const differences = computed(() => {
  const previous = props.versions.find((v) => v.versionId === from.value)
  const next = props.versions.find((v) => v.versionId === to.value)
  if (!previous || !next) return []
  return fields
    .map((key) => ({ key, before: printable(previous[key]), after: printable(next[key]) }))
    .filter((row) => row.before !== row.after)
})
</script>
<template>
  <div class="version-diff">
    <div class="control-row">
      <label class="control-field"
        >From
        <UiSelect v-model="from"
          ><option v-for="v in versions" :key="v.versionId">{{ v.versionId }}</option></UiSelect
        ></label
      >
      <label class="control-field"
        >To
        <UiSelect v-model="to"
          ><option v-for="v in versions" :key="v.versionId">{{ v.versionId }}</option></UiSelect
        ></label
      >
    </div>
    <p v-if="!differences.length" class="pnl-empty">No configuration or bundle changes</p>
    <div v-else class="vd-scroll"
      ><table class="tbl">
        <thead
          ><tr><th>Field</th><th>From</th><th>To</th></tr></thead
        >
        <tbody
          ><tr v-for="row in differences" :key="row.key"
            ><th scope="row" class="mono">{{ row.key }}</th
            ><td>
              <pre>{{ row.before }}</pre></td
            ><td>
              <pre>{{ row.after }}</pre>
            </td></tr
          ></tbody
        >
      </table></div
    >
  </div>
</template>
<style scoped>
.version-diff {
  display: flex;
  flex-direction: column;
  gap: 14px;
  min-width: 0;
}
.vd-scroll {
  overflow-x: auto;
}
.version-diff pre {
  margin: 0;
  font-family: 'Geist Mono', monospace;
  font-size: 12px;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  min-width: 10rem;
  max-width: 32rem;
}
</style>
