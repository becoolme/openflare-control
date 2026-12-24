<script setup lang="ts">
import type { VersionInfo } from '~/composables/useConsoleApi'
import { useI18n } from '~/composables/useI18n'
import { diffVersions } from '~/utils/versionDiff'
import { versionOptionLabel } from '~/utils/versionLabel'
/** Human-readable diff of two worker versions. Rendered inside the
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
const { t, locale } = useI18n()
const rows = computed(() => diffVersions(props.versions, from.value, to.value, t))
const optionLabel = (version: VersionInfo) => versionOptionLabel(version, t, locale.value)
</script>
<template>
  <div class="version-diff">
    <div class="control-row">
      <label class="control-field"
        >{{ t('workerVersionDiff.from') }}
        <UiSelect v-model="from"
          ><option v-for="v in versions" :key="v.versionId" :value="v.versionId">{{
            optionLabel(v)
          }}</option></UiSelect
        ></label
      >
      <label class="control-field"
        >{{ t('workerVersionDiff.to') }}
        <UiSelect v-model="to"
          ><option v-for="v in versions" :key="v.versionId" :value="v.versionId">{{
            optionLabel(v)
          }}</option></UiSelect
        ></label
      >
    </div>
    <p v-if="!rows.length" class="pnl-empty">{{ t('workerVersionDiff.empty') }}</p>
    <div v-else class="vd-scroll">
      <table class="tbl" data-testid="version-diff-summary">
        <thead
          ><tr
            ><th>{{ t('workerVersionDiff.change') }}</th
            ><th>{{ t('workerVersionDiff.summary') }}</th></tr
          ></thead
        >
        <tbody
          ><tr v-for="row in rows" :key="row.key"
            ><th scope="row" :data-field-key="row.key">{{ row.label }}</th
            ><td class="sm">{{ row.summary }}</td></tr
          ></tbody
        >
      </table>
      <details v-for="row in rows" :key="'raw-' + row.key" class="vd-raw">
        <summary>{{ t('workerVersionDiff.rawValues', { label: row.label }) }}</summary>
        <div class="vd-raw-grid">
          <div
            ><div class="muted sm">{{ t('workerVersionDiff.from') }}</div
            ><pre>{{ row.before }}</pre>
          </div>
          <div
            ><div class="muted sm">{{ t('workerVersionDiff.to') }}</div
            ><pre>{{ row.after }}</pre>
          </div>
        </div>
      </details>
    </div>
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
.vd-raw {
  margin-top: 4px;
  border-top: 1px solid var(--b1);
  padding-top: 8px;
}
.vd-raw summary {
  cursor: pointer;
  font-size: 12.5px;
  color: var(--t3);
}
.vd-raw-grid {
  display: grid;
  grid-template-columns: minmax(0, 1fr) minmax(0, 1fr);
  gap: 10px;
  margin-top: 8px;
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
