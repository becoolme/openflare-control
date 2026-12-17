<script setup lang="ts">
/** Resource-agnostic git binding summary grid shared by Workers and apps. */
defineProps<{
  rows: { label: string; value: string; href?: string | null }[]
  hint?: string
}>()
</script>

<template>
  <div style="padding: 12px 16px; font-size: 13px">
    <div style="display: grid; grid-template-columns: 140px minmax(0, 1fr); row-gap: 8px">
      <template v-for="(row, index) in rows" :key="index">
        <span class="muted">{{ row.label }}</span>
        <a
          v-if="row.href"
          class="mono"
          :href="row.href"
          target="_blank"
          rel="noopener"
          style="color: inherit; word-break: break-all"
          >{{ row.value }}</a
        >
        <span v-else class="mono" style="word-break: break-all">{{ row.value }}</span>
      </template>
    </div>
    <p v-if="hint" class="csf-hint" style="margin-bottom: 0">{{ hint }}</p>
  </div>
</template>
