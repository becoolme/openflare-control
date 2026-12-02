<script setup lang="ts">
import type { VersionInfo } from '~/composables/useConsoleApi'
const props = defineProps<{ versions: VersionInfo[]; active: string | null }>()
const from = ref('')
const to = ref('')
watch(
  () => [props.versions, props.active],
  () => {
    const ids = props.versions.map((v) => v.versionId)
    if (!ids.includes(to.value)) to.value = ids[0] ?? ''
    if (!ids.includes(from.value))
      from.value =
        props.active && props.active !== to.value
          ? props.active
          : (ids.find((id) => id !== to.value) ?? '')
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
  <details class="version-diff">
    <summary>Compare versions</summary>
    <label
      >From
      <select v-model="from"
        ><option v-for="v in versions" :key="v.versionId">{{ v.versionId }}</option></select
      ></label
    >
    <label
      >To
      <select v-model="to"
        ><option v-for="v in versions" :key="v.versionId">{{ v.versionId }}</option></select
      ></label
    >
    <p v-if="!differences.length">No configuration or bundle changes</p>
    <table v-else class="tbl">
      <thead
        ><tr><th>Field</th><th>From</th><th>To</th></tr></thead
      >
      <tbody
        ><tr v-for="row in differences" :key="row.key"
          ><th scope="row">{{ row.key }}</th
          ><td>
            <pre>{{ row.before }}</pre></td
          ><td>
            <pre>{{ row.after }}</pre>
          </td></tr
        ></tbody
      >
    </table>
  </details>
</template>
<style scoped>
.version-diff {
  padding: 12px 16px;
  overflow-x: auto;
}
.version-diff label {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  margin: 8px 12px 8px 0;
}
.version-diff pre {
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  min-width: 10rem;
  max-width: 32rem;
}
</style>
